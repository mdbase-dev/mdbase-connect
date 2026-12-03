import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { App } from "./App";
import { NativeEditorGateway } from "./native-gateway";
import { noteWriter } from "./workspace-chunks";
import { closeNativeFixtures, readyFixture } from "./test/native-fixture";
import { act, fireEvent, render, waitFor, within } from "./test/locale";
import { NoteSession } from "./note-session";
import { liveRooms, joinRoom, roomText } from "@mdbase-dev/sdk/room";
import { deferred } from "./test/private-grant-script";
import { roomPeers } from "./note-room";
import type { CborValue, MdbaseClient, Peer } from "@mdbase-dev/sdk";

afterEach(closeNativeFixtures);

async function workspace(body = "# Original\n\nBody", seed?: Parameters<typeof readyFixture>[1]) {
  await noteWriter.preload();
  const f = await readyFixture({ rooms: true }, r => { seed?.(r); r.seed({ path: "one.md", body }); });
  async function mount(client: MdbaseClient) {
    const gateway = new NativeEditorGateway(f.mdbase, { ...f.connection, records: client, files: client.files });
    const opening = vi.spyOn(gateway, "openNote");
    const ui = render(<App gateway={gateway} />);
    const controls = within(ui.container);
    const body = await controls.findByRole("textbox", { name: "Note body" });
    const lease = await opening.mock.results[0].value;
    await waitFor(() => expect(lease.session.getSnapshot().room?.status).toBe("live"));
    await waitFor(() => expect(body).toHaveAttribute("contenteditable", "true"));
    const view = EditorView.findFromDOM(body)!;
    onTestFinished(() => { ui.unmount(); gateway.dispose(); });
    return { ...ui, controls, view, gateway, lease, session: lease.session };
  }
  return { ...f, mount };
}

async function writers() {
  const f = await workspace();
  const peer = await f.replica.client();
  onTestFinished(() => peer.close());
  const a = await f.mount(f.client);
  const b = await f.mount(peer);
  return { ...f, peer, a, b };
}

it("converges two Editor views before a save and undoes only the local insertion", async () => {
  const { a, b, replica } = await writers();
  act(() => {
    a.view.dispatch({ changes: { from: 0, insert: "A " } });
    b.view.dispatch({ changes: { from: 4, insert: " B" } });
  });
  await waitFor(() => {
    expect(a.view.state.doc.toString()).toBe("A Body B");
    expect(b.view.state.doc.toString()).toBe("A Body B");
  });
  expect(replica.allRecords[0].body).toBe("# Original\n\nBody");
  act(() => { expect(undo(a.view)).toBe(true); });
  await waitFor(() => expect(b.view.state.doc.toString()).toBe("Body B"));
  await waitFor(() => expect(replica.allRecords[0].body).toBe("# Original\n\nBody B"));
});

it("keeps a title edit, peer body typing and a field write on the same record", async () => {
  const { a, b, replica } = await writers();
  act(() => {
    b.view.dispatch({ changes: { from: 4, insert: " text" } });
    fireEvent.change(a.container.querySelector(".title-input")!, { target: { value: "Renamed" } });
    b.session.patchFrontmatter({ topic: "Field" });
  });
  await waitFor(() => expect(b.container.querySelector(".title-input")!).toHaveValue("Renamed"));
  await waitFor(() => {
    expect(replica.allRecords[0].body).toBe("# Renamed\n\nBody text");
    expect(replica.allRecords[0].frontmatter.get("topic")).toBe("Field");
    expect(a.session.getSnapshot()).toMatchObject({ room: { status: "live" }, state: "saved" });
  });
});

