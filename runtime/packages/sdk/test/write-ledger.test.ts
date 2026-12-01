// The write ledger over MemoryReplica: persistence across a reload and settle().
import { afterEach, describe, expect, it } from "vitest";
import { memoryWriteLedgerStore, type MdbaseClient, type WriteLedgerStore } from "../src/index.js";
import { connect } from "../src/thin-client.js";
import { MemoryReplica } from "../src/testing/index.js";
import { mdbaseError } from "../src/errors.js";
import type { Connector } from "../src/transport/port.js";

/** A connector whose link dies on the first frame sent after `arm()`. The frame
 * never reaches the replica: what a page sees when the runtime Worker dies
 * before it reads the submit. */
function dyingConnector(inner: Connector): { connector: Connector; arm(): void } {
  let armed = false;
  return {
    arm: () => { armed = true; },
    connector: {
      description: inner.description,
      open: async (hello, signal) => {
        const opened = await inner.open(hello, signal);
        const send = opened.port.send.bind(opened.port);
        opened.port.send = (frame) => {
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
async function open(replica: MemoryReplica, ledger: WriteLedgerStore) {
  const client = await connect({ connector: replica.connector(), app: { name: "ledger-test", version: "test" }, reconnect: false, ledger });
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
    const first = await connect({ connector: link.connector, app: { name: "ledger-test", version: "test" }, reconnect: false, ledger: store });
    clients.push(first);
    await until(() => first.ledger.getSnapshot().restored);
    link.arm();
    await expect(first.create({ path: "notes/lost.md", body: "what the person typed" })).rejects.toThrow();
    // The intent was stored before the submit left the page, and is still there.
    const stored = await store.list();
    expect(stored.map((e) => e.state)).toEqual(["pending"]);
    first.close();

    // The reload. The replica has no pending write and no receipt for it.
    const second = await open(replica, store);
    await until(() => second.ledger.getSnapshot().restored);
    expect((await second.query({})).records).toEqual([]);
    const snap = second.ledger.getSnapshot();
    // The write is gone, so the app must be able to say so.
    expect(snap.rejected.map((e) => e.mutationId)).toEqual([stored[0]!.mutationId]);
    expect(snap.rejected[0]!.problem).toMatchObject({ code: "unavailable", recovery: "retry", message: expect.stringContaining("not saved") });
    expect(snap.saveState).toBe("rejected");
    expect(second.ledger.stateOf(stored[0]!.records[0]!)).toBe("rejected");
    await second.ledger.acknowledge(stored[0]!.mutationId);
    expect(await store.list()).toEqual([]);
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
