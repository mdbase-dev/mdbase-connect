import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { encode, fromHex, toHex, type CborValue } from "../src/cbor.js";
import { clientFrame } from "../src/wire.js";
import { uuidToBytes } from "../src/codec.js";
import { MdbaseClient } from "../src/index.js";
import { connect } from "../src/thin-client.js";
import { clientPrologue, generateKeyPair, IkResponder } from "../src/transport/noise.js";
import type { MessageCarrier } from "../src/transport/noise-session.js";
import {
  type AuthenticatedRelayByteDuplex,
  duplexCarrier,
  type NextBridge,
  type NextRouteResponse,
  type NextRouteTarget,
  nextRelayConnector,
  orderTargets,
} from "../src/transport/next-relay.js";
import { MemoryReplica, serveNoise } from "../src/testing/index.js";
import { uuidv7 } from "../src/values.js";
import { mdbaseError } from "../src/errors.js";
import { pipeCloseError } from "../src/transport/relay-pipe.js";
import { ApplicationPrivateCollections, type ApplicationPrivateGrants } from "../src/application/private-collections.js";
import type { MdbaseApplicationDeclaration } from "../src/application/declaration.js";

const app = { name: "t", version: "0" };

/** A duplex pair: the app end (what `openPipe` returns) and the daemon's whole messages. */
function pipe(chunk?: number) {
  let closed = false;
  const app: AuthenticatedRelayByteDuplex & { sent: Uint8Array[] } = {
    sent: [],
    onmessage: null,
    onclose: null,
    send(b) {
      if (closed) throw new Error("closed");
      app.sent.push(b);
      queueMicrotask(() => fromApp(b));
    },
    close() {
      if (closed) return;
      closed = true;
      queueMicrotask(() => daemon.onclose?.());
    },
  };
  let buf = new Uint8Array(0);
  const daemon: MessageCarrier = {
    onmessage: null,
    onclose: null,
    send(m) {
      const f = new Uint8Array(4 + m.length);
      new DataView(f.buffer).setUint32(0, m.length);
      f.set(m, 4);
      const step = chunk ?? f.length;
      for (let o = 0; o < f.length; o += step) {
        const part = f.slice(o, o + step);
        queueMicrotask(() => !closed && app.onmessage?.(part));
      }
    },
    close() {
      if (closed) return;
      closed = true;
      queueMicrotask(() => app.onclose?.({ code: 4000, reason: "pipe_closed" }));
    },
  };
  const fromApp = (d: Uint8Array) => {
    const nb = new Uint8Array(buf.length + d.length);
    nb.set(buf);
    nb.set(d, buf.length);
    let off = 0;
    while (nb.length - off >= 4) {
      const len = new DataView(nb.buffer, off, 4).getUint32(0);
      if (nb.length - off - 4 < len) break;
      daemon.onmessage?.(nb.slice(off + 4, off + 4 + len));
      off += 4 + len;
    }
    buf = nb.slice(off);
  };
  const end = (code: number, reason?: string) => {
    closed = true;
    app.onclose?.({ code, ...(reason ? { reason } : {}) });
  };
  return { app, daemon, end };
}

interface Device {
  id: string;
  replica: MemoryReplica;
  key: ReturnType<typeof generateKeyPair>;
  online: boolean;
  pipes: ReturnType<typeof pipe>[];
}

/** A fake Connect bridge in front of device replicas of one collection. */
function world(n = 1, chunk?: number, bases?: (method: string, bytes: Uint8Array) => Uint8Array) {
  const collection = uuidv7();
  const relayCollection = uuidv7();
  const grant = uuidv7();
  const devices: Device[] = Array.from({ length: n }, () => ({
    id: uuidv7(),
    replica: new MemoryReplica({ collection, confirmDelayMs: 0 }),
    key: generateKeyPair(),
    online: true,
    pipes: [],
  }));
  const opened: string[] = [];
  const target = (d: Device): NextRouteTarget => ({
    kind: "desktop",
    device: d.id,
    noise_pk: toHex(d.key.publicKey),
    url: "wss://cp.test/v1/next/relay/client",
    relay_collection: relayCollection,
    online: d.online,
  });
  const next: NextBridge = {
    route: async (c) => ({ collection: c, grant, targets: devices.filter((d) => d.online).map(target) }) satisfies NextRouteResponse,
    openPipe: async (c, t) => {
      expect(c).toBe(collection);
      const d = devices.find((x) => x.id === t.device)!;
      if (!d.online) throw Object.assign(new Error("offline"), { code: "invalid_operation_response" });
      opened.push(d.id);
      const p = pipe(chunk);
      d.pipes.push(p);
      // The daemon binds the relay collection, grant and its own device.
      const prologue = clientPrologue(uuidToBytes(relayCollection), uuidToBytes(grant), uuidToBytes(d.id));
      const original = d.replica.connector();
      const nativeStandIn = {
        description: original.description,
        async open(hello: CborValue, signal?: AbortSignal) {
          const opened = await original.open(hello, signal);
          if (bases) {
            const send = opened.port.send.bind(opened.port);
            opened.port.send = frame => {
              const request = clientFrame.dec(frame);
              if (request.kind !== "request" || !request.method.startsWith("app_bases_")) return send(frame);
              const bytes = (request.params as Map<number, CborValue>).get(0);
              expect(bytes).toBeInstanceOf(Uint8Array);
              const result = bases(request.method, bytes as Uint8Array);
              queueMicrotask(() => opened.port.onframe?.(clientFrame.enc({kind:"response",id:request.id,result})));
            };
          }
          return opened;
        },
      };
      serveNoise(p.daemon, nativeStandIn, { staticKey: d.key, prologue });
      return p.app;
    },
  };
  return { collection, grant, devices, next, opened };
}