it("publishes relative selections, moves a peer caret, and withdraws it on blur and leave", async () => {
  const { a, b } = await writers();
  const caret = () => b.container.querySelector(".cm-roomCaret");
  act(() => { a.view.focus(); a.view.dispatch({ selection: { anchor: 1 } }); });
  await waitFor(() => expect(caret()).toHaveTextContent("Editor"));
  expect(b.view.posAtDOM(caret()!)).toBe(1);
  act(() => a.view.dispatch({ selection: { anchor: 3 } }));
  await waitFor(() => expect(b.view.posAtDOM(caret()!)).toBe(3));
  act(() => a.view.contentDOM.blur());
  await waitFor(() => expect(caret()).toBeNull());
  act(() => { a.view.focus(); a.view.dispatch({ selection: { anchor: 2 } }); });
  await waitFor(() => expect(caret()).toBeTruthy());
  a.unmount();
  await waitFor(() => expect(caret()).toBeNull());
});

it("takes identity from the authenticated roster and uses only the selection from peer state", () => {
  const session = new Uint8Array(16).fill(23);
  const selection = { anchor: {}, head: {} };
  const peer: Peer = { session, account: "account-a", app: "Obsidian", state: { selection }, lastSeen: 1 };
  const names = (id: string) => id === "account-a" ? "Ada" : undefined;
  const expected = roomPeers([peer], names);
  expect(expected[0]).toMatchObject({ key: "17".repeat(16), name: "Ada", selection });
  expect(roomPeers([{ ...peer, state: { selection, name: "Imposter", color: "invented", session: "another" } }], names)).toEqual(expected);
  expect(roomPeers([{ ...peer, account: undefined }], names)[0].name).toBe("Obsidian");
  expect(roomPeers([{ ...peer, state: { selection: null } }], names)).toEqual([]);
});

it("hands an oversized checkpoint back as a draft, saves it once and rejoins in the same editor", async () => {
  const f = await workspace();
  const a = await f.mount(f.client);
  const update = vi.spyOn(f.client, "update");
  // The replica counts edits, the materialized body and room data against its entry limit.
  const extra = "x".repeat(370_000);
  const content = "Body" + extra;
  const handed: string[] = [];
  const stop = a.session.subscribe(() => {
    const s = a.session.getSnapshot();
    if (!s.room && s.dirty && !handed.length) handed.push(s.body);
  });
  try {
    act(() => a.view.dispatch({ changes: { from: 4, insert: extra }, selection: { anchor: 17 } }));
    await act(async () => { expect((await a.session.flush()).ok).toBe(true); });
    await waitFor(() => expect(a.session.getSnapshot().room?.status).toBe("live"));
    expect(handed).toEqual(["# Original\n\n" + content]);
    expect(update).toHaveBeenCalledTimes(1);
    expect(f.replica.allRecords[0].body).toBe("# Original\n\n" + content);
    expect(a.view.state.doc.toString()).toBe(content);
    expect(a.view.state.selection.main.head).toBe(17);
    act(() => a.view.dispatch({ changes: { from: 0, insert: "Again " } }));
    await waitFor(() => expect(f.replica.allRecords[0].body.startsWith("# Original\n\nAgain Body")).toBe(true));
    expect(update).toHaveBeenCalledTimes(1);
  } finally { stop(); }
});

