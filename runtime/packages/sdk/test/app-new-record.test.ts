// The first save of a record that does not exist yet, over MemoryReplica.
// Each "visit" is a new client on the same replica, write ledger and intent
// store: what a browser keeps across a reload.
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryWriteLedgerStore, type MdbaseClient, type WriteLedgerStore } from "../src/index.js";
import { connect } from "../src/thin-client.js";
import { MemoryReplica } from "../src/testing/index.js";
import { saveNewRecord, type NewRecord, type NewRecordConnection, type NewRecordIntent, type NewRecordStore } from "../src/app/new-record.js";

const clients: MdbaseClient[] = [];
afterEach(() => { for (const c of clients.splice(0)) c.close(); });

async function visit(replica: MemoryReplica, ledger: WriteLedgerStore, installation = "installation-1") {
  const client = await connect({ connector: replica.connector(), app: { name: "new-record-test", version: "test" }, reconnect: false, ledger });
  clients.push(client);
  const connection: NewRecordConnection = { id: client.collection, scope: { account: "account-1", installation }, records: client };
  return { client, connection };
}
function intentStore() {
  const kept: { intent: NewRecordIntent | null; writes: number } = { intent: null, writes: 0 };
  const store: NewRecordStore = { read: () => kept.intent, write: (intent) => { kept.intent = intent; kept.writes++; } };
  return { kept, store };
}
const page = (body = "Written before the tab closed"): NewRecord => ({ path: "journal/first.md", type: "entry", frontmatter: { created: "2026-12-01T09:00:00.000Z" }, body });
const never = (): NewRecord => { throw new Error("a stored intent must not read the newer draft"); };

describe("saveNewRecord", () => {
  it("keeps the identity before anything is sent and creates the record once", async () => {
    const replica = new MemoryReplica(), { store, kept } = intentStore();
    const { client, connection } = await visit(replica, memoryWriteLedgerStore());
    const create = vi.spyOn(client, "create");
    const write = vi.spyOn(store, "write");
    const result = await saveNewRecord(connection, store, page);
    expect(result.outcome).toBe("saved");
    expect(write.mock.invocationCallOrder[0]!).toBeLessThan(create.mock.invocationCallOrder[0]!);
    if (result.outcome !== "saved") return;
    expect(result.record.id).toBe(kept.intent!.recordId);
    expect(result.record.body).toBe("Written before the tab closed");
    expect(result.intent).toEqual(kept.intent);
    // Asking again settles the same write: nothing is sent.
    const again = await saveNewRecord(connection, store, never);
    expect(again.outcome).toBe("saved");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("sends a first save the replica never captured again under the same identity on the next visit", async () => {
    const replica = new MemoryReplica(), ledger = memoryWriteLedgerStore(), { store, kept } = intentStore();
    // First visit: the identity is kept, then the page stops before the SDK has the write.
    const first = await visit(replica, ledger);
    const stopped: NewRecordConnection = { ...first.connection, records: { create: async () => { throw new Error("the tab closed"); }, settle: first.client.settle.bind(first.client), find: first.client.find.bind(first.client) } };
    await expect(saveNewRecord(stopped, store, page)).rejects.toThrow("the tab closed");
    const pinned = kept.intent!;
    expect(pinned).not.toBeNull();
    expect((await first.client.settle(pinned.mutationId)).outcome).toBe("rejected");
    expect(await first.client.find(pinned.recordId)).toBeNull();
    first.client.close();

    // Next visit: newer text is in the editor, but the pinned write goes out as it was.
    const second = await visit(replica, ledger);
    const create = vi.spyOn(second.client, "create");
    const result = await saveNewRecord(second.connection, store, never);
    expect(result.outcome).toBe("saved");
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).toMatchObject({ id: pinned.recordId, path: "journal/first.md", body: "Written before the tab closed" });
    expect(create.mock.calls[0]![1]).toMatchObject({ mutationId: pinned.mutationId });
    expect(kept.intent).toEqual(pinned);
    expect((await second.client.get(pinned.recordId, { include: { body: true } })).body).toBe("Written before the tab closed");
  });

  it("settles a save whose response was lost by its receipt and never sends it twice", async () => {
    const replica = new MemoryReplica(), ledger = memoryWriteLedgerStore(), { store, kept } = intentStore();
    const first = await visit(replica, ledger);
    replica.loseNextResponse();
    const lost = await saveNewRecord(first.connection, store, page);
    expect(lost.outcome).toBe("unresolved");
    const pinned = kept.intent!;
    expect(pinned).not.toBeNull();

    const second = await visit(replica, ledger);
    const create = vi.spyOn(second.client, "create");
    const result = await saveNewRecord(second.connection, store, never);
    expect(result.outcome).toBe("saved");
    expect(create).not.toHaveBeenCalled();
    if (result.outcome === "saved") expect(result.record.id).toBe(pinned.recordId);
  });

  it("forgets the intent after a refusal, so the next save pins a new one", async () => {
    const replica = new MemoryReplica(), { store, kept } = intentStore();
    const { connection } = await visit(replica, memoryWriteLedgerStore());
    replica.failNextWrite();
    const refused = await saveNewRecord(connection, store, page);
    expect(refused.outcome).toBe("refused");
    expect(kept.intent).toBeNull();
    const saved = await saveNewRecord(connection, store, () => page("Second attempt"));
    expect(saved.outcome).toBe("saved");
    if (saved.outcome === "saved") expect(saved.record.body).toBe("Second attempt");
  });

  it("reports a save kept on this device, then confirmed, without a second create", async () => {
    const replica = new MemoryReplica({ confirmDelayMs: null }), { store } = intentStore();
    const { client, connection } = await visit(replica, memoryWriteLedgerStore());
    const create = vi.spyOn(client, "create");
    const held = await saveNewRecord(connection, store, page, { timeoutMs: 20 });
    expect(held).toMatchObject({ outcome: "saved", settled: "saved_on_device" });
    replica.confirmAll();
    const confirmed = await saveNewRecord(connection, store, never, { timeoutMs: 1000 });
    expect(confirmed).toMatchObject({ outcome: "saved", settled: "confirmed" });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("says when the created record has since been deleted", async () => {
    const replica = new MemoryReplica(), { store, kept } = intentStore();
    const { connection } = await visit(replica, memoryWriteLedgerStore());
    expect((await saveNewRecord(connection, store, page)).outcome).toBe("saved");
    replica.deleteElsewhere(kept.intent!.recordId);
    expect((await saveNewRecord(connection, store, never)).outcome).toBe("deleted");
    expect(kept.intent).not.toBeNull();
  });

  it("leaves an intent pinned under another installation to that installation", async () => {
    const replica = new MemoryReplica(), ledger = memoryWriteLedgerStore(), { store, kept } = intentStore();
    const first = await visit(replica, ledger);
    const stopped: NewRecordConnection = { ...first.connection, records: { create: async () => { throw new Error("the tab closed"); }, settle: first.client.settle.bind(first.client), find: first.client.find.bind(first.client) } };
    await expect(saveNewRecord(stopped, store, page)).rejects.toThrow("the tab closed");
    const other = await visit(replica, ledger, "installation-2");
    const create = vi.spyOn(other.client, "create");
    const result = await saveNewRecord(other.connection, store, never);
    expect(result.outcome).toBe("elsewhere");
    expect(create).not.toHaveBeenCalled();
    expect(kept.intent).not.toBeNull();
  });
});
