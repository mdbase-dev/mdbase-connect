import type { IncomingMessage } from "node:http";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { RawData, WebSocket } from "ws";
import type { DatabasePool } from "../../db.js";

// Bytes the server sends and receives, by HTTP route template and by WebSocket
// relay kind, for the usage report's `egress` section (docs/usage-report.md).
// Counts are kept in memory and added to hourly rows once a minute, so every
// instance's traffic reaches the report and a restart loses at most a minute.
// Keys are route templates, fixed relay counter names and application bundle
// families: never a URL, account, collection, grant or device identifier.

export type EgressKind = "http" | "ws";

/** WebSocket counters. `sent` is egress from the server, `received` ingress. */
export const WEBSOCKET_COUNTERS = [
  "pipe.client_to_device.received",
  "pipe.client_to_device.sent",
  "pipe.device_to_client.received",
  "pipe.device_to_client.sent",
  "connector_relay.received",
  "connector_relay.sent",
  "file_relay.received",
  "file_relay.sent"
] as const;
export type WebSocketCounter = typeof WEBSOCKET_COUNTERS[number];

const HOUR_MS = 60 * 60 * 1_000;
const FLUSH_INTERVAL_MS = 60 * 1_000;
// Route templates and registered bundles are finite; this only stops an
// unexpected key source from growing memory or a flush without bound.
const MAX_KEYS = 4_096;
const OVERFLOW = "(overflow)";
const NO_ROUTE = "(no route)";
const PIPE_FRAME_MAGIC = Buffer.from("MDBN");

interface Count { kind: EgressKind; name: string; bundle: string; bytes: number; events: number }

export class EgressMeter {
  private counts = new Map<string, Count>();
  private timer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> | null = null;

  constructor(
    private readonly db: DatabasePool,
    private readonly onError: (error: unknown) => void,
    private readonly now: () => number = Date.now,
    private readonly intervalMs = FLUSH_INTERVAL_MS
  ) {}

  add(kind: EgressKind, name: string, bytes: number, bundle = ""): void {
    if (!(bytes >= 0)) return;
    let key = `${kind}\u0000${name}\u0000${bundle}`;
    let count = this.counts.get(key);
    if (!count && this.counts.size >= MAX_KEYS) {
      key = `${kind}\u0000${OVERFLOW}\u0000`;
      count = this.counts.get(key);
      name = OVERFLOW;
      bundle = "";
    }
    if (!count) {
      count = { kind, name, bundle, bytes: 0, events: 0 };
      this.counts.set(key, count);
    }
    count.bytes += bytes;
    count.events += 1;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.intervalMs);
    this.timer.unref();
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.flush();
  }

  /** Adds the counts so far to the current hour's rows. */
  async flush(): Promise<void> {
    await this.flushing;
    if (this.counts.size === 0) return;
    const pending = [...this.counts.values()];
    this.counts = new Map();
    this.flushing = this.write(pending).catch((error: unknown) => {
      // Kept for the next flush rather than lost; the key cap still applies.
      for (const count of pending) this.restore(count);
      this.onError(error);
    }).finally(() => {
      this.flushing = null;
    });
    await this.flushing;
  }

  private restore(count: Count): void {
    const key = `${count.kind}\u0000${count.name}\u0000${count.bundle}`;
    const current = this.counts.get(key);
    if (current) {
      current.bytes += count.bytes;
      current.events += count.events;
    } else if (this.counts.size < MAX_KEYS) {
      this.counts.set(key, { ...count });
    }
  }

  private async write(counts: Count[]): Promise<void> {
    const hour = new Date(Math.floor(this.now() / HOUR_MS) * HOUR_MS);
    const values: unknown[] = [hour];
    const rows = counts.map((count) => {
      values.push(count.kind, count.name, count.bundle, count.bytes, count.events);
      const at = values.length - 4;
      return `($1, $${at}, $${at + 1}, $${at + 2}, $${at + 3}, $${at + 4})`;
    });
    await this.db.query(
      `INSERT INTO egress_bytes (hour, kind, name, bundle, bytes, events)
       VALUES ${rows.join(", ")}
       ON CONFLICT (hour, kind, name, bundle) DO UPDATE SET
         bytes = egress_bytes.bytes + EXCLUDED.bytes,
         events = egress_bytes.events + EXCLUDED.events`,
      values
    );
  }
}

/** `GET /v1/things/:id`: the matched route template, never the request URL. */
export function httpRouteKey(request: FastifyRequest): string {
  const template = request.routeOptions.url;
  // The Portal's static files are one route each and their names change with
  // every build, so its content-hashed assets count as one route.
  const route = template === undefined ? NO_ROUTE
    : template.startsWith("/assets/") ? "/assets/*" : template;
  return `${request.method} ${route}`;
}

/**
 * Counts each HTTP response's bytes, headers included, from the change in its
 * socket's written byte count. WebSocket upgrades are left to `meterWebSocket`.
 */
export function registerHttpEgress(app: FastifyInstance, meter: EgressMeter): void {
  const started = new WeakMap<IncomingMessage, number>();
  app.addHook("onRequest", async (request) => {
    started.set(request.raw, request.raw.socket?.bytesWritten ?? 0);
  });
  app.addHook("onResponse", async (request) => {
    const start = started.get(request.raw);
    started.delete(request.raw);
    if (start === undefined || (request as { ws?: boolean }).ws) return;
    meter.add("http", httpRouteKey(request), (request.raw.socket?.bytesWritten ?? start) - start);
  });
}

type Direction = "sent" | "received";
type Classify = (data: RawData | string, direction: Direction) => { name: WebSocketCounter; bundle?: string };

