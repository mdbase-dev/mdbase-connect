import { afterEach, describe, expect, it, vi } from "vitest";
import { NoteSession, NoteSessionStore } from "./note-session";
import { NativeEditorGateway } from "./native-gateway";
import { closeNativeFixtures, readyFixture } from "./test/native-fixture";
import { gatewayError } from "./gateway";

afterEach(closeNativeFixtures);

async function opened(body = "# One\n\nBody\n", frontmatter = {}) {
  const f = await readyFixture({}, replica => replica.seed({ path: "one.md", body, frontmatter }));
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  const note = new NoteSession(await gateway.openNote("one.md"), () => []);
  return { ...f, gateway, note };
}

describe("note sessions", () => {
  it("identifies missing required fields without exposing the field or the refusal text", async () => {
    const { note, replica } = await opened();
    replica.failNextWrite({ code: "invalid_record", recovery: "fix_request", message: "private", reason: "private",
      issues: [{ severity: "error", code: "schema_required", message: "private", details: { location: "/private" } }] });
    note.edit({ ...note.draft, body: "Draft" });
    expect(await note.save()).toMatchObject({ ok: false });
    expect(note.saveReason).toBe("schema_required");
    note.release();
  });

  it("saves a heading title and body to the replica", async () => {
    const { note, gateway } = await opened();
    note.edit({ ...note.draft, title: "Changed", body: "Draft" });
    expect(note.dirty).toBe(true);
    await note.flush();
    expect((await gateway.read("one.md")).body).toBe("# Changed\n\nDraft");
    expect(note.dirty).toBe(false);
    note.release();
  });

  it("keeps a heading-less body's source", async () => {
    const { note, gateway } = await opened("", { title: "Task" });
    note.edit({ ...note.draft, body: "Only text" });
    await note.flush();
    expect((await gateway.read("one.md")).body).toBe("Only text");
    note.release();
  });

  it("preserves sibling fields when changing a nested display name", async () => {
    const { note, gateway } = await opened("", { profile: { name: "Ada", timezone: "Europe/London" } });
    note.edit({ title: "Augusta", body: "", source: { kind: "frontmatter", field: "/profile/name" } });
    await note.flush();
    expect((await gateway.read("one.md")).frontmatter.profile).toEqual({ name: "Augusta", timezone: "Europe/London" });
    note.release();
  });

  it("hands over a held field when its displayed values still match", async () => {
    const { note, replica } = await opened("Body", { details: { score: 1, status: "open" } });
    const against = note.snapshot.record;
    replica.editElsewhere(against.id, { body: "Peer body", frontmatter: { details: { status: "open", score: JSON.parse("1.0") } } });
    await vi.waitFor(() => expect(note.snapshot.record.body).toBe("Peer body"));
    try {
      expect(note.handoffFields({ details: { score: 2, status: "open" } }, against.frontmatter)).toBeUndefined();
      await note.flush();
      expect(note.snapshot.record).toMatchObject({ body: "Peer body", frontmatter: { details: { score: 2, status: "open" } } });
    } finally { note.release(); }
  });

  it("saves a held field alongside a peer's edit to another field", async () => {
    const { note, replica, gateway } = await opened("Body", { topic: "Old" });
    const against = note.snapshot.record;
    replica.editElsewhere(against.id, { frontmatter: { author: "Peer" } });
    await vi.waitFor(() => expect(note.snapshot.record.frontmatter.author).toBe("Peer"));
    try {
      note.handoffFields({ topic: "Mine" }, against.frontmatter);
      await note.flush();
      expect((await gateway.read("one.md")).frontmatter).toMatchObject({ topic: "Mine", author: "Peer" });
    } finally { note.release(); }
  });

  it("flushes typing that arrives after the SDK captures its first write", async () => {
    const { note, client, gateway } = await opened();
    const dispatch = client.update.bind(client);
    vi.spyOn(client, "update").mockImplementationOnce((...args) => {
      note.setBody("Later typing");
      return dispatch(...args);
    });
    note.setBody("First edit");
    await note.flush();
    expect((await gateway.read("one.md")).body).toBe("Later typing");
    note.release();
  });

  it.each(["title", "property"] as const)("saves the later %s edit when confirmation omits inline records", async field => {
    const f = await readyFixture({}, r => r.seed({ path: "one.md", types: ["note"], body: "Body",
      frontmatter: { title: "Original title", topic: "Original topic" } }));
    const gateway = new NativeEditorGateway(f.mdbase, f.connection);
    const note = new NoteSession(await gateway.openNote("one.md"), () => [
      { name: "note", extensions: {}, schema: {}, collection: { display: { name_field: "title" } } }
    ]);
    const edit = (value: string) => {
      if (field === "title") note.edit({ ...note.draft, title: value });
      else expect(note.handoffFields({ topic: value }, note.snapshot.frontmatter)).toBeUndefined();
    };
    // The browser-local runtime confirms the submit with its record, then
    // answers the separate lookup for that mutation with status alone.
    const update = f.client.update.bind(f.client);
    vi.spyOn(f.client, "update").mockImplementationOnce((ref, change, options) =>
      update(ref, change, { ...options, wait: "confirmed" }));
    const lookup = f.client.awaitReceipt.bind(f.client);
    vi.spyOn(f.client, "awaitReceipt").mockImplementationOnce(async (...args) => {
      const { records: _records, ...confirmed } = await lookup(...args);
      edit("Later edit");
      return confirmed;
    });
    try {
      edit("First edit");
      await note.save();
      expect(note.reviewingDraft).toBe(false);
      const saved = await gateway.read("one.md");
      expect(saved.frontmatter[field === "title" ? "title" : "topic"]).toBe("Later edit");
      expect(saved.body).toBe("Body");
    } finally { note.release(); }
  });

  it("continues typing after its own confirmed write without an inline revision", async () => {
    const { note, client, gateway } = await opened("Base");
    const receipt = client.awaitReceipt.bind(client);
    vi.spyOn(client, "awaitReceipt").mockImplementationOnce(async (...args) => {
      const { records: _inline, ...confirmed } = await receipt(...args);
      note.setBody("Later typing");
      return confirmed;
    });
    try {
      note.setBody("First edit");
      await note.save();
      expect(note.snapshot.body).toBe("Later typing");
      expect(note.reviewingDraft).toBe(false);
      await note.flush();
      expect((await gateway.read("one.md")).body).toBe("Later typing");
    } finally { note.release(); }
  });

  it("marks later typing as unbacked when storing its newly confirmed base fails", async () => {
    const { note, client, gateway } = await opened("Original");
    const lease = await gateway.openNote("one.md");
    const receipt = client.awaitReceipt.bind(client);
    vi.spyOn(client, "awaitReceipt").mockImplementationOnce(async (...args) => {
      const confirmed = await receipt(...args);
      note.setBody("Later");
      await lease.session.keepDraft();
      expect(note.snapshot.checkpoint?.stored).toBe(true);
      vi.spyOn(IDBObjectStore.prototype, "add").mockImplementationOnce(() => {
        throw new DOMException("Draft storage full", "QuotaExceededError");
      });
      return confirmed;
    });
    try {
      note.setBody("First save");
      await note.save();
      expect(note.snapshot).toMatchObject({
        body: "Later", dirty: true, recovery: null,
        checkpoint: { baseBody: "First save", stored: false, problem: expect.objectContaining({ message: expect.any(String) }) }
      });
      expect((await gateway.read("one.md")).body).toBe("First save");
      await note.flush();
      expect((await gateway.read("one.md")).body).toBe("Later");
    } finally {
      lease.release();
      note.release();
    }
  });

  it("projects a remote edit and follows a rename under the same identity", async () => {
    const { note, replica } = await opened();
    const store = new NoteSessionStore();
    store.set(note);
    store.activate(note);
    replica.editElsewhere(note.snapshot.record.id, { body: "# Latest\n\nPeer edit" });
    await vi.waitFor(() => expect(note.document.body).toContain("Peer edit"));
    expect(note.reproject()).toBe(true);
    expect(note.draft).toMatchObject({ title: "Latest", body: "Peer edit" });
    replica.renameElsewhere("one.md", "two.md");
    await vi.waitFor(() => expect(note.document.path).toBe("two.md"));
    expect(store.get("two.md")).toBe(store.active);
    expect(store.has("one.md")).toBe(false);
    store.clear();
  });

  it("updates the file-name title when a heading-less note moves", async () => {
    const { note, replica } = await opened("Body without a heading");
    expect(note.draft.title).toBe("one");
    replica.renameElsewhere("one.md", "renamed.md");
    await vi.waitFor(() => expect(note.document.path).toBe("renamed.md"));
    note.reproject(true);
    expect(note.draft.title).toBe("renamed");
    expect(note.draft.body).toBe("Body without a heading");
    note.release();
  });

  it("keeps the focused and dirty notes and releases a hidden lease after saving", async () => {
    const { note, gateway, replica } = await opened();
    replica.seed({ path: "two.md", body: "Other" });
    const other = new NoteSession(await gateway.openNote("two.md"), () => []);
    const store = new NoteSessionStore();
    store.set(note);
    store.set(other);
    store.activate(note);
    store.releaseHidden(["two.md"]);
    other.setBody("Background text");
    store.releaseHidden([]);
    expect(store.get("two.md")).toBe(other);
    await other.flush();
    store.releaseHidden([]);
    expect(store.has("two.md")).toBe(false);
    expect(() => other.setBody("Late delivery")).toThrow();
    expect(store.get("one.md")).toBe(note);
    store.clear();
  });

  it("follows a field change under a body draft, but asks about a disjoint change under a field draft", async () => {
    const { note, replica } = await opened("Base", { topic: "before" });
    note.setBody("Draft");
    replica.editElsewhere(note.snapshot.record.id, { frontmatter: { topic: "remote" } });
    await vi.waitFor(() => expect(note.document.frontmatter.topic).toBe("remote"));
    expect(note.saveState).toBe("waiting");
    await note.flush();
    note.patchFrontmatter({ title: "Mine" });
    replica.editElsewhere(note.snapshot.record.id, { frontmatter: { topic: "elsewhere" } });
    await vi.waitFor(() => expect(note.saveState).toBe("conflict"));
    note.resolve("mine");
    await note.flush();
    expect(note.document.frontmatter).toEqual({ topic: "elsewhere", title: "Mine" });
    note.release();
  });

  it("stops a dependent command when a checkpointed device write still owns the pending receipt", async () => {
    const { note, client, replica } = await opened();
    replica.setOnline(false);
    vi.spyOn(client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
    const update = vi.spyOn(client, "update");
    note.setBody("Offline edit");
    await expect(note.flush()).rejects.toThrow("Check whether this change went through");
    expect(note.snapshot).toMatchObject({ state: "saved_on_device", dirty: true, recovery: { mutationId: expect.any(String) } });
    expect(note.document.pendingSync).toBe(true);
    expect(update).toHaveBeenCalledOnce();
    note.release();
  });

  it("refuses a dependent operation after typing back to the old body with a write outstanding", async () => {
    const { note, replica, client } = await opened("Original");
    replica.setOnline(false);
    vi.spyOn(client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
    note.setBody("Pending");
    await expect(note.save()).resolves.toMatchObject({ ok: true, saved: "on_device" });
    note.setBody("Original");
    expect(note.dirty).toBe(false);
    expect(note.snapshot.recovery?.mutationId).toBeTruthy();
    await expect(note.flush()).rejects.toThrow();
    note.release();
  });

  it("explains the SDK editing limit when a readable record is too large to open", async () => {
    const { gateway, replica, note } = await opened();
    replica.seed({ path: "large.md", body: "x".repeat(8 * 1024 * 1024 + 1) });
    await expect(gateway.openNote("large.md")).rejects.toSatisfy(error =>
      error.reason === "record_session_budget" && gatewayError(error) === "This note is too large or too many notes are open.");
    note.release();
  });

  it("keeps an admitted body in the session and checkpoint when a synced replica refuses its source size", async () => {
    const { note, replica } = await opened("Original");
    const body = "x".repeat(1024 * 1024 + 1);
    replica.failNextWrite({ code: "invalid_request", reason: "record_too_large", recovery: "fix_request", message: "Source exceeds 1 MiB" });
    note.setBody(body);
    expect((await note.save()).ok).toBe(false);
    expect(note.snapshot.body === body).toBe(true);
    await vi.waitFor(() => expect(note.snapshot.checkpoint?.stored).toBe(true));
    expect(replica.allRecords[0].body).toBe("Original");
    note.release();
  });

  it("reports a refused write with its actionable field diagnostic", async () => {
    const { note, replica } = await opened();
    replica.failNextWrite({ code: "invalid_record", recovery: "fix_request",
      message: "Invalid", issues: [{ severity: "error", code: "schema_enum", message: "Choose a declared value", details: { location: "/status" } }] });
    note.setBody("Unsaved text");
    await expect(note.flush()).rejects.toSatisfy(error => gatewayError(error) === "status: Choose a declared value");
    expect(note.saveState).toBe("error");
    expect(note.snapshot.body).toBe("Unsaved text");
    note.release();
  });
});
