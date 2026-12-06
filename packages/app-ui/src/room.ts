/**
 * A CodeMirror editor on the text of a live room: `roomText(snapshot)` from
 * `@mdbase-dev/sdk/room`. What is typed goes into the text, what the others
 * type and what the log brings comes out of it, and the others' cursors are
 * drawn where they are.
 *
 * The text need not be the whole of the editor's document, nor the document
 * the whole of the text: each may begin with something the other does not
 * hold ({@link RoomRange}).
 *
 * Changes that come from the text are not in the editor's undo history, so the
 * editor's own `history()` undoes only what was typed here.
 */
import { Annotation, StateEffect, Text, Transaction, type ChangeSpec, type EditorState, type Extension, type TransactionSpec } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import * as Y from "yjs";

/** The part of the editor's document and the part of the room's text that are
 * the same text. Each runs from the position given here to the end.
 *
 * A position is read when the editor is bound. */
export interface RoomRange {
  /** Where the room's text begins in the editor's document, when the document
   * holds something before it: a buffer of the whole file begins with the
   * frontmatter. Default 0.
   *
   * Read again after every change made in the editor, because a change
   * anywhere can move it: text typed at the top of a file becomes its
   * frontmatter when the closing line is typed. What then lies before the
   * position is no longer the room's text, and is taken out of it. */
  editorFrom?: (doc: Text) => number;
  /** Where the editor's part begins in the room's text, when the editor leaves
   * the beginning out: one that shows the title in a field of its own leaves
   * out the heading. Default 0. Read again after a change to the text that
   * reaches before it; a change at or after it never moves it. */
  textFrom?: (text: string) => number;
}

export interface RoomBindingOptions extends RoomRange {
  /** Called with this editor's selection when the binding starts and whenever
   * it moves, as a plain value to publish in presence, and with null when it
   * is outside the room's text. */
  onSelection?: (selection: RoomSelection | null) => void;
  /** Whether the editor still shows this room's text, asked before a change
   * is carried either way. A host whose editor can be given another document
   * while the binding is installed answers false from then on. The binding
   * then carries nothing more in either direction and draws no cursors: the
   * change it was asked about stays where it was made. Default: always. */
  shows?: () => boolean;
}

/** A selection in a room's text, as a plain value. It names the characters it
 * sits between, so it stays on them while others type. */
export interface RoomSelection {
  anchor: RoomPosition;
  head: RoomPosition;
}
type RoomPosition = { [key: string]: unknown };

/** Someone else in the room. */
export interface RoomPeer {
  /** One cursor is drawn per key. */
  key: string;
  /** Shown beside the caret. An empty name draws the caret alone. */
  name: string;
  /** A CSS colour chosen by the app. Not from the peer. */
  color: string;
  /** What the peer's editor gave `onSelection`, as it arrived. A value that is
   * not a selection in this text draws nothing. */
  selection: unknown;
}

/** Sets whose cursors a bound editor draws. */
export const showRoomPeers = StateEffect.define<readonly RoomPeer[]>();

const fromRoom = Annotation.define<true>();
const notTyped = [fromRoom.of(true), Transaction.addToHistory.of(false), Transaction.remote.of(true)];

/** Binds the editor to `text`. The editor must already show it: create the
 * editor's document from the text, or dispatch {@link showRoomText} together
 * with the reconfiguration that adds this extension. */
export function roomBinding(text: Y.Text, options: RoomBindingOptions = {}): Extension {
  return [
    ViewPlugin.define((view) => new Binding(view, text, options), { decorations: (binding) => binding.decorations }),
    cursorTheme,
  ];
}

/** The change that makes the editor show `text`, for binding an editor that
 * shows something else: the document the room has left, or another note. It
 * is one replacement of what differs, so the undo history still applies to a
 * note whose room took another document. For another note, empty the history
 * as well. */
export function showRoomText(state: EditorState, text: Y.Text, range: RoomRange = {}): TransactionSpec {
  const content = text.toString();
  const from = range.editorFrom?.(state.doc) ?? 0;
  const edit = replacement(state.doc.sliceString(from), plain(content.slice(range.textFrom?.(content) ?? 0)));
  return { changes: edit ? { from: from + edit.from, to: from + edit.to, insert: lines(edit.insert) } : [], annotations: notTyped, filter: false };
}

