/**
 * A live room for one record's body (ADR 0015): people editing the same note
 * see each other's typing, and what they type reaches the log as one entry per
 * pause.
 *
 * The room keeps two Yjs documents. The **shadow** is the room as the log
 * defines it: only log entries change it, by the profile's rules, so every
 * participant at the same log position holds the same shadow. The **live**
 * document is the shadow plus what has been typed and not yet saved; the
 * editor binds to its text.
 *
 * The room talks to the replica through {@link RoomPort} and is told what the
 * replica learns through `entry`, `receive` and `roster`. It knows nothing of
 * keys or policy.
 */
import * as Y from "yjs";
import { mdbaseError } from "../errors.js";
import type { RoomUnsaved } from "../records/room.js";
import { Frames, type Message } from "./messages.js";
import { applyEntry, encodeData, forward, FROM_LOG, FROM_PEER, liveDoc, seed, shadowDoc, textOf, textOnly } from "./profile.js";

/** Someone on the record's room stream. */
export interface RoomMember {
  /** Device ID. The writer with the lowest one saves the room's text first. */
  id: string;
  /** Whether the record's confirmed policy lets this member write it. */
  writer: boolean;
}

/** One confirmed log entry that changed the record. */
export interface RoomEntry {
  /** The entry's position in the collection log. */
  position: number;
  /** The record's revision after the entry. */
  revision: string;
  /** The body the entry produced, when it changed the body. */
  body?: string;
  /** The entry's room `data`, when it is a room checkpoint. */
  room?: Uint8Array;
}

/** A room checkpoint: an `update` of the body from `base` to `body`, refused
 * unless the record is still at `ifRevision`, carrying `data` in its `room`. */
export interface RoomCheckpoint {
  base: string;
  body: string;
  ifRevision: string;
  data: Uint8Array;
}

export type { RoomUnsaved };

export interface RoomPort {
  /** Send one message to everyone else on the stream. At most once. */
  send(bytes: Uint8Array): void;
  /** Write a checkpoint. `refused` means the record had changed first and
   * nothing was written. Rejects when the write failed for another reason. */
  checkpoint(checkpoint: RoomCheckpoint): Promise<"confirmed" | "refused">;
}

export interface RoomOptions {
  self: RoomMember;
  /** The record as this replica has it confirmed. */
  head: { position: number; revision: string; body: string };
  /** The other members this replica can reach now. */
  members: RoomMember[];
  /** Whether this replica can reach the log service now. */
  link: boolean;
  port: RoomPort;
}

/**
 * - `joining`: waiting for the room's document. There is no text to edit yet.
 * - `live`: the editor may type.
 * - `moving`: the room has a newer document. This one is being saved before
 *   the room takes the other; show it read-only.
 */
export type RoomStatus = "joining" | "live" | "moving" | "closed";

/** Largest body a room holds, in UTF-8 bytes. */
export const MAX_ROOM_BODY = 1 << 20;

/** At most one stream message per this many milliseconds. */
const PACE_MS = 50;
/** Save after this long without a change, as autosave does. */
const IDLE_MS = 650;
/** Save at least this often while the typing does not pause. */
const MAX_MS = 30_000;
/** Each writer ahead of this one gets this much longer to save first. */
const GRACE_MS = 5_000;
/** Each writer ahead of this one gets this long to answer a `sync` first. */
const ANSWER_MS = 250;
/** How long to wait for an answer before asking again. */
const ASK_MS = 1_000;
/** How many times a joiner asks before it starts the document itself. */
const ASKS = 3;
/** A member's `sync` is answered at most once in this long while it stays
 * in the room. Joiners and resyncs ask once in {@link ASK_MS}. */
const ANSWER_INTERVAL_MS = ASK_MS / 2;
/** Frames waiting to be sent before an answer to a `sync` is left out: about
 * three MiB, a dozen seconds of the pace. The asker asks again. */
const MAX_QUEUED_FRAMES = 256;

type Timer = ReturnType<typeof setTimeout>;

