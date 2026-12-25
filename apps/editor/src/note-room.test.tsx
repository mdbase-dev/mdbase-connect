import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { Compartment, Transaction } from "@codemirror/state";
import { redo, undo } from "@codemirror/commands";
import { App } from "./App";
import { NativeEditorGateway } from "./native-gateway";
import { noteProperties, noteWriter } from "./workspace-chunks";
import { closeNativeFixtures, readyFixture } from "./test/native-fixture";
import { act, fireEvent, render, waitFor, within } from "./test/locale";
import { NoteSession } from "./note-session";
import { NOTE_SESSION_TIMEOUT_MS } from "./note";
import { liveRooms, joinRoom, roomText } from "@mdbase-dev/sdk/room";
import { deferred } from "./test/private-grant-script";
import { roomPeers, type EditorLease } from "./note-room";
import { mdbaseError, type CborValue, type MdbaseClient, type Peer } from "@mdbase-dev/sdk";
import { connect } from "@mdbase-dev/sdk/thin-client";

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

it("keeps both people's text with no choice when one of them loses the connection while typing (#2635)", async () => {
  const f = await workspace("# Original\n\nNorth paragraph\n\nSouth paragraph\n");
  const transport = f.replica.connector();
  let reachable = true;
  const client = await connect({ app: { name: "Editor", version: "test" }, reconnect: { minDelayMs: 30, maxDelayMs: 100 },
    connector: { ...transport, open(...args) {
      if (!reachable) throw new Error("Replica link down");
      return transport.open(...args);
    } } });
  onTestFinished(() => client.close());
  const peer = await connect({ app: { name: "Editor", version: "test" }, reconnect: { minDelayMs: 30, maxDelayMs: 100 }, connector: f.replica.connector() });
  onTestFinished(() => peer.close());
  const a = await f.mount(client);
  const b = await f.mount(peer);
  const states: unknown[] = [];
  a.session.subscribe(() => { const s = a.session.getSnapshot(); states.push([s.state, s.room?.status ?? null]); });
  const handover = { timeout: 8000 };
  act(() => { reachable = false; f.replica.dropConnections(); });
  await waitFor(() => expect(client.link).not.toBe("open"));
  await waitFor(() => expect(peer.link).toBe("open"), handover);
  await waitFor(() => expect(b.session.getSnapshot().room?.status).toBe("live"), handover);
  const north = a.view.state.doc.toString().indexOf("North paragraph") + "North paragraph".length;
  act(() => a.view.dispatch({ changes: { from: north, insert: " from A" } }));
  const south = b.view.state.doc.toString().indexOf("South paragraph") + "South paragraph".length;
  act(() => b.view.dispatch({ changes: { from: south, insert: " from B" } }));
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("# Original\n\nNorth paragraph\n\nSouth paragraph from B\n"), handover);
  await new Promise(resolve => setTimeout(resolve, NOTE_SESSION_TIMEOUT_MS + 500));
  reachable = true;
  const both = "# Original\n\nNorth paragraph from A\n\nSouth paragraph from B\n";
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe(both), handover);
  await waitFor(() => expect(a.session.getSnapshot()).toMatchObject({ state: "saved", room: { status: "live" } }), handover);
  expect(states.map(s => (s as [string])[0])).not.toContain("conflict");
  expect(a.view.state.doc.toString()).toBe("North paragraph from A\n\nSouth paragraph from B\n");
  expect(b.view.state.doc.toString()).toBe("North paragraph from A\n\nSouth paragraph from B\n");
}, 30_000);