interface Edit {
  from: number;
  to: number;
  insert: string;
}

class Binding {
  decorations: DecorationSet = Decoration.none;
  private editorFrom: number;
  private textFrom: number;
  /** Whether the text may hold a carriage return. The editor counts every
   * line break as one character, so positions then differ. */
  private returns: boolean;
  /** Whether the text may hold something other than characters, an embed:
   * it counts in the text's positions and is not in its string. */
  private embeds: boolean;
  private peers: readonly RoomPeer[] = [];
  private published: string | null = null;
  private stopped = false;

  constructor(
    private readonly view: EditorView,
    private readonly text: Y.Text,
    private readonly options: RoomBindingOptions,
  ) {
    const content = text.toString();
    this.editorFrom = options.editorFrom?.(view.state.doc) ?? 0;
    this.textFrom = options.textFrom?.(content) ?? 0;
    this.returns = content.includes("\r");
    this.embeds = text.length !== content.length;
    if (view.state.doc.sliceString(this.editorFrom) !== plain(content.slice(this.textFrom))) {
      throw new Error("the editor does not show the room's text");
    }
    text.observe(this.changed);
    // The others see a cursor that was already here, before it first moves.
    if (options.onSelection) this.publish(view.state);
  }

  destroy(): void {
    this.text.unobserve(this.changed);
  }

  /** Whether to carry a change. Once the host says the editor shows
   * something else, never again. */
  private carries(): boolean {
    if (!this.stopped && this.options.shows?.() === false) {
      this.stopped = true;
      this.decorations = Decoration.none;
    }
    return !this.stopped;
  }

  /** The text changed and this editor did not do it. */
  private changed = (event: Y.YTextEvent, transaction: Y.Transaction): void => {
    if (transaction.origin === this || !this.carries()) return;
    const changes: ChangeSpec[] = [];
    let exact = !this.returns && !this.embeds;
    let first: number | null = null;
    let at = 0;
    for (const op of event.delta) {
      if (op.retain !== undefined) {
        at += op.retain;
        continue;
      }
      first ??= at;
      if (op.insert !== undefined && typeof op.insert !== "string") this.embeds = true;
      if (first < this.textFrom || this.embeds || (typeof op.insert === "string" && op.insert.includes("\r"))) exact = false;
      if (!exact) break;
      const from = this.editorFrom + at - this.textFrom;
      if (op.delete !== undefined) {
        changes.push({ from, to: from + op.delete });
        at += op.delete;
      } else changes.push({ from, insert: lines(op.insert as string) });
    }
    if (first === null) return;
    if (!exact) {
      // Before the editor's part, or in a text with carriage returns or
      // embeds: read the part again.
      const content = this.text.toString();
      if (first < this.textFrom) this.textFrom = this.options.textFrom?.(content) ?? 0;
      this.returns = content.includes("\r");
      this.embeds = this.text.length !== content.length;
      const edit = replacement(this.view.state.doc.sliceString(this.editorFrom), plain(content.slice(this.textFrom)));
      changes.length = 0;
      if (edit) changes.push({ from: this.editorFrom + edit.from, to: this.editorFrom + edit.to, insert: lines(edit.insert) });
    }
    // Also when nothing shows: the same characters can be other ones, and the
    // cursors are held by the characters. The text has changed already, so no
    // filter of the editor's gets a say.
    this.view.dispatch({ changes, annotations: notTyped, filter: false });
  };

  update(update: ViewUpdate): void {
    if (this.stopped) return;
    for (const transaction of update.transactions) {
      if (!transaction.docChanged || transaction.annotation(fromRoom)) continue;
      if (!this.carries()) return;
      this.typed(transaction);
    }
    let peers = false;
    for (const transaction of update.transactions) {
      for (const effect of transaction.effects) {
        if (!effect.is(showRoomPeers)) continue;
        this.peers = effect.value;
        peers = true;
      }
    }
    const moved = update.docChanged || update.transactions.some((transaction) => transaction.annotation(fromRoom));
    if (peers || moved) this.decorations = this.draw(update.state);
    if (this.options.onSelection && (update.selectionSet || moved)) this.publish(update.state);
  }