/** Counts a WebSocket's message payload bytes in both directions. */
export function meterWebSocket(socket: WebSocket, meter: EgressMeter, classify: Classify): void {
  const send = socket.send.bind(socket) as (...args: unknown[]) => void;
  socket.send = ((data: RawData | string, ...rest: unknown[]) => {
    const counter = classify(data, "sent");
    meter.add("ws", counter.name, byteLength(data), counter.bundle);
    send(data, ...rest);
  }) as WebSocket["send"];
  socket.on("message", (data: RawData) => {
    const counter = classify(data, "received");
    meter.add("ws", counter.name, byteLength(data), counter.bundle);
  });
}

/**
 * A daemon's `/v1/relay` socket carries three kinds of traffic: Noise pipe
 * frames (binary, `MDBN`), file relay frames (other binary) and connector relay
 * JSON (text). Pipe bytes the daemon receives travel client to device.
 */
export function classifyConnectorFrame(data: RawData | string, direction: Direction): { name: WebSocketCounter } {
  if (typeof data === "string") return { name: `connector_relay.${direction}` };
  const head = firstBytes(data);
  if (head && head.length >= 4 && head.subarray(0, 4).equals(PIPE_FRAME_MAGIC)) {
    return { name: direction === "sent" ? "pipe.client_to_device.sent" : "pipe.device_to_client.received" };
  }
  return { name: `file_relay.${direction}` };
}

function firstBytes(data: RawData): Buffer | undefined {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return data[0];
  if (data instanceof ArrayBuffer) return Buffer.from(data, 0, Math.min(4, data.byteLength));
  return Buffer.from((data as Uint8Array).buffer, (data as Uint8Array).byteOffset, (data as Uint8Array).byteLength);
}

function byteLength(data: RawData | string): number {
  if (typeof data === "string") return Buffer.byteLength(data);
  if (Array.isArray(data)) return data.reduce((total, part) => total + part.length, 0);
  return (data as ArrayBuffer | Uint8Array).byteLength;
}

const TOP_ROUTES = 10;
const TOP_BUNDLES = 6;
const OTHER = "(other)";

/**
 * The report's `egress` section: totals for every hour that started at or after
 * the hour containing `since`. Routes and bundles beyond the largest few are
 * summed under `(other)` so the section stays a fixed handful of figures.
 */
export async function egressReport(db: DatabasePool, since: Date) {
  const hour = new Date(Math.floor(since.getTime() / HOUR_MS) * HOUR_MS);
  const rows = await db.query<{ kind: EgressKind; name: string; bundle: string; bytes: string | number; events: string | number }>(
    `SELECT kind, name, bundle, SUM(bytes) AS bytes, SUM(events) AS events
     FROM egress_bytes WHERE hour >= $1 GROUP BY kind, name, bundle`,
    [hour]
  );
  const routes = new Map<string, { bytes: number; responses: number }>();
  const websocket = Object.fromEntries(WEBSOCKET_COUNTERS.map((name) => [name, 0])) as Record<WebSocketCounter, number>;
  const bundles = new Map<string, { client_to_device_received: number; device_to_client_sent: number }>();
  for (const row of rows.rows) {
    const bytes = Number(row.bytes);
    if (row.kind === "http") {
      const route = routes.get(row.name) ?? { bytes: 0, responses: 0 };
      route.bytes += bytes;
      route.responses += Number(row.events);
      routes.set(row.name, route);
      continue;
    }
    if (!(row.name in websocket)) continue;
    websocket[row.name as WebSocketCounter] += bytes;
    if (row.name === "pipe.client_to_device.received" || row.name === "pipe.device_to_client.sent") {
      const key = row.bundle || "(unknown)";
      const bundle = bundles.get(key) ?? { client_to_device_received: 0, device_to_client_sent: 0 };
      if (row.name === "pipe.client_to_device.received") bundle.client_to_device_received += bytes;
      else bundle.device_to_client_sent += bytes;
      bundles.set(key, bundle);
    }
  }
  const pair = (prefix: string) => ({
    received: websocket[`${prefix}.received` as WebSocketCounter],
    sent: websocket[`${prefix}.sent` as WebSocketCounter]
  });
  const http = [...routes.values()];
  return {
    http: {
      bytes: http.reduce((total, route) => total + route.bytes, 0),
      responses: http.reduce((total, route) => total + route.responses, 0),
      routes: largest(routes, TOP_ROUTES, (route) => route.bytes,
        (left, right) => ({ bytes: left.bytes + right.bytes, responses: left.responses + right.responses }))
    },
    websocket: {
      pipe_client_to_device: pair("pipe.client_to_device"),
      pipe_device_to_client: pair("pipe.device_to_client"),
      connector_relay: pair("connector_relay"),
      file_relay: pair("file_relay")
    },
    pipe_bundles: largest(bundles, TOP_BUNDLES, (bundle) => bundle.client_to_device_received + bundle.device_to_client_sent,
      (left, right) => ({
        client_to_device_received: left.client_to_device_received + right.client_to_device_received,
        device_to_client_sent: left.device_to_client_sent + right.device_to_client_sent
      }))
  };
}

function largest<T>(entries: Map<string, T>, keep: number, size: (value: T) => number, sum: (left: T, right: T) => T): Record<string, T> {
  const sorted = [...entries].sort(([leftKey, left], [rightKey, right]) =>
    size(right) - size(left) || leftKey.localeCompare(rightKey));
  const result: Record<string, T> = Object.fromEntries(sorted.slice(0, keep));
  const rest = sorted.slice(keep).map(([, value]) => value);
  if (rest.length) result[OTHER] = rest.reduce(sum);
  return result;
}

export const EGRESS_RETENTION_DAYS = 91;
