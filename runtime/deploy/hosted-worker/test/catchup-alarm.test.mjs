// connect#1993: a hosted actor behind a large log backlog catches up inside one
// alarm, within a wall-time budget, so a newly enrolled device's key grant does not
// wait for one alarm per 64-item apply slice. The real Worker alarm, activation,
// sync and pumpLog run; the platform, WASM and log are fakes, and the fake engine
// models the replica's per-wake apply budget (`HOSTED_APPLY_ITEMS`, reset only by
// `tick`) and its "wake again at once" while catch-up continues.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { encode } from "../../../packages/sdk/src/cbor.ts";

const collection = "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e";
const token = "s".repeat(40);
const S = 1000;
/** The Worker's per-alarm catch-up budget (`CATCHUP_ALARM_MS`). */
const ALARM_BUDGET_MS = 10 * S;
/** Simulated round trip of one log read. */
const READ_MS = 200;
const BUDGET = 64;

const compiled = await build({ entryPoints: [new URL("../src/worker.ts", import.meta.url).pathname], bundle: true, write: false, format: "esm", platform: "node", plugins: [{
  name: "platform-test", setup(b) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "platform", namespace: "fake" }));
    b.onLoad({ filter: /.*/, namespace: "fake" }, () => ({ contents: "export class DurableObject {}" }));
    b.onResolve({ filter: /hosted\.wasm$/ }, () => ({ path: "hosted.wasm", namespace: "synthetic-wasm" }));
    b.onLoad({ filter: /hosted\.wasm$/ }, () => ({ contents: "export default new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0]));" }));
  },
}] });
const { HostedCollection } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text + "\n//# sourceURL=catchup-alarm-worker.mjs").toString("base64")}`);

const frame = (method) => encode(new Map([[2, method], [3, new Map()]]));

/** A virtual clock: only log round trips move it. */
function clock(ctx, start = 1_000_000_000_000) {
  let now = start;
  ctx.mock.method(Date, "now", () => now);
  return { now: () => now, advance: (ms) => { now += ms; } };
}

function actor(time, { fail = false } = {}) {
  let alarm = null;
  const data = new Map([["service-idle-streak", 0]]);
  const storage = {
    get: async (k) => Array.isArray(k) ? new Map(k.filter((key) => data.has(key)).map((key) => [key, data.get(key)])) : data.get(k),
    put: async (k, v) => { data.set(k, v); }, delete: async (k) => data.delete(k),
    getAlarm: async () => alarm, setAlarm: async (at) => { alarm = at; }, deleteAlarm: async () => { alarm = null; },
  };
  const o = Object.create(HostedCollection.prototype);
  Object.assign(o, { escrow: false, collection, wakeId: "wake-1", ctx: { id: { equals: (e) => e === collection }, storage, getWebSockets: () => [] },
    env: { HOSTED_SERVICE_TOKEN: token, COLLECTIONS: { idFromName: (n) => n } }, logGen: 0, readers: new Map(), lastRefresh: time.now(),
    attachmentWaiters: new Map(), custody: { invalidateLogToken() {} }, staleAppends: { reserve: () => true, settle() {} } });
  o.token = async () => "t";
  o.log = () => ({ async fetch(url) {
    if (String(url).endsWith("/v1/nonce")) return new Response("ab".repeat(32));
    time.advance(READ_MS);
    return new Response(new Uint8Array([1]), { status: fail ? 503 : 200 });
  } });
  return { o, alarm: () => alarm, fired: () => { alarm = null; } };
}

/** The replica's hosted catch-up as the Worker sees it. `head` log items, the last
 * of them a new device's enrolment: once applied (caught up), the next pump
 * appends its key grant. */
function backlog(head, { spent = false } = {}) {
  let applied = 0, sinceTick = spent ? BUDGET : 0, queued = [], nextId = 1, granted = false;
  const sent = new Map();
  const state = { head, reads: 0, ticks: 0, grants: 0 };
  const queue = (method) => { const id = nextId++; sent.set(id, method); queued.push({ id, frame: frame(method) }); };
  // As `pump`: read while behind with budget left; grant only once caught up.
  const plan = () => {
    if (queued.length || sent.size) return;
    if (applied < state.head && sinceTick < BUDGET) queue("read");
    else if (applied >= state.head && !granted) { granted = true; queue("append"); }
  };
  const e = {
    state, logBound: true, cacheRecovery: () => null, installStatus: () => null, snapshotDeclined: () => false, attachmentObject: () => null,
    signRpc: () => new Uint8Array(64), poll: () => [], logBind: () => true, serving: () => applied >= state.head,
    appliedHead: () => String(applied),
    tick() { state.ticks++; sinceTick = 0; plan(); },
    refresh() { plan(); },
    // `hosted_catchup_continues`: a full budget applied and the head still ahead.
    nextWakeup: () => sinceTick === BUDGET && applied < state.head ? Date.now() : null,
    logCalls() { const q = queued; queued = []; return q; },
    logReply(id, bytes) {
      const method = sent.get(id); sent.delete(id);
      if (method === "read") {
        state.reads++;
        const n = Math.min(BUDGET - sinceTick, state.head - applied);
        applied += n; sinceTick += n;
      } else if (method === "append") state.grants++;
      plan();
    },
    logFailed(id) { sent.delete(id); if (applied < state.head) sinceTick = BUDGET; },
  };
  return e;
}

test("one alarm catches up a backlog that fits its budget and grants the waiting device", async (ctx) => {
  const time = clock(ctx);
  const t = actor(time);
  // 2,000 items behind (about ten seconds of a burst), the enrolment last.
  const e = backlog(2_001);
  t.o.engine = e;
  const started = time.now();
  await t.o.alarm();
  assert.equal(e.appliedHead(), "2001", "caught up in this alarm");
  assert.equal(e.state.grants, 1, "and the new device has its key grant");
  assert.equal(e.state.reads, Math.ceil(2_001 / BUDGET), "one read per 64-item wake");
  assert.ok(time.now() - started < ALARM_BUDGET_MS, "inside the alarm's budget");
});

test("the wall-time budget bounds one alarm, and the next alarm continues at once", async (ctx) => {
  const time = clock(ctx);
  const t = actor(time);
  const e = backlog(100_000);
  t.o.engine = e;
  const started = time.now();
  await t.o.alarm();
  const elapsed = time.now() - started;
  assert.ok(elapsed >= ALARM_BUDGET_MS && elapsed < ALARM_BUDGET_MS + 2 * READ_MS, `stopped at the budget (${elapsed} ms)`);
  const applied = Number(e.appliedHead());
  assert.equal(applied, e.state.reads * BUDGET);
  assert.ok(applied > 40 * BUDGET && applied < 100_000);
  assert.equal(e.state.grants, 0);
  assert.ok(t.alarm() <= time.now() + 100, "the next slice is due at once (the host's 100 ms floor)");

  t.fired();
  await t.o.alarm();
  assert.ok(Number(e.appliedHead()) >= 2 * applied - BUDGET, "the next alarm takes a full budget again");
});

test("a wake that applies nothing ends the alarm instead of repeating", async (ctx) => {
  const time = clock(ctx);
  const t = actor(time, { fail: true });
  const e = backlog(5_000);
  t.o.engine = e;
  await t.o.alarm();
  assert.equal(e.appliedHead(), "0");
  assert.equal(e.state.ticks, 1, "one wake");
});

test("an activation gets a fresh apply budget, so the wake that follows an enrolment applies", async (ctx) => {
  const time = clock(ctx);
  const t = actor(time);
  // The last alarm spent this wake's budget; a small backlog ends in the enrolment.
  const e = backlog(40, { spent: true });
  t.o.engine = e; t.o.pitrClosed = false;
  t.o.ready = async () => e;
  const response = await t.o.fetch(new Request(`https://w.test/v1/hosted/activate?collection=${collection}`, {
    method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ collection }) }));
  assert.equal(response.status, 200);
  assert.equal(e.appliedHead(), "40");
  assert.equal(e.state.grants, 1, "granted in the activation, not at the next alarm");
});
