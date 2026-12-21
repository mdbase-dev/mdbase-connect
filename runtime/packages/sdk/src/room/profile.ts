/**
 * The room profile `markdown-body-yjs-v13` (ADR 0015 §2 and §4): how a log
 * entry becomes Yjs items. Every participant runs these routines on the same
 * inputs and must build the same items, so nothing here may change under this
 * profile name. A change is a new profile, and its participants do not share a
 * document with this one's.
 */
import * as Y from "yjs";
import { decode, encode } from "../cbor.js";

export const PROFILE = "markdown-body-yjs-v13";
/** The profile's number in room frames and checkpoints. A participant ignores
 * frames of another number and reads such a checkpoint as an outside change. */
export const PROFILE_ID = 1;

/** Transaction origins the room uses on the live document. Any other origin
 * is someone typing. */
export const FROM_LOG = "mdbase-room:log";
export const FROM_PEER = "mdbase-room:peer";

const TEXT = "body";
/** A shadow's client ID while it is not importing. No item is made under it. */
const IDLE = 2 ** 40;
/** Typing client IDs start here. Everything below belongs to log entries. */
const TYPING = 2 ** 32;
/** How many lines, or words in a run of lines, may differ before the diff
 * stops looking and replaces the whole range. */
const MAX_CHANGES = 1000;

export const textOf = (doc: Y.Doc): Y.Text => doc.getText(TEXT);

export function shadowDoc(): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = IDLE;
  return doc;
}

export function liveDoc(): Y.Doc {
  const doc = new Y.Doc();
  const random = crypto.getRandomValues(new Uint32Array(2));
  doc.clientID = TYPING + (random[0]! & 0xfffff) * TYPING + random[1]!;
  return doc;
}

/** Whether a Yjs update holds only text: a room's document is the body's
 * characters, and an embed or a formatting mark in it would put the text's
 * positions out of step with its string. */
export function textOnly(update: Uint8Array): boolean {
  try {
    return Y.decodeUpdate(update).structs.every((struct) => !(struct instanceof Y.Item) || struct.content instanceof Y.ContentString || struct.content instanceof Y.ContentDeleted);
  } catch {
    return false;
  }
}

/** Run `change` on the shadow as the entry at `position`: the items it makes
 * are a function of the shadow and the entry alone. */
function asEntry(shadow: Y.Doc, position: number, change: (text: Y.Text) => void): void {
  if (!Number.isSafeInteger(position) || position < 0 || position + 1 >= TYPING) throw new RangeError("log position out of range");
  shadow.clientID = position + 1;
  try {
    shadow.transact(() => change(textOf(shadow)), FROM_LOG);
  } finally {
    shadow.clientID = IDLE;
  }
}

/** Start a room document from the entry at `position` (its anchor). */
export function seed(shadow: Y.Doc, position: number, body: string): void {
  asEntry(shadow, position, (text) => text.insert(0, body));
}

/** A room checkpoint's `data`: the document it belongs to and the Yjs update
 * that carries the text it saves. */
export function encodeData(anchor: number, update: Uint8Array): Uint8Array {
  return encode(new Map<number, number | Uint8Array>([[0, PROFILE_ID], [1, anchor], [2, update]]));
}

function decodeData(bytes: Uint8Array): { anchor: number; update: Uint8Array } | null {
  try {
    const value = decode(bytes);
    if (!(value instanceof Map) || (value as Map<number, unknown>).get(0) !== PROFILE_ID) return null;
    const anchor = (value as Map<number, unknown>).get(1);
    const update = (value as Map<number, unknown>).get(2);
    return typeof anchor === "number" && update instanceof Uint8Array ? { anchor, update } : null;
  } catch {
    return null;
  }
}

/**
 * Apply one body-changing log entry to the shadow (§4 steps 1 and 2). After
 * it the shadow's text is `body`.
 */
export function applyEntry(shadow: Y.Doc, anchor: number, position: number, body: string, room?: Uint8Array): void {
  const data = room && decodeData(room);
  if (data && data.anchor === anchor && textOnly(data.update)) {
    try {
      Y.applyUpdate(shadow, data.update, FROM_LOG);
    } catch {
      // Not a Yjs update. The text below still comes from the entry's body.
    }
  }
  const now = textOf(shadow).toString();
  if (now === body) return;
  const edits = diff(now, body);
  asEntry(shadow, position, (text) => {
    for (let k = edits.length - 1; k >= 0; k--) {
      const edit = edits[k]!;
      if (edit.end > edit.start) text.delete(edit.start, edit.end - edit.start);
      if (edit.insert) text.insert(edit.start, edit.insert);
    }
  });
}

/** Give the live document whatever the shadow has that it lacks (§4 step 3). */
export function forward(shadow: Y.Doc, live: Y.Doc): void {
  Y.applyUpdate(live, Y.encodeStateAsUpdate(shadow, Y.encodeStateVector(live)), FROM_LOG);
}

export interface Edit {
  /** UTF-16 offsets into the old text. */
  start: number;
  end: number;
  insert: string;
}