interface Documents {
  /** The log position of the entry the document started from. Its identity.
   * The shadow is at the room's `head`. */
  anchor: number;
  shadow: Y.Doc;
  live: Y.Doc;
  /** Updates the live document has and the shadow may lack. */
  unsaved: Uint8Array[];
  /** Some of them were typed here. The rest is other members' to save. */
  mine: boolean;
  /** Started here while this replica was not on the stream, so the members
   * it could not see may hold the room's document. */
  unseen: boolean;
}

/** A Yjs update that changes nothing. */
const NO_UPDATE = new Uint8Array([0, 0]);

const nonce = (): number => crypto.getRandomValues(new Uint32Array(1))[0]!;
export const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

export class Room {
  private self: RoomMember;
  private readonly port: RoomPort;
  private head: { position: number; revision: string };
  /** The confirmed body, kept only while there is no document to hold it. */
  private body: string | null;
  private members: RoomMember[];
  private link: boolean;
  private docs: Documents | null = null;
  private state: RoomStatus = "joining";
  private listeners = new Set<() => void>();
  /** `saved` as its listeners were last told. */
  private toldSaved = true;
  private savedListeners = new Set<() => void>();
  private typedListeners = new Set<() => void>();

  private frames = new Frames();
  private outbox: Uint8Array[] = [];
  private typed: Uint8Array[] = [];
  private pace: Timer | undefined;

  private asking: { nonce: number; asks: number; timer: Timer | undefined } | null = null;
  /** A document from a writer whose shadow is ahead of this replica, until
   * the replica reaches that position and can check it. */
  private offered: { anchor: number; shadow: { position: number; update: Uint8Array }; unsaved: Uint8Array } | null = null;
  /** By request: who asked, and the answer to send after the others' turns. */
  private answers = new Map<number, { peer: string; timer: Timer; delay: number; send: () => void }>();
  /** When each member's `sync` was last taken up. */
  private answered = new Map<string, number>();
  private resyncing: { nonce: number; timer: Timer } | null = null;
  private told: Timer | undefined;

  private idle: Timer | undefined;
  private deadline: Timer | undefined;
  private inFlight = false;
  /** A checkpoint settled against this position and its entry has not arrived. */
  private awaitingEntry = false;
  /** The room data of a checkpoint that is on its way to the log, or is
   * there and its entry has not arrived: the log may hold text the shadow
   * does not show yet. Its entry carries the same data. */
  private landing: Uint8Array | null = null;
  private waiters: { resolve: () => void; reject: (error: unknown) => void }[] = [];

  constructor(options: RoomOptions, private readonly deliverPeerTimeout: (apply: () => void) => void = apply => apply()) {
    if (new TextEncoder().encode(options.head.body).length > MAX_ROOM_BODY) {
      throw mdbaseError("too_large", "a room holds a body of at most 1 MiB", { details: { limit: MAX_ROOM_BODY } });
    }
    this.self = options.self;
    this.port = options.port;
    this.head = { position: options.head.position, revision: options.head.revision };
    this.body = options.head.body;
    this.members = options.members;
    this.link = options.link;
    this.start();
  }

  get status(): RoomStatus {
    return this.state;
  }

  /** The text to bind the editor to. It is another object after the room
   * takes a different document, which `subscribe` reports. */
  get text(): Y.Text | null {
    return this.docs ? textOf(this.docs.live) : null;
  }

  /** Whether this session has nothing left to save: the log holds what its
   * document shows, and no save of other text is on its way there. A viewer
   * never has anything to save. */
  get saved(): boolean {
    return !this.self.writer || (!this.ahead() && !this.landing);
  }

  /** Called when `status` or `text` changes. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Called when `saved` changes. */
  subscribeSaved(listener: () => void): () => void {
    this.savedListeners.add(listener);
    return () => this.savedListeners.delete(listener);
  }

  /** What this session typed that the log lacks, with the confirmed body it
   * was typed against. Text nobody typed here is not in it: the members who
   * typed it hold it and save it, and a copy kept here would come back as
   * this person's own draft of words that are already in the record. */
  get draft(): RoomUnsaved | null {
    const docs = this.docs;
    return docs && docs.mine && !this.saved ? { base: textOf(docs.shadow).toString(), body: textOf(docs.live).toString() } : null;
  }

  /** Called when this session types: `draft` has more in it. */
  subscribeTyped(listener: () => void): () => void {
    this.typedListeners.add(listener);
    return () => this.typedListeners.delete(listener);
  }

