import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAuthAdminCommand } from "../../auth-admin.js";
import { buildApp } from "../../app.js";
import { createDatabase, type DatabasePool } from "../../db.js";
import { classifyConnectorFrame, EGRESS_RETENTION_DAYS, EgressMeter } from "./egress.js";
import { pruneUsageHistory } from "./usage-report.js";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
const resources: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (resources.length) await resources.pop()?.();
});

async function database(): Promise<DatabasePool> {
  const db = await createDatabase("memory");
  resources.push(() => db.end());
  return db;
}

async function rows(db: DatabasePool) {
  const result = await db.query<{ kind: string; name: string; bundle: string; bytes: string | number; events: string | number }>(
    "SELECT kind, name, bundle, bytes, events FROM egress_bytes ORDER BY kind, name, bundle"
  );
  return result.rows.map((row) => ({ ...row, bytes: Number(row.bytes), events: Number(row.events) }));
}

async function report(db: DatabasePool, days: number) {
  return await runAuthAdminCommand(
    ["usage", "report", "--days", String(days)],
    { db, defaultRegistrationMode: "closed" }
  ) as { egress: Record<string, any> };
}

describe("egress meter", () => {
  it("adds each minute's counts to the hour's rows", async () => {
    const db = await database();
    let now = Date.parse("2026-11-30T10:15:00Z");
    const meter = new EgressMeter(db, (error) => { throw error; }, () => now);
    meter.add("http", "GET /v1/me", 700);
    meter.add("http", "GET /v1/me", 300);
    meter.add("ws", "pipe.device_to_client.sent", 64_000, "bundle:dev.example.notes");
    await meter.flush();
    now += 20 * 60 * 1_000;
    meter.add("http", "GET /v1/me", 50);
    await meter.flush();
    // Nothing new: no write.
    await meter.flush();
    expect(await rows(db)).toEqual([
      { kind: "http", name: "GET /v1/me", bundle: "", bytes: 1_050, events: 3 },
      { kind: "ws", name: "pipe.device_to_client.sent", bundle: "bundle:dev.example.notes", bytes: 64_000, events: 1 }
    ]);
  });

  it("keeps counts a failed write could not save for the next flush", async () => {
    const db = await database();
    const errors: unknown[] = [];
    const failing = { query: vi.fn(async () => { throw new Error("database unavailable"); }) } as unknown as DatabasePool;
    const meter = new EgressMeter(failing, (error) => errors.push(error));
    meter.add("http", "GET /v1/me", 10);
    await meter.flush();
    expect(errors).toHaveLength(1);
    (meter as unknown as { db: DatabasePool }).db = db;
    meter.add("http", "GET /v1/me", 5);
    await meter.close();
    expect(await rows(db)).toEqual([{ kind: "http", name: "GET /v1/me", bundle: "", bytes: 15, events: 2 }]);
  });

  it("sorts a daemon's relay frames into pipe, file and connector traffic", () => {
    const pipe = Buffer.concat([Buffer.from("MDBN"), Buffer.alloc(16), Buffer.alloc(8)]);
    expect(classifyConnectorFrame(pipe, "sent")).toEqual({ name: "pipe.client_to_device.sent" });
    expect(classifyConnectorFrame(pipe, "received")).toEqual({ name: "pipe.device_to_client.received" });
    expect(classifyConnectorFrame(Buffer.from([0, 1, 2, 3, 4]), "sent")).toEqual({ name: "file_relay.sent" });
    expect(classifyConnectorFrame([Buffer.from("MD"), Buffer.from("BN")], "received")).toEqual({ name: "file_relay.received" });
    expect(classifyConnectorFrame('{"type":"request"}', "received")).toEqual({ name: "connector_relay.received" });
  });
});

