// The write ledger over MemoryReplica: persistence across a reload and settle().
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryWriteLedgerStore, MdbaseClient, type WriteLedgerStore } from "../src/index.js";
import { connect } from "../src/thin-client.js";
import { MemoryReplica } from "../src/testing/index.js";
import { mdbaseError } from "../src/errors.js";
import { clientFrame } from "../src/wire.js";
import type { Connector } from "../src/transport/port.js";

/** A connector whose link dies on a submit sent after `arm()`. The frame
 * never reaches the replica: what a page sees when the runtime Worker dies
 * before it reads the submit. */
function dyingConnector(inner: Connector): { connector: Connector; arm(): void; submits: number } {
  let armed = false;
  let submits = 0;
  return {
    get submits() { return submits; },
    arm: () => { armed = true; },
    connector: {
      description: inner.description,
      open: async (hello, signal) => {
        const opened = await inner.open(hello, signal);
        const send = opened.port.send.bind(opened.port);
        opened.port.send = (frame) => {
          const request = clientFrame.dec(frame);
          if (request.kind !== "request" || request.method !== "submit") return send(frame);
          submits++;
          if (!armed) return send(frame);
          opened.port.close();
          throw mdbaseError("unavailable", "connection closed");
        };
        return opened;
      },
    },
  };
}

const clients: MdbaseClient[] = [];
afterEach(() => { for (const c of clients.splice(0)) c.close(); });
async function open(replica: MemoryReplica, ledger: WriteLedgerStore, connector = replica.connector()) {
  const client = await connect({ connector, app: { name: "ledger-test", version: "test" }, reconnect: false, ledger });
  clients.push(client);
  return client;
}
const until = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5)); expect(check()).toBe(true); };