it.each(["no room-v1", "oversized body", "offline", "Viewer", "16 rooms", "16 members"])("opens with ordinary editing for %s", async reason => {
  const { joinRoom } = await import("@mdbase-dev/sdk/room");
  const f = await readyFixture({ rooms: reason !== "no room-v1", role: reason === "Viewer" ? "viewer" : "editor" },
    r => r.seed({ path: "one.md", body: reason === "oversized body" ? "x".repeat(1024 * 1024 + 1) : "Original" }));
  const id = f.replica.allRecords[0].id;
  if (reason === "16 rooms" || reason === "16 members") {
    for (let i = 0; i < 16; i++) {
      const client = await f.replica.client();
      const record = reason === "16 rooms" ? f.replica.seed({ path: i + ".md" }).id : id;
      const room = await joinRoom(client, record);
      room.listen({ changed() {}, ended() {} });
      onTestFinished(() => { room.close(); return client.close(); });
    }
  }
  if (reason === "offline") {
    f.replica.setOnline(false);
    await waitFor(() => expect(f.client.status.connection).toBe("offline"));
  }
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  const lease = await gateway.openNote("one.md", id);
  onTestFinished(() => { lease.release(); gateway.dispose(); });
  await waitFor(() => expect(lease.session.getSnapshot().room).toBeNull());
  if (reason === "Viewer") {
    await expect(f.client.update(id, { body: "Viewer text" })).rejects.toMatchObject({ code: "forbidden" });
    expect((await gateway.describe()).operations).not.toContain("update");
    expect(f.replica.allRecords[0].body).toBe("Original");
    return;
  }
  lease.session.setBody("Ordinary edit");
  const result = await lease.session.flush();
  expect(result).toMatchObject({ ok: true, record: { body: "Ordinary edit" }, ...(reason === "offline" ? { saved: "on_device" } : {}) });
  if (reason === "offline") f.replica.setOnline(true);
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("Ordinary edit"));
});

it.each([
  { outcome: "reload", inFlight: true },
  { outcome: "reconnect", inFlight: true },
  { outcome: "reconnect", inFlight: false }
])("hands offline typing to the draft before $outcome (room checkpoint in flight: $inFlight)", async ({ outcome, inFlight }) => {
  const f = await workspace();
  const { connect } = await import("@mdbase-dev/sdk/thin-client");
  const transport = f.replica.connector();
  let reachable = true;
  const client = await connect({ app: { name: "Editor", version: "test" }, reconnect: { minDelayMs: 30, maxDelayMs: 100 },
    connector: { ...transport, open(...args) {
      if (!reachable) throw new Error("Replica link down");
      return transport.open(...args);
    } } });
  onTestFinished(() => client.close());
  const a = await f.mount(client);
  const update = vi.spyOn(client, "update");
  const body = "# Original\n\nReplacement text";
  if (inFlight) f.replica.stallConfirmations();
  act(() => a.view.dispatch({ changes: { from: 0, to: 4, insert: "text" } }));
  if (inFlight) await waitFor(() => expect(f.replica.allRecords[0].pending).toBe(true));
  act(() => {
    reachable = false;
    f.replica.dropConnections();
  });
  await waitFor(() => expect(client.link).not.toBe("open"));
  act(() => a.view.dispatch({ changes: { from: 0, insert: "Replacement " } }));
  await waitFor(() => expect(a.session.getSnapshot()).toMatchObject({
    room: null, body, checkpoint: { stored: true }
  }), { timeout: 8000 });
  expect(f.replica.allRecords[0].body).toBe(inFlight ? "# Original\n\ntext" : "# Original\n\nBody");
  if (outcome === "reload") {
    a.unmount();
    client.close();
    f.replica.stallConfirmations(false);
    const next = await f.replica.client();
    onTestFinished(() => next.close());
    const gateway = new NativeEditorGateway(f.mdbase, { ...f.connection, records: next, files: next.files });
    const ui = render(<App gateway={gateway} />);
    onTestFinished(() => { ui.unmount(); gateway.dispose(); });
    const review = await within(ui.container).findByRole("status", { name: "Unsaved draft found" });
    fireEvent.click(within(review).getByRole("button", { name: "Restore unsaved edits" }));
  } else {
    reachable = true;
    f.replica.stallConfirmations(false);
    await waitFor(() => expect(client.link).toBe("open"));
    await waitFor(() => expect(a.session.getSnapshot().room?.status).toBe("live"));
    expect(update).toHaveBeenCalledTimes(1);
  }
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe(body));
}, 20_000);

