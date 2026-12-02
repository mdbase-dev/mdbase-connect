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

  it("projects a remote edit and follows a rename under the same identity", async () => {
    const { note, replica } = await opened();
    const store = new NoteSessionStore();
    store.set("one.md", note);
    store.activate(note);
    replica.editElsewhere(note.snapshot.record.id, { body: "# Latest\n\nPeer edit" });
    await vi.waitFor(() => expect(note.document.body).toContain("Peer edit"));
    expect(note.reproject()).toBe(true);
    expect(note.draft).toMatchObject({ title: "Latest", body: "Peer edit" });
    replica.renameElsewhere("one.md", "two.md");
    await vi.waitFor(() => expect(note.document.path).toBe("two.md"));
    store.rekey("one.md", note);
    expect(store.get("two.md")).toBe(store.active);
    expect(store.has("one.md")).toBe(false);
    store.clear();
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
