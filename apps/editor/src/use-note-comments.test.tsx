import type { CollectionDescription } from "./connect-types";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { CollectionGateway, CreateNoteInput, NoteDocument, NoteSummary } from "./model";
import { NoteSession, type Draft } from "./note-session";
import { persistedBody } from "./note";
import { deferred } from "./test/private-grant-script";
import { NativeEditorGateway } from "./native-gateway";
import { closeNativeFixtures, readyFixture } from "./test/native-fixture";
import { act, renderHook, waitFor } from "./test/locale";
import { useNoteComments, type CommentSurface } from "./use-note-comments";

const description = { collectionId: "c1", contracts: [{ contractType: "record", id: "mdbase.comment", version: "1.0.0", implementations: [
  { typeName: "comment", typeVersion: 1, digest: "sha256:0", fields: { document: "document", in_reply_to: "in_reply_to", motivation: "motivation", target: "target", suggestion: "suggestion", status: "status", resolved_at: "resolved_at", resolved_by: "resolved_by", deleted_at: "deleted_at", modified_at: "modified_at", created_at: "created_at", created_by: "created_by" } },
] }] } as unknown as CollectionDescription;
const note = (path: string, types: string[], frontmatter: NoteSummary["frontmatter"], body?: string): NoteSummary =>
  ({ id: path, path, body, types, frontmatter, effectiveFrontmatter: frontmatter, revision: "r1", file: { path, name: path, folder: "", size: 0, mtime: "" } });
const document = (summary: NoteSummary, body: string): NoteDocument => ({ ...summary, body, revision: summary.revision ?? "r1" }) as NoteDocument;

function surface(selection?: { from: number; to: number }) {
  return { sessionFor: () => undefined, panelOpen: true, openPanel: vi.fn<() => void>(), canWrite: true, selection: () => selection, applyBody: vi.fn((_body: string, _against: string) => true) } satisfies CommentSurface;
}

function setup(notes: NoteSummary[], draft: Draft, gateway: Partial<CollectionGateway> = {}, on = surface()) {
  const indexController = { create: vi.fn(), upsert: vi.fn() };
  const create = vi.fn(async (input: CreateNoteInput) => document(note(input.path, ["comment"], input.properties as NoteSummary["frontmatter"]), input.body));
  const collection = { create, peopleDirectory: async () => ({ me: { status: "unlinked" }, people: [] }), ...gateway } as unknown as CollectionGateway;
  const hook = renderHook(() => useNoteComments({
    gateway: collection,
    description, notes, path: "notes/a.md", draft, markdown: notes.find(note => note.path === "notes/a.md")?.body ?? persistedBody(draft.title, draft.body, draft.source), indexController, surface: on,
  }));
  return { ...hook, create, indexController, on };
}