it("flushes an unsettled room save on an open link and rejoins after the log takes the draft", async () => {
  const f = await workspace();
  const a = await f.mount(f.client);
  f.replica.stallConfirmations();
  const update = vi.spyOn(f.client, "update");
  act(() => a.view.dispatch({ changes: { from: 4, insert: " first" } }));
  await waitFor(() => expect(f.replica.allRecords[0].pending).toBe(true));
  act(() => a.view.dispatch({ changes: { from: 10, insert: " second" } }));
  await waitFor(() => expect(a.session.getSnapshot()).toMatchObject({
    room: null, state: "saved_on_device", body: "# Original\n\nBody first second"
  }), { timeout: 12000 });
  f.replica.stallConfirmations(false);
  await waitFor(() => expect(a.session.getSnapshot().room?.status).toBe("live"));
  expect(update).toHaveBeenCalledTimes(1);
  expect(f.replica.allRecords[0].body).toBe("# Original\n\nBody first second");
}, 20_000);

function delayFirstJoin() {
  const gate = deferred<void>();
  const requests = vi.spyOn(liveRooms as typeof liveRooms & { join: typeof joinRoom }, "join")
    .mockImplementationOnce(async (...args) => {
      const room = await joinRoom(...args);
      await gate.promise;
      return room;
    });
  onTestFinished(() => gate.resolve());
  return { requests, resume: gate.resolve };
}

it("keeps the creation lease until the first join takes all buffered typing", async () => {
  const f = await workspace();
  const a = await f.mount(f.client);
  const join = delayFirstJoin();
  fireEvent.click(a.controls.getByRole("button", { name: "New note" }));
  const body = EditorView.findFromDOM(a.controls.getByRole("textbox", { name: "Note body" }))!;
  act(() => body.dispatch({ changes: { from: 0, insert: "T" } }));
  await waitFor(() => expect(join.requests).toHaveBeenCalledOnce());
  act(() => body.dispatch({ changes: { from: 1, insert: "he whole paragraph" } }));
  join.resume();
  await waitFor(() => expect(f.replica.allRecords.find(r => r.path === "Untitled.md")?.body).toBe("The whole paragraph"), { timeout: 3500 });
});

it.each(["# Alpha", "# Alpha\n", "# Alpha\r\n"])("separates the first body paragraph of %j and preserves both writers", async initial => {
  const f = await workspace(initial);
  const peer = await f.replica.client();
  onTestFinished(() => peer.close());
  const a = await f.mount(f.client);
  const b = await f.mount(peer);
  const newline = initial.includes("\r") ? "\r\n" : "\n";
  expect(f.replica.allRecords[0].body).toBe(initial);
  act(() => {
    a.view.dispatch({ changes: { from: 0, insert: "Alice" } });
    expect(b.view.state.doc.toString()).toBe("");
    b.view.dispatch({ changes: { from: 0, insert: "Bob" } });
  });
  await waitFor(() => {
    expect(a.view.state.doc.toString()).toMatch(/^(Alice\n\nBob|Bob\n\nAlice)$/);
    expect(b.view.state.doc.toString()).toBe(a.view.state.doc.toString());
    expect(f.replica.allRecords[0].body).toBe("# Alpha" + newline.repeat(2) + a.view.state.doc.sliceString(0, a.view.state.doc.length, newline));
  }, { timeout: 3000 });
  act(() => a.view.dispatch({ changes: { from: 0, to: a.view.state.doc.length } }));
  await waitFor(() => expect(b.view.state.doc.length).toBe(0));
  act(() => b.view.dispatch({ changes: { from: 0, insert: "New" } }));
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("# Alpha" + newline.repeat(2) + "New"));
});

it("preserves Unicode scalar values in the heading and in an explicit body replacement", async () => {
  const f = await workspace("# 😀e\u0301\n\nBody 😀e\u0301");
  const a = await f.mount(f.client);
  fireEvent.change(a.controls.getByRole("textbox", { name: "Note title" }), { target: { value: "😁e\u0308" } });
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("# 😁e\u0308\n\nBody 😀e\u0301"));
  const note = new NoteSession(a.lease, () => []);
  act(() => note.setBody("# 😁e\u0308\n\nBody 😁e\u0308"));
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("# 😁e\u0308\n\nBody 😁e\u0308"));
  expect(a.view.state.doc.toString()).toBe("Body 😁e\u0308");
  // These scalars have different high surrogates and the same low surrogate.
  act(() => note.setBody("# 😁e\u0308\n\nBody " + String.fromCodePoint(0x1fa01) + "e\u0308"));
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("# 😁e\u0308\n\nBody " + String.fromCodePoint(0x1fa01) + "e\u0308"));
});