it.each([
  { outcome: "reload", inFlight: true },
  { outcome: "reconnect", inFlight: true },
  { outcome: "reconnect", inFlight: false }
])("leaves offline typing in the room and keeps it on the device before $outcome (room checkpoint in flight: $inFlight)", async ({ outcome, inFlight }) => {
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
  const rooms: unknown[] = [];
  a.session.subscribe(() => rooms.push(a.session.getSnapshot().room?.status ?? null));
  const body = "# Original\n\nReplacement text";
  // Rejoining the room after a reconnect takes several link and replica round
  // trips: on a loaded runner more than 1 s.
  const handover = { timeout: 8000 };
  if (inFlight) f.replica.stallConfirmations();
  act(() => a.view.dispatch({ changes: { from: 0, to: 4, insert: "text" } }));
  if (inFlight) await waitFor(() => expect(f.replica.allRecords[0].pending).toBe(true));
  act(() => {
    reachable = false;
    f.replica.dropConnections();
  });
  await waitFor(() => expect(client.link).not.toBe("open"));
  act(() => a.view.dispatch({ changes: { from: 0, insert: "Replacement " } }));
  await waitFor(() => expect(a.session.getSnapshot()).toMatchObject({ room: { status: "live" }, checkpoint: { stored: true } }), handover);
  // Longer than the session is given to save: the room is not ended for it.
  await new Promise(resolve => setTimeout(resolve, NOTE_SESSION_TIMEOUT_MS + 500));
  expect(a.session.getSnapshot()).toMatchObject({ room: { status: "live" }, checkpoint: { stored: true } });
  expect(a.view.state.doc.toString()).toBe("Replacement text");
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
    await waitFor(() => expect(client.link).toBe("open"), handover);
    f.replica.stallConfirmations(false);
    await waitFor(() => expect(a.session.getSnapshot()).toMatchObject({ state: "saved", room: { status: "live" } }), handover);
    // The room saved its own text: the session never took it over.
    expect(update).not.toHaveBeenCalled();
    expect(rooms).not.toContain(null);
  }
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe(body), handover);
}, 30_000);

it("leaves a room alone while the browser is offline and its checkpoint is pending (#2635)", async () => {
  const f = await workspace();
  const client = await f.replica.client();
  onTestFinished(() => client.close());
  const a = await f.mount(client);
  const update = vi.spyOn(client, "update");
  const seen: unknown[] = [];
  a.session.subscribe(() => { const s = a.session.getSnapshot(); seen.push([s.state, s.room?.status ?? null]); });
  const handover = { timeout: 8000 };
  // What the application entry tells the client when the browser goes offline.
  const offline = (away: boolean) => act(() => (client as unknown as { setTransportDeferred(away: boolean): void }).setTransportDeferred(away));
  offline(true);
  f.replica.stallConfirmations();
  act(() => a.view.dispatch({ changes: { from: 0, insert: "Replacement " } }));
  await waitFor(() => expect(f.replica.allRecords[0].pending).toBe(true), handover);
  await waitFor(() => expect(a.session.getSnapshot()).toMatchObject({ room: { status: "live" }, checkpoint: { stored: true } }), handover);
  await new Promise(resolve => setTimeout(resolve, NOTE_SESSION_TIMEOUT_MS + 1500));
  expect(a.session.getSnapshot()).toMatchObject({ room: { status: "live" }, checkpoint: { stored: true } });
  act(() => a.view.dispatch({ changes: { from: 0, insert: "More " } }));
  f.replica.stallConfirmations(false);
  offline(false);
  await waitFor(() => expect(a.session.getSnapshot()).toMatchObject({ state: "saved", room: { status: "live" } }), handover);
  expect(update).not.toHaveBeenCalled();
  expect(seen.map(s => (s as [string, unknown])[1])).not.toContain(null);
  expect(seen.map(s => (s as [string])[0])).not.toContain("conflict");
  expect(f.replica.allRecords[0].body).toContain("More Replacement ");
}, 30_000);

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
  const reader = await f.replica.client();
  onTestFinished(() => reader.close());
  await waitFor(async () => expect((await reader.get({ path: "Untitled.md" }, { include: { body: true } })).body).toBe("The whole paragraph"), { timeout: 3500 });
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

