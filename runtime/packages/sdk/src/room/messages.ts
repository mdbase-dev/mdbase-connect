/**
 * Room messages (ADR 0015 §3) and the frames that carry them. A stream message
 * holds 16 KiB, so a message travels as one or more frames and is put back
 * together by the receiver. Delivery is at most once and in order per sender:
 * a frame that is not the next one expected discards its message.
 */
import { decode, encode, type CborValue } from "../cbor.js";
import { PROFILE_ID } from "./profile.js";

export type Message =
  /** A Yjs update for the document `anchor`. */
  | { t: "update"; anchor: number; update: Uint8Array }
  /** "Send what I lack." Without an anchor the sender has no document and
   * asks for one whose shadow has reached `position`. */
  | { t: "sync"; nonce: number; anchor: number | null; position?: number; vector?: Uint8Array }
  /** The answer to `sync` number `re`. `vector` asks for the same in return.
   * `shadow` is for a sender without a document: `update` then takes that
   * shadow to the live document. */
  | { t: "state"; re: number; anchor: number; update: Uint8Array; vector?: Uint8Array; shadow?: { position: number; update: Uint8Array } };

/** Payload bytes per frame: a 16 KiB stream message less the envelope. */
const FRAME = 12 * 1024;
/** The largest message a receiver puts back together. */
const MAX_FRAMES = 1024;
/** Unfinished messages kept: one per session a stream allows. */
const MAX_PARTIAL = 64;
/** Unfinished messages kept from one member: a device's sessions share its ID. */
const MAX_PARTIAL_FROM = 4;

const KIND = { update: 1, sync: 2, state: 3 } as const;

function encodeMessage(m: Message): Uint8Array {
  const out = new Map<number, CborValue>([[0, KIND[m.t]]]);
  if (m.t === "sync") {
    out.set(1, m.nonce);
    if (m.anchor !== null) out.set(2, m.anchor);
    if (m.position !== undefined) out.set(3, m.position);
    if (m.vector) out.set(4, m.vector);
  } else {
    if (m.t === "state") out.set(1, m.re);
    out.set(2, m.anchor);
    if (m.t === "state" && m.vector) out.set(4, m.vector);
    out.set(5, m.update);
    if (m.t === "state" && m.shadow) out.set(6, new Map<number, CborValue>([[0, m.shadow.position], [1, m.shadow.update]]));
  }
  return encode(out);
}

const natural = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const bytes = (v: unknown): v is Uint8Array => v instanceof Uint8Array;

function decodeMessage(data: Uint8Array): Message | null {
  const m = decode(data);
  if (!(m instanceof Map)) return null;
  const get = (key: number): unknown => (m as Map<number, CborValue>).get(key);
  const anchor = get(2);
  const vector = get(4);
  if (vector !== undefined && !bytes(vector)) return null;
  switch (get(0)) {
    case KIND.sync: {
      const nonce = get(1);
      const position = get(3);
      if (!natural(nonce) || (anchor !== undefined && !natural(anchor))) return null;
      if (anchor === undefined ? !natural(position) : !vector) return null;
      return { t: "sync", nonce, anchor: natural(anchor) ? anchor : null, position: natural(position) ? position : undefined, vector };
    }
    case KIND.update: {
      const update = get(5);
      return natural(anchor) && bytes(update) ? { t: "update", anchor, update } : null;
    }
    case KIND.state: {
      const re = get(1);
      const update = get(5);
      const shadow = get(6);
      if (!natural(re) || !natural(anchor) || !bytes(update)) return null;
      if (shadow === undefined) return { t: "state", re, anchor, update, vector };
      if (!(shadow instanceof Map)) return null;
      const position = (shadow as Map<number, CborValue>).get(0);
      const base = (shadow as Map<number, CborValue>).get(1);
      return natural(position) && bytes(base) ? { t: "state", re, anchor, update, vector, shadow: { position, update: base } } : null;
    }
    default:
      return null;
  }
}

/** Splits outgoing messages into frames and rebuilds incoming ones. */
export class Frames {
  /** Tells this sender's frames from another's, including another session of
   * the same device. */
  private readonly sender = crypto.getRandomValues(new Uint32Array(1))[0]!;
  private next = 0;
  /** By the member the replica verified, then the sender it names. */
  private partial = new Map<string, { from: string; id: number; count: number; parts: Uint8Array[] }>();

  split(m: Message): Uint8Array[] {
    const data = encodeMessage(m);
    const count = Math.max(1, Math.ceil(data.length / FRAME));
    const id = this.next++;
    const frames: Uint8Array[] = [];
    for (let i = 0; i < count; i++) {
      frames.push(encode(new Map<number, CborValue>([[0, PROFILE_ID], [1, this.sender], [2, id], [3, i], [4, count], [5, data.subarray(i * FRAME, (i + 1) * FRAME)]])));
    }
    return frames;
  }

  /** The message this frame from member `from` completes, `partial` when
   * more of it is to come. A member's frames never touch another's. */
  join(frame: Uint8Array, from: string): Message | "partial" | null {
    try {
      const f = decode(frame);
      if (!(f instanceof Map)) return null;
      const [profile, sender, id, index, count, part] = [0, 1, 2, 3, 4, 5].map((key) => (f as Map<number, CborValue>).get(key));
      // Another profile's room on the same stream. Its documents are not this one's.
      if (profile !== PROFILE_ID) return null;
      if (!natural(sender) || !natural(id) || !natural(index) || !natural(count) || !bytes(part)) return null;
      if (count < 1 || count > MAX_FRAMES || index >= count) return null;
      const key = `${from}/${sender}`;
      let message = this.partial.get(key);
      this.partial.delete(key);
      if (index === 0) message = { from, id, count, parts: [] };
      else if (!message || message.id !== id || message.count !== count || message.parts.length !== index) return null;
      message.parts.push(part);
      if (message.parts.length < count) {
        this.partial.set(key, message);
        // The oldest goes: this member's own past its share, anyone's past the total.
        const own = [...this.partial].filter(([, m]) => m.from === from);
        if (own.length > MAX_PARTIAL_FROM) this.partial.delete(own[0]![0]);
        if (this.partial.size > MAX_PARTIAL) this.partial.delete(this.partial.keys().next().value!);
        return "partial";
      }
      const data = new Uint8Array(message.parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of message.parts) {
        data.set(p, at);
        at += p.length;
      }
      return decodeMessage(data);
    } catch {
      return null;
    }
  }
}