it("stops observing the shared text when its Editor lease is released", async () => {
  const f = await workspace();
  const holder = new NativeEditorGateway(f.mdbase, f.connection);
  const keep = await holder.openNote("one.md");
  onTestFinished(() => { keep.release(); holder.dispose(); });
  await waitFor(() => expect(keep.session.getSnapshot().room?.status).toBe("live"));
  const text = roomText(keep.session.getSnapshot())!;
  const observe = vi.spyOn(text, "observe");
  const unobserve = vi.spyOn(text, "unobserve");
  const a = await f.mount(f.client);
  expect(observe.mock.calls.length).toBeGreaterThan(0);
  a.unmount();
  for (const [listener] of observe.mock.calls) expect(unobserve).toHaveBeenCalledWith(listener);
  text.insert(text.length, "!");
  await keep.session.flush();
  expect(f.replica.allRecords[0].body).toBe("# Original\n\nBody!");
});

it("offers Attach file only once the room can accept the reference", async () => {
  const f = await workspace();
  const join = delayFirstJoin();
  const mounted = f.mount(f.client);
  const controls = within(document.body);
  await waitFor(() => expect(join.requests).toHaveBeenCalledOnce());
  fireEvent.click(await controls.findByRole("button", { name: "More note actions" }));
  const attach = controls.getByRole("menuitem", { name: "Attach file…" });
  const click = vi.spyOn(HTMLInputElement.prototype, "click");
  try {
    fireEvent.click(attach);
    expect(click).not.toHaveBeenCalled();
    expect(attach).toBeDisabled();
  } finally { join.resume(); await mounted; }
  fireEvent.click(controls.getByRole("menuitem", { name: "Attach file…" }));
  await waitFor(() => expect(click).toHaveBeenCalledOnce());
});

type RoomPane = Awaited<ReturnType<Awaited<ReturnType<typeof workspace>>["mount"]>>;
type RoomCommand = "Delete" | "Duplicate" | "Move to…" | "Rename path";

async function runCommand(pane: RoomPane, action: RoomCommand) {
  if (action === "Rename path") {
    fireEvent.click(pane.controls.getByRole("button", { name: "one.md" }));
    const path = await pane.controls.findByRole("textbox", { name: "Markdown path" });
    fireEvent.change(path, { target: { value: "renamed.md" } });
    fireEvent.submit(path.closest("form")!);
    return;
  }
  fireEvent.click(pane.controls.getByRole("button", { name: "More note actions" }));
  fireEvent.click(pane.controls.getByRole("menuitem", { name: action }));
  if (action === "Move to…") {
    const dialog = within(await within(document.body).findByRole("dialog", { name: "Move note" }));
    fireEvent.click(dialog.getByRole("combobox", { name: "Destination folder" }));
    fireEvent.click(await within(document.body).findByRole("option", { name: "folder" }));
    fireEvent.click(dialog.getByRole("button", { name: "Move" }));
  }
}

const roomCommands: RoomCommand[] = ["Delete", "Duplicate", "Move to…", "Rename path"];
const commandPath = { Delete: "one.md", Duplicate: "one copy.md", "Move to…": "folder/one.md", "Rename path": "renamed.md" };

