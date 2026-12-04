import { MdbaseError, type MdbaseClient, type Write } from "@mdbase-dev/sdk";
import { MemoryReplica } from "@mdbase-dev/sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WriteResultUnavailable, gatewayError } from "./gateway";
import { NextEditorRecords } from "./next-editor-records";

const clients: MdbaseClient[] = [];
const adapters: NextEditorRecords[] = [];
afterEach(() => {
  for (const adapter of adapters.splice(0)) adapter.dispose();
  for (const client of clients.splice(0)) client.close();
  vi.restoreAllMocks();
});

async function fixture(pending = false) {
  const replica = new MemoryReplica({ confirmDelayMs: pending ? null : 0 });
  const record = replica.seed({ path: "notes/plan.md", frontmatter: { title: "Plan", status: "open" }, body: "Original body\n" });
  const client = await replica.client();
  clients.push(client);
  const adapter = new NextEditorRecords(client);
  adapters.push(adapter);
  return { replica, client, record, adapter };
}

describe("NextEditorRecords (SDK stand-in, not LAB)", () => {
  it("returns the genuine complete document and does not invent file metadata", async () => {
    const f = await fixture();
    const get = vi.spyOn(f.client, "get");
    const note = await f.adapter.read("notes/plan.md");
    expect(note.body).toBe("Original body\n");
    expect(note.document).toContain("Original body");
    expect(note.effectiveFrontmatter.title).toBe("Plan");
    expect(get).toHaveBeenCalledWith({ path: "notes/plan.md" }, { include: { body: true, effective: true, document: true }, signal: expect.any(AbortSignal) });
    expect(note.file).toEqual({ path: "notes/plan.md" });
  });

  it("refuses absent source bytes rather than reconstructing formatted YAML", async () => {
    const f = await fixture();
    const record = await f.client.get(f.record.id, { include: { body: true } });
    vi.spyOn(f.client, "get").mockResolvedValue(record);
    await expect(f.adapter.read(record.path)).rejects.toThrow("complete note source");
  });

  it("saves only the changed fields/body against the original genuine base", async () => {
    const f = await fixture();
    const base = await f.adapter.read(f.record.path);
    const update = vi.spyOn(f.client, "update");
    const saved = await f.adapter.update(base, { patch: { status: "done" }, body: "Changed body\n" });
    expect(saved.body).toBe("Changed body\n");
    expect(saved.frontmatter.status).toBe("done");
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ id: f.record.id, revision: base.revision }),
      { patch: { status: "done" }, body: "Changed body\n", ifRevision: base.revision, requireLive: true },
      expect.objectContaining({ mutationId: expect.any(String), conflictMode: "reject", signal: expect.any(AbortSignal) }));
    expect(f.adapter.pendingMutations()).toEqual([]);
  });

  it("uses native document replacement and preserves explicit revision CAS", async () => {
    const f = await fixture();
    const base = await f.adapter.read(f.record.path);
    const replace = vi.spyOn(f.client, "replaceDocument");
    const source = "---\ntitle: Exact\n---\nSource body\n";
    const saved = await f.adapter.updateDocument(base, source, base.revision);
    expect(saved.frontmatter.title).toBe("Exact");
    expect(saved.body).toBe("Source body\n");
    expect(replace).toHaveBeenCalledWith(expect.objectContaining({ id: f.record.id }), source, expect.objectContaining({ ifRevision: base.revision }));
  });

  async function bulkFixture(pending = false) {
    const f = await fixture(pending);
    const other = f.replica.seed({ path: "notes/other.md", body: "Second" });
    const bases = await Promise.all([f.record, other].map(record => f.adapter.read(record.path)));
    const changes = bases.map(note => ({ id: note.id, path: note.path, revision: note.revision,
      document: "---\nstatus: done\n---\n" + note.body }));
    return { ...f, bases, changes };
  }

  it("uses each bulk receipt revision as the Undo base, even if a peer writes before Undo", async () => {
    const { adapter, client, replica, bases, changes } = await bulkFixture();
    const submit = vi.spyOn(client, "submit");
    const updated = await adapter.updateDocuments(changes);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0][0]).toEqual(bases.map((note, i) => ({
      kind: "document", id: note.id, ifRevision: note.revision,
      base: { path: note.path, doc: note.document }, new: { path: note.path, doc: changes[i].document },
    })));
    const write: Write = await submit.mock.results[0].value;
    const receipt = write.receipt;
    expect(updated.map(note => [note.id, note.revision, note.frontmatter.status])).toEqual(
      bases.map(note => [note.id, receipt.records!.find(view => view.id === note.id)!.revision, "done"]));
    replica.editElsewhere(bases[1].id!, { body: "Peer text" });
    await adapter.updateDocument(updated[0], bases[0].document!, updated[0].revision);
    await expect(adapter.updateDocument(updated[1], bases[1].document!, updated[1].revision)).rejects.toMatchObject({ reason: "revision_mismatch" });
    expect((await adapter.read(bases[1].path)).body).toBe("Peer text");
  });

  it.each(["confirmed", "pending"])("a failed source read preserves the %s outcome of a bulk write", async state => {
    const { adapter, client, replica, bases, changes } = await bulkFixture(state === "pending");
    const nativeSubmit = client.submit.bind(client);
    const submit = vi.spyOn(client, "submit").mockImplementationOnce(async (ops, options) => {
      const write = await nativeSubmit(ops, { ...options, include: {} });
      if (state === "confirmed") await write.confirmed;
      return write;
    });
    if (state === "pending") vi.spyOn(client, "awaitReceipt").mockImplementation(id => client.receipt(id));
    const failure = new MdbaseError({ code: "unavailable", recovery: "retry", message: "Interrupted readback" });
    vi.spyOn(client, "readMany").mockRejectedValueOnce(failure);
    await expect(adapter.updateDocuments(changes)).rejects.toThrow(gatewayError(failure));
    expect(submit).toHaveBeenCalledTimes(1);
    const mutationId = (await submit.mock.results[0].value).mutationId;
    expect((await client.receipt(mutationId)).state).toBe(state);
    if (state === "pending") {
      expect(adapter.pendingMutations()).toMatchObject([{ mutationId, recordIds: bases.map(note => note.id) }]);
      await expect(adapter.updateDocument(bases[0], "Later", bases[0].revision)).rejects.toThrow("Check your unconfirmed change");
      replica.confirmAll();
      await adapter.recover(mutationId);
    }
    expect(adapter.pendingMutations()).toEqual([]);
    expect(submit).toHaveBeenCalledTimes(1);
    replica.editElsewhere(bases[1].id!, { body: "Current peer text" });
    const [first, second] = await Promise.all(bases.map(note => adapter.read(note.path)));
    expect([first.frontmatter.status, second.frontmatter.status, second.body]).toEqual(["done", "done", "Current peer text"]);
    expect((await adapter.updateDocument(first, "Next write", first.revision)).body).toBe("Next write");
  });

  it("declines batch Undo when a later read returns a peer revision for one of the written notes", async () => {
    const { adapter, client, replica, bases, changes } = await bulkFixture();
    const send = client.submit.bind(client);
    const submit = vi.spyOn(client, "submit").mockImplementationOnce(async (ops, options) => {
      const write = await send(ops, { ...options, include: {} });
      await write.confirmed;
      return write;
    });
    const read = client.readMany.bind(client);
    vi.spyOn(client, "readMany").mockImplementationOnce((...args) => {
      replica.editElsewhere(bases[1].id!, { body: "A newer revision" });
      return read(...args);
    });
    await expect(adapter.updateDocuments(changes)).rejects.toThrow("The original complete note source is unavailable.");
    expect(submit).toHaveBeenCalledTimes(1);
    expect(adapter.pendingMutations()).toEqual([]);
    expect((await adapter.read(bases[1].path)).body).toBe("A newer revision");
  });

  it("returns no batch Undo bases when a confirmed receipt names only one of two records", async () => {
    const { adapter, client, bases, changes } = await bulkFixture();
    const nativeSubmit = client.submit.bind(client);
    const submit = vi.spyOn(client, "submit").mockImplementationOnce(async (...args) => {
      const write = await nativeSubmit(...args);
      const receipt = await write.confirmed;
      write.update({ ...receipt, records: receipt.records!.slice(0, 1) });
      return write;
    });
    await expect(adapter.updateDocuments(changes)).rejects.toBeInstanceOf(WriteResultUnavailable);
    expect(adapter.pendingMutations()).toEqual([]);
    expect(submit).toHaveBeenCalledTimes(1);
    const current = await Promise.all(bases.map(note => adapter.read(note.path)));
    expect(current.map(note => note.frontmatter.status)).toEqual(["done", "done"]);
  });

  it("rejects an unobserved revision instead of reading a fresh base for a stale edit", async () => {
    const f = await fixture();
    const update = vi.spyOn(f.client, "update");
    await expect(f.adapter.updateProperties(f.record, { status: "done" }, "stale")).rejects.toMatchObject({ code: "conflict", reason: "revision_mismatch" });
    expect(update).not.toHaveBeenCalled();
  });

  it("uses the native rename dry run", async () => {
    const f = await fixture();
    const base = await f.adapter.read(f.record.path);
    const rename = vi.spyOn(f.client, "submit");
    await f.adapter.preflightRename(base, "notes/new.md");
    expect(rename).toHaveBeenCalledWith([{ kind: "rename", id: f.record.id, from: base.path, to: "notes/new.md", updateRefs: true }], expect.objectContaining({ dryRun: true }));
  });

  it("renames and deletes through confirmed native operations", async () => {
    const f = await fixture();
    const base = await f.adapter.read(f.record.path);
    const moved = await f.adapter.rename(base, "notes/moved.md");
    expect(moved.path).toBe("notes/moved.md");
    await f.adapter.delete(moved, moved.revision);
    expect(await f.client.find(f.record.id)).toBeNull();
  });

  it.each([false, true])("qualifies rename Undo at submit when a peer moves the note (also edited: %s)", async (edited) => {
    const { adapter, client, record, replica } = await fixture();
    const original = await adapter.read(record.path);
    const shown = await adapter.rename(original, "notes/moved.md");
    const submit = client.submit.bind(client);
    vi.spyOn(client, "submit").mockImplementationOnce((...args) => {
      replica.renameElsewhere(record.id, "notes/peer.md");
      if (edited) replica.editElsewhere(record.id, { body: "Changed elsewhere" });
      return submit(...args);
    });
    const undo = adapter.rename(shown, original.path);
    await expect(undo).rejects.toMatchObject({ code: "conflict", reason: "renamed" });
    const current = await client.get(record.id, { include: { body: true } });
    expect(current.path).toBe("notes/peer.md");
    expect(current.body).toBe(edited ? "Changed elsewhere" : shown.body);
    await expect(undo).rejects.toMatchObject({ details: { path: current.path } });
  });

  it("creates/restores full records without provisioning app-specific definitions", async () => {
    const f = await fixture();
    const created = await f.adapter.create({ title: "Heading", body: "Text", path: "notes/new.md", properties: {} });
    expect(created.body).toContain("# Heading");
    const original = await f.client.get({ path: created.path });
    const recordId = await f.adapter.delete(created, created.revision);
    expect(await f.client.find(original.id)).toBeNull();
    const deleted = { ...created, recordId, restoreIntent: crypto.randomUUID() };
    const restored = await f.adapter.restore(deleted);
    expect((await f.client.get(original.id, { include: { document: true } })).document).toBe(created.document);
    expect((await f.client.get({ path: created.path })).id).toBe(original.id);
    await f.adapter.restore(deleted);
    const copy = await f.adapter.duplicate(restored, "notes/copy.md", crypto.randomUUID());
    expect((await f.client.get({ path: copy.path })).id).not.toBe(original.id);
    expect(restored.body).toBe(created.body);
    expect(restored.frontmatter).toEqual(created.frontmatter);
  });

  it("refuses to duplicate a replacement at the selected source path", async () => {
    const { adapter, replica, record } = await fixture();
    const source = await adapter.read(record.path);
    replica.renameElsewhere(record.id, "moved.md");
    replica.seed({ path: source.path, body: source.body, frontmatter: { title: "Plan", status: "open" } });
    expect((await adapter.read(source.path)).revision).toBe(source.revision);
    await expect(adapter.duplicate(source, "copy.md", crypto.randomUUID())).rejects.toMatchObject({ reason: "revision_mismatch" });
    expect(replica.allRecords.map(note => note.path)).not.toContain("copy.md");
  });

  it("a create retried with the same ID after a lost reply lands once", async () => {
    const f = await fixture();
    const original = f.client.create.bind(f.client);
    vi.spyOn(f.client, "create").mockImplementationOnce(async (input, options) => {
      await original(input, options);
      throw new Error("Reply lost");
    });
    const input = { id: crypto.randomUUID(), title: "Once", body: "", path: "notes/once.md", properties: {} };
    await expect(f.adapter.create(input)).rejects.toThrow("Reply lost");
    const created = await f.adapter.create(input);
    expect(created.path).toBe("notes/once.md");
    expect((await f.client.query({})).records.filter(r => r.path.startsWith("notes/once")).map(r => r.id)).toEqual([input.id]);
  });

  it("an edited create retried after a lost reply lands once, then applies the edit", async () => {
    const f = await fixture();
    const submitted = vi.spyOn(f.client, "submit");
    const original = f.client.create.bind(f.client);
    vi.spyOn(f.client, "create").mockImplementationOnce(async (input, options) => {
      await original(input, options);
      throw new Error("Reply lost");
    });
    const id = crypto.randomUUID();
    await expect(f.adapter.create({ id, title: "Draft", body: "first", path: "notes/draft.md", titleField: "title", properties: { title: "Draft", stale: true } })).rejects.toThrow("Reply lost");
    const created = await f.adapter.create({ id, title: "Final", body: "edited", path: "notes/final.md", titleField: "title", properties: { title: "Final" } });
    const creates = submitted.mock.calls.filter(([ops]) => ops[0].kind === "create");
    expect(creates).toHaveLength(2);
    expect(creates[1][0]).toEqual(creates[0][0]);
    expect(creates[1][1]?.mutationId).toBe(creates[0][1]?.mutationId);
    expect([created.path, created.body, created.frontmatter]).toEqual(["notes/final.md", "edited", { title: "Final" }]);
    expect((await f.client.query({})).records.filter(r => r.path !== "notes/plan.md").map(r => r.id)).toEqual([id]);
  });

  it("retains outcome-unknown for exact receipt recovery without a new update", async () => {
    const f = await fixture();
    const base = await f.adapter.read(f.record.path);
    const original = f.client.update.bind(f.client);
    const update = vi.spyOn(f.client, "update").mockImplementation(async (target, input, options) => {
      await original(target, input, options);
      throw new MdbaseError({ code: "outcome_unknown", recovery: "resolve_outcome", message: "Unknown" });
    });
    const receipt = vi.spyOn(f.client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "unknown" }));
    await expect(f.adapter.updateProperties(base, { status: "done" }, base.revision)).rejects.toMatchObject({ code: "outcome_unknown" });
    const [mutation] = f.adapter.pendingMutations();
    await expect(f.adapter.updateProperties(base, { status: "open" }, base.revision)).rejects.toThrow("Check your unconfirmed change");
    receipt.mockRestore();
    await f.adapter.recover(mutation.mutationId);
    expect(update).toHaveBeenCalledTimes(1);
    expect(f.adapter.pendingMutations()).toEqual([]);
  });

  it("fails plainly, with nothing to recover, when the replica never captured the write", async () => {
    const f = await fixture();
    const base = await f.adapter.read(f.record.path);
    vi.spyOn(f.client, "update").mockRejectedValueOnce(new MdbaseError({ code: "unavailable", recovery: "retry", message: "Offline" }));
    await expect(f.adapter.updateProperties(base, { status: "done" }, base.revision)).rejects.toMatchObject({ code: "unavailable" });
    expect(f.adapter.pendingMutations()).toEqual([]);
    expect((await f.adapter.updateProperties(base, { status: "done" }, base.revision))?.frontmatter.status).toBe("done");
  });

  it("a save still waiting for its receipt (offline) is not reported as interrupted", async () => {
    const f = await fixture(true);
    const base = await f.adapter.read(f.record.path);
    const update = vi.spyOn(f.client, "update");
    const saving = f.adapter.updateProperties(base, { status: "done" }, base.revision);
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(f.adapter.pendingMutations()).toEqual([]);
    f.replica.confirmAll();
    expect((await saving)?.frontmatter.status).toBe("done");
    expect(f.adapter.pendingMutations()).toEqual([]);
  });

  it("reports a write the log has not confirmed as saved on this device, with nothing to recover", async () => {
    const f = await fixture(true);
    const base = await f.adapter.read(f.record.path);
    vi.spyOn(f.client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
    expect(await f.adapter.updateProperties(base, { status: "done" }, base.revision)).toMatchObject({ pendingSync: true, frontmatter: { status: "done" } });
    expect(f.adapter.pendingMutations()).toEqual([]);
  });

  it("reads the saved note without requesting an already confirmed receipt again", async () => {
    const f = await fixture();
    const create = f.client.create.bind(f.client);
    vi.spyOn(f.client, "create").mockImplementation(async (...args) => {
      const write = await create(...args);
      await write.confirmed;
      expect(write.state).toBe("confirmed");
      return write;
    });
    const wait = vi.spyOn(f.client, "awaitReceipt");
    const get = vi.spyOn(f.client, "get");
    const note = await f.adapter.create({ title: "Heading", path: "notes/new.md", body: "", properties: {} });
    expect(note.path).toBe("notes/new.md");
    expect(wait).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("settles a confirmed create even if its exact source cannot be read", async () => {
    const f = await fixture();
    const submit = f.client.create.bind(f.client);
    vi.spyOn(f.client, "create").mockImplementation(async (...args) => {
      const write = await submit(...args);
      await write.confirmed; // A metadata-only receipt still names the revision to read.
      return write;
    });
    const original = f.client.get.bind(f.client);
    const get = vi.spyOn(f.client, "get").mockRejectedValueOnce(new MdbaseError({ code: "unavailable", recovery: "retry", message: "Read unavailable" })).mockImplementation(original);
    const create = f.client.create;
    await expect(f.adapter.create({ title: "One", body: "Body", path: "notes/one.md", properties: {} })).rejects.toMatchObject({ code: "unavailable" });
    expect(f.adapter.pendingMutations()).toEqual([]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(f.replica.allRecords.filter(record => record.path === "notes/one.md")).toHaveLength(1);
  });

  it.each(["hold", "unresolved"])("refuses protected records before any submission (%s)", async protection => {
    const f = await fixture();
    const record = await f.client.get(f.record.id, { include: { body: true, effective: true, document: true } });
    if (protection === "hold") f.replica.hold(record.id);
    else vi.spyOn(f.client, "get").mockResolvedValue({ ...record, state: { ...record.state, unresolved: 1 } });
    const base = await f.adapter.read(record.path);
    const submit = vi.spyOn(f.client, "submit");
    await expect(f.adapter.updateProperties(base, { status: "done" }, base.revision)).rejects.toMatchObject({ code: "conflict", reason: "protected_edit" });
    await expect(f.adapter.preflightRename(base, "moved.md")).rejects.toMatchObject({ reason: "protected_edit" });
    await expect(f.adapter.rename(base, "moved.md")).rejects.toMatchObject({ reason: "protected_edit" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("never publishes a readback for a different receipt mutation", async () => {
    const f = await fixture();
    const base = await f.adapter.read(f.record.path);
    vi.spyOn(f.client, "awaitReceipt").mockResolvedValue({ mutation: crypto.randomUUID(), state: "confirmed" });
    await expect(f.adapter.updateProperties(base, { status: "done" }, base.revision)).rejects.toThrow("receipt changed its mutation identity");
    expect(f.adapter.pendingMutations()).toHaveLength(1);
  });

  it("refuses a metadata-only fallback base before submitting document replacement", async () => {
    const f = await fixture(true);
    const partial = await f.client.get(f.record.id, { include: { body: true } });
    vi.spyOn(f.client, "get").mockResolvedValue(partial);
    const replace = vi.spyOn(f.client, "replaceDocument");
    vi.spyOn(f.client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
    await expect(f.adapter.updateDocument(partial, "Replacement\n", partial.revision)).rejects.toBeDefined();
    expect(replace).not.toHaveBeenCalled();
    expect(f.adapter.pendingMutations()).toEqual([]);
  });

  it("refuses a complete source whose bytes do not match the native fallback revision", async () => {
    const f = await fixture();
    const record = await f.client.get(f.record.id, { include: { body: true, document: true } });
    // Controlled malformed read response, not native parser qualification.
    vi.spyOn(f.client, "get").mockResolvedValue({ ...record, document: `${record.document}\n` });
    const replace = vi.spyOn(f.client, "replaceDocument");
    await expect(f.adapter.updateDocument(record, "Replacement\n", record.revision)).rejects.toThrow("does not match its native revision");
    expect(replace).not.toHaveBeenCalled();
    expect(f.adapter.pendingMutations()).toEqual([]);
  });

  it("settles a captured mutation without a record witness and allows the next independent write", async () => {
    const f = await fixture();
    const base = await f.adapter.read(f.record.path);
    const update = f.client.update.bind(f.client);
    vi.spyOn(f.client, "update").mockImplementationOnce(async (...args) => {
      await update(...args);
      throw new MdbaseError({ code: "unavailable", recovery: "retry", message: "Submit reply lost" });
    });
    vi.spyOn(f.client, "awaitReceipt").mockImplementationOnce(async mutation => ({ mutation, state: "confirmed" }));
    await expect(f.adapter.updateProperties(base, { title: "Changed" }, base.revision)).rejects.toMatchObject({ code: "outcome_unknown" });
    expect(f.adapter.pendingMutations()).toEqual([]);
    const shown = await f.adapter.read(base.path);
    expect(shown.frontmatter.title).toBe("Changed");
    await expect(f.adapter.updateProperties(shown, { status: "done" }, shown.revision)).resolves.toMatchObject({ frontmatter: { status: "done" } });
  });

  it("treats a captured write as saved after an ambiguous internal SDK response error", async () => {
    const f = await fixture();
    const base = await f.adapter.read(f.record.path);
    const original = f.client.update.bind(f.client);
    const update = vi.spyOn(f.client, "update").mockImplementation(async (target, input, options) => {
      await original(target, input, options);
      throw new MdbaseError({ code: "internal", recovery: "contact_support", reason: "invalid_submit_result", message: "Post-capture response shape error" });
    });
    expect((await f.adapter.updateProperties(base, { title: "Changed" }, base.revision))?.frontmatter.title).toBe("Changed");
    expect(f.adapter.pendingMutations()).toEqual([]);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("ignores late source replies after its repository lifetime is closed", async () => {
    const f = await fixture();
    const record = await f.client.get(f.record.id, { include: { body: true, document: true } });
    vi.spyOn(f.client, "get").mockImplementation(async () => { f.adapter.dispose(); return record; });
    await expect(f.adapter.read(record.path)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("queues a host-note save behind an in-flight linked-note create instead of failing busy", async () => {
    const f = await fixture(true);
    const base = await f.adapter.read(f.record.path);
    const order: string[] = [];
    const originalCreate = f.client.create.bind(f.client);
    const originalUpdate = f.client.update.bind(f.client);
    vi.spyOn(f.client, "create").mockImplementation(async (...args) => { order.push("create"); return originalCreate(...args); });
    vi.spyOn(f.client, "update").mockImplementation(async (...args) => { order.push("update"); return originalUpdate(...args); });

    const creating = f.adapter.create({ title: "Ada", body: "", path: "people/ada.md", properties: {} });
    await vi.waitFor(() => expect(order).toEqual(["create"]));
    const updating = f.adapter.update(base, { body: "See [[people/ada]]\n" });
    await Promise.resolve();
    expect(order).toEqual(["create"]);

    f.replica.confirmAll();
    const created = await creating;
    await vi.waitFor(() => expect(order).toEqual(["create", "update"]));
    f.replica.confirmAll();
    const saved = await updating;
    expect(created.path).toBe("people/ada.md");
    expect(saved.body).toBe("See [[people/ada]]\n");
    expect(f.adapter.pendingMutations()).toEqual([]);
  });

  it("still refuses a queued write when the write ahead of it leaves an unconfirmed outcome", async () => {
    const f = await fixture(true);
    const base = await f.adapter.read(f.record.path);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const create = vi.spyOn(f.client, "create");
    vi.spyOn(f.client, "awaitReceipt").mockImplementationOnce(async mutation => {
      await gate;
      return { mutation, state: "unknown" };
    });
    const update = vi.spyOn(f.client, "update");

    const creating = f.adapter.create({ title: "Ada", body: "", path: "people/ada.md", properties: {} });
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const updating = f.adapter.update(base, { body: "See [[people/ada]]\n" });
    release();

    await expect(creating).rejects.toMatchObject({ code: "outcome_unknown" });
    await expect(updating).rejects.toThrow("Check your unconfirmed change");
    expect(update).not.toHaveBeenCalled();
  });

  it("aborts a waiting write without letting a later write overlap the one in flight", async () => {
    const f = await fixture(true);
    const base = await f.adapter.read(f.record.path);
    const create = vi.spyOn(f.client, "create");
    const update = vi.spyOn(f.client, "update");

    const first = f.adapter.create({ title: "First", body: "", path: "notes/first.md", properties: {} });
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const cancelled = new AbortController();
    const second = f.adapter.create({ title: "Second", body: "", path: "notes/second.md", properties: {} }, cancelled.signal);
    const third = f.adapter.update(base, { body: "After first\n" });

    cancelled.abort(new DOMException("Cancelled", "AbortError"));
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    await Promise.resolve();
    expect(update).not.toHaveBeenCalled();

    f.replica.confirmAll();
    await first;
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    f.replica.confirmAll();
    expect((await third).body).toBe("After first\n");
    expect(create).toHaveBeenCalledTimes(1);
  });
});