  /** A confirmed entry changed the record. Entries arrive in log order. */
  entry(entry: RoomEntry): void {
    if (this.state === "closed") return;
    if (entry.position <= this.head.position) throw mdbaseError("invalid_request", "room entries arrive in log order");
    this.head = { position: entry.position, revision: entry.revision };
    this.awaitingEntry = false;
    if (this.landing && entry.room && sameBytes(entry.room, this.landing)) this.landing = null;
    const docs = this.docs;
    if (!docs) {
      if (entry.body !== undefined) this.body = entry.body;
      const offered = this.offered;
      if (offered && offered.shadow.position <= this.head.position) {
        this.offered = null;
        this.enter(offered.anchor, offered.shadow, offered.unsaved);
      }
      return;
    }
    // A document's shadow is never ahead of this replica: it takes every
    // entry after the one it was taken at.
    if (entry.body !== undefined) {
      applyEntry(docs.shadow, docs.anchor, entry.position, entry.body, entry.room);
      forward(docs.shadow, docs.live);
      this.prune(docs);
    }
    this.review();
    this.note();
  }

  /** A room message from `from`, already opened and verified by the replica. */
  receive(bytes: Uint8Array, from: RoomMember): void {
    if (this.state === "closed") return;
    const message = this.frames.join(bytes, from.id);
    if (message === "partial") {
      // A long message is on its way, most likely the answer to a `sync`.
      // Neither ask again nor answer in its sender's place while it arrives.
      if (from.writer) this.wait();
      return;
    }
    // Nothing a viewer sends is applied. It may ask for the room's state.
    if (!message || (!from.writer && message.t !== "sync")) return;
    const docs = this.docs;
    if (!docs) {
      if (message.t === "state" && message.shadow) this.enter(message.anchor, message.shadow, message.update);
      return;
    }
    if (message.t === "sync" && message.anchor === null) {
      const position = message.position!;
      const turn = this.turn(message.nonce, from);
      if (turn === undefined) return;
      this.answer(message.nonce, from.id, turn, () => {
        const now = this.docs;
        // A joiner applies later entries itself and cannot apply earlier ones.
        if (!now || this.head.position < position) return;
        this.post({
          t: "state",
          re: message.nonce,
          anchor: now.anchor,
          update: this.unsaved(now),
          shadow: { position: this.head.position, update: Y.encodeStateAsUpdate(now.shadow) },
        });
      });
      return;
    }
    if (message.anchor !== docs.anchor) {
      // Two documents for one record. A viewer's says nothing about which the
      // writers hold, and a viewer takes whichever they hold.
      if (!from.writer) return;
      if (!this.self.writer || message.anchor! > docs.anchor) {
        this.move();
      } else if (this.told === undefined) {
        // The later document stays. Say so, at most once a second.
        this.told = setTimeout(() => (this.told = undefined), ASK_MS);
        this.post({ t: "sync", nonce: nonce(), anchor: docs.anchor, vector: Y.encodeStateVector(docs.live) });
      }
      return;
    }
    if (message.t === "sync") {
      const vector = message.vector!;
      const turn = this.turn(message.nonce, from);
      if (turn === undefined) return;
      this.answer(message.nonce, from.id, turn, () => {
        const now = this.docs;
        if (now?.anchor !== message.anchor) return;
        try {
          const update = Y.encodeStateAsUpdate(now.live, vector);
          this.post({ t: "state", re: message.nonce, anchor: now.anchor, update, vector: Y.encodeStateVector(now.live) });
        } catch {
          // Not a state vector.
        }
      });
      return;
    }
    if (!this.absorb(docs, message.update)) return;
    if (message.t === "update") {
      // An update whose dependencies are missing: something before it was lost.
      if (docs.live.store.pendingStructs) this.resync();
      return;
    }
    // Someone answered this `sync`. One answer is enough.
    clearTimeout(this.answers.get(message.re)?.timer);
    this.answers.delete(message.re);
    if (message.vector && this.resyncing?.nonce === message.re) {
      clearTimeout(this.resyncing.timer);
      this.resyncing = null;
      try {
        this.post({ t: "state", re: message.re, anchor: docs.anchor, update: Y.encodeStateAsUpdate(docs.live, message.vector) });
      } catch {
        // Not a state vector.
      }
    }
  }