it.each(roomCommands)("uses the saved room text for immediate %s", async command => {
  const f = await workspace("Body", r => r.seed({ path: "folder/other.md", body: "Other", mtime: 1 }));
  const a = await f.mount(f.client);
  act(() => a.view.dispatch({ changes: { from: 4, insert: "!" } }));
  await runCommand(a, command);
  if (command === "Delete") {
    await waitFor(() => expect(f.replica.allRecords.some(r => r.path === "one.md")).toBe(false));
    fireEvent.click(await a.controls.findByRole("button", { name: "Undo" }));
  }
  await waitFor(() => expect(f.replica.allRecords.find(r => r.path === commandPath[command])?.body).toBe("Body!"));
});

it.each(roomCommands)("includes typing received during the room flush before %s", async command => {
  const f = await workspace("Body", r => r.seed({ path: "folder/other.md", body: "Other", mtime: 1 }));
  const a = await f.mount(f.client);
  const peer = await f.replica.client();
  onTestFinished(() => peer.close());
  const b = await f.mount(peer);
  const first = deferred<void>();
  const submit = f.client.submit.bind(f.client);
  let checkpoint = false;
  vi.spyOn(f.client, "submit").mockImplementation(async (...args) => {
    if (args[1]?.room) { checkpoint = true; await first.promise; }
    return submit(...args);
  });
  try {
    act(() => a.view.dispatch({ changes: { from: 4, insert: "!" } }));
    await runCommand(a, command);
    await waitFor(() => expect(checkpoint).toBe(true));
    act(() => b.view.dispatch({ changes: { from: 0, insert: "Peer " } }));
    await waitFor(() => expect(a.view.state.doc.toString()).toBe("Peer Body!"));
  } finally { first.resolve(); }
  if (command === "Delete") {
    await waitFor(() => expect(f.replica.allRecords.some(r => r.path === "one.md")).toBe(false));
    fireEvent.click(await a.controls.findByRole("button", { name: "Undo" }));
  }
  await waitFor(() => expect(f.replica.allRecords.find(r => r.path === commandPath[command])?.body).toBe("Peer Body!"), { timeout: 3500 });
});

it.each(roomCommands)("keeps a peer's text when the peer saves between flush and %s", async command => {
  const f = await workspace("Body", r => r.seed({ path: "folder/other.md", body: "Other", mtime: 1 }));
  const a = await f.mount(f.client);
  const afterFlush = vi.fn(() => {
    const id = a.session.getSnapshot().record.id;
    expect(f.replica.allRecords.find(r => r.id === id)?.body).toBe("Body!");
    f.replica.editElsewhere(id, { body: "A newer version" });
  });
  const gateway = a.gateway;
  if (command === "Delete") {
    const remove = gateway.delete.bind(gateway);
    vi.spyOn(gateway, "delete").mockImplementation(async (...args) => { afterFlush(); return remove(...args); });
  } else if (command === "Duplicate") {
    const copy = gateway.duplicate.bind(gateway);
    vi.spyOn(gateway, "duplicate").mockImplementation(async (...args) => { afterFlush(); return copy(...args); });
  } else {
    const move = gateway.rename.bind(gateway);
    vi.spyOn(gateway, "rename").mockImplementation(async (...args) => { afterFlush(); return move(...args); });
  }
  act(() => a.view.dispatch({ changes: { from: 4, insert: "!" } }));
  await runCommand(a, command);
  if (command === "Delete" || command === "Duplicate") {
    await a.controls.findByText(/changed after it was opened|changed elsewhere/i);
    expect(f.replica.allRecords.some(r => r.path === "one copy.md")).toBe(false);
    expect(f.replica.allRecords.find(r => r.path === "one.md")?.body).toBe("A newer version");
  } else {
    await waitFor(() => expect(f.replica.allRecords.find(r => r.path === commandPath[command])?.body).toBe("A newer version"));
  }
  expect(afterFlush).toHaveBeenCalledOnce();
});