it.each(["Attach file…", "Return selection", "Return after release", "Return during timeout", "Duplicate", "Delete"] as const)("handles %s while a dirty room is moving to the next anchor", async command => {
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
  const picker = vi.spyOn(HTMLInputElement.prototype, "click");
  const upload = vi.spyOn(a.gateway, "uploadFile");
  if (command === "Return selection" || command === "Return after release" || command === "Return during timeout") {
    fireEvent.click(a.controls.getByRole("button", { name: "More note actions" }));
    fireEvent.click(a.controls.getByRole("menuitem", { name: "Attach file…" }));
    await waitFor(() => expect(picker.mock.instances.some(input => input instanceof HTMLInputElement && input.type === "file")).toBe(true));
  }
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
    } else if (command === "Return selection" || command === "Return after release" || command === "Return during timeout") {
      const input = picker.mock.instances.find((element): element is HTMLInputElement => element instanceof HTMLInputElement && element.type === "file")!;
      fireEvent.change(input, { target: { files: [new File(["chosen"], "return.txt", { type: "text/plain" })] } });
      expect(upload).not.toHaveBeenCalled();
      if (command === "Return after release") act(() => a.lease.release());
      if (command !== "Return selection") {
        await a.controls.findByText("Couldn’t upload return.txt.", {}, { timeout: 6000 });
        expect(upload).not.toHaveBeenCalled();
        expect(f.replica.allRecords[0].body).not.toContain("return.txt");
        return;
      }
    } else {
      await runCommand(a, command);
    }
  } finally { frames.mockRestore(); resume.resolve(); await joining; }
  if (command === "Return selection") {
    await waitFor(async () => {
      const record = await peer.get({ path: "one.md" }, { include: { body: true } });
      expect(record.body?.split("[return.txt](<Attachments/return.txt>)")).toHaveLength(2);
    }, { timeout: 3500 });
    expect(upload).toHaveBeenCalledOnce();
    return;
  }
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

it("keeps a heading typed in the body in both open panes and replaces it from either title control", async () => {
  const f = await workspace("");
  const a = await f.mount(f.client);
  const peer = await f.replica.client();
  onTestFinished(() => peer.close());
  const b = await f.mount(peer);
  const typed = "# Alpha\n\nBody";
  for (let attempt = 0; attempt < 2; attempt++) {
    let expected = "";
    for (const ch of typed) {
      const pos = a.view.state.selection.main.head;
      act(() => a.view.dispatch({ changes: { from: pos, insert: ch }, selection: { anchor: pos + 1 }, userEvent: "input.type" }));
      expected += ch;
      expect(a.view.state.doc.toString()).toBe(expected);
      await waitFor(() => expect(b.view.state.doc.toString()).toBe(expected));
    }
    await waitFor(() => expect(f.replica.allRecords[0].body).toBe(typed));
    if (!attempt) {
      act(() => a.view.dispatch({ changes: { from: 0, to: typed.length } }));
      await waitFor(() => expect(b.view.state.doc.toString()).toBe(""));
    }
  }
  const reader = await f.replica.client();
  onTestFinished(() => reader.close());
  const later = await f.mount(reader);
  expect(later.container.querySelector(".title-input")).toHaveValue("Alpha");
  expect(later.view.state.doc.toString()).toBe("Body");
  fireEvent.change(a.container.querySelector(".title-input")!, { target: { value: "Named" } });
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("# Named\n\nBody"));
  for (const pane of [a, b, later]) expect(pane.container.querySelector<HTMLTextAreaElement>(".title-input")!).toHaveValue("Named");
  expect(a.view.state.doc.toString()).toBe("# Named\n\nBody");
  expect(b.view.state.doc.toString()).toBe("# Named\n\nBody");
  expect(later.view.state.doc.toString()).toBe("Body");
});

it.each(["start", "end"])("maps a local edit at the %s of a remote first paragraph in one dispatch", async edge => {
  const f = await workspace("# Alpha");
  const a = await f.mount(f.client);
  const peer = await f.replica.client();
  onTestFinished(() => peer.close());
  const b = await f.mount(peer);
  const view = b.view as unknown as { dispatchTransactions: (transactions: readonly Transaction[], editor: EditorView) => void };
  const dispatch = view.dispatchTransactions.bind(view);
  let combined = false;
  vi.spyOn(view, "dispatchTransactions").mockImplementation((transactions, editor) => {
    const remote = transactions.at(-1);
    if (combined || !remote?.docChanged || !remote.annotation(Transaction.remote)) return dispatch(transactions, editor);
    combined = true;
    const pos = remote.changes.mapPos(0, edge === "start" ? -1 : 1);
    const local = remote.state.update({ changes: { from: pos, insert: "B" }, selection: { anchor: pos + 1 }, userEvent: "input.type" });
    dispatch([...transactions, local], editor);
  });
  act(() => a.view.dispatch({ changes: { from: 0, insert: "A" } }));
  const body = edge === "start" ? "BA" : "AB";
  await waitFor(() => {
    expect(combined).toBe(true);
    expect(b.view.state.doc.toString()).toBe(body);
    expect(a.view.state.doc.toString()).toBe(body);
    expect(f.replica.allRecords[0].body).toBe("# Alpha\n\n" + body);
    expect(b.view.state.selection.main.head).toBe(body.indexOf("B") + 1);
  });
});