  /** The editor changed: make the same change to the text. */
  private typed(transaction: Transaction): void {
    const start = this.options.editorFrom?.(transaction.newDoc) ?? 0;
    let within = start === this.editorFrom;
    transaction.changes.iterChangedRanges((from) => {
      if (from < this.editorFrom) within = false;
    });
    const content = this.returns || !within ? this.text.toString() : null;
    const before = content === null ? null : content.slice(this.textFrom);
    const edits: Edit[] = [];
    if (within) {
      transaction.changes.iterChanges((from, to, _from, _to, inserted) => {
        edits.push({ from: from - this.editorFrom, to: to - this.editorFrom, insert: inserted.toString() });
      });
    } else {
      // Reached before the room's text, or moved where it begins: take what follows.
      this.editorFrom = start;
      const edit = replacement(plain(before!), transaction.newDoc.sliceString(this.editorFrom));
      if (edit) edits.push(edit);
    }
    if (!edits.length) return;
    const breaks = before === null ? [] : lineBreaks(before);
    // A text whose every line ends with a carriage return keeps doing so.
    // One without a line yet follows what the editor does not show.
    const lines = before === null || before.includes("\n") ? before : content!.slice(0, this.textFrom);
    const lineBreak = lines?.includes("\r\n") && !/(^|[^\r])\n/.test(lines) ? "\r\n" : "\n";
    this.text.doc!.transact(() => {
      // Positions are in the text as it was, so the last change goes first.
      for (let i = edits.length - 1; i >= 0; i--) {
        const edit = edits[i]!;
        const from = this.textFrom + inText(breaks, edit.from);
        const to = this.textFrom + inText(breaks, edit.to);
        const insert = lineBreak === "\n" ? edit.insert : edit.insert.replaceAll("\n", lineBreak);
        if (to > from) this.text.delete(from, to - from);
        if (insert) this.text.insert(from, insert);
        // A carriage return that was a line break of its own must not become
        // half of one with the line feed now after it.
        if (content?.charCodeAt(from - 1) === 13 && (insert ? insert.charCodeAt(0) : content.charCodeAt(to)) === 10) {
          this.text.delete(from - 1, 1);
          this.text.insert(from - 1, "\n");
        }
      }
    }, this);
  }

  /** Where the two parts stand against each other now: the editor's position
   * of a position in the text, and the reverse. Null outside the parts. */
  private positions(state: EditorState): { toEditor(index: number): number | null; toText(position: number): number | null } {
    const breaks = this.returns ? lineBreaks(this.text.toString().slice(this.textFrom)) : [];
    return {
      toEditor: (index) => {
        if (index < this.textFrom) return null;
        return Math.min(state.doc.length, this.editorFrom + inEditor(breaks, index - this.textFrom));
      },
      toText: (position) => (position < this.editorFrom ? null : this.textFrom + inText(breaks, position - this.editorFrom)),
    };
  }

  private draw(state: EditorState): DecorationSet {
    if (!this.peers.length) return Decoration.none;
    const { toEditor } = this.positions(state);
    const at = (position: unknown): number | null => {
      const index = absolute(this.text, position);
      return index === null ? null : toEditor(index);
    };
    const ranges = [];
    const seen = new Set<string>();
    for (const peer of this.peers) {
      if (seen.has(peer.key)) continue;
      const selection = peer.selection as Partial<RoomSelection> | null;
      const anchor = at(selection?.anchor);
      const head = at(selection?.head);
      if (anchor === null || head === null) continue;
      seen.add(peer.key);
      const style = `--room-peer: ${peer.color}`;
      if (anchor !== head) {
        ranges.push(Decoration.mark({ class: "cm-roomSelection", attributes: { style } }).range(Math.min(anchor, head), Math.max(anchor, head)));
      }
      ranges.push(Decoration.widget({ widget: new Caret(peer.name, style), side: 1 }).range(head));
    }
    return Decoration.set(ranges, true);
  }

  private publish(state: EditorState): void {
    const { toText } = this.positions(state);
    const { anchor, head } = state.selection.main;
    const from = toText(anchor);
    const to = toText(head);
    const selection = from === null || to === null ? null : { anchor: relative(this.text, from), head: relative(this.text, to) };
    const value = JSON.stringify(selection);
    if (value === this.published) return;
    this.published = value;
    this.options.onSelection!(selection);
  }
}

