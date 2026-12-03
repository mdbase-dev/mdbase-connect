// Loaded by openNote for an editable record on a replica that serves rooms.
import { liveRooms, roomText } from "@mdbase-dev/sdk/room";
import type { MdbaseClient, Peer, PlainValue, RecordLease } from "@mdbase-dev/sdk";
import { roomBinding, showRoomPeers, showRoomText, type RoomPeer, type RoomSelection } from "@mdbase-dev/ui/room";
import { type Compartment } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { changedSpan } from "./changed-span";
import { headingBodyFrom } from "./note";

export { liveRooms };
export type EditorLease = RecordLease & { roomEditor?: NoteRoom };
const colors = ["#2167a5", "#a34629", "#7451a6", "#347249", "#a03972", "#537121", "#087882", "#956015"];

export function roomPeers(peers: readonly Peer[], accountName: (id: string) => string | undefined): RoomPeer[] {
  return peers.flatMap(({ session, account, app, state }) => {
    if (!state || typeof state !== "object" || !("selection" in state) || !state.selection) return [];
    return [{ key: Array.from(session, byte => byte.toString(16).padStart(2, "0")).join(""),
      name: (account && accountName(account)) || app || "Editor", color: colors[session[0] % colors.length], selection: state.selection }];
  });
}

/** One record presence membership shared by the panes showing this lease. */
export class NoteRoom {
  private views = new Set<EditorView>();
  private peers: RoomPeer[] = [];
  private stop?: () => void;
  private owner?: EditorView;

  constructor(private lease: RecordLease, private client: MdbaseClient, private accountName: (id: string) => string | undefined) {}
  /** End a stalled room through the session so it can checkpoint the handed-back draft. */
  watchSaves(timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let flushing = false;
    const check = () => {
      clearTimeout(timer);
      const { room, dirty, record } = this.lease.session.getSnapshot();
      if (!room || !dirty || flushing) return;
      const flush = () => {
        flushing = true;
        void this.lease.session.flush({ timeoutMs }).finally(() => { flushing = false; }).catch(() => {});
      };
      if (this.client.link !== "open" || this.client.status.connection === "offline") {
        flush();
        return;
      }
      const pending = this.client.ledger.getSnapshot().pending.find(write => write.records.includes(record.id));
      if (pending) timer = setTimeout(flush, Math.max(0, pending.createdAt + timeoutMs - Date.now()));
    };
    const stops = [this.client.onLink(check), this.client.onStatus(check),
      this.client.ledger.subscribe(check), this.lease.session.subscribe(check)];
    check();
    return () => { clearTimeout(timer); for (const stop of stops) stop(); };
  }

  get text() { return roomText(this.lease.session.getSnapshot()); }
  get id() { return this.lease.session.getSnapshot().record.id; }

  /** Title and explicit body commands touch only their changed span in the room. */
  replace(before: string, after: string) {
    const text = this.text!;
    const { from, to, insert } = changedSpan(before, after);
    text.doc!.transact(() => {
      if (to > from) text.delete(from, to - from);
      if (insert) text.insert(from, insert);
    });
  }

  bind(view: EditorView, mode: Compartment, heading: boolean) {
    const text = this.text!;
    const range = { textFrom: heading ? headingBodyFrom : undefined };
    const presence = this.client.presence;
    const supported = this.client.hello.features.includes("presence-v1");
    const publish = (selection: RoomSelection | null) => {
      if (!supported || !this.views.has(view)) return;
      this.owner = selection ? view : undefined;
      presence.update(this.id, { selection: selection as PlainValue });
    };
    this.views.add(view);
    if (supported && !this.stop) {
      void presence.join(this.id, { selection: null }).catch(() => {});
      this.stop = presence.subscribe(this.id, peers => {
        this.peers = roomPeers(peers, this.accountName);
        for (const editor of this.views) editor.dispatch({ effects: showRoomPeers.of(this.peers) });
      });
    }
    let current: RoomSelection | null = null;
    const extension = [roomBinding(text, { ...range, onSelection: selection => {
      current = selection;
      if (view.hasFocus) publish(selection);
    } }), EditorView.domEventHandlers({
      focus: () => { publish(current); },
      blur: () => { if (this.owner === view) publish(null); }
    })];
    const shown = showRoomText(view.state, text, range);
    view.dispatch({ ...shown, effects: [mode.reconfigure(extension), showRoomPeers.of(this.peers)],
      selection: view.state.selection.map(view.state.changes(shown.changes)) });
    return () => {
      if (this.owner === view) publish(null);
      this.views.delete(view);
      if (!this.views.size && this.stop) {
        this.stop(); this.stop = undefined; this.peers = [];
        void presence.leave(this.id);
      }
    };
  }
}