it.each(["\r\n", "\r\n\r\n"])("preserves CRLF through the first multiline paste, undo and redo after %j", async ending => {
  const f = await workspace("# Alpha" + ending);
  const a = await f.mount(f.client);
  act(() => a.view.dispatch({ changes: { from: 0, insert: "first\nsecond" }, userEvent: "input.paste" }));
  const prefix = "# Alpha\r\n\r\n";
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe(prefix + "first\r\nsecond"));
  act(() => expect(undo(a.view)).toBe(true));
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe(prefix));
  act(() => expect(redo(a.view)).toBe(true));
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe(prefix + "first\r\nsecond"));
});

it.each(["Delete", "Duplicate"] as const)("refuses %s when the watched revision is still absent from the clean pane", async command => {
  await unseenRoomCommand(command, false);
});
it.each(["Delete", "Duplicate"] as const)("refuses %s when its flush reads a revision still absent from the dirty pane", async command => {
  await unseenRoomCommand(command, true);
});

async function unseenRoomCommand(command: "Delete" | "Duplicate", dirty: boolean, releaseSoon = false) {
  const f = await workspace("Original");
  const a = await f.mount(f.client);
  const peer = await f.replica.client();
  onTestFinished(() => peer.close());
  const id = a.session.getSnapshot().record.id;
  // Deliver record watches and source reads independently of room-entry notifications.
  const transport = f.replica as unknown as { push(connection: unknown, event: string, ...rest: unknown[]): void };
  const push = transport.push.bind(transport);
  const entries: (() => void)[] = [];
  let holding = !dirty;
  vi.spyOn(transport, "push").mockImplementation((...args) => {
    if (holding && args[1] === "room_entry") entries.push(() => push(...args));
    else push(...args);
  });
  const replace = async () => { await (await peer.update(id, { body: "Peer version" })).confirmed; };
  if (dirty) {
    act(() => a.view.dispatch({ changes: { from: 8, insert: "!" } }));
    const read = f.client.get.bind(f.client);
    vi.spyOn(f.client, "get").mockImplementation(async (...args) => {
      if (!holding && !a.session.getSnapshot().dirty && f.replica.allRecords[0]?.body === "Original!" && new Error().stack?.includes("RecordSessionImpl.drive")) {
        holding = true;
        expect(a.view.state.doc.toString()).toBe("Original!");
        await replace();
      }
      return read(...args);
    });
  } else {
    await act(replace);
    await waitFor(() => expect(a.session.getSnapshot().record.body).toBe("Peer version"));
  }
  const action = vi.spyOn(a.gateway, command === "Delete" ? "delete" : "duplicate");
  const release = () => { holding = false; entries.splice(0).forEach(send => send()); };
  try {
    await runCommand(a, command);
    await waitFor(() => expect(entries.length).toBeGreaterThan(0));
    expect(a.view.state.doc.toString()).toBe(dirty ? "Original!" : "Original");
    if (releaseSoon) {
      expect(action).not.toHaveBeenCalled();
      act(release);
      await waitFor(() => expect(f.replica.allRecords.find(r => r.path === "one copy.md")?.body).toBe("Peer version"));
    } else {
      await a.controls.findByText(/This item changed elsewhere\. Review the latest version before trying again\./, {}, { timeout: 6000 });
      expect(action).not.toHaveBeenCalled();
      expect(f.replica.allRecords.find(r => r.id === id)?.body).toBe("Peer version");
      expect(f.replica.allRecords.some(r => r.path === "one copy.md")).toBe(false);
    }
  } finally { release(); }
}

it("copies the shown room text once the delayed entry reaches the pane", async () => {
  await unseenRoomCommand("Duplicate", false, true);
});