it("both Editors show the last crossing write of one field", async () => {
  const f = await workspace("Body", r => r.seedType("book", { collection: { display: { name_field: "name" } } }));
  const id = f.replica.allRecords[0].id;
  f.replica.seed({ id, path: "one.md", types: ["book"], frontmatter: { name: "Original" }, body: "Body" });
  const a = await f.mount(f.client);
  const peer = await f.replica.client();
  onTestFinished(() => peer.close());
  const url = location.href;
  history.replaceState(null, "", "?server=https://second-device.example");
  const b = await f.mount(peer).finally(() => history.replaceState(null, "", url));
  const title = (pane: RoomPane) => pane.container.querySelector<HTMLTextAreaElement>(".title-input")!;
  expect(title(a)).toHaveValue("Original");
  const ready = deferred<void>();
  const submit = f.client.submit.bind(f.client);
  const delayed = vi.spyOn(f.client, "submit").mockImplementationOnce(async (...args) => {
    await ready.promise; return submit(...args);
  });
  try {
    fireEvent.change(title(a), { target: { value: "First" } });
    await waitFor(() => expect(delayed).toHaveBeenCalledOnce());
    fireEvent.change(title(b), { target: { value: "Second" } });
    await waitFor(() => expect(f.replica.allRecords[0]).toMatchObject({ pending: false, frontmatter: new Map([["name", "Second"]]) }));
  } finally { ready.resolve(); }
  await waitFor(() => {
    expect(f.replica.allRecords[0].frontmatter.get("name")).toBe("First");
    for (const pane of [a,b]) {
      expect(title(pane)).toHaveValue("First");
      expect(pane.session.getSnapshot().state).toBe("saved");
      expect(pane.controls.queryByRole("alert", { name: "Note changed elsewhere" })).toBeNull();
    }
  });
});

it("writes the creation buffer as an ordinary update if its joining lease is released", async () => {
  const f = await workspace();
  const a = await f.mount(f.client);
  const join = delayFirstJoin();
  const creation = deferred<Awaited<ReturnType<typeof a.gateway.openNote>>>();
  const open = a.gateway.openNote.bind(a.gateway);
  vi.spyOn(a.gateway, "openNote").mockImplementationOnce(async (...args) => {
    const lease = await open(...args);
    creation.resolve(lease);
    return lease;
  });
  const write = vi.spyOn(a.gateway, "update");
  fireEvent.click(a.controls.getByRole("button", { name: "New note" }));
  const view = EditorView.findFromDOM(a.controls.getByRole("textbox", { name: "Note body" }))!;
  act(() => view.dispatch({ changes: { from: 0, insert: "F" } }));
  const lease = await creation.promise;
  await waitFor(() => expect(join.requests).toHaveBeenCalledOnce());
  act(() => {
    view.dispatch({ changes: { from: 1, insert: "inish this note" } });
    lease.release();
  });
  try {
    await waitFor(() => expect(f.replica.allRecords.find(r => r.path === "Untitled.md")?.body).toBe("Finish this note"));
    expect(write).toHaveBeenCalledOnce();
  } finally { join.resume(); }
  await a.controls.findByRole("button", { name: "Untitled.md" });
});