describe("usage report egress", () => {
  it("sums the window's hours, folding small routes and bundles into (other)", async () => {
    const db = await database();
    const now = Date.now();
    const insert = (hoursAgo: number, kind: string, name: string, bundle: string, bytes: number, events = 1) => db.query(
      "INSERT INTO egress_bytes (hour, kind, name, bundle, bytes, events) VALUES ($1, $2, $3, $4, $5, $6)",
      [new Date(Math.floor((now - hoursAgo * HOUR_MS) / HOUR_MS) * HOUR_MS), kind, name, bundle, bytes, events]
    );
    for (let route = 0; route < 12; route++) await insert(1, "http", `GET /v1/route-${route}`, "", 1_000 * (route + 1), 2);
    await insert(2, "http", "GET /v1/route-11", "", 500, 1);
    // Outside a one-day window.
    await insert(30, "http", "GET /v1/route-0", "", 9_999_999, 1);
    await insert(1, "ws", "connector_relay.sent", "", 40);
    await insert(1, "ws", "file_relay.received", "", 41);
    await insert(1, "ws", "pipe.client_to_device.sent", "", 42);
    await insert(1, "ws", "pipe.device_to_client.received", "", 43);
    for (let bundle = 0; bundle < 8; bundle++) {
      await insert(1, "ws", "pipe.device_to_client.sent", `bundle:dev.example.app${bundle}`, 100 * (bundle + 1));
    }
    await insert(1, "ws", "pipe.client_to_device.received", "bundle:dev.example.app0", 5_000);
    await insert(1, "ws", "pipe.client_to_device.received", "", 7);

    const { egress } = await report(db, 1);
    expect(egress.http.bytes).toBe(78_500);
    expect(egress.http.responses).toBe(25);
    expect(Object.keys(egress.http.routes)).toEqual([
      "GET /v1/route-11", "GET /v1/route-10", "GET /v1/route-9", "GET /v1/route-8", "GET /v1/route-7",
      "GET /v1/route-6", "GET /v1/route-5", "GET /v1/route-4", "GET /v1/route-3", "GET /v1/route-2", "(other)"
    ]);
    expect(egress.http.routes["GET /v1/route-11"]).toEqual({ bytes: 12_500, responses: 3 });
    expect(egress.http.routes["(other)"]).toEqual({ bytes: 3_000, responses: 4 });
    expect(egress.websocket).toEqual({
      pipe_client_to_device: { received: 5_007, sent: 42 },
      pipe_device_to_client: { received: 43, sent: 3_600 },
      connector_relay: { received: 0, sent: 40 },
      file_relay: { received: 41, sent: 0 }
    });
    expect(egress.pipe_bundles).toEqual({
      "bundle:dev.example.app0": { client_to_device_received: 5_000, device_to_client_sent: 100 },
      "bundle:dev.example.app7": { client_to_device_received: 0, device_to_client_sent: 800 },
      "bundle:dev.example.app6": { client_to_device_received: 0, device_to_client_sent: 700 },
      "bundle:dev.example.app5": { client_to_device_received: 0, device_to_client_sent: 600 },
      "bundle:dev.example.app4": { client_to_device_received: 0, device_to_client_sent: 500 },
      "bundle:dev.example.app3": { client_to_device_received: 0, device_to_client_sent: 400 },
      "(other)": { client_to_device_received: 7, device_to_client_sent: 500 }
    });
    expect((await report(db, 7)).egress.http.bytes).toBe(78_500 + 9_999_999);
  });

  it("reports zeros before anything is counted", async () => {
    const db = await database();
    expect((await report(db, 30)).egress).toEqual({
      http: { bytes: 0, responses: 0, routes: {} },
      websocket: {
        pipe_client_to_device: { received: 0, sent: 0 },
        pipe_device_to_client: { received: 0, sent: 0 },
        connector_relay: { received: 0, sent: 0 },
        file_relay: { received: 0, sent: 0 }
      },
      pipe_bundles: {}
    });
  });

  it("deletes hours older than the longest report window", async () => {
    const db = await database();
    const now = new Date("2026-11-30T10:00:00Z");
    for (const days of [EGRESS_RETENTION_DAYS + 1, EGRESS_RETENTION_DAYS - 1]) {
      await db.query(
        "INSERT INTO egress_bytes (hour, kind, name, bytes, events) VALUES ($1, 'http', 'GET /v1/me', 1, 1)",
        [new Date(now.getTime() - days * DAY_MS)]
      );
    }
    expect((await pruneUsageHistory(db, now)).egress_bytes).toBe(1);
    expect(await rows(db)).toHaveLength(1);
  });
});

describe("served bytes and Portal caching", () => {
  async function portal() {
    const root = resolve(".tmp");
    await mkdir(root, { recursive: true });
    const portalDist = await mkdtemp(join(root, "egress-portal-"));
    resources.push(() => rm(portalDist, { recursive: true, force: true }));
    await mkdir(join(portalDist, "assets"));
    await writeFile(join(portalDist, "index.html"), "<!doctype html><title>synthetic portal</title>");
    await writeFile(join(portalDist, "theme-bootstrap.js"), "void 0;");
    await writeFile(join(portalDist, "assets", "index-Bq3x9f2a.js"), "x".repeat(20_000));
    const db = await database();
    const { app } = await buildApp({ db, portalDist });
    return { app, db };
  }

  it("serves content-hashed assets as immutable and everything else uncached", async () => {
    const { app } = await portal();
    resources.push(() => app.close());
    const asset = await app.inject({ url: "/assets/index-Bq3x9f2a.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    for (const url of ["/index.html", "/theme-bootstrap.js"]) {
      const reply = await app.inject({ url });
      expect(reply.statusCode).toBe(200);
      expect(reply.headers["cache-control"]).toBe("public, max-age=0");
    }
    const page = await app.inject({ url: "/settings", headers: { accept: "text/html" } });
    expect(page.statusCode).toBe(200);
    expect(page.headers["cache-control"]).toBe("public, max-age=0");
  });

  it("counts response bytes by route template and saves them on close", async () => {
    const { app, db } = await portal();
    await app.listen({ host: "127.0.0.1", port: 0 });
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const asset = await fetch(`${base}/assets/index-Bq3x9f2a.js`);
    expect((await asset.text()).length).toBe(20_000);
    const pairing = "00000000-0000-4000-8000-000000000001";
    for (let i = 0; i < 2; i++) await (await fetch(`${base}/v1/pairing-requests/${pairing}`)).text();
    await (await fetch(`${base}/settings`, { headers: { accept: "text/html" } })).text();
    await app.close();

    const counted = await rows(db);
    const named = (name: string) => counted.find((row) => row.kind === "http" && row.name === name);
    expect(named("GET /assets/*")).toMatchObject({ events: 1 });
    // The body plus its status line and headers.
    expect(named("GET /assets/*")!.bytes).toBeGreaterThan(20_000);
    expect(named("GET /assets/*")!.bytes).toBeLessThan(22_000);
    expect(named("GET /v1/pairing-requests/:pairingId")).toMatchObject({ events: 2 });
    expect(named("GET (no route)")).toMatchObject({ events: 1 });
    expect(counted.every((row) => !row.name.includes(pairing) && row.bundle === "")).toBe(true);
  });
});