it("keeps a body-typed heading under the caret through hand-back and rejoin", async () => {
  const f = await workspace("");
  const a = await f.mount(f.client);
  const markdown = "# Body heading\n\n" + "x".repeat(370_000);
  act(() => a.view.dispatch({ changes: { from: 0, insert: markdown }, selection: { anchor: 5 } }));
  await act(async () => { expect((await a.session.flush()).ok).toBe(true); });
  await waitFor(() => expect(a.session.getSnapshot().room?.status).toBe("live"));
  expect(a.view.state.doc.toString() === markdown).toBe(true);
  expect(a.view.state.selection.main.head).toBe(5);
  act(() => a.view.dispatch({ changes: { from: 5, insert: "!" } }));
  await waitFor(() => expect(f.replica.allRecords[0].body.startsWith("# Bod!y heading\n\n")).toBe(true));
});

it("refuses a copy whose body matches but whose saved fields differ from the displayed fields", async () => {
  const f = await workspace("Original");
  const a = await f.mount(f.client);
  const resume = deferred<void>();
  const submit = f.client.submit.bind(f.client);
  vi.spyOn(f.client, "submit").mockImplementationOnce(async (...args) => { await resume.promise; return submit(...args); });
  const check = NoteSession.prototype.waitForShownContent;
  vi.spyOn(NoteSession.prototype, "waitForShownContent").mockImplementationOnce(function (this: NoteSession, note) {
    a.session.patchFrontmatter({ topic: "Not yet saved" });
    return check.call(this, note);
  });
  const copy = vi.spyOn(a.gateway, "duplicate");
  try {
    await runCommand(a, "Duplicate");
    await a.controls.findByText(/This item changed elsewhere\. Review the latest version before trying again\./, {}, { timeout: 6000 });
    expect(a.session.getSnapshot().frontmatter.topic).toBe("Not yet saved");
    expect(copy).not.toHaveBeenCalled();
    expect(f.replica.allRecords).toHaveLength(1);
  } finally { resume.resolve(); }
  await waitFor(() => expect(f.replica.allRecords[0].frontmatter.get("topic")).toBe("Not yet saved"));
});

async function checkRoomPanes(panes: RoomPane[], title: string, bodies: string[], markdown: string, client: MdbaseClient) {
  await waitFor(async () => {
    expect((await client.get(panes[0].session.getSnapshot().record.id, { include: { body: true } })).body === markdown).toBe(true);
    for (const [i, pane] of panes.entries()) {
      expect(pane.container.querySelector<HTMLTextAreaElement>(".title-input")!).toHaveValue(title);
      expect(pane.view.state.doc.toString() === bodies[i]).toBe(true);
    }
  }, { timeout: 12000 });
}

it.each([false, true])("keeps the restored heading editable after Undo and Redo (hand-back %s)", async handback => {
  const f = await workspace(handback ? "" : "Body");
  const a = await f.mount(f.client);
  const peer = await f.replica.client();
  onTestFinished(() => peer.close());
  const prose = handback ? "x".repeat(370_000) : "Body";
  const inserted = "# Ocean\n\n" + (handback ? prose : "");
  const markdown = "# Ocean\n\n" + prose;
  let handed = false;
  const stop = a.session.subscribe(() => { if (!a.session.getSnapshot().room) handed = true; });
  onTestFinished(stop);
  act(() => a.view.dispatch({ changes: { from: 0, insert: inserted }, userEvent: "input.type" }));
  await act(async () => { expect((await a.session.flush()).ok).toBe(true); });
  await waitFor(() => expect(a.session.getSnapshot().room?.status).toBe("live"));
  expect(handed).toBe(handback);
  const b = await f.mount(peer);
  const panes = [a, b];
  const original = handback ? "" : "Body";
  act(() => { expect(undo(a.view)).toBe(true); });
  await checkRoomPanes(panes, "one", [original, original], original, peer);
  act(() => { expect(redo(a.view)).toBe(true); });
  await checkRoomPanes(panes, "Ocean", [markdown, markdown], markdown, peer);
  fireEvent.change(b.container.querySelector<HTMLTextAreaElement>(".title-input")!, { target: { value: "Estuary" } });
  const renamed = "# Estuary\n\n" + prose;
  await checkRoomPanes(panes, "Estuary", [renamed, renamed], renamed, peer);
}, 40000);