  /** Who else this replica can reach on the stream, and whether it can reach
   * the log service at all. `self` is this session when that changed: it may
   * write now or no longer, or its replica gave it another ID. */
  roster(members: RoomMember[], link: boolean, self: RoomMember = this.self): void {
    if (this.state === "closed") return;
    const back = link && !this.link;
    const writer = self.writer !== this.self.writer;
    // A replica that lost the stream lists nobody on it: they are cut off, not gone.
    const left = (link || !this.link) && this.writers().some((gone) => !members.some((member) => member.id === gone.id));
    this.members = members;
    this.link = link;
    this.self = self;
    // A member that left and joined again asks as a joiner, and is answered.
    for (const peer of this.answered.keys()) if (!members.some((member) => member.id === peer)) this.answered.delete(peer);
    const docs = this.docs;
    if (this.asking && !this.writers().length) this.seed();
    else if (back && docs?.unseen && !docs.mine && !docs.unsaved.length && this.writers().length) {
      // A replica joins the stream after the session joins the room, so a
      // session that joined again found nobody listed and started a document
      // at its later position. Announced, it would win, and every member
      // typing in the room's document would stop to save and move to it
      // (#2648). Nothing was typed in it: take the room's document instead.
      this.leave();
      this.start();
    } else if (back && docs) this.resync();
    if (link && this.docs) this.docs.unseen = false;
    // A writer that is gone saves nothing more, so the wait it was owed is
    // over: the first writer left saves what it typed now. Its own device
    // kept that text when its page closed, and asks to write it again if it
    // opens the note before the log has it.
    if (left && !this.rank()) this.save();
    if (writer) {
      // A writer saves at the next pause. A viewer waits for someone to.
      this.disarm();
      if (this.ahead()) this.arm();
      this.note();
    }
  }

