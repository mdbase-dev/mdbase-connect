import { afterEach, describe, expect, it } from "vitest";
import { type MdbaseClient } from "../src/index.js";
import { connect } from "../src/thin-client.js";
import { MemoryReplica } from "../src/testing/index.js";
import { decode, type CborValue } from "../src/cbor.js";

const app = { name: "memory faults", version: "0" };
const open: MdbaseClient[] = [];
afterEach(() => { for (const c of open.splice(0)) c.close(); });
async function client(replica: MemoryReplica) {
  const c = await connect({ connector: replica.connector(), app });
  open.push(c);
  return c;
}

describe("MemoryReplica fault parity", () => {
  it("failNextWrite refuses once; stalled writes stay pending until confirmed", async () => {
    const replica = new MemoryReplica({ confirmDelayMs: 0 });
    const c = await client(replica);
    replica.failNextWrite();
    await expect(c.submit([{ kind: "create", id: crypto.randomUUID(), path: "a.md", body: "a" }])).rejects.toMatchObject({ code: "unavailable" });
    await expect.poll(() => c.ledger.getSnapshot().pending.length).toBe(0);
    replica.stallConfirmations();
    const saved = await c.settle(c.submit([{ kind: "create", id: crypto.randomUUID(), path: "b.md", body: "b" }]), { timeoutMs: 50 });
    expect(saved.outcome).toBe("saved_on_device");
    expect(c.ledger.getSnapshot().pending).toHaveLength(1);
    replica.confirmAll();
    await expect.poll(() => c.ledger.getSnapshot().pending.length).toBe(0);
  });

  it("remote edits, renames and deletes arrive as typed changes", async () => {
    const replica = new MemoryReplica();
    const r = replica.seed({ path: "t.md", types: ["task"], frontmatter: { done: false } });
    const c = await client(replica);
    const start = (await c.changes()).cursor;
    replica.editElsewhere(r.id, { frontmatter: { done: true } });
    expect((await c.get(r.id)).frontmatter.done).toBe(true);
    replica.renameElsewhere(r.id, "u.md");
    expect((await c.get(r.id)).path).toBe("u.md");
    replica.deleteElsewhere(r.id);
    await expect(c.get(r.id)).rejects.toMatchObject({ code: "not_found" });
    const seen = (await c.changes({ cursor: start })).changes;
    expect(seen.map((ch) => ch.kind)).toEqual(["put", "remove", "put", "remove"]);
    expect(seen.every((ch) => ch.types?.[0] === "task")).toBe(true);
  });

  it("protects the second conflict on a record from a delayed answer in another view", async () => {
    const replica = new MemoryReplica({ confirmDelayMs: 0 });
    const note = replica.seed({ path: "n.md", body: "lemon" });
    const first = await client(replica), second = await client(replica);
    replica.hold(note.id, { theirs: "apple" });
    const old = (await second.listHolds())[0]!;
    await first.resolveHold((await first.listHolds())[0]!, "take_theirs");
    replica.hold(note.id, { mine: "plum", theirs: "orange" });
    await expect(second.resolveHold(old, "take_theirs")).rejects.toMatchObject({ code: "conflict", reason: "hold_changed" });
    const current = (await second.listHolds())[0]!;
    expect(current).toMatchObject({ id: old.id, mine: "plum", theirs: "orange" });
    await second.resolveHold(current, "use", "reviewed");
    expect(await first.listHolds()).toEqual([]);
    expect((await first.get(note.id, { include: { body: true } })).body).toBe("reviewed");
  });

  it("holds and conflicts round trip; describe lists seeded types; Bases reads decode", async () => {
    const replica = new MemoryReplica({ confirmDelayMs: 0 });
    const r = replica.seed({ path: "n.md", types: ["note"], frontmatter: { title: "N" }, body: "mine" });
    replica.seedType("note", { fields: { title: { type: "string" } } });
    const view = replica.seedBaseView({ path: "views/notes.base", types: ["note"], columns: ["file.name", "title"] });
    const holdId = replica.hold(r.id, { theirs: "theirs" });
    const entry = replica.conflict(r.id, { field: "title", kept: "K", lost: "L" });
    const c = await client(replica);
    expect((await c.getStatus()).holds).toBe(1);
    await c.resolveHold(holdId, "take_theirs");
    expect(await c.listHolds()).toEqual([]);
    expect((await c.get(r.id, { include: { body: true } })).body).toBe("theirs");
    const listed = await c.listConflicts({ record: r.id });
    expect(listed).toEqual([entry]);
    await c.dismissConflict(listed[0]!);
    expect(await c.listConflicts()).toEqual([]);
    expect((await c.describe()).types.map((t) => t.name)).toContain("note");

    const rows = await c.executeAppBases({ record: view.record, sourceRevision: view.sourceRevision, ordinal: view.ordinal, hints: new Map(), captureTimezone: "UTC" });
    expect(rows.kind).toBe("success");
    const views = await c.listAppBasesViews({ captureTimezone: "UTC", limit: 16 });
    expect(views.kind === "success" && views.views.map((v) => v.path)).toEqual(["views/notes.base"]);
  });

  it("asks for unreadable sources only from a replica that grants it", async () => {
    for (const features of [[], ["bases-discovery-unreadable-v1"]]) {
      const replica = new MemoryReplica({ confirmDelayMs: 0, features });
      replica.seedType("note", { fields: { title: { type: "string" } } });
      replica.seedBaseView({ path: "views/notes.base", types: ["note"], columns: ["file.name"] });
      const versions: CborValue[] = [], original = replica.connector();
      const c = await connect({ app, reconnect: false, connector: { description: original.description, async open(hello, signal) {
        const opened = await original.open(hello, signal), read = opened.port.readAppBasesDiscovery!.bind(opened.port);
        opened.port.readAppBasesDiscovery = (op, bytes, s) => { versions.push((decode(bytes) as Map<number, CborValue>).get(0)!); return read(op, bytes, s); };
        return opened;
      } } });
      open.push(c);
      const page = await c.listAppBasesViews({ captureTimezone: "UTC", limit: 16, reportUnreadable: true });
      expect(versions).toEqual([features.length ? 2 : 1]);
      expect(page).toMatchObject({ kind: "success", unreadable: [] });
      expect(page.kind === "success" && page.views.map((v) => v.path)).toEqual(["views/notes.base"]);
    }
  });

  it("loseNextResponse: a write whose reply was lost is captured once and settles", async () => {
    const replica = new MemoryReplica({ confirmDelayMs: 0 });
    const c = await client(replica);
    replica.loseNextResponse();
    const id = crypto.randomUUID();
    const outcome = await c.submit([{ kind: "create", id, path: "lost.md", body: "x" }]).then(() => "ok", (e) => e.code);
    expect(outcome).toBe("ok");
    await expect.poll(async () => (await c.get(id).catch(() => null))?.path, { timeout: 5000 }).toBe("lost.md");
    await expect.poll(() => c.ledger.getSnapshot().pending.length, { timeout: 5000 }).toBe(0);
  });
});