it("follows a peer rename and reveals a heading displaced by another heading", async () => {
  const f = await workspace("Body");
  const a = await f.mount(f.client);
  const peer = await f.replica.client();
  onTestFinished(() => peer.close());
  const id = a.session.getSnapshot().record.id;
  await act(async () => { await (await peer.rename(await peer.get(id), "renamed.md")).confirmed; });
  await checkRoomPanes([a], "renamed", ["Body"], "Body", peer);
  const title = (p: RoomPane) => p.container.querySelector<HTMLTextAreaElement>(".title-input")!;
  fireEvent.change(title(a), { target: { value: "Ocean" } });
  await checkRoomPanes([a], "Ocean", ["# Ocean\n\nBody"], "# Ocean\n\nBody", peer);
  const b = await f.mount(peer);
  fireEvent.change(title(b), { target: { value: "Estuary" } });
  await checkRoomPanes([a, b], "Estuary", ["# Estuary\n\nBody", "Body"], "# Estuary\n\nBody", peer);
  act(() => a.view.dispatch({ changes: { from: 0, insert: "# New\n\n" } }));
  const body = "# New\n\n# Estuary\n\nBody";
  await checkRoomPanes([a, b], "New", [body, body], body, peer);
  await act(async () => { await (await peer.rename(await peer.get(id), "final.md")).confirmed; });
  await checkRoomPanes([a, b], "New", [body, body], body, peer);
  fireEvent.change(title(b), { target: { value: "First" } });
  const final = body.replace("New", "First");
  await checkRoomPanes([a, b], "First", [final, final], final, peer);
}, 35000);

it.each(["Duplicate", "Delete"] as const)("%s refuses while Advanced still displays unfinished text", async command => {
  const f = await workspace("Body");
  const id = f.replica.allRecords[0].id;
  const peer = await f.replica.client();
  onTestFinished(() => peer.close());
  await (await peer.update(id, { patch: { topic: "Old" } })).confirmed;
  const a = await f.mount(f.client);
  await noteProperties.preload();
  fireEvent.click(a.controls.getByRole("button", { name: "Note properties" }));
  fireEvent.click(await within(document.body).findByRole("tab", { name: "Advanced" }));
  const raw = EditorView.findFromDOM(await within(document.body).findByRole("textbox", { name: "Raw frontmatter JSON" }))!;
  const partial = '{"topic": "Old", "draft": ';
  act(() => raw.dispatch({ changes: { from: 0, to: raw.state.doc.length, insert: partial }, userEvent: "input.type" }));
  await act(async () => { await (await peer.update(id, { patch: { topic: "Peer" } })).confirmed; });
  await waitFor(() => expect(a.session.getSnapshot().frontmatter.topic).toBe("Peer"));
  const submit = vi.spyOn(a.gateway, command === "Duplicate" ? "duplicate" : "delete");
  await runCommand(a, command);
  await a.controls.findByText(/Recover the unsaved edits/);
  expect(submit).not.toHaveBeenCalled();
  expect(f.replica.allRecords.map(r => r.path)).toEqual(["one.md"]);
  expect((await peer.get(id)).frontmatter.topic).toBe("Peer");
  expect(raw.state.doc.toString()).toBe(partial);
});

const replacementSource = "---\ntopic: \"replacement\"\n---\n# Revised\n\nReplacement.";

async function prepareReplacement(pane: RoomPane, command: "Source" | "Restore") {
  const { gateway } = pane;
  const controls = within(document.body);
  const click = async (name: string | RegExp) => fireEvent.click(await controls.findByRole("button", { name }));
  if (command === "Restore") {
    const version = { seq: 1, time: Date.now(), kind: "created" as const, path: "one.md", source: "external" as const, deviceKind: "desktop", author: { account: "reader", device: "device" } };
    vi.spyOn(gateway.noteHistory, "list").mockResolvedValue({ versions: [{ ...version, kind: "edited", seq: 2 }, version], from: 1 });
    vi.spyOn(gateway.noteHistory, "version").mockResolvedValue(replacementSource);
    fireEvent.click(pane.controls.getByRole("button", { name: "Version history" }));
    await click(/Created/);
    await click("Restore this version");
    return () => click("Restore");
  }
  await noteProperties.preload();
  fireEvent.click(pane.controls.getByRole("button", { name: "Note properties" }));
  await click("Property options");
  fireEvent.click(await controls.findByRole("menuitem", { name: "Edit as source" }));
  const editor = EditorView.findFromDOM(await controls.findByRole("textbox", { name: "Complete record source" }))!;
  act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: replacementSource } }));
  return () => click("Save source");
}