it.each(["Attach file…", "Duplicate", "Delete"] as const)("handles %s while a dirty room is moving to the next anchor", async command => {
  const f = await workspace();
  const a = await f.mount(f.client);
  const id = a.session.getSnapshot().record.id;
  f.replica.editElsewhere(id, { frontmatter: { topic: "new anchor" } });
  await waitFor(() => expect(a.session.getSnapshot().frontmatter.topic).toBe("new anchor"));
  const client = f.client;
  const transport: { call(method: string, params: CborValue, options?: { signal?: AbortSignal }): Promise<CborValue> } = client;
  const send = transport.call.bind(client);
  const frames = vi.spyOn(transport, "call").mockImplementation((...args) => args[0] === "room_send" ? Promise.resolve(null) : send(...args));
  const resume = deferred<void>();
  const submit = client.submit.bind(client);
  vi.spyOn(client, "submit").mockImplementation(async (...args) => {
    if (args[1]?.room) await resume.promise;
    return submit(...args);
  });
  act(() => a.view.dispatch({ changes: { from: 4, insert: "!" } }));
  const peer = await f.replica.client();
  onTestFinished(() => peer.close());
  const joining = f.mount(peer);
  try {
    await waitFor(() => expect(a.session.getSnapshot().room?.status).toBe("moving"));
    if (command === "Attach file…") {
      fireEvent.click(a.controls.getByRole("button", { name: "More note actions" }));
      const attach = a.controls.getByRole("menuitem", { name: command });
      const click = vi.spyOn(HTMLInputElement.prototype, "click");
      expect(attach).toBeDisabled();
      fireEvent.click(attach);
      expect(click).not.toHaveBeenCalled();
    } else {
      await runCommand(a, command);
    }
  } finally { frames.mockRestore(); resume.resolve(); await joining; }
  if (command === "Delete") {
    await waitFor(() => expect(f.replica.allRecords.some(r => r.id === id)).toBe(false));
    fireEvent.click(await a.controls.findByRole("button", { name: "Undo" }));
  }
  const path = command === "Duplicate" ? "one copy.md" : "one.md";
  await waitFor(() => expect(f.replica.allRecords.find(r => r.path === path)?.body).toBe("# Original\n\nBody!"));
});

it("refuses Delete once when another write lands after the checked source read", async () => {
  const f = await workspace();
  const a = await f.mount(f.client);
  const id = a.session.getSnapshot().record.id;
  const remove = f.client.delete.bind(f.client);
  const deletion = vi.spyOn(f.client, "delete").mockImplementationOnce((...args) => {
    expect(f.replica.allRecords[0].body).toBe("# Original\n\nBody!");
    expect(args[1]?.ifRevision).toBe(a.session.getSnapshot().record.revision);
    f.replica.editElsewhere(id, { body: "Peer after read" });
    return remove(...args);
  });
  act(() => a.view.dispatch({ changes: { from: 4, insert: "!" } }));
  await runCommand(a, "Delete");
  await waitFor(() => expect(deletion).toHaveBeenCalledOnce());
  await expect(deletion.mock.results[0].value).resolves.toMatchObject({ receipt: { state: "rejected", problem: { code: "conflict" } } });
  expect(f.replica.allRecords[0]).toMatchObject({ id, body: "Peer after read" });
});

it.each(["# Alpha", "# Alpha\n", "# Alpha\r\n"])("a received first paragraph takes further typing without adding another separator in %j", async initial => {
  const f = await workspace(initial);
  const a = await f.mount(f.client);
  const peer = await f.replica.client();
  onTestFinished(() => peer.close());
  const b = await f.mount(peer);
  const newline = initial.endsWith("\r\n") ? "\r\n" : "\n";
  act(() => {
    a.view.dispatch({ changes: { from: 0, insert: "a" } });
    a.view.dispatch({ changes: { from: 1, insert: "b" } });
  });
  await waitFor(() => expect(b.view.state.doc.toString()).toBe("ab"));
  act(() => b.view.dispatch({ changes: { from: 2, insert: "c" } }));
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("# Alpha" + newline.repeat(2) + "abc"));
  expect(a.view.state.doc.toString()).toBe("abc");
});

it("preserves deliberate blank lines in a first paragraph and undoes only the local edit", async () => {
  const f = await workspace("# Alpha\r\n");
  const a = await f.mount(f.client);
  const peer = await f.replica.client();
  onTestFinished(() => peer.close());
  const b = await f.mount(peer);
  act(() => a.view.dispatch({ changes: { from: 0, insert: "First\n\nSecond" } }));
  await waitFor(() => expect(b.view.state.doc.toString()).toBe("First\n\nSecond"));
  act(() => b.view.dispatch({ changes: { from: b.view.state.doc.length, insert: "!" } }));
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("# Alpha\r\n\r\nFirst\r\n\r\nSecond!"));
  act(() => { expect(undo(a.view)).toBe(true); });
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("# Alpha\r\n\r\n!"));
});