describe("write ledger", () => {
  it("keeps a refused write across a reload until it is acknowledged, and drops settled ones", async () => {
    const replica = new MemoryReplica({ confirmDelayMs: null }), store = memoryWriteLedgerStore();
    const first = await open(replica, store);
    const refused = await first.create({ path: "notes/refused.md", body: "x" });
    const kept = await first.create({ path: "notes/kept.md", body: "y" });
    expect(first.ledger.getSnapshot().pending).toHaveLength(2);
    replica.reject(refused.mutationId);
    await until(() => first.ledger.getSnapshot().saveState === "rejected");
    first.close();
    replica.confirmAll();

    const second = await open(replica, store);
    await until(() => second.ledger.getSnapshot().restored);
    const snap = second.ledger.getSnapshot();
    expect(snap.rejected.map((e) => e.mutationId)).toEqual([refused.mutationId]);
    expect(snap.rejected[0]!.problem?.code).toBe("conflict");
    expect(snap.pending.map((e) => e.mutationId)).not.toContain(kept.mutationId);
    expect(second.ledger.stateOf(refused.records[0]!.id)).toBe("rejected");
    await second.ledger.acknowledge(refused.mutationId);
    expect(second.ledger.getSnapshot().saveState).toBe("saved");
    expect(await store.list()).toEqual([]);
  });

  it("still reports a write after a reload when the replica never captured it", async () => {
    const replica = new MemoryReplica({ confirmDelayMs: null }), store = memoryWriteLedgerStore();
    const link = dyingConnector(replica.connector());
    const first = await open(replica, store, link.connector);
    await until(() => first.ledger.getSnapshot().restored);
    link.arm();
    const initial = await first.settle(first.create({ path: "notes/lost.md", body: "what the person typed" }));
    expect(initial).toMatchObject({ outcome: "unknown", problem: { code: "outcome_unknown" } });
    // The intent was stored before the submit left the page, and is still there.
    const stored = await store.list();
    expect(stored).toMatchObject([{ state: "pending", mutationId: initial.mutationId }]);
    first.close();

    // The reload. The replica has no pending write and no receipt for it.
    const second = await open(replica, store);
    expect(await second.settle(stored[0]!.mutationId)).toMatchObject({
      outcome: "unknown", mutationId: initial.mutationId, problem: { code: "outcome_unknown", recovery: "resolve_outcome" },
    });
    await until(() => second.ledger.getSnapshot().restored);
    expect((await second.query({})).records).toEqual([]);
    const snap = second.ledger.getSnapshot();
    expect(snap.rejected.map((e) => e.mutationId)).toEqual([stored[0]!.mutationId]);
    expect(snap.rejected[0]!.problem).toMatchObject({ code: "outcome_unknown", recovery: "resolve_outcome" });
    expect(snap.saveState).toBe("rejected");
    expect(second.ledger.stateOf(stored[0]!.records[0]!)).toBe("rejected");
    second.close();
    const third = await open(replica, store);
    await until(() => third.ledger.getSnapshot().restored);
    expect(third.ledger.getSnapshot().rejected).toEqual(snap.rejected);
    await third.ledger.acknowledge(stored[0]!.mutationId);
    expect(await store.list()).toEqual([]);
  });

  it("clears a stale intent after a real confirmation without submitting it again", async () => {
    const replica = new MemoryReplica({ confirmDelayMs: null }), store = memoryWriteLedgerStore();
    const link = dyingConnector(replica.connector());
    const first = await open(replica, store, link.connector);
    const write = await first.create({ path: "notes/confirmed.md", body: "original" });
    first.close();
    replica.confirmAll();
    expect(await store.list()).toMatchObject([{ state: "pending", mutationId: write.mutationId }]);

    const next = await open(replica, store, link.connector);
    await until(() => next.ledger.getSnapshot().restored);
    expect(await next.settle(write.mutationId)).toMatchObject({ outcome: "confirmed", mutationId: write.mutationId });
    expect(next.ledger.getSnapshot().saveState).toBe("saved");
    expect(await store.list()).toEqual([]);
    expect(link.submits).toBe(1);
  });

  it("turns a write reported as never captured pending again once the replica holds it", async () => {
    // Another tab stored its intent and its submit is still on the way.
    const replica = new MemoryReplica({ confirmDelayMs: null }), store = memoryWriteLedgerStore();
    const id = "0192f3a4-6000-7abc-8def-0123456789ab";
    await store.put({ mutationId: id, records: [], createdAt: Date.now(), state: "pending" });
    const watching = await open(replica, store);
    await until(() => watching.ledger.getSnapshot().rejected.length === 1);
    const writing = await open(replica, memoryWriteLedgerStore());
    await writing.create({ path: "notes/late.md", body: "z" }, { mutationId: id });
    await until(() => watching.ledger.getSnapshot().pending.some((e) => e.mutationId === id));
    expect(watching.ledger.getSnapshot().rejected).toEqual([]);
    replica.confirmAll();
    await until(() => watching.ledger.getSnapshot().saveState === "saved");
    expect(await store.list()).toEqual([]);
  });

  it("sees a submit that lands while the restoring tab is still receiving not_found", async () => {
    const replica = new MemoryReplica({ confirmDelayMs: null }), store = memoryWriteLedgerStore();
    const id = "0192f3a4-6000-7abc-8def-0123456789ab";
    const writing = await open(replica, memoryWriteLedgerStore());
    await store.put({ mutationId: id, records: [], createdAt: 1, state: "pending" });
    let release!: () => void, missing!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const lookedUp = new Promise<void>(resolve => { missing = resolve; });
    const receipt = MdbaseClient.prototype.receipt;
    const lookup = vi.spyOn(MdbaseClient.prototype, "receipt").mockImplementationOnce(async function (this: MdbaseClient, mid, options) {
      try { return await receipt.call(this, mid, options); }
      catch (error) { missing(); await gate; throw error; }
    });
    try {
      const watching = await open(replica, store);
      await lookedUp;
      await writing.create({ path: "notes/race.md" }, { mutationId: id });
      release();
      await until(() => watching.ledger.getSnapshot().restored && watching.ledger.getSnapshot().pending.some(e => e.mutationId === id));
      replica.confirmAll();
      await until(() => watching.ledger.getSnapshot().saveState === "saved");
      expect(await store.list()).toEqual([]);
    } finally {
      release();
      lookup.mockRestore();
    }
  });

  it("shows a write another tab of the session made as unsaved until it confirms", async () => {
    const replica = new MemoryReplica({ confirmDelayMs: null });
    const watching = await open(replica, memoryWriteLedgerStore()), writing = await open(replica, memoryWriteLedgerStore());
    await until(() => watching.ledger.getSnapshot().restored);
    const w = await writing.create({ path: "notes/other-tab.md", body: "z" });
    await until(() => watching.ledger.getSnapshot().pending.some((e) => e.mutationId === w.mutationId));
    expect(watching.ledger.getSnapshot().saveState).toBe("saving");
    replica.confirmAll();
    await until(() => watching.ledger.getSnapshot().saveState === "saved");
  });

  it("a create retried under the same intent after a lost reply lands once", async () => {
    const replica = new MemoryReplica({ confirmDelayMs: null });
    const client = await open(replica, memoryWriteLedgerStore());
    const first = await client.create({ path: "notes/draft.md", body: "a" }, { intent: "draft-1" });
    const retry = await client.create({ path: "notes/draft.md", body: "a" }, { intent: "draft-1" });
    expect(retry.mutationId).toBe(first.mutationId);
    replica.confirmAll();
    const again = await client.create({ path: "notes/draft.md", body: "a" }, { intent: "draft-1" });
    expect(again.mutationId).toBe(first.mutationId);
    const other = await client.create({ path: "notes/other.md", body: "b" }, { intent: "draft-2" });
    expect(other.mutationId).not.toBe(first.mutationId);
    replica.confirmAll();
    const paths = (await client.query({})).records.map((r) => r.path).sort();
    expect(paths).toEqual(["notes/draft.md", "notes/other.md"]);
  });

  it("settle() reports a write that outlives its wait as saved on the device, never as unknown", async () => {
    const replica = new MemoryReplica({ confirmDelayMs: null });
    const client = await open(replica, memoryWriteLedgerStore());
    const slow = await client.settle(client.create({ path: "notes/slow.md", body: "a" }), { timeoutMs: 20, read: true });
    expect(slow).toMatchObject({ outcome: "saved_on_device", record: { path: "notes/slow.md" } });
    replica.confirmAll();
    await until(() => client.ledger.getSnapshot().pending.length === 0);
    const fast = new MemoryReplica({ confirmDelayMs: 0 });
    const other = await open(fast, memoryWriteLedgerStore());
    expect(await other.settle(other.create({ path: "notes/fast.md", body: "b" }))).toMatchObject({ outcome: "confirmed" });
  });
});