for (const command of ["Source", "Restore"] as const) {
  it.each(["idle", "peer typing", "peer checkpoint", "peer during flush", "delayed room entry"] as const)(command + " replaces the shown document conditionally with %s", async timing => {
    const { a, b, peer, replica } = await writers();
    const id = a.session.getSnapshot().record.id;
    const observer = await replica.client();
    onTestFinished(() => observer.close());
    const read = () => observer.get(id, { include: { body: true, document: true } });
    const transport = replica as unknown as { push(connection: unknown, event: string, ...rest: unknown[]): void };
    const push = transport.push.bind(transport);
    const queued: Array<() => void> = [];
    if (timing === "delayed room entry") {
      vi.spyOn(transport, "push").mockImplementation((...args) => {
        if (args[1] === "room_entry") queued.push(() => push(...args));
        else push(...args);
      });
      await act(async () => { await (await peer.update(id, { body: "# Original\n\nPeer." })).confirmed; });
      await waitFor(() => expect(a.session.getSnapshot().record.body).toBe("# Original\n\nPeer."));
      expect(a.view.state.doc.toString()).toBe("Body");
    }
    const apply = await prepareReplacement(a, command);
    if (timing === "peer during flush") {
      const flush = NoteSession.prototype.flush;
      vi.spyOn(NoteSession.prototype, "flush").mockImplementationOnce(async function (this: NoteSession, shown) {
        act(() => b.view.dispatch({ changes: { from: 4, insert: " Peer." } }));
        await waitFor(() => expect(a.view.state.doc.toString()).toBe("Body Peer."));
        return flush.call(this, shown);
      });
    }
    const original = a.gateway.updateDocument.bind(a.gateway);
    const write = vi.spyOn(a.gateway, "updateDocument").mockImplementation(async (...args) => {
      if (timing === "peer typing" || timing === "peer checkpoint") {
        act(() => b.view.dispatch({ changes: { from: 4, insert: " Peer." } }));
        if (timing === "peer checkpoint") await act(async () => { expect((await b.session.flush()).ok).toBe(true); });
      }
      return original(...args);
    });
    await apply();
    if (timing === "idle") {
      await waitFor(async () => expect((await read()).document).toBe(replacementSource));
      expect(write).toHaveBeenCalledOnce();
    } else if (timing !== "peer typing") {
      await within(document.body).findAllByText(/changed elsewhere|changed after it was opened/i, {}, { timeout: 6500 });
      if (timing === "delayed room entry") expect(write).not.toHaveBeenCalled();
      else expect(write.mock.calls.length).toBeLessThanOrEqual(1);
      act(() => queued.splice(0).forEach(deliver => deliver()));
    }
    const applied = timing === "peer typing" || timing === "idle";
    const title = applied ? "Revised" : "Original";
    const prose = applied ? "Replacement." + (timing === "peer typing" ? " Peer." : "") : timing === "delayed room entry" ? "Peer." : "Body Peer.";
    const expected = "# " + title + "\n\n" + prose;
    await waitFor(async () => {
      const record = await read();
      if (applied) expect(write).toHaveBeenCalledOnce();
      expect(record.body).toBe(expected);
      expect(record.frontmatter.topic).toBe(applied ? "replacement" : undefined);
      for (const pane of [a, b]) {
        expect(pane.lease.roomEditor!.text!.toString()).toBe(expected);
        expect(pane.view.state.doc.toString()).toBe(applied ? expected : prose);
      }
    });
  });
}

