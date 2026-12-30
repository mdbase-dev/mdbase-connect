// connect#2583: after a 10k burst a hosted copy pumped about 200 object uploads in
// one sync turn for over 90 s, and a new device's activation (its key grant) queued
// behind that turn. A pump now gives the turn back at a round boundary once its
// wall-time budget is spent and continues at once. The real Worker alarm,
// activation, sync and pumpLog run; the platform, WASM and log are fakes.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { encode } from "../../../packages/sdk/src/cbor.ts";

const collection = "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e";
const token = "s".repeat(40);
/** The Worker's per-turn pump budget (`PUMP_TURN_MS`). */
const TURN_MS = 3_000;
/** One object upload's round trip, and the calls the engine hands out per round (LAB, 2026-12-04). */
const PUT_MS = 460;
const ROUND = 8;
const GRANT = 10_000;

const compiled = await build({ entryPoints: [new URL("../src/worker.ts", import.meta.url).pathname], bundle: true, write: false, format: "esm", platform: "node", plugins: [{
  name: "platform-test", setup(b) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "platform", namespace: "fake" }));
    b.onLoad({ filter: /.*/, namespace: "fake" }, () => ({ contents: "export class DurableObject {}" }));
    b.onResolve({ filter: /hosted\.wasm$/ }, () => ({ path: "hosted.wasm", namespace: "synthetic-wasm" }));
    b.onLoad({ filter: /hosted\.wasm$/ }, () => ({ contents: "export default new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0]));" }));
  },
}] });
const { HostedCollection } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text + "\n//# sourceURL=pump-yield-worker.mjs").toString("base64")}`);

const frame = (method) => encode(new Map([[2, method], [3, new Map()]]));

function actor(ctx, onCall = () => {}) {
  let now = 1_000_000_000_000;
  ctx.mock.method(Date, "now", () => now);
  let alarm = null;
  const data = new Map([["service-idle-streak", 0]]);
  const storage = {
    get: async (k) => Array.isArray(k) ? new Map(k.filter((key) => data.has(key)).map((key) => [key, data.get(key)])) : data.get(k),
    put: async (k, v) => { data.set(k, v); }, delete: async (k) => data.delete(k),
    getAlarm: async () => alarm, setAlarm: async (at) => { alarm = at; }, deleteAlarm: async () => { alarm = null; },
  };
  const o = Object.create(HostedCollection.prototype);
  Object.assign(o, { escrow: false, collection, wakeId: "wake-1", ctx: { id: { equals: (e) => e === collection }, storage, getWebSockets: () => [] },
    env: { HOSTED_SERVICE_TOKEN: token, COLLECTIONS: { idFromName: (n) => n } }, logGen: 0, readers: new Map(), lastRefresh: now,
    attachmentWaiters: new Map(), custody: { invalidateLogToken() {} }, staleAppends: { reserve: () => true, settle() {} }, pitrClosed: false });
  o.token = async () => "t";
  o.log = () => ({ async fetch(url) {
    if (String(url).endsWith("/v1/nonce")) return new Response("ab".repeat(32));
    now += PUT_MS;
    onCall();
    return new Response(new Uint8Array([1]), { status: 200 });
  } });
  return { o, now: () => now, alarm: () => alarm, fired: () => { alarm = null; } };
}

/** A caught-up copy with `count` object uploads queued, handed out `ROUND` per
 * round in order. Once a device has enrolled, the next refresh (the activation's)
 * queues its key grant, which leads the next round. */
function uploads(count) {
  const pending = Array.from({ length: count }, (_, i) => i + 1);
  const sent = new Set();
  const state = { replies: [], failed: [], grantWanted: false, enrolled: false, granted: false };
  const e = {
    state, logBound: true, cacheRecovery: () => null, installStatus: () => null, snapshotDeclined: () => false, attachmentObject: () => null,
    signRpc: () => new Uint8Array(64), poll: () => [], logBind: () => true, serving: () => true, appliedHead: () => "1",
    nextWakeup: () => null, tick() {},
    refresh() { if (state.enrolled && !state.granted) { state.granted = true; state.grantWanted = true; } },
    get done() { return !pending.length && !sent.size && !state.grantWanted; },
    logCalls() {
      const round = [];
      if (state.grantWanted) { state.grantWanted = false; round.push({ id: GRANT, frame: frame("append") }); }
      while (round.length < ROUND && pending.length) round.push({ id: pending.shift(), frame: frame("put_object") });
      for (const c of round) sent.add(c.id);
      return round;
    },
    logReply(id) { assert.ok(sent.delete(id), `reply for a call in flight (${id})`); state.replies.push(id); },
    logFailed(id) { sent.delete(id); state.failed.push(id); },
  };
  return e;
}

const activate = (o) => o.fetch(new Request(`https://w.test/v1/hosted/activate?collection=${collection}`, {
  method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ collection }) }));

/** Run alarms while the stored one is due at once, as the host would. */
async function continueAlarms(t, e) {
  for (let i = 0; i < 200 && !e.done; i++) {
    assert.ok(t.alarm() !== null && t.alarm() <= t.now() + 100, "a pump that gave the turn back continues at once");
    t.fired();
    await t.o.alarm();
  }
}