function relative(text: Y.Text, index: number): RoomPosition {
  return Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, index)) as RoomPosition;
}

/** The index of a peer's position in this text, when it is one. A peer can
 * publish anything, and can name text this editor has not received yet. */
function absolute(text: Y.Text, position: unknown): number | null {
  if (typeof position !== "object" || position === null) return null;
  try {
    const found = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(position), text.doc!);
    return found && found.type === text ? found.index : null;
  } catch {
    return null;
  }
}

/** The text as the editor holds it: every line break one line feed. */
const plain = (text: string): string => (text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text);
/** Such a text for the editor, whatever line separator it is configured to read. */
const lines = (text: string): Text => Text.of(text.split("\n"));

/** Where each two-character line break of `text` is in the editor. */
function lineBreaks(text: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf("\r\n"); at !== -1; at = text.indexOf("\r\n", at + 2)) found.push(at - found.length);
  return found;
}
/** A position in the editor as a position in the text. */
function inText(breaks: readonly number[], position: number): number {
  let before = 0;
  while (before < breaks.length && breaks[before]! < position) before++;
  return position + before;
}
/** The reverse. */
function inEditor(breaks: readonly number[], index: number): number {
  let before = 0;
  while (before < breaks.length && breaks[before]! + before + 1 < index) before++;
  return index - before;
}

/** The one replacement that turns `current` into `target`. */
function replacement(current: string, target: string): Edit | null {
  if (current === target) return null;
  const shorter = Math.min(current.length, target.length);
  let start = 0;
  while (start < shorter && current.charCodeAt(start) === target.charCodeAt(start)) start++;
  let end = 0;
  while (end < shorter - start && current.charCodeAt(current.length - 1 - end) === target.charCodeAt(target.length - 1 - end)) end++;
  // Keep the two halves of a character outside the Basic Multilingual Plane together.
  if (start > 0 && (current.charCodeAt(start - 1) & 0xfc00) === 0xd800) start--;
  if (end > 0 && (current.charCodeAt(current.length - end) & 0xfc00) === 0xdc00) end--;
  return { from: start, to: current.length - end, insert: target.slice(start, target.length - end) };
}

class Caret extends WidgetType {
  constructor(
    private readonly name: string,
    private readonly style: string,
  ) {
    super();
  }

  eq(other: Caret): boolean {
    return other.name === this.name && other.style === this.style;
  }

  toDOM(): HTMLElement {
    const caret = document.createElement("span");
    caret.className = "cm-roomCaret";
    caret.style.cssText = this.style;
    // The app says who is here in its own words; the caret is only where.
    caret.setAttribute("aria-hidden", "true");
    if (!this.name) return caret;
    const name = caret.appendChild(document.createElement("span"));
    name.className = "cm-roomCaretName";
    name.textContent = this.name;
    return caret;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const cursorTheme = EditorView.baseTheme({
  ".cm-roomSelection": { backgroundColor: "color-mix(in srgb, var(--room-peer) 24%, transparent)" },
  ".cm-roomCaret": {
    position: "relative",
    marginInline: "-1px",
    borderInlineStart: "2px solid var(--room-peer)",
  },
  // The name shows when the caret arrives and under the pointer, then steps aside.
  ".cm-roomCaretName": {
    position: "absolute",
    insetBlockEnd: "100%",
    insetInlineStart: "-2px",
    padding: "1px 5px",
    borderRadius: "var(--control-radius, 2px)",
    color: "var(--room-peer-text, #fff)",
    backgroundColor: "var(--room-peer)",
    fontFamily: "var(--sans)",
    fontSize: "11px",
    fontStyle: "normal",
    fontWeight: "600",
    lineHeight: "1.4",
    whiteSpace: "nowrap",
    userSelect: "none",
    pointerEvents: "none",
    opacity: "0",
    animation: "cm-roomCaretName 2.4s",
  },
  ".cm-roomCaret:hover > .cm-roomCaretName": { opacity: "1" },
  "@keyframes cm-roomCaretName": { "0%, 80%": { opacity: "1" }, "100%": { opacity: "0" } },
});