describe("duplexCarrier", () => {

  it("ends the pipe on an oversized message and maps relay closes", () => {
    const p = pipe();
    const c = duplexCarrier(p.app);
    const errs: unknown[] = [];
    c.onclose = (e) => errs.push(e);
    p.app.onmessage!(new Uint8Array([0, 1, 0, 0]));
    expect(errs).toMatchObject([{ code: "unavailable", reason: "invalid_frame" }]);
    const q = pipe();
    const d = duplexCarrier(q.app);
    const e2: unknown[] = [];
    d.onclose = (e) => e2.push(e);
    q.end(4000, "device_key_mismatch");
    expect(e2).toMatchObject([{ code: "unauthenticated", reason: "device_key_mismatch" }]);
    expect(() => d.send(new Uint8Array(1))).toThrow();
  });
});

describe("nextRelayConnector", () => {
  it("carries native Bases discovery, exact source and execution on the same Private Noise session (codec stand-in)", async () => {
    const discovery = JSON.parse(readFileSync(new URL("./fixtures/native-bases-app-discovery-codec.json", import.meta.url), "utf8")) as Record<string, string>;
    const execution = JSON.parse(readFileSync(new URL("./fixtures/native-bases-app-codec.json", import.meta.url), "utf8")) as Record<string, string>;
    const expected = [
      ["app_bases_list_views_v1", discovery.initial_request_hex!, discovery.list_success_hex!],
      ["app_bases_read_view_source_v1", discovery.source_request_hex!, discovery.source_success_hex!],
      ["app_bases_execute_v1", execution.request_hex!, execution.success_hex!],
    ];
    const w = world(1, 5, (method, bytes) => {
      const next = expected.shift()!;
      expect(method).toBe(next[0]);
      expect(bytes).toEqual(fromHex(next[1]!));
      return fromHex(next[2]!);
    });
    const connector = nextRelayConnector({next:w.next,collection:w.collection,staticKey:generateKeyPair()});
    const client = await connect({app,connector,reconnect:false});
    try {
      const catalog = await client.listAppBasesViews({captureTimezone:"UTC",limit:2});
      expect(catalog.kind).toBe("success");
      if (catalog.kind !== "success") throw new Error("native discovery refused");
      expect(catalog.views.map(view=>view.ordinal)).toEqual([0,2]);
      const selected = catalog.views[1]!;
      const source = await client.readAppBasesViewSource({...selected,captureTimezone:"UTC"});
      expect(source.kind).toBe("success");
      const result = await client.executeAppBases({
        record:"11111111-1111-1111-1111-111111111111",
        sourceRevision:`sha256:${"22".repeat(32)}`,
        ordinal:3,hints:new Map([["due","date"],["scheduled","date"]]),captureTimezone:"UTC",
      });
      expect(result.kind).toBe("success");
      expect(expected).toEqual([]);
      expect(w.opened).toEqual([w.devices[0]!.id]);
    } finally { client.close(); }
  });
  it("routes, opens one pipe and runs Noise bound to relay collection, grant and device", async () => {
    const w = world(1, 5);
    const connector = nextRelayConnector({ next: w.next, collection: w.collection, staticKey: generateKeyPair() });
    const c = await connect({ app, connector, reconnect: false });
    const write = await c.create({ path: "a.md", body: "hello" });
    await write.confirmed;
    expect((await c.get({ path: "a.md" })).path).toBe("a.md");
    expect(w.opened).toEqual([w.devices[0]!.id]);
    expect(connector.target).toBe(w.devices[0]!.id);
    c.close();
  });

  it("fails the handshake when the daemon binds another grant", async () => {
    const w = world(1);
    const bad: NextBridge = { ...w.next, route: async (c) => ({ ...(await w.next.route(c)), grant: uuidv7() }) };
    const connector = nextRelayConnector({ next: bad, collection: w.collection, staticKey: generateKeyPair() });
    await expect(connect({ app, connector, reconnect: false })).rejects.toBeDefined();
  });

  it("reports no device, a mismatched route and Connect errors as SDK errors", async () => {
    const w = world(1);
    w.devices[0]!.online = false;
    const key = generateKeyPair();
    await expect(
      connect({ app, connector: nextRelayConnector({ next: w.next, collection: w.collection, staticKey: key }), reconnect: false }),
    ).rejects.toMatchObject({ code: "unavailable", reason: "no_device_online" });
    const other: NextBridge = { ...w.next, route: async () => ({ collection: uuidv7(), grant: w.grant, targets: [] }) };
    await expect(
      connect({ app, connector: nextRelayConnector({ next: other, collection: w.collection, staticKey: key }), reconnect: false }),
    ).rejects.toMatchObject({ code: "unauthenticated", reason: "route_mismatch" });
    const denied: NextBridge = {
      ...w.next,
      route: async () => {
        throw Object.assign(new Error("x"), { code: "not_authorized" });
      },
    };
    await expect(
      connect({ app, connector: nextRelayConnector({ next: denied, collection: w.collection, staticKey: key }), reconnect: false }),
    ).rejects.toMatchObject({ code: "unauthenticated" });
  });

  it("orders online targets first (sticky within its tier), then unknown hints, then offline, skipping invalid ones", () => {
    const t = (device: string, online?: boolean, pk = "ab".repeat(32)): NextRouteTarget => ({
      kind: "desktop",
      device,
      noise_pk: pk,
      url: "wss://x/v1/next/relay/client",
      relay_collection: "0192f3a4-6000-7abc-8def-0123456789ac",
      ...(online === undefined ? {} : { online }),
    });
    const [a, b, c] = [uuidv7(), uuidv7(), uuidv7()];
    const route = { collection: "c", grant: "g", targets: [t(a), t(b, true), t(c, false, "zz")] };
    expect(orderTargets(route, null).map((x) => x.device)).toEqual([b, a]);
    expect(orderTargets(route, a).map((x) => x.device)).toEqual([b, a]);
    expect(orderTargets(route, c).map((x) => x.device)).toEqual([b, a]);
    // Both online: sticky stays first; route order is preserved otherwise.
    const bothOnline = { collection: "c", grant: "g", targets: [t(b, true), t(a, true)] };
    expect(orderTargets(bothOnline, null).map((x) => x.device)).toEqual([b, a]);
    expect(orderTargets(bothOnline, a).map((x) => x.device)).toEqual([a, b]);
    // Sticky offline while another device is online: online device wins.
    const stickyOffline = { collection: "c", grant: "g", targets: [t(b, true), t(a, false)] };
    expect(orderTargets(stickyOffline, a).map((x) => x.device)).toEqual([b, a]);
    // Without online hints, sticky stays first.
    const noHints = { collection: "c", grant: "g", targets: [t(b), t(a)] };
    expect(orderTargets(noHints, a).map((x) => x.device)).toEqual([a, b]);
  });

  it("fails over to a second serving device when the sticky device stops while still listed offline in the route", async () => {
    const w = world(2);
    const [a, b] = w.devices as [Device, Device];
    const target = (d: Device): NextRouteTarget => ({
      kind: "desktop",
      device: d.id,
      noise_pk: toHex(d.key.publicKey),
      url: "wss://cp.test/v1/next/relay/client",
      relay_collection: uuidv7(),
      online: d.online,
    });
    const relayCollection = uuidv7();
    const fullRouteTarget = (d: Device): NextRouteTarget => ({ ...target(d), relay_collection: relayCollection });
    const attempted: string[] = [];
    const next: NextBridge = {
      route: async (c) => {
        const online = w.devices.filter((d) => d.online);
        const offline = w.devices.filter((d) => !d.online);
        return {
          collection: c,
          grant: w.grant,
          targets: [...online, ...offline].map(fullRouteTarget),
          availability: online.length ? { state: "available" } : { state: "unavailable", reason: "device_offline" },
        };
      },
      openPipe: async (c, t) => {
        attempted.push(t.device);
        expect(c).toBe(w.collection);
        const d = w.devices.find((x) => x.id === t.device)!;
        if (!d.online) throw pipeCloseError(4404, "connector_offline");
        w.opened.push(d.id);
        const p = pipe();
        d.pipes.push(p);
        const prologue = clientPrologue(uuidToBytes(relayCollection), uuidToBytes(w.grant), uuidToBytes(d.id));
        serveNoise(p.daemon, d.replica.connector(), { staticKey: d.key, prologue });
        return p.app;
      },
    };
    const connector = nextRelayConnector({ next, collection: w.collection, staticKey: generateKeyPair() });
    const c = await connect({ app, connector, reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
    try {
      expect(connector.target).toBe(a.id);
      // A stops; route still lists both B (online) and A (offline).
      a.online = false;
      a.pipes.at(-1)!.end(4404, "connector_offline");
      await waitFor(() => connector.target === b.id && c.link === "open");
      expect(attempted).toEqual([a.id, b.id]);
      expect(w.opened).toEqual([a.id, b.id]);
    } finally {
      c.close();
    }
  });

  it("fails over to another online device when the sticky device stays online but stops serving", async () => {
    const w = world(2);
    const [a, b] = w.devices as [Device, Device];
    let aServing = true;
    const attempted: string[] = [];
    const next: NextBridge = {
      route: async (c) => {
        const base = await w.next.route(c);
        // Server ranks serving B ahead of non-serving A, both with online: true.
        const ordered = aServing ? base.targets : [...base.targets].reverse();
        return { ...base, targets: ordered, availability: { state: "available" } };
      },
      openPipe: async (c, t, o) => {
        attempted.push(t.device);
        if (t.device === a.id && !aServing) throw pipeCloseError(4000, "not_served");
        return w.next.openPipe(c, t, o);
      },
    };
    const connector = nextRelayConnector({ next, collection: w.collection, staticKey: generateKeyPair() });
    const c = await connect({ app, connector, reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
    try {
      expect(connector.target).toBe(a.id);
      aServing = false;
      a.pipes.at(-1)!.end(4000, "not_served");
      await waitFor(() => connector.target === b.id && c.link === "open");
      expect(attempted).toEqual([a.id, a.id, b.id]);
    } finally {
      c.close();
    }
  });

  it("stays sticky on the reached online device across a transient drop even when another online device leads the route", async () => {
    const w = world(2);
    const [a, b] = w.devices as [Device, Device];
    let reverseOrder = false;
    const next: NextBridge = {
      ...w.next,
      route: async (c) => {
        const base = await w.next.route(c);
        return { ...base, targets: reverseOrder ? [...base.targets].reverse() : base.targets };
      },
    };
    const connector = nextRelayConnector({ next, collection: w.collection, staticKey: generateKeyPair() });
    const c = await connect({ app, connector, reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
    try {
      expect(connector.target).toBe(a.id);
      reverseOrder = true;
      a.pipes.at(-1)!.end(4000, "idle");
      await waitFor(() => w.opened.length === 2 && c.link === "open");
      expect(connector.target).toBe(a.id);
      expect(w.opened).toEqual([a.id, a.id]);
    } finally {
      c.close();
    }
  });
});

describe("read fence across a failover (sticky target + confirmed_through)", () => {
  async function failover() {
    const w = world(2);
    const [a, b] = w.devices as [Device, Device];
    b.online = false;
    const connector = nextRelayConnector({ next: w.next, collection: w.collection, staticKey: generateKeyPair() });
    const c = await connect({ app, connector, reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
    for (const i of [1, 2, 3]) await (await c.create({ path: `n${i}.md`, body: "x" })).confirmed;
    // A goes away; B (behind) comes online.
    a.online = false;
    b.online = true;
    a.pipes.at(-1)!.end(4000, "pipe_closed");
    await waitFor(() => w.opened.includes(b.id) && c.link === "open");
    return { w, a, b, c, connector };
  }

  it("stays on the reached device and holds reads until the new replica catches up", async () => {
    const { b, c, connector } = await failover();
    expect(connector.target).toBe(b.id);
    expect(c.readFenced).toBe(true);
    let read = false;
    const reading = c.query({}).then(() => (read = true));
    // Writes are not fenced.
    await (await c.create({ path: "during.md", body: "y" })).confirmed;
    await new Promise((r) => setTimeout(r, 10));
    expect(read).toBe(false);
    // B catches up (another writer brings it to A's position).
    const other = await connect({ app, connector: b.replica.connector(), reconnect: false });
    for (const i of [1, 2, 3]) await (await other.create({ path: `b${i}.md`, body: "z" })).confirmed;
    await reading;
    expect(c.readFenced).toBe(false);
    other.close();
    c.close();
  });

  it("does not fence a reconnect to a replica that is not behind", async () => {
    const w = world(1);
    const connector = nextRelayConnector({ next: w.next, collection: w.collection, staticKey: generateKeyPair() });
    const c: MdbaseClient = await connect({ app, connector, reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
    await (await c.create({ path: "a.md", body: "x" })).confirmed;
    w.devices[0]!.pipes.at(-1)!.end(4000, "idle");
    await waitFor(() => w.opened.length === 2 && c.link === "open");
    expect(c.readFenced).toBe(false);
    expect((await c.get({ path: "a.md" })).path).toBe("a.md");
    c.close();
  });
});


describe("bridge scope and session regressions", () => {
  it("duplexCarrier buffers early messages for a late consumer, and purges them on close", () => {
    const p = pipe();
    const c = duplexCarrier(p.app);
    p.app.onmessage!(new Uint8Array([0, 0, 0, 1, 5]));
    const got: number[][] = [];
    c.onmessage = (m) => got.push([...m]);
    expect(got).toEqual([[5]]);
    const q = pipe();
    const d = duplexCarrier(q.app);
    q.app.onmessage!(new Uint8Array([0, 0, 0, 1, 5, 0, 0, 0, 1, 6]));
    q.end(4404, "connector_offline");
    const late: number[][] = [];
    d.onmessage = (m) => late.push([...m]);
    const errs: unknown[] = [];
    d.onclose = (e) => errs.push(e);
    expect(late).toEqual([]);
    expect(errs).toMatchObject([{ code: "unavailable", reason: "no_device_online" }]);
  });

  it("a pipe closed during key agreement fails the connect without unhandled rejections", async () => {
    const w = world(1);
    const closing: NextBridge = {
      ...w.next,
      openPipe: async (c, t, o) => {
        const p = await w.next.openPipe(c, t, o);
        // Terminal before the Noise consumer attaches.
        p.onclose?.({ code: 4000, reason: "handshake_timeout" });
        const d = w.devices[0]!.pipes.at(-1)!;
        d.end(4000, "handshake_timeout");
        return p;
      },
    };
    await expect(
      connect({ app, connector: nextRelayConnector({ next: closing, collection: w.collection, staticKey: generateKeyPair() }), reconnect: false }),
    ).rejects.toBeDefined();
  });

  it("waits through a paused pipe and a not-yet-serving Noise hello, then opens the same collection", async () => {
    const w = world();
    const openPipe = vi.fn(w.next.openPipe)
      .mockRejectedValueOnce(pipeCloseError(4000, "not_served"))
      .mockImplementationOnce(async (_collection, target) => {
        const resumed = pipe();
        const responder = new IkResponder({ staticKey: w.devices[0]!.key,
          prologue: clientPrologue(uuidToBytes(target.relay_collection!), uuidToBytes(w.grant), uuidToBytes(target.device)) });
        resumed.daemon.onmessage = message => {
          responder.readMessage1(message);
          const refusal = clientFrame.enc({ kind: "response", id: 0,
            problem: mdbaseError("unavailable", "the collection is not being served", "not_serving").toProblem() });
          resumed.daemon.send(responder.writeMessage2(encode(refusal)).message);
          queueMicrotask(() => resumed.end(4000, "closed"));
        };
        return resumed.app;
      });
    const connector = nextRelayConnector({ next: { ...w.next, openPipe }, collection: w.collection, staticKey: generateKeyPair() });
    const waits: string[] = [];
    const client = await connect({ app, connector, waitForDevice: true, reconnect: { minDelayMs: 1 }, onWaiting: why => waits.push(why.reason!) });
    try {
      expect(waits).toEqual(["not_served", "not_served"]);
      expect(openPipe).toHaveBeenCalledTimes(3);
      expect(client.collection).toBe(w.collection);
      expect(client.link).toBe("open");
    } finally { client.close(); }
  });

  it.each(["authorization_unavailable", "grant_lease_expired"])("keeps Private opening through %s, then opens the original Noise grant", async reason => {
    const w = world(1);
    let live = false;
    const refused: ReturnType<typeof pipe>[] = [];
    const next: NextBridge = { ...w.next, openPipe: async (c, t, o) => {
      if (live) return w.next.openPipe(c, t, o);
      const p = pipe();
      refused.push(p);
      // Native refuses before consuming M1 or serving any application request.
      p.app.send = () => p.end(4000, reason);
      return p.app;
    } };
    const connector = nextRelayConnector({ next, collection: w.collection, staticKey: generateKeyPair() });
    const assess = vi.fn(async () => "ready");
    const grants = {
      availability: vi.fn(async () => ({ state: "available" })),
      connector: vi.fn(() => connector),
      setup: vi.fn(() => ({ assess })), people: vi.fn(() => ({})),
    } as unknown as ApplicationPrivateGrants;
    const states: unknown[] = [];
    const controller = new ApplicationPrivateCollections({
      fileAccess: null,
      declaration: { id: "pending-test" } as MdbaseApplicationDeclaration,
      grants: async () => grants, onChange: () => states.push(controller.state()),
    });
    let failure: unknown;
    const opening = controller.openCollection(w.collection, { account: crypto.randomUUID(), installation: crypto.randomUUID() }).catch(e => { failure = e; });
    try {
      await vi.waitFor(() => expect(refused.length).toBe(1));
      expect(controller.state()).toMatchObject({ status: "opening", problem: null });
      expect(failure).toBeUndefined();
      expect(controller.connection(w.collection)).toBeNull();
      expect(assess).not.toHaveBeenCalled();
      expect(w.opened).toEqual([]);
      live = true; // An original policy update, NOT reapproval or new credentials.
      await opening;
      expect(failure).toBeUndefined();
      expect(controller.state()).toMatchObject({ status: "ready", problem: null });
      expect(grants.connector).toHaveBeenCalledTimes(1);
      expect(assess).toHaveBeenCalledTimes(1);
      expect(states).not.toEqual(expect.arrayContaining([expect.objectContaining({ status: "blocked" })]));
    } finally { controller.dispose(); await opening; }
  });

  it.each([
    { code: 4403, reason: "grant_inactive", expected: "forbidden" },
    { code: 4000, reason: "grant_inactive", expected: "unavailable" },
    { code: 4000, reason: "grant_revoked", expected: "unavailable" },
    { code: 4000, reason: "pipe_closed", expected: "unavailable" },
    { code: 4000, reason: "device_key_mismatch", expected: "unauthenticated" },
  ])("never treats $code/$reason as a pending grant", async ({ code, reason, expected }) => {
    const w = world();
    const openPipe = vi.fn(async () => { throw pipeCloseError(code, reason); });
    const waiting = vi.fn();
    await expect(connect({ app, connector: nextRelayConnector({ next: { ...w.next, openPipe }, collection: w.collection, staticKey: generateKeyPair() }), onWaiting: waiting }))
      .rejects.toMatchObject({ code: expected });
    expect(openPipe).toHaveBeenCalledTimes(1);
    expect(waiting).not.toHaveBeenCalled();
  });

  it("does not retry a similarly named error from an unfenced connector", async () => {
    const open = vi.fn(async () => { throw pipeCloseError(4000, "authorization_unavailable"); });
    await expect(connect({ app, connector: { description: "not-next-relay", open } })).rejects.toMatchObject({ reason: "authorization_unavailable" });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it.each([false, true, "ignores-cancellation"])("bounds pending to 30 seconds, including stalled subsequent routing=%s", async stall => {
    vi.useFakeTimers();
    try {
      const w = world();
      let routes = 0;
      let release: (() => void) | undefined;
      const next: NextBridge = {
        route: async (c, o) => {
          if (++routes > 1 && stall) return new Promise((resolve, reject) => {
            release = () => { void w.next.route(c, o).then(resolve, reject); };
            if (stall === true) o!.signal!.addEventListener("abort", () => reject(mdbaseError("cancelled", "route aborted")), { once: true });
          });
          return w.next.route(c, o);
        },
        openPipe: async () => { throw pipeCloseError(4000, "authorization_unavailable"); },
      };
      const result = connect({ app, connector: nextRelayConnector({ next, collection: w.collection, staticKey: generateKeyPair() }) }).then(() => "unexpected ready", e => e);
      await vi.advanceTimersByTimeAsync(29_999);
      let settled = false;
      void result.then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toMatchObject({ code: "unavailable", reason: "grant_activation_timeout", message: expect.stringContaining("30 seconds") });
      expect(vi.getTimerCount()).toBe(0);
      const count = routes;
      release?.();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(routes).toBe(count);
      expect(w.opened).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("never publishes a late initial hello from a bridge that ignored cancellation", async () => {
    const w = world();
    const original = w.devices[0]!.replica.connector();
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const entered = vi.fn(), closed = vi.fn(), sent = vi.fn();
    const controller = new AbortController();
    const result = connect({ app, signal: controller.signal, connector: {
      description: "ignores-cancellation",
      open: async hello => {
        entered(); await hold;
        const opened = await original.open(hello);
        const close = opened.port.close.bind(opened.port), send = opened.port.send.bind(opened.port);
        opened.port.close = () => { closed(); close(); };
        opened.port.send = frame => { sent(); send(frame); };
        return opened;
      },
    } }).then(() => "unexpected ready", e => e);
    try {
      await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(1));
      controller.abort();
      expect(await result).toMatchObject({ code: "cancelled" });
      release();
      await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
      expect(sent).not.toHaveBeenCalled();
    } finally { release(); }
  });

  it("cancellation during the pending delay stops retries and clears the deadline", async () => {
    vi.useFakeTimers();
    try {
      const w = world(), controller = new AbortController();
      const openPipe = vi.fn(async () => { throw pipeCloseError(4000, "grant_lease_expired"); });
      const waiting = vi.fn(() => controller.abort());
      const result = connect({ app, signal: controller.signal, onWaiting: waiting, connector: nextRelayConnector({ next: { ...w.next, openPipe }, collection: w.collection, staticKey: generateKeyPair() }) }).then(() => "unexpected ready", e => e);
      await vi.advanceTimersByTimeAsync(0);
      expect(await result).toMatchObject({ code: "cancelled" });
      expect(openPipe).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("maps a refused admission's close code from the Connect error", async () => {
    const w = world(1);
    const refusing: NextBridge = {
      ...w.next,
      openPipe: async () => {
        throw Object.assign(new Error("x"), { code: "invalid_operation_response", cause: { code: 4429, reason: "connector_busy" } });
      },
    };
    await expect(
      connect({ app, connector: nextRelayConnector({ next: refusing, collection: w.collection, staticKey: generateKeyPair() }), reconnect: false }),
    ).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("propagates the connect signal to route and openPipe and stops after abort", async () => {
    const w = world(1);
    const controller = new AbortController();
    const seen: (AbortSignal | undefined)[] = [];
    let opened = 0;
    const next: NextBridge = {
      route: async (c, o) => {
        seen.push(o?.signal);
        const r = await w.next.route(c);
        controller.abort();
        return r;
      },
      openPipe: async (c, t, o) => {
        opened++;
        return w.next.openPipe(c, t, o);
      },
    };
    const connector = nextRelayConnector({ next, collection: w.collection, staticKey: generateKeyPair() });
    await expect(connect({ app, connector, reconnect: false, signal: controller.signal })).rejects.toMatchObject({ code: "cancelled" });
    expect(seen[0]?.aborted).toBe(true);
    expect(opened).toBe(0);
  });

  it("a fenced read can be aborted, and close wakes every fenced read", async () => {
    const { c } = await failoverClient();
    expect(c.readFenced).toBe(true);
    const ac = new AbortController();
    const aborted = c.get({ path: "n1.md" }, { signal: ac.signal });
    ac.abort();
    await expect(aborted).rejects.toMatchObject({ code: "cancelled" });
    const pending = c.query({});
    c.close();
    await expect(pending).rejects.toMatchObject({ code: "unavailable" });
  });

  it("a second failover to a caught-up replica serves held reads, lives and change feeds once", async () => {
    const { w, a, b, c } = await failoverClient();
    const live = c.live({});
    const batches: number[] = [];
    const stop = c.watchChanges((x) => batches.push(x.changes.length));
    const read = c.get({ path: "n1.md" });
    expect(c.readFenced).toBe(true);
    // B dies while behind; A returns (it has everything).
    b.online = false;
    a.online = true;
    b.pipes.at(-1)!.end(4000, "pipe_closed");
    await waitFor(() => w.opened.filter((d) => d === a.id).length === 2 && c.link === "open");
    expect((await read).path).toBe("n1.md");
    await live.ready;
    expect(live.records.length).toBe(3);
    expect(c.readFenced).toBe(false);
    stop();
    c.close();
  });

});

describe("next-relay-only consistency policy", () => {
  it.each(["receipt", "await", "submit"] as const)("confirmed %s RPC advances the next-relay failover floor", async (source) => {
    const w = world(2), [a, b] = w.devices as [Device, Device]; b.online = false;
    const c = await connect({ app, connector: nextRelayConnector({ next: w.next, collection: w.collection, staticKey: generateKeyPair() }), reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
    const writer = await connect({ app, connector: a.replica.connector(), reconnect: false });
    try {
      const done = await (await writer.create({ path: "confirmed.md", body: "seen" })).confirmed;
      const observed = source === "receipt" ? await c.receipt(done.mutation)
        : source === "await" ? await c.awaitReceipt(done.mutation)
        : (await c.create({ path: "confirmed.md", body: "seen" }, { mutationId: done.mutation })).receipt;
      expect(observed.state).toBe("confirmed"); expect(observed.seq).toBe(1);
      // The confirmed receipt and automatic status both establish this floor.
      a.online = false; b.online = true; a.pipes.at(-1)!.end(4000, "pipe_closed");
      await waitFor(() => c.link === "open" && w.opened.includes(b.id));
      expect(c.readFenced).toBe(true);
    } finally { c.close(); writer.close(); }
  });
  it.each(["receipt", "await"] as const)("late %s reply cannot contribute a retired session's floor", async (method) => {
    const w = world(2), [a, b] = w.devices as [Device, Device]; b.online = false;
    const c = await connect({ app, connector: nextRelayConnector({ next: w.next, collection: w.collection, staticKey: generateKeyPair() }), reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
    // Keep the receipt source separate: automatic status pushes from the active
    // replica must not establish the floor before the delayed receipt arrives.
    const writer = await connect({ app, connector: new MemoryReplica({ collection: w.collection, confirmDelayMs: 0 }).connector(), reconnect: false });
    let release!: () => void, held = false;
    const gate = new Promise<void>(r => { release = r; });
    const session = c.currentSession(), request = session.request.bind(session);
    const mock = vi.spyOn(session, "request").mockImplementation(async (name, p, options) => {
      const result = await (name === method ? writer.currentSession().request(name, p, options) : request(name, p, options));
      if(name === method) { held = true; await gate; }
      return result;
    });
    try {
      const done = await (await writer.create({ path: "late.md", body: "seen" })).confirmed;
      const late = method === "receipt" ? c.receipt(done.mutation) : c.awaitReceipt(done.mutation);
      await waitFor(() => held);
      a.online = false; b.online = true; a.pipes.at(-1)!.end(4000, "pipe_closed");
      await waitFor(() => c.link === "open" && w.opened.includes(b.id));
      expect(c.readFenced).toBe(false);
      release(); expect((await late).state).toBe("confirmed");
      // Reconnect again to another session still at zero: a retired reply must
      // not have raised hidden bookkeeping for this subsequent replacement.
      const previous = w.opened.length; b.pipes.at(-1)!.end(4000, "pipe_closed");
      await waitFor(() => c.link === "open" && w.opened.length > previous);
      expect(c.readFenced).toBe(false);
    } finally { release(); mock.mockRestore(); c.close(); writer.close(); }
  });
  it("does not enable the fence from descriptions or on other connector identities", async () => {
    const w = world(2);
    const [a, b] = w.devices as [Device, Device];
    b.online = false;
    const relay = nextRelayConnector({ next: w.next, collection: w.collection, staticKey: generateKeyPair() });
    // A custom connector retains pre-existing SDK behavior, even with this label.
    const other = { description: relay.description, open: relay.open };
    const c = await connect({ app, connector: other, reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
    try {
      await (await c.create({ path: "old.md", body: "x" })).confirmed;
      a.online = false; b.online = true; a.pipes.at(-1)!.end(4000, "pipe_closed");
      await waitFor(() => w.opened.includes(b.id) && c.link === "open");
      expect(c.readFenced).toBe(false);
      expect((await c.query({})).records).toHaveLength(0);
    } finally { c.close(); }
  });


  it("holds typed catalog, history and file-stream reads while status/receipt/proof probes stay usable", async () => {
    const { c } = await failoverClient();
    try {
      const ac = new AbortController();
      const typed = c.describeTyping(["task"], ["due"], { signal: ac.signal });
      const stream = c.files.downloadStream({ path: "missing.bin" } as never, { signal: ac.signal });
      const versions = c.history.list(uuidv7(), { signal: ac.signal });
      const version = c.history.version(uuidv7(), 1, { signal: ac.signal });
      await c.getStatus();
      const observed = await c.receipt(uuidv7()).catch(e => e);
      expect(observed).toBeDefined();
      const proof = await c.appliedPrefix(0).catch(e => e);
      expect(proof).toBeDefined();
      ac.abort();
      await expect(typed).rejects.toMatchObject({ code: "cancelled" });
      await expect(stream.file).rejects.toMatchObject({ code: "cancelled" });
      await expect(versions).rejects.toMatchObject({ code: "cancelled" });
      await expect(version).rejects.toMatchObject({ code: "cancelled" });
    } finally { c.close(); }
  });

  it("rejects non-retrying stale reads and retries idempotent reads on the current session", async () => {
    const w = world(2);
    const [a, b] = w.devices as [Device, Device]; b.online = false;
    const connector = nextRelayConnector({ next: w.next, collection: w.collection, staticKey: generateKeyPair() });
    const c = await connect({ app, connector, reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
    await (await c.create({ path: "n.md", body: "x" })).confirmed;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const s = c.currentSession(), request = s.request.bind(s);
    let held = 0;
    const mock = vi.spyOn(s, "request").mockImplementation(async (method, p, opts) => {
      const result = await request(method, p, opts);
      if (method === "query") { held++; await gate; }
      return result;
    });
    try {
      const retry = c.query({});
      const once = c.call("query", new Map(), { retry: false });
      // Observe expected rejection before releasing both old-session replies.
      const refused = expect(once).rejects.toMatchObject({ code: "unavailable", reason: "reconnecting" });
      await waitFor(() => held === 2);
      a.online = false; b.online = true; a.pipes.at(-1)!.end(4000, "pipe_closed");
      await waitFor(() => c.readFenced && c.link === "open");
      release(); await refused;
      b.online = false; a.online = true; b.pipes.at(-1)!.end(4000, "pipe_closed");
      await waitFor(() => !c.readFenced && c.link === "open");
      expect((await retry).records).toHaveLength(1);
    } finally { release(); mock.mockRestore(); c.close(); }
  });

  it("a late get-status reply cannot lift the new session's fence", async () => {
    const w = world(2);
    const [a, b] = w.devices as [Device, Device]; b.online = false;
    const c = await connect({ app, connector: nextRelayConnector({ next: w.next, collection: w.collection, staticKey: generateKeyPair() }), reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
    await (await c.create({ path: "n.md", body: "x" })).confirmed;
    let release!: () => void, held = false;
    const gate = new Promise<void>(r => { release = r; });
    const s = c.currentSession(), request = s.request.bind(s);
    const mock = vi.spyOn(s, "request").mockImplementation(async (method, p, opts) => {
      const result = await request(method, p, opts);
      if (method === "get_status") { held = true; await gate; }
      return result;
    });
    try {
      const status = c.getStatus(); await waitFor(() => held);
      a.online = false; b.online = true; a.pipes.at(-1)!.end(4000, "pipe_closed");
      await waitFor(() => c.readFenced && c.link === "open");
      release();
      expect((await status).confirmedThrough).toBe(0);
      expect(c.readFenced).toBe(true);
    } finally { release(); mock.mockRestore(); c.close(); }
  });
});

async function failoverClient() {
  const w = world(2);
  const [a, b] = w.devices as [Device, Device];
  b.online = false;
  const connector = nextRelayConnector({ next: w.next, collection: w.collection, staticKey: generateKeyPair() });
  const c = await connect({ app, connector, reconnect: { minDelayMs: 1, maxDelayMs: 5 } });
  for (const i of [1, 2, 3]) await (await c.create({ path: `n${i}.md`, body: "x" })).confirmed;
  a.online = false;
  b.online = true;
  a.pipes.at(-1)!.end(4000, "pipe_closed");
  await waitFor(() => w.opened.includes(b.id) && c.link === "open");
  return { w, a, b, c };
}

async function waitFor(f: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
}