it.each(["paste", "drop"])("saves one attachment at the room caret or drop position on %s", async gesture => {
  const { a, b, peer } = await writers();
  const file = new File(["content"], "shared.txt", { type: "text/plain" });
  const transfer = { files: [file], items: [], types: ["Files"], getData: () => "" };
  const upload = vi.spyOn(a.gateway, "uploadFile");
  act(() => a.view.dispatch({ selection: { anchor: 4 } }));
  if (gesture === "paste") fireEvent.paste(a.view.contentDOM, { clipboardData: transfer });
  else {
    vi.spyOn(a.view, "posAtCoords").mockReturnValue(4);
    const event = new MouseEvent("drop", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    fireEvent(a.view.contentDOM, event);
  }
  const link = "[shared.txt](<Attachments/shared.txt>)";
  await waitFor(async () => {
    const { body } = await peer.get({ path: "one.md" }, { include: { body: true } });
    expect(body?.split(link)).toHaveLength(2);
    expect(body).toBe("# Original\n\n" + b.view.state.doc.toString());
  });
  expect(upload).toHaveBeenCalledOnce();
});

it("binds another pane to a live room while the link reconnects, and shows it to peers once back", async () => {
  const f = await workspace();
  const transport = f.replica.connector();
  let serving = true;
  const client = await connect({ app: { name: "Editor room test", version: "test" }, reconnect: { minDelayMs: 5, maxDelayMs: 10 },
    connector: { description: transport.description, open: async (hello, signal) => {
      if (!serving) throw mdbaseError("unavailable", "Test device offline", "no_device_online");
      return transport.open(hello, signal);
    } } });
  onTestFinished(() => client.close());
  const a = await f.mount(client);
  const room = (a.lease as EditorLease).roomEditor!;
  const offline = new Promise<void>(resolve => client.onLink((link, why) => { if (link === "reconnecting" && why?.reason === "no_device_online") resolve(); }));
  serving = false;
  act(() => f.replica.dropConnections());
  await offline;
  // A pane that mounts late (a slow chunk) binds while no session is open.
  const pane = new EditorView({ parent: document.body });
  onTestFinished(() => pane.destroy());
  const stop = room.bind(pane, new Compartment());
  onTestFinished(stop);
  expect(pane.state.doc.toString()).toBe("# Original\n\nBody");
  const observer = await f.replica.client();
  onTestFinished(() => observer.close());
  const peers = new Promise<Peer[]>(resolve => observer.presence.subscribe(room.id, list => { if (list.length) resolve(list); }));
  serving = true;
  expect((await peers).length).toBeGreaterThan(0);
});

/** Type at the end of the note and catch the room checkpoint the replica captured (#2639). */
async function refusedCheckpoint() {
  const f = await workspace();
  f.replica.stallConfirmations();
  const a = await f.mount(f.client);
  const submitted: string[] = [];
  const submit = f.client.submit.bind(f.client);
  vi.spyOn(f.client, "submit").mockImplementation(async (ops, options) => {
    const write = await submit(ops, options);
    submitted.push(write.mutationId);
    return write;
  });
  act(() => a.view.dispatch({ changes: { from: a.view.state.doc.length, insert: "\nKept" } }));
  await waitFor(() => expect(submitted).toHaveLength(1), { timeout: 4000 });
  // The log refuses it at head: the record is where the room last saw it, so
  // no room entry follows the refusal.
  act(() => f.replica.reject(submitted[0], { code: "conflict", recovery: "refresh", message: "rejected at head", reason: "revision" }));
  return { ...f, a, submitted };
}

it("writes the text of a room checkpoint the log refused, and forgets the refusal once it is saved (#2639)", async () => {
  const { a, replica, client } = await refusedCheckpoint();
  await waitFor(() => expect(replica.allRecords[0].body).toBe("# Original\n\nBody\nKept"), { timeout: 8000 });
  replica.stallConfirmations(false);
  await waitFor(() => expect(client.ledger.getSnapshot()).toMatchObject({ pending: [], rejected: [] }), { timeout: 8000 });
  expect(a.view.state.doc.toString()).toBe("Body\nKept");
}, 20_000);

it("shows a refused room save with a way to keep the text when the note's own write is refused too (#2639)", async () => {
  const { a, replica, submitted } = await refusedCheckpoint();
  await waitFor(() => expect(submitted).toHaveLength(2), { timeout: 8000 });
  act(() => replica.reject(submitted[1], { code: "conflict", recovery: "refresh", message: "rejected at head", reason: "revision" }));
  const resolver = await a.controls.findByRole("button", { name: "Keep my edits" }, { timeout: 8000 });
  expect(a.container.querySelector(".save-indicator")).toHaveTextContent("Needs attention");
  const pane = a.container.querySelector(".editor-pane");
  expect(pane).toHaveAttribute("data-save-reason", "conflict_revision");
  expect(a.session.getSnapshot()).toMatchObject({ state: "conflict", dirty: true, problem: { code: "conflict" } });
  replica.stallConfirmations(false);
  fireEvent.click(resolver);
  await waitFor(() => expect(replica.allRecords[0].body).toBe("# Original\n\nBody\nKept"), { timeout: 8000 });
}, 20_000);
