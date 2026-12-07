// Loaded by openNote for an editable record on a replica that serves rooms.
import { liveRooms, roomText } from "@mdbase-dev/sdk/room";
import type { MdbaseClient, Peer, PlainValue, RecordLease } from "@mdbase-dev/sdk";
import { roomBinding, showRoomPeers, showRoomText, type RoomPeer, type RoomSelection } from "@mdbase-dev/ui/room";
import { StateEffect, Transaction, type Compartment } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { changedSpan } from "./changed-span";

export { liveRooms };
export type EditorLease = RecordLease & { roomEditor?: NoteRoom; signal?: AbortSignal };
/** How long a room may hold unsaved text that no write is carrying before the
 * session takes it over. A room saves within 30 s, later by five seconds per
 * writer ranked ahead of this one. */
export const ROOM_STALL_MS = 60_000;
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
  /** End a stalled room through the session so it can checkpoint the handed-back draft.
   *
   * The room saves its text itself and tells nobody when the log refuses a
   * checkpoint: after a refusal it can wait for a log entry that never comes,
   * and the session stays `unsaved` with no reason (#2639). A flush makes the
   * session take the text back and write it as its own edit, so the write
   * lands, or its refusal reaches the session's state and the editor shows
   * the reason with a retry. That happens for a checkpoint that stays pending,
   * one the log refused, and text that nothing has tried to save for
   * {@link ROOM_STALL_MS}.
   *
   * While the log is out of reach the room is left alone: it holds its text
   * and saves it on return, merged with what the others typed, and the
   * session keeps a copy on this device meanwhile. Where no copy is kept (a
   * Private collection stores no drafts) the session takes the text over as
   * before, so that it is kept as a write. */
  watchSaves(timeoutMs: number, stallMs = ROOM_STALL_MS) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let flushing = false;
    const since = Date.now();
    /** Refused checkpoints already handed to the session. */
    const handled = new Set<string>();
    /** When the room last had unsaved text with no write on its way. */
    let stalledSince: number | undefined;
    /** Since when the log is out of reach and no copy of the text is kept. */
    let unkeptSince: number | undefined;
    /** When the log was last found in reach again. A write made before then
     * has had no chance to settle. */
    let reachedAt = since;
    let away = false;
    const check = () => {
      clearTimeout(timer);
      const { room, dirty, record, state, checkpoint } = this.lease.session.getSnapshot();
      const offline = this.client.link !== "open" || this.client.status.connection === "offline";
      if (away && !offline) reachedAt = Date.now();
      away = offline;
      if (!room || !dirty) stalledSince = unkeptSince = undefined;
      if (!room || !dirty || flushing) return;
      const flush = () => {
        flushing = true;
        stalledSince = unkeptSince = undefined;
        void this.lease.session.flush({ timeoutMs }).then(result => {
          // The text is in the log now, by another write: the refusals that
          // kept it out no longer need anyone's attention.
          if (result.ok) for (const id of handled) void this.client.ledger.acknowledge(id).catch(() => {});
        }).finally(() => { flushing = false; check(); }).catch(() => {});
      };
      if (offline) {
        // `stored` is false for a moment after each keystroke: only a copy
        // that stays missing means none is kept.
        if (checkpoint?.stored) unkeptSince = undefined;
        else timer = setTimeout(flush, Math.max(0, (unkeptSince ??= Date.now()) + timeoutMs - Date.now()));
        return;
      }
      unkeptSince = undefined;
      const writes = this.client.ledger.getSnapshot();
      const refused = writes.rejected.filter(write => write.records.includes(record.id) && write.createdAt >= since && !handled.has(write.mutationId));
      // A refusal the session already shows waits for the person's retry.
      if (refused.length && state !== "error") {
        for (const write of refused) handled.add(write.mutationId);
        flush();
        return;
      }
      const pending = writes.pending.find(write => write.records.includes(record.id));
      if (pending) {
        stalledSince = undefined;
        timer = setTimeout(flush, Math.max(0, Math.max(pending.createdAt, reachedAt) + timeoutMs - Date.now()));
        return;
      }
      if (state === "error") return;
      stalledSince ??= Date.now();
      timer = setTimeout(flush, Math.max(0, stalledSince + stallMs - Date.now()));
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
