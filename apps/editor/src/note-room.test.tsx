import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { App } from "./App";
import { NativeEditorGateway } from "./native-gateway";
import { noteWriter } from "./workspace-chunks";
import { closeNativeFixtures, readyFixture } from "./test/native-fixture";
import { act, fireEvent, render, waitFor, within } from "./test/locale";
import { roomPeers } from "./note-room";
import type { MdbaseClient, Peer } from "@mdbase-dev/sdk";

afterEach(closeNativeFixtures);

async function workspace() {
  await noteWriter.preload();
  const f = await readyFixture({ rooms: true }, r => r.seed({ path: "one.md", body: "# Original\n\nBody" }));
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
    return { ...ui, controls, view, session: lease.session };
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