describe("useNoteComments", () => {
  it("is unavailable in a collection without a comment type", () => {
    const options = { gateway: {} as CollectionGateway, description: { contracts: [] } as unknown as CollectionDescription, notes: [], path: "notes/a.md", draft: undefined, markdown: undefined, indexController: { create: vi.fn(), upsert: vi.fn() }, surface: surface() };
    const { result } = renderHook(() => useNoteComments(options));
    expect(result.current.available).toBe(false);
    expect(result.current.canWrite).toBe(false);
  });

  it("anchors a new comment in the stored body, past the heading the editor shows as the title", async () => {
    const draft: Draft = { title: "Alpha", body: "One two three.", source: { kind: "heading" } };
    const { result, create, indexController, on } = setup([note("notes/a.md", ["note"], {}, "# Alpha\n\nOne two three.")], draft, {}, surface({ from: 4, to: 7 }));
    act(() => result.current.start());
    expect(on.openPanel).toHaveBeenCalled();
    expect(result.current.pending).toEqual({ quote: "two" });
    let outcome;
    await act(async () => { outcome = await result.current.submit("  Why two?  "); });
    expect(outcome).toEqual({ ok: true });
    expect(result.current.pending).toBeNull();
    const input = create.mock.calls[0]![0];
    expect(input).toMatchObject({ type: "comment", body: "Why two?", title: "", titleField: "document" });
    expect(input.path).toMatch(/^comments\/.+\.md$/);
    expect(input.properties).toMatchObject({
      document: "[[notes/a]]", motivation: "commenting", status: "open",
      target: { quote: { exact: "two" }, text_position: { start: 13, end: 16 } },
    });
    expect(input.properties).not.toHaveProperty("created_by");
    expect(indexController.create).toHaveBeenCalledWith(expect.objectContaining({ path: input.path }));
  });

  it("shows an open thread where its passage is in the editor's text, reading a body the index lacks", async () => {
    const draft: Draft = { title: "Alpha", body: "One two three.", source: { kind: "heading" } };
    const comment = note("comments/1.md", ["comment"], { document: "[[notes/a]]", motivation: "commenting", status: "open", created_at: "2026-11-10T00:00:00Z", target: { quote: { exact: "two" }, text_position: { basis: { profile: "markdown-body", hash: "sha256:0" }, unit: "unicode_code_point", start: 13, end: 16 } } });
    const read = vi.fn(async () => document(comment, "Why two?"));
    const { result } = setup([note("notes/a.md", ["note"], {}), comment], draft, { read });
    await waitFor(() => expect(result.current.threads[0]?.thread.root.text).toBe("Why two?"));
    expect(read).toHaveBeenCalledTimes(1);
    expect(result.current.editor.commentAnchors).toMatchObject([{ id: "comments/1.md", target: { quote: { exact: "two" }, text_position: { start: 4, end: 7 } } }]);
    expect(result.current.threads[0]!.at).toEqual({ from: 13, to: 16 });
  });

  it("resolves a comment against what is stored now", async () => {
    const draft: Draft = { title: "Alpha", body: "One two three.", source: { kind: "frontmatter", field: "title" } as Draft["source"] };
    const comment = note("comments/1.md", ["comment"], { document: "[[notes/a]]", motivation: "commenting", status: "open", created_at: "2026-11-10T00:00:00Z" }, "Whole note");
    const update = vi.fn(async (base: NoteDocument, change: { patch?: object }) => ({ ...base, frontmatter: { ...base.frontmatter, ...change.patch }, effectiveFrontmatter: { ...base.frontmatter, ...change.patch } }) as NoteDocument);
    const { result, indexController } = setup([note("notes/a.md", ["note"], {}), comment], draft, { read: async () => document(comment, "Whole note"), update: update as never });
    await waitFor(() => expect(result.current.threads).toHaveLength(1));
    await act(async () => { expect(await result.current.change(result.current.threads[0]!.thread.root, { kind: "resolve" })).toEqual({ ok: true }); });
    expect(update.mock.calls[0]![1].patch).toMatchObject({ status: "resolved" });
    expect(indexController.upsert).toHaveBeenCalledWith(expect.objectContaining({ path: "comments/1.md" }));
  });

  it("makes a suggested edit in the body the editor shows, and resolves it as accepted", async () => {
    const draft: Draft = { title: "Alpha", body: "One two three.", source: { kind: "heading" } };
    const suggestion = note("comments/1.md", ["comment"], { document: "[[notes/a]]", motivation: "editing", status: "open", created_at: "2026-11-10T00:00:00Z", target: { quote: { exact: "two" } }, suggestion: { replacement: "2" } }, "");
    const update = vi.fn(async (base: NoteDocument, _change: { patch?: object }) => base);
    const { result, on } = setup([note("notes/a.md", ["note"], {}), suggestion], draft, { read: async () => document(suggestion, ""), update: update as never });
    await waitFor(() => expect(result.current.threads).toHaveLength(1));
    await act(async () => { expect(await result.current.accept(result.current.threads[0]!)).toEqual({ ok: true }); });
    expect(on.applyBody).toHaveBeenCalledWith("One 2 three.", "# Alpha\n\nOne two three.");
    expect(update.mock.calls[0]![1]).toMatchObject({ patch: { status: "resolved", suggestion: { outcome: "accepted" } } });
  });
});