test("a long pump gives the turn back at its budget, and a queued activation's grant goes out before the batch ends", async (ctx) => {
  const e = uploads(200);
  let activation, queuedAt = null;
  const t = actor(ctx, () => {
    // The new device enrols while the alarm's pump is three uploads in.
    if (e.state.replies.length === 2 && !activation) { queuedAt = t.now(); e.state.enrolled = true; activation = activate(t.o); }
  });
  t.o.engine = e;
  t.o.ready = async () => e;
  await t.o.alarm();
  assert.equal((await activation).status, 200);
  const grantedAt = e.state.replies.indexOf(GRANT);
  assert.ok(grantedAt > 0 && grantedAt < 3 * ROUND, `the grant went out within a few rounds (reply ${grantedAt} of 201)`);
  assert.ok(!e.done, "the batch was still running when the activation answered");
  await continueAlarms(t, e);
  assert.ok(e.done, "the batch drained");
  assert.ok(queuedAt !== null);
});

test("across yields the pump sends every call exactly once, in order", async (ctx) => {
  const e = uploads(200);
  const t = actor(ctx);
  t.o.engine = e;
  await t.o.alarm();
  assert.ok(e.state.replies.length >= TURN_MS / PUT_MS && e.state.replies.length < 200, `the first turn stopped at its budget (${e.state.replies.length} sent)`);
  assert.equal(e.state.replies.length % ROUND, 0, "at a round boundary");
  await continueAlarms(t, e);
  assert.deepEqual(e.state.replies, Array.from({ length: 200 }, (_, i) => i + 1));
  assert.deepEqual(e.state.failed, []);
});

test("a pump within its budget never gives the turn back", async (ctx) => {
  const e = uploads(5); // one round, 2.3 s
  const t = actor(ctx);
  t.o.engine = e;
  await t.o.alarm();
  assert.ok(e.done);
  assert.ok(t.alarm() > t.now() + 1_000, `the next wake is the ordinary poll, not an immediate continuation (${t.alarm() - t.now()} ms)`);
});

test("a single round longer than the budget is never cut, and its continuation finds nothing left", async (ctx) => {
  const e = uploads(ROUND); // one round, 3.7 s
  const t = actor(ctx);
  t.o.engine = e;
  await t.o.alarm();
  assert.deepEqual(e.state.replies, Array.from({ length: ROUND }, (_, i) => i + 1), "the whole round was sent");
  // The budget is checked before the next round is taken, so the pump cannot tell
  // the engine has nothing left: it continues once, quietly, then polls as usual.
  assert.ok(t.alarm() <= t.now() + 100);
  t.fired();
  await t.o.alarm();
  assert.equal(e.state.replies.length, ROUND, "nothing sent twice");
  assert.ok(t.alarm() > t.now() + 1_000, `then the ordinary poll (${t.alarm() - t.now()} ms)`);
});

/** The engine since connect#1993: `count` snapshot uploads leave one per round, once
 * nothing else is queued, and an enrolled device's grant takes three calls in turn
 * after the activation's refresh. The engine's own test of that order is
 * `a_key_grant_does_not_wait_for_snapshot_uploads`. */
function snapshotUploads(count, onGranted) {
  const steps = ["head", "read", "append"];
  const e = uploads(0);
  const state = Object.assign(e.state, { sent: 0, uploaded: [], step: null });
  return Object.assign(e, {
    refresh() { if (state.enrolled && !state.granted) { state.granted = true; state.step = 0; } },
    logCalls() {
      if (state.step !== null) return [{ id: GRANT + state.step, frame: frame(steps[state.step]) }];
      return state.sent < count ? [{ id: ++state.sent, frame: frame("put_object") }] : [];
    },
    logReply(id) {
      if (id < GRANT) return void state.uploaded.push(id);
      state.step = state.step + 1 < steps.length ? state.step + 1 : null;
      if (state.step === null) onGranted();
    },
  });
}

test("a device that enrols during a snapshot's uploads gets its grant within a turn (connect#1993)", async (ctx) => {
  let queuedAt = null, grantedAt = null, activations = [];
  const e = snapshotUploads(200, () => { grantedAt = t.now(); });
  const t = actor(ctx, () => {
    // One open activates more than once, all while the alarm's pump is three uploads in.
    if (e.state.uploaded.length === 2 && queuedAt === null) {
      queuedAt = t.now();
      e.state.enrolled = true;
      activations = [activate(t.o), activate(t.o)];
    }
  });
  t.o.engine = e;
  t.o.ready = async () => e;
  await t.o.alarm();
  for (const activation of activations) assert.equal((await activation).status, 200);
  assert.ok(e.state.uploaded.length < 50, "the snapshot was still uploading");
  assert.ok(grantedAt - queuedAt <= TURN_MS + 3 * PUT_MS, `the rest of the running turn, then the grant's three calls (${grantedAt - queuedAt} ms)`);
  for (let i = 0; i < 200 && e.state.uploaded.length < 200; i++) {
    assert.ok(t.alarm() !== null && t.alarm() <= t.now() + 100, "the uploads continue at once");
    t.fired();
    await t.o.alarm();
  }
  assert.deepEqual(e.state.uploaded, Array.from({ length: 200 }, (_, i) => i + 1), "each upload once, in order");
});