const lines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
/**
 * A word, a line break, a run of spaces and tabs, or one other character.
 *
 * The classes are spelled out as code point ranges. A participant's Unicode
 * tables differ between engines and releases and must not decide where a word
 * ends. A word is ASCII letters, digits and `_`, and the characters from
 * U+00C0 up except those of scripts written without spaces between words
 * (Thai, Lao, Tibetan, Myanmar, Khmer, kana, CJK) and the punctuation blocks
 * U+2000 to U+206F and U+FF00 to U+FFEF. Each excepted character is alone.
 */
const WORD =
  /[0-9A-Za-z_\u00c0-\u0dff\u10a0-\u177f\u1800-\u1fff\u2070-\u2e7f\ua000-\uf8ff\ufb00-\ufeff\ufff0-\uffff\u{10000}-\u{1ffff}\u{40000}-\u{10ffff}]+|\n|[ \t]+|[^]/gu;
const words = (text: string): string[] => text.match(WORD) ?? [];

/**
 * The profile's diff: the edits that turn `a` into `b`, in ascending order.
 *
 * Lines are matched first. A run of changed lines that keeps more than half
 * of its text is a line that was edited, and only the words that changed are
 * replaced, so text typed elsewhere in that line stays where it was. A run
 * that keeps less is other text in the same place, and is replaced whole: the
 * new lines must not be built from pieces of the old, or deleting the old
 * line would take pieces of the new one with it.
 */
export function diff(a: string, b: string): Edit[] {
  if (a === b) return [];
  const la = lines(a);
  const lb = lines(b);
  const shorter = Math.min(la.length, lb.length);
  let head = 0;
  while (head < shorter && la[head] === lb[head]) head++;
  let tail = 0;
  while (tail < shorter - head && la[la.length - 1 - tail] === lb[lb.length - 1 - tail]) tail++;
  const ma = la.slice(head, la.length - tail);
  const mb = lb.slice(head, lb.length - tail);
  let offset = 0;
  for (let i = 0; i < head; i++) offset += la[i]!.length;
  const edits: Edit[] = [];
  let at = 0;
  for (const [a0, a1, b0, b1] of changed(ma, mb)) {
    while (at < a0) offset += ma[at++]!.length;
    const x = ma.slice(a0, a1).join("");
    const y = mb.slice(b0, b1).join("");
    at = a1;
    edits.push(...(edited(x, y, offset) ?? [{ start: offset, end: offset + x.length, insert: y }]));
    offset += x.length;
  }
  return edits;
}

/** The word edits from `x` to `y`, when `y` is `x` edited and not other text. */
function edited(x: string, y: string, offset: number): Edit[] | null {
  if (!x || !y) return null;
  const wx = words(x);
  const wy = words(y);
  const edits: Edit[] = [];
  let kept = x.length;
  let at = 0;
  for (const [a0, a1, b0, b1] of changed(wx, wy)) {
    while (at < a0) offset += wx[at++]!.length;
    let length = 0;
    while (at < a1) length += wx[at++]!.length;
    edits.push({ start: offset, end: offset + length, insert: wy.slice(b0, b1).join("") });
    offset += length;
    kept -= length;
  }
  return kept * 2 > Math.max(x.length, y.length) ? edits : null;
}

type Range = [a0: number, a1: number, b0: number, b1: number];

/** Myers' O(ND) diff: the runs where `a` and `b` differ. Past
 * `MAX_CHANGES` differences it stops looking and reports one run. */
function changed(a: string[], b: string[]): Range[] {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0) return [[0, n, 0, m]];
  const max = Math.min(n + m, MAX_CHANGES);
  const zero = max + 1;
  const v = new Int32Array(2 * max + 3);
  // before[d] is the furthest x on diagonals -d-1 .. d+1 as round d began.
  const before: Int32Array[] = [];
  let rounds = -1;
  search: for (let d = 0; d <= max; d++) {
    before.push(v.slice(zero - d - 1, zero + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[zero + k - 1]! < v[zero + k + 1]!) ? v[zero + k + 1]! : v[zero + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[zero + k] = x;
      if (x >= n && y >= m) {
        rounds = d;
        break search;
      }
    }
  }
  if (rounds < 0) return [[0, n, 0, m]];
  // Walk back from the end. Each round contributes one deleted or inserted line.
  const steps: { x: number; y: number; deleted: boolean }[] = [];
  let x = n;
  let y = m;
  for (let d = rounds; d > 0; d--) {
    const row = before[d]!;
    const k = x - y;
    const at = (diagonal: number): number => row[diagonal + d + 1]!;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const fromK = down ? k + 1 : k - 1;
    const fromX = at(fromK);
    const fromY = fromX - fromK;
    steps.push({ x: fromX, y: fromY, deleted: !down });
    x = fromX;
    y = fromY;
  }
  const ranges: Range[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]!;
    let last = ranges[ranges.length - 1];
    if (!last || last[1] !== step.x || last[3] !== step.y) ranges.push((last = [step.x, step.x, step.y, step.y]));
    if (step.deleted) last[1]++;
    else last[3]++;
  }
  return ranges;
}