  /** Resolves when the log holds everything this document does. Saves at once
   * rather than at the next pause. */
  flush(): Promise<void> {
    if (this.saved) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.review();
    });
  }

  /**
   * The replica's confirmed record moved without its entries: it installed a
   * snapshot, or the log lost its tail. The shadow cannot follow, so the room
   * drops its document and takes one again from `head`.
   */
  reset(head: RoomOptions["head"]): RoomUnsaved | null {
    if (this.state === "closed") return null;
    const unsaved = this.drop();
    this.head = { position: head.position, revision: head.revision };
    this.body = head.body;
    this.awaitingEntry = false;
    this.landing = null;
    this.settle(unsaved, "the room's document was dropped before it was saved");
    this.start();
    return unsaved;
  }

  /** Send a checkpoint of unsaved text now, if one can be made. */
  save(): void {
    if (this.self.writer && this.state !== "closed") this.checkpoint();
  }

  /** Ask the others for what this session missed, after messages to it may
   * have been lost. */
  resync(): void {
    const docs = this.docs;
    if (!docs || this.resyncing) return;
    const request = nonce();
    this.resyncing = { nonce: request, timer: setTimeout(() => (this.resyncing = null), ASK_MS) };
    this.post({ t: "sync", nonce: request, anchor: docs.anchor, vector: Y.encodeStateVector(docs.live) });
  }

  /** Leave the room. `flush` first to leave nothing unsaved. */
  close(): RoomUnsaved | null {
    if (this.state === "closed") return null;
    const unsaved = this.drop();
    this.set("closed");
    this.settle(unsaved, "the room was closed before it was saved");
    return unsaved;
  }

  /** Drop the document, and hand back its `draft`. */
  private drop(): RoomUnsaved | null {
    const unsaved = this.draft;
    this.leave();
    return unsaved;
  }

  /** Answer whoever waits in `flush` for a document that is gone. */
  private settle(unsaved: RoomUnsaved | null, why: string): void {
    for (const waiter of this.waiters.splice(0)) {
      if (unsaved) waiter.reject(mdbaseError("cancelled", why));
      else waiter.resolve();
    }
  }

  private set(status: RoomStatus): void {
    this.state = status;
    for (const listener of [...this.listeners]) listener();
    this.note();
  }

  /** Tell whoever watches `saved` if it changed. */
  private note(): void {
    if (this.saved === this.toldSaved) return;
    this.toldSaved = this.saved;
    for (const listener of [...this.savedListeners]) listener();
  }

  private writers(): RoomMember[] {
    return this.members.filter((member) => member.writer);
  }

  // ---- taking a document ----

  /** Without a document: take the room's from a writer, or start it. */
  private start(): void {
    this.set("joining");
    if (!this.writers().length) return this.seed();
    this.asking = { nonce: nonce(), asks: 0, timer: undefined };
    this.ask();
  }

  private ask(): void {
    const asking = this.asking!;
    // Members can be listed and gone. They must not hold a joiner forever.
    if (asking.asks === ASKS) {
      return this.deliverPeerTimeout(() => {
        // A peer's answer may already be buffered ahead of this timeout.
        if (this.asking !== asking) return;
        this.seed();
        // If the others are there after all, say which document we hold.
        this.resync();
      });
    }
    asking.asks++;
    this.post({ t: "sync", nonce: asking.nonce, anchor: null, position: this.head.position });
    asking.timer = setTimeout(() => this.ask(), ASK_MS);
  }

  /** Start every wait for an answer again. */
  private wait(): void {
    if (this.asking) {
      clearTimeout(this.asking.timer);
      this.asking.timer = setTimeout(() => this.ask(), ASK_MS);
    }
    for (const [request, answer] of this.answers) {
      clearTimeout(answer.timer);
      this.answer(request, answer.peer, answer.delay, answer.send);
    }
  }

  private seed(): void {
    const shadow = shadowDoc();
    seed(shadow, this.head.position, this.body!);
    this.adopt({ anchor: this.head.position, shadow, live: liveDoc(), unsaved: [], mine: false, unseen: !this.link });
  }

  private enter(anchor: number, from: { position: number; update: Uint8Array }, unsaved: Uint8Array): void {
    // A shadow behind this replica cannot be brought forward: the entries
    // between have already gone by. Ask again once its holder has caught up.
    if (from.position < this.head.position) return;
    // One ahead is checked against the log once this replica is there.
    if (from.position > this.head.position) {
      this.offered = { anchor, shadow: from, unsaved };
      return;
    }
    if (!textOnly(from.update) || !textOnly(unsaved)) return;
    const shadow = shadowDoc();
    try {
      Y.applyUpdate(shadow, from.update, FROM_LOG);
    } catch {
      return;
    }
    if (textOf(shadow).toString() !== this.body) return;
    this.adopt({ anchor, shadow, live: liveDoc(), unsaved: [], mine: false, unseen: false }, unsaved);
  }

  private adopt(docs: Documents, unsaved?: Uint8Array): void {
    if (this.asking) clearTimeout(this.asking.timer);
    this.asking = null;
    this.offered = null;
    forward(docs.shadow, docs.live);
    docs.live.on("update", (update: Uint8Array, origin: unknown) => {
      // Anything the room did not apply itself is someone typing here.
      if (origin === FROM_LOG || origin === FROM_PEER || this.docs !== docs) return;
      docs.mine = true;
      docs.unsaved.push(update);
      if (this.self.writer) {
        this.typed.push(update);
        this.pump();
      }
      this.arm();
      this.note();
      for (const listener of [...this.typedListeners]) listener();
    });
    this.docs = docs;
    this.body = null;
    if (unsaved) this.absorb(docs, unsaved);
    this.set("live");
  }

  /** Apply a peer's update to the live document. It is kept as received: an
   * update whose dependencies are missing waits inside the document and can
   * complete at any later change, so only the update itself says what the
   * shadow may still lack. */
  private absorb(docs: Documents, update: Uint8Array): boolean {
    if (!textOnly(update)) return false;
    try {
      Y.applyUpdate(docs.live, update, FROM_PEER);
    } catch {
      return false;
    }
    docs.unsaved.push(update);
    this.arm();
    this.note();
    return true;
  }

  /** Drop the document and everything that was about it. */
  private leave(): void {
    const docs = this.docs;
    if (docs) {
      this.body = textOf(docs.shadow).toString();
      this.docs = null;
      docs.live.destroy();
      docs.shadow.destroy();
    }
    for (const timer of [this.pace, this.idle, this.deadline, this.told, this.asking?.timer, this.resyncing?.timer, ...[...this.answers.values()].map((a) => a.timer)]) {
      clearTimeout(timer);
    }
    this.pace = this.idle = this.deadline = this.told = undefined;
    this.asking = this.resyncing = this.offered = null;
    this.answers.clear();
    this.answered.clear();
    this.outbox = [];
    this.typed = [];
  }

  /** The room has another document. Save what this one holds that the log
   * lacks, then take the other (`review` does, once that is saved). */
  private move(): void {
    if (this.state !== "live") return;
    this.set("moving");
    this.review();
  }

  // ---- the stream ----

  private post(message: Message): void {
    // A room of one sends nothing.
    if (!this.members.length) return;
    const frames = this.frames.split(message);
    // An answer waits for nothing else queued past the bound. What is typed
    // is always sent.
    if (message.t === "state" && this.outbox.length && this.outbox.length + frames.length > MAX_QUEUED_FRAMES) return;
    this.outbox.push(...frames);
    this.pump();
  }

  private pump(): void {
    if (this.pace !== undefined) return;
    if (!this.outbox.length && this.typed.length) {
      // Typing is one update per pace. With nobody to hear it, it is only unsaved.
      if (this.docs && this.members.length) {
        const update = this.typed.length === 1 ? this.typed[0]! : Y.mergeUpdates(this.typed);
        this.outbox.push(...this.frames.split({ t: "update", anchor: this.docs.anchor, update }));
      }
      this.typed = [];
    }
    const frame = this.outbox.shift();
    if (!frame) return;
    this.port.send(frame);
    this.pace = setTimeout(() => {
      this.pace = undefined;
      this.pump();
    }, PACE_MS);
  }

  /** Answer a `sync`, after the writers ahead of this one had their turn. A
   * message goes to the whole stream, so one answer serves everybody. */
  private answer(request: number, peer: string, delay: number, send: () => void): void {
    const timer = setTimeout(() => {
      this.answers.delete(request);
      send();
    }, delay);
    this.answers.set(request, { peer, timer, delay, send });
  }

  /** How long to leave a `sync` from `from` to the writers ahead of this one,
   * or nothing if this session does not answer it. A member has one answer
   * waiting at a time, and one taken up per {@link ANSWER_INTERVAL_MS}. */
  private turn(request: number, from: RoomMember): number | undefined {
    if (!this.self.writer || this.answers.has(request)) return undefined;
    if ([...this.answers.values()].some((answer) => answer.peer === from.id)) return undefined;
    const now = Date.now();
    for (const [peer, at] of this.answered) if (now - at >= ANSWER_INTERVAL_MS) this.answered.delete(peer);
    if (this.answered.has(from.id)) return undefined;
    this.answered.set(from.id, now);
    return this.rank(from) * ANSWER_MS;
  }

  /** How many writers come before this one, by device ID. */
  private rank(except?: RoomMember): number {
    return this.writers().filter((member) => member.id !== except?.id && member.id < this.self.id).length;
  }

  // ---- writing back ----

  /** Whether the live document shows text the log does not have. */
  private ahead(): boolean {
    const docs = this.docs;
    return !!docs && textOf(docs.live).toString() !== textOf(docs.shadow).toString();
  }


  /**
   * A Yjs update that takes the shadow to the live document, sized by what
   * was typed since the shadow and not by the document's history.
   *
   * Neither form Yjs offers is that. The updates made since carry one item
   * per keystroke. The difference between the documents packs a run of typing
   * into one item, and lists every deletion the document has ever seen. A v1
   * update is its items followed by its deletions, so this takes the items of
   * the difference and the deletions of the updates made since.
   */
  private unsaved(docs: Documents): Uint8Array {
    const since = this.since(docs);
    const store = docs.live.store;
    // Updates waiting on missing items are in neither part cleanly.
    if (store.pendingStructs || store.pendingDs) return since;
    const vector = Y.encodeStateVector(docs.live);
    const difference = Y.encodeStateAsUpdate(docs.live, Y.encodeStateVector(docs.shadow));
    // With no items to send, an update is a zero and the document's deletions.
    const history = Y.encodeStateAsUpdate(docs.live, vector).length - 1;
    const deletions = Y.diffUpdate(since, vector).subarray(1);
    const update = new Uint8Array(difference.length - history + deletions.length);
    update.set(difference.subarray(0, difference.length - history));
    update.set(deletions, difference.length - history);
    return update;
  }

  /** The updates the live document has taken and the shadow may lack, as one. */
  private since(docs: Documents): Uint8Array {
    if (docs.unsaved.length > 1) docs.unsaved = [Y.mergeUpdates(docs.unsaved)];
    return docs.unsaved[0] ?? NO_UPDATE;
  }

  /** After the shadow moved: forget the updates it now has. */
  private prune(docs: Documents): void {
    const vector = Y.encodeStateVector(docs.shadow);
    const store = docs.live.store;
    // The live document holds everything the shadow does. With the same
    // items, the same length and nothing waiting, it holds nothing more.
    const same = !store.pendingStructs && !store.pendingDs && sameBytes(vector, Y.encodeStateVector(docs.live)) && textOf(docs.live).length === textOf(docs.shadow).length;
    if (same) {
      docs.unsaved = [];
      docs.mine = false;
    } else if (docs.unsaved.length) docs.unsaved = [Y.diffUpdate(this.since(docs), vector)];
  }

  private get urgent(): boolean {
    return this.waiters.length > 0 || this.state === "moving";
  }

  /** The live document changed: save at the next pause. */
  private arm(): void {
    if (!this.self.writer) {
      // A viewer cannot save. Text it shows that no writer saves came from a
      // writer that is gone, so it takes the room's document again.
      this.deadline ??= setTimeout(() => {
        this.deadline = undefined;
        if (this.ahead()) this.move();
      }, MAX_MS + (this.writers().length + 1) * GRACE_MS);
      return;
    }
    const grace = this.urgent ? 0 : this.rank() * GRACE_MS;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.checkpoint(), this.urgent ? 0 : IDLE_MS + grace);
    this.deadline ??= setTimeout(() => this.checkpoint(), MAX_MS + grace);
  }

  private disarm(): void {
    clearTimeout(this.idle);
    clearTimeout(this.deadline);
    this.idle = this.deadline = undefined;
  }

  /** After the shadow moved or a checkpoint settled: is there still text to
   * save, and is anything going to save it? */
  private review(): void {
    const docs = this.docs;
    if (!docs) return;
    if (this.saved) {
      // A viewer goes on waiting while it shows text that is not saved.
      if (this.self.writer || !this.ahead()) this.disarm();
      for (const waiter of this.waiters.splice(0)) waiter.resolve();
      if (this.state === "moving" && !this.inFlight) {
        this.leave();
        this.start();
      }
      return;
    }
    if (this.inFlight) return;
    if (this.urgent || this.idle === undefined) this.arm();
  }

  private checkpoint(): void {
    this.disarm();
    const docs = this.docs;
    // The entry that settles each of these calls `review`.
    if (!docs || this.inFlight || this.landing || this.awaitingEntry) return;
    const base = textOf(docs.shadow).toString();
    const body = textOf(docs.live).toString();
    if (base === body) return this.review();
    const data = encodeData(docs.anchor, this.unsaved(docs));
    this.inFlight = true;
    this.landing = data;
    const at = this.head.position;
    const settle = (landed: boolean, after: () => void): void => {
      this.inFlight = false;
      // A checkpoint the log took stays `landing` until its entry arrives.
      if (!landed || this.docs !== docs) this.landing = null;
      if (this.docs === docs) after();
      // The room has another document since, which may be waiting to save.
      else this.review();
      this.note();
    };
    this.port.checkpoint({ base, body, ifRevision: this.head.revision, data }).then(
      (outcome) =>
        settle(outcome === "confirmed", () => {
          // Refused: a newer entry exists. Wait for it unless it is already
          // here.
          this.awaitingEntry = outcome === "refused" && this.head.position === at;
          this.review();
        }),
      (error: unknown) =>
        settle(false, () => {
          for (const waiter of this.waiters.splice(0)) waiter.reject(error);
          if (this.state === "moving") this.set("live");
          this.deadline ??= setTimeout(() => this.checkpoint(), MAX_MS + this.rank() * GRACE_MS);
        }),
    );
  }
}
