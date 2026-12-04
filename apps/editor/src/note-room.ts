// Loaded by openNote for an editable record on a replica that serves rooms.
import { liveRooms, roomText } from "@mdbase-dev/sdk/room";
import type { MdbaseClient, Peer, PlainValue, RecordLease } from "@mdbase-dev/sdk";
import { roomBinding, showRoomPeers, showRoomText, type RoomPeer, type RoomSelection } from "@mdbase-dev/ui/room";
import { StateEffect, Transaction, type Compartment } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { changedSpan } from "./changed-span";

export { liveRooms };
export type EditorLease = RecordLease & { roomEditor?: NoteRoom; signal?: AbortSignal };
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
  private views = new Map<EditorView, (changes: readonly Transaction[]) => boolean>();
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
  replace(body: string) {
    const text = this.text!;
    const { from, to, insert } = changedSpan(text.toString(), body);
    text.doc!.transact(() => {
      if (to > from) text.delete(from, to - from);
      if (insert) text.insert(from, insert);
    });
  }

  startParagraph(view: EditorView, changes: readonly Transaction[]) {
    return this.views.get(view)?.(changes);
  }

  bind(view: EditorView, mode: Compartment, textFrom?: (text: string) => number) {
    const text = this.text!;
    const range = { textFrom };
    const presence = this.client.presence;
    // Presence is a feature of the session, and a pane can mount while the link
    // reconnects (when `hello` throws): ask once a session is open.
    let supported = false;
    const publish = (selection: RoomSelection | null) => {
      if (!supported || !this.views.has(view)) return;
      this.owner = selection ? view : undefined;
      presence.update(this.id, { selection: selection as PlainValue });
    };
    this.views.set(view, firstParagraph);
    void presence.supported().then(served => {
      if (!served || !this.views.has(view)) return;
      supported = true;
      if (!this.stop) {
        void presence.join(this.id, { selection: null }).catch(() => {});
        this.stop = presence.subscribe(this.id, peers => {
          this.peers = roomPeers(peers, this.accountName);
          for (const editor of this.views.keys()) editor.dispatch({ effects: showRoomPeers.of(this.peers) });
        });
      }
      if (current && view.hasFocus) publish(current);
    }, () => {});
    let current: RoomSelection | null = null;
    function firstParagraph(changes: readonly Transaction[]): boolean {
      if (!textFrom) return false;
      const index = changes.findIndex(tr => tr.docChanged);
      const first = changes[index];
      if (!first) return false;
      const content = text.toString();
      const from = textFrom(content);
      if (first.annotation(Transaction.remote)) {
        // The remote insertion can include the separator at the old boundary.
        if (first.newDoc.toString() === content.slice(from).replace(/\r\n?/g, "\n")) return false;
        view.update(changes.slice(0, index + 1));
      } else {
        const eol = content.endsWith("\r\n") ? "\r\n" : "\n";
        if (!from || from !== content.length || content.endsWith(eol + eol)) return false;
        const ending = content.endsWith(eol) ? eol.length : 0;
        const at = from - ending;
        // The edit creates a Markdown paragraph outside the old body range.
        // Keep the original CM history and selection, and put the delimiter
        // and the typing in one Y.Text run so concurrent insertions stay whole.
        view.update([...changes.slice(0, index + 1), first.state.update({ effects: mode.reconfigure([]) })]);
        text.doc!.transact(() => {
          if (ending) text.delete(at, ending);
          text.insert(at, eol + eol + first.newDoc.sliceString(0, first.newDoc.length, eol));
        });
      }
      install();
      // Later transactions were built against the old projection.
      for (const tr of changes.slice(index + 1)) {
        const correction = tr.startState.changes(changedSpan(tr.startState.doc.toString(), view.state.doc.toString()));
        const after = correction.mapDesc(tr.changes, true);
        view.dispatch({ ...tr, changes: tr.changes.map(correction), selection: tr.selection?.map(after),
          effects: StateEffect.mapEffects(tr.effects, after), filter: false });
      }
      return true;
    }
    const install = () => {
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
    };
    install();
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