it.each(["closed", "open", "local typing", "peer typing", "peer saved before submission"] as const)("withdraws the comment as one record write with the comment %s", async mode => {
  const path = "comments/one.md";
  const fixture = await readyFixture({ rooms: true }, replica => {
    replica.seed({ path: "notes/a.md", body: "The commented note" });
    replica.seed({ path, body: "Comment", types: ["comment"], frontmatter: { type: "comment", created_at: "2026-12-01T00:00:00Z", document: "[[notes/a]]", motivation: "commenting", status: "open" } });
  });
  onTestFinished(closeNativeFixtures);
  const gateway = new NativeEditorGateway(fixture.mdbase, fixture.connection);
  const observer = await fixture.replica.client();
  onTestFinished(() => { gateway.dispose(); observer.close(); });
  const peer = mode === "peer typing" && await fixture.replica.client();
  const checkpoint = deferred<void>();
  if (peer) {
    const submit = peer.submit.bind(peer);
    vi.spyOn(peer, "submit").mockImplementation(async (...args) => {
      if (args[1]?.room) await checkpoint.promise;
      return submit(...args);
    });
    onTestFinished(() => checkpoint.resolve());
  }
  const editingGateway = peer ? new NativeEditorGateway(fixture.mdbase, { ...fixture.connection, records: peer, files: peer.files }) : gateway;
  const lease = mode === "closed" ? undefined : await editingGateway.openNote(path);
  const session = lease && new NoteSession(lease, () => []);
  onTestFinished(() => { session?.release(); if (peer) { editingGateway.dispose(); peer.close(); } });
  if (lease) await waitFor(() => expect(lease.session.getSnapshot().room?.status).toBe("live"));
  const notes = await Promise.all(["notes/a.md", path].map(path => gateway.read(path)));
  const targetBefore = await observer.get({ path: "notes/a.md" }, { include: { body: true } });
  const hook = renderHook(() => useNoteComments({
    gateway, description, notes, path: "notes/a.md", draft: { title: "a", body: "The commented note", source: { kind: "path", title: "a" } },
    markdown: "The commented note", indexController: { create: vi.fn(), upsert: vi.fn() },
    surface: { ...surface(), sessionFor: () => peer ? undefined : session }
  }));
  const root = hook.result.current.threads[0]!.thread.root;
  const update = vi.spyOn(gateway, "update");
  if (mode === "peer saved before submission") {
    const native = NativeEditorGateway.prototype.update.bind(gateway);
    update.mockImplementationOnce(async (base, change) => {
      await (await observer.update(base.id!, { body: "Peer checkpoint" })).confirmed;
      return native(base, change);
    });
  }
  if (mode === "local typing" || mode === "peer typing") session!.setBody("Comment with more text");
  await act(async () => {
    const result = await hook.result.current.change(root, { kind: "withdraw" });
    if (mode === "peer saved before submission") expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/changed/i) });
    else expect(result).toEqual({ ok: true });
  });
  expect(update).toHaveBeenCalledOnce();
  const read = () => observer.get({ path }, { include: { body: true } });
  const withdrawal = await read();
  expect(await observer.get({ path: "notes/a.md" }, { include: { body: true } })).toMatchObject({ revision: targetBefore.revision, body: targetBefore.body });
  if (mode === "peer saved before submission") {
    expect(withdrawal.frontmatter.deleted_at).toBeUndefined();
    expect(withdrawal.body).toBe("Peer checkpoint");
    return;
  }
  expect(withdrawal.frontmatter.deleted_at).toEqual(expect.any(String));
  expect(withdrawal.body).toBe("");
  checkpoint.resolve();
  if (lease) await act(async () => { expect((await lease.session.flush()).ok).toBe(true); });
  const record = await read();
  expect(record.frontmatter.deleted_at).toBe(withdrawal.frontmatter.deleted_at);
  const expected = mode === "peer typing" ? " with more text" : "";
  expect(record.body).toBe(expected);
  if (session) expect(session.markdown).toBe(expected);
  expect(await observer.get({ path: "notes/a.md" }, { include: { body: true } })).toMatchObject({ revision: targetBefore.revision, body: targetBefore.body });
});

for (const rooms of [true, false]) {
  it.each(["moved and replaced", "revised in place"] as const)(`refuses both writes when the clicked suggestion is %s with rooms = ${rooms}`, async race => {
    const path = "comments/edit.md";
    const archive = "comments/archived.md";
    const notePath = "notes/a.md";
    const proposal = { document: "[[notes/a]]", created_at: "2026-12-01T00:00:00Z", status: "open",
      motivation: "editing", target: { quote: { exact: "two" } }, suggestion: { replacement: "2" } };
    const fixture = await readyFixture({ rooms }, replica => {
      replica.seed({ path: notePath, body: "One two three." });
      for (const file of [path, "comments/other.md"]) {
        replica.seed({ path: file, body: "Change two", types: ["comment"], frontmatter: proposal });
      }
    });
    const gateway = new NativeEditorGateway(fixture.mdbase, fixture.connection);
    const reader = await fixture.replica.client();
    const lease = await gateway.openNote(notePath);
    const session = new NoteSession(lease, () => []);
    onTestFinished(() => { session.release(); gateway.dispose(); reader.close(); closeNativeFixtures(); });
    await waitFor(() => expect(session.roomReady).toBe(true));
    const clicked = await gateway.read(path);
    const notes = [session.document, clicked];
    const applyBody = vi.fn((body: string) => { session.edit({ ...session.draft, body }); return true; });
    const hook = renderHook(() => useNoteComments({ gateway, description, notes, path: notePath, draft: session.draft,
      markdown: session.markdown, indexController: { create: vi.fn(), upsert: vi.fn() }, surface: { ...surface(), applyBody }
    }));
    const read = gateway.read.bind(gateway);
    const gate = deferred<void>();
    vi.spyOn(gateway, "read").mockImplementationOnce(async path => { await gate.promise; return read(path); });
    const update = vi.spyOn(gateway, "update");
    const accepting = hook.result.current.accept(hook.result.current.threads[0]!);
    try {
      if (race === "moved and replaced") {
        await (await reader.rename(await reader.get({ path }), archive)).confirmed;
        // Even identical Markdown at the old path belongs to a different id.
        await (await reader.rename(await reader.get({ path: "comments/other.md" }), path)).confirmed;
      } else {
        await (await reader.update(clicked.id!, { patch: { suggestion: { replacement: "Second choice" } } })).confirmed;
      }
    } finally { gate.resolve(); }
    expect(await accepting).toEqual({ ok: false, message: "This item changed elsewhere. Review the latest version before trying again." });
    expect(applyBody).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    const latest = await reader.get({ path });
    if (race === "moved and replaced") {
      expect(latest.id).not.toBe(clicked.id);
      expect(latest.revision).toBe(clicked.revision);
      expect((await reader.get({ path: archive })).frontmatter.status).toBe("open");
    } else expect(latest.frontmatter.suggestion).toEqual({ replacement: "Second choice" });
    expect(latest.frontmatter.status).toBe("open");
    expect((await reader.get({ path: notePath }, { include: { body: true } })).body).toBe("One two three.");
  });
}

it("conditions a local Withdraw on the single writer's checkpoint after verifying the clicked revision", async () => {
  const path = "comments/current.md";
  const fixture = await readyFixture({ rooms: true }, replica => {
    replica.seed({ path: "notes/a.md", body: "Commented note" });
    replica.seed({ path, body: "Comment", types: ["comment"], frontmatter: {
      document: "[[notes/a]]", created_at: "2026-12-01T00:00:00Z", status: "open", motivation: "commenting"
    } });
  });
  const gateway = new NativeEditorGateway(fixture.mdbase, fixture.connection);
  const reader = await fixture.replica.client();
  const lease = await gateway.openNote(path);
  const session = new NoteSession(lease, () => []);
  onTestFinished(() => { session.release(); gateway.dispose(); reader.close(); closeNativeFixtures(); });
  await waitFor(() => expect(lease.session.getSnapshot().room?.status).toBe("live"));
  const clicked = await gateway.read(path);
  const target = await gateway.read("notes/a.md");
  const update = vi.spyOn(gateway, "update");
  const hook = renderHook(() => useNoteComments({ gateway, description, notes: [target, clicked], path: target.path,
    draft: { title: "a", body: target.body!, source: { kind: "path", title: "a" } }, markdown: target.body,
    indexController: { create: vi.fn(), upsert: vi.fn() }, surface: { ...surface(), sessionFor: () => session }
  }));
  session.setBody("Comment with more text");
  expect(await hook.result.current.change(hook.result.current.threads[0]!.thread.root, { kind: "withdraw" })).toEqual({ ok: true });
  expect(update).toHaveBeenCalledOnce();
  const [base, change] = update.mock.calls[0]!;
  expect(base).toMatchObject({ id: clicked.id, body: "Comment with more text" });
  expect(base.revision).not.toBe(clicked.revision);
  expect(change).toMatchObject({ body: "", patch: { deleted_at: expect.any(String) } });
  expect(await reader.get({ path }, { include: { body: true } })).toMatchObject({ body: "", frontmatter: { deleted_at: expect.any(String) } });
  expect((await reader.get({ path: target.path })).revision).toBe(target.revision);
});
