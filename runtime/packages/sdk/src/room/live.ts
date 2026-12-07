/**
 * A room on a replica (`replica-client-api.md` §15): joins the record's room,
 * hands the replica's pushes to a {@link Room}, and sends the room's frames
 * and checkpoints back through the client.
 */
import type * as Y from "yjs";
import { toHex, type CborValue } from "../cbor.js";
import type { MdbaseClient } from "../client.js";
import { reserveRoom, roomParams, submitCheckpoint, type RoomTransport } from "./transport.js";
import { openRoomPort } from "./remote-port.js";
import { isMdbaseError, mdbaseError } from "../errors.js";
import { ROOM_FEATURE, servesRooms, type RecordRoom, type RecordRoomStatus, type RoomEvents, type RoomFlight, type RoomHandle as SessionRoom, type RoomProvider, type RoomUnsaved } from "../records/room.js";
import { WriteRefusal, type Session } from "../session.js";
import { diffEdits, revisionOf, uuidv7 } from "../values.js";
import { roomEndPush, roomEntryPush, roomFramePush, roomJoinResult, roomMembersPush, type RoomEntryPush, type RoomJoinResult, type Uuid } from "../wire.js";
import { Room, sameBytes, type RoomCheckpoint, type RoomEntry, type RoomMember } from "./room.js";

/** How long a checkpoint the log refused as stale waits for the entry that
 * made it stale before the room hands its text back. */
const LATE_ENTRY_MS = 5_000;

/** IDs order as byte strings, a prefix first. So does their hex. */
const member = (m: { id: Uint8Array; writer: boolean }): RoomMember => ({ id: toHex(m.id), writer: m.writer });

/** A record's live room. Read the handle again on each `changed()`. */
export interface RoomHandle extends SessionRoom {
  /** While joining, show the record body read-only. While live, a writer can
   * bind the editor to the text. While moving, show the old text read-only
   * until the room supplies its replacement. */
  readonly status: RecordRoomStatus;
  /** The shared Yjs text, or null while joining. Rebind when it changes. */
  readonly text: Y.Text | null;
  /** Whether the replica lets this membership write the record through the room. */
  readonly writer: boolean;
}

class LiveRoom implements RoomHandle {
  private events?: RoomEvents;
  private room: Room | null = null;
  /** Deliveries waiting for both the join answer and the caller's listener. */
  private early: (() => void)[] = [];
  /** The current join or rejoin has its answer. Until then its pushes wait,
   * even if the handle already has a listener. */
  private answered = false;
  private self: RoomMember = { id: "", writer: false };
  /** The record's confirmed position, as the replica last told this room. */
  private at = { position: 0, revision: "" };
  /** The last checkpoint sent, until the log is known not to have it or its
   * entry has arrived: `data` is the room data that entry carries. */
  private flight: (RoomFlight & { data: Uint8Array }) | null = null;
  private over = false;
  /** Settles when the replica has answered the last checkpoint submitted. */
  private sent: Promise<void> = Promise.resolve();
  constructor(readonly record: Uuid, private readonly port: RoomTransport, private readonly released: () => void) {}

  get status(): RecordRoomStatus {
    return this.room!.status as RecordRoomStatus;
  }

  get text(): Y.Text | null {
    return this.room!.text;
  }

  get writer(): boolean {
    return this.self.writer;
  }

  get saved(): boolean {
    return this.room!.saved;
  }

  get draft(): RoomUnsaved | null {
    return this.over ? null : this.room!.draft;
  }

  flush(): Promise<void> {
    return this.room!.flush();
  }

  close(): RoomUnsaved | null {
    if (this.over) return null;
    // Text that goes as a checkpoint keeps its identity for the others in
    // the room, who may hold it too. An ordinary edit of it would not.
    this.room?.save();
    const unsaved = this.shut();
    this.leave();
    return unsaved;
  }

  /** The replica takes a checkpoint only from a member, so the leave follows
   * the last one sent. */
  leave(): void {
    void this.sent.then(() => {
      this.port.leave();
      this.out();
    });
  }

  /** The replica does not have this session in the room. */
  private out(): void {
    this.released();
  }

  private drain(): void {
    if ((this.answered || this.over) && this.events) {
      for (const push of this.early.splice(0)) push();
    }
  }

  /** Start the room from the replica’s answer to the join. */
  start(joined: RoomJoinResult): void {
    this.self = member({ id: joined.member, writer: joined.writer });
    this.at = { position: joined.head.seq, revision: joined.head.revision };
    this.room = new Room({
      self: this.self,
      head: { position: joined.head.seq, revision: joined.head.revision, body: joined.head.body },
      members: joined.members.map(member),
      link: joined.link,
      port: {
        // At most once: a frame the replica cannot take is one the stream lost.
        send: (bytes) => this.port.send(bytes),
        checkpoint: (checkpoint) => this.checkpoint(checkpoint),
      },
    }, apply => this.push(apply));
    const changed = (): void => {
      if (!this.over) this.events?.changed();
    };
    this.room.subscribe(changed);
    this.room.subscribeSaved(changed);
    this.room.subscribeTyped(() => {
      if (!this.over) this.events?.typed?.();
    });
    this.answered = true;
  }

  listen(events: RoomEvents): void {
    if (this.events) throw mdbaseError("invalid_request", "This room already has a listener.");
    this.events = events;
    this.drain();
  }

  /** The client has a new session with the replica, which knows nothing of
   * the old one's rooms. */
  async rejoin(session: Session): Promise<void> {
    const room = this.room;
    if (this.over || !room) return;
    this.answered = false;
    // The answer follows any buffered pushes from the old connection and
    // precedes pushes received while the new connection answers the join.
    const replyAt = this.early.length;
    let joined: RoomJoinResult | undefined;
    if (servesRooms(session.hello)) {
      try {
        joined = roomJoinResult.dec(await session.request("room_join", roomParams(this.record)));
      } catch {
        // The replica no longer gives this session the room.
      }
    }
    if (this.over) return;
    this.early.splice(replyAt, 0, () => {
      if (this.over) return;
      if (!joined) return this.end(session.closed);
      if (joined.head.seq !== this.at.position || joined.head.revision !== this.at.revision) {
        this.reset({ record: this.record, seq: joined.head.seq, revision: joined.head.revision, body: joined.head.body, reset: true });
      }
      if (!this.over) this.roster(joined.members.map(member), joined.link, joined.writer, toHex(joined.member));
      // Frames sent while this session was away never reached it, and a
      // checkpoint tried then had nowhere to go: its next try is not due for
      // half a minute.
      if (!this.over) {
        room.resync();
        room.save();
      }
    });
    this.answered = true;
    this.drain();
  }

  /** A push for this record. `apply` runs once the room exists. */
  push(apply: (room: Room) => void): void {
    const run = (): void => {
      if (this.over) return;
      try {
        apply(this.room!);
      } catch {
        // The replica told the room something it cannot follow.
        this.end();
      }
    };
    if (this.answered && this.events) run();
    else this.early.push(run);
  }

  entry(push: RoomEntryPush): void {
    if (push.reset) return this.reset(push);
    const entry: RoomEntry = { position: push.seq, revision: push.revision };
    if (push.body !== undefined) entry.body = push.body;
    if (push.data !== undefined) entry.room = push.data;
    this.room!.entry(entry);
    // The checkpoint's own entry: the room's shadow shows it now.
    if (this.flight && push.data && sameBytes(push.data, this.flight.data)) this.flight = null;
    this.at = { position: push.seq, revision: push.revision };
  }

  /** The replica's confirmed record moved without its entries. A room with
   * nothing to save starts again from it. One with unsaved text ends and
   * hands that text back to its owner. */
  private reset(push: RoomEntryPush): void {
    if (push.body === undefined) throw mdbaseError("internal", "a room reset came without the record's body");
    if (!this.room!.saved) return this.end();
    this.room!.reset({ position: push.seq, revision: push.revision, body: push.body });
    this.at = { position: push.seq, revision: push.revision };
    this.flight = null;
  }

  /** `id` is this session's member ID when the replica gave it another. */
  roster(members: RoomMember[], link: boolean, writer: boolean, id = this.self.id): void {
    // A session that may no longer write cannot save what it typed. Its
    // owner keeps the text.
    if (this.self.writer && !writer && !this.room!.saved) return this.end();
    const changed = this.self.writer !== writer;
    this.self = { id, writer };
    this.room!.roster(members, link, this.self);
    if (changed && !this.over) this.events?.changed();
  }

  /** The room is over and nobody asked for that. `joined` is whether the
   * replica still has this session in it. */
  end(joined = true): void {
    if (this.over) return;
    const unsaved = this.shut();
    if (joined) this.leave();
    else this.out();
    // A local checkpoint can fail before the editor starts listening.
    if (this.events) this.events.ended(unsaved);
    else this.early.push(() => this.events!.ended(unsaved));
  }

  private shut(): RoomUnsaved | null {
    this.over = true;
    this.early.length = 0;
    const shown = this.room?.text?.toString();
    const unsaved = this.room?.close() ?? null;
    const flight = this.flight;
    if (!flight) return unsaved;
    if (unsaved) return { ...unsaved, flight };
    // The room counts a checkpoint whose outcome nobody knows as not sent.
    // If it did land it changes the text shown here: something typed was
    // taken back since.
    return shown !== undefined && shown !== flight.body ? { base: shown, body: shown, flight } : null;
  }

  private async checkpoint(checkpoint: RoomCheckpoint): Promise<"confirmed" | "refused"> {
    const mutation = uuidv7();
    const position = this.at.position;
    const submitted = this.port.submit({
      edits: diffEdits(checkpoint.base, checkpoint.body), base: revisionOf(checkpoint.base),
      revision: checkpoint.ifRevision, data: checkpoint.data,
    }, mutation);
    this.sent = submitted.then(() => {}, () => {});
    // Why the log does not have it, when that is known.
    let refusal: unknown;
    /** The replica took the checkpoint and the log refused it afterwards. */
    let late = false;
    const refused = (error: unknown): false => {
      refusal = error;
      return false;
    };
    const outcome = submitted.then(
      // A receipt that turns `unknown` says nothing either way.
      (write) => write.confirmed.then(() => true, (error: unknown) => {
        if (write.state !== "rejected") return Promise.reject(error);
        late = true;
        return refused(error);
      }),
      (error: unknown) => {
        // Only a refusal proves the replica did not take it. Any other
        // failure leaves that open, and so does this.
        if (error instanceof WriteRefusal) return refused(error);
        throw error;
      },
    );
    outcome.catch(() => {});
    const flight = { mutation, body: checkpoint.body, outcome, data: checkpoint.data };
    this.flight = flight;
    // A checkpoint that landed, or whose outcome nobody knows, stays in
    // `flight` until its entry arrives: whoever takes the room's text
    // meanwhile needs to know about it.
    if (await outcome) return "confirmed";
    if (this.flight === flight) this.flight = null;
    // The record had changed first, here or in the log: its entry is on the way.
    if (isMdbaseError(refusal, "conflict") && refusal.reason === "revision") {
      // A refusal from the log after the replica took the checkpoint may have
      // no entry behind it: the record is where the room last saw it. Waiting
      // for one then keeps the text unsaved, with nothing to say why (#2639).
      // Hand the text to its owner, whose own write lands or is refused where
      // the person can see it.
      if (late) this.expectEntry(position);
      return "refused";
    }
    // Its entry cannot hold it, and saving it again would fail the same way.
    if (isMdbaseError(refusal, "too_large")) this.end();
    throw refusal;
  }

  /** End the room unless an entry moves the record past `position` soon. */
  private expectEntry(position: number): void {
    setTimeout(() => {
      if (!this.over && this.at.position === position) this.end();
    }, LATE_ENTRY_MS);
  }
}

/** The rooms one client is in. */
class Rooms {
  private readonly open = new Map<Uuid, LiveRoom>();
  private readonly wired = new WeakSet<Session>();

  constructor(private readonly client: MdbaseClient) {
    client.onSession(async (session) => {
      this.wire(session);
      for (const room of [...this.open.values()]) await room.rejoin(session);
    });
  }

  async join(record: Uuid): Promise<RoomHandle> {
    const ticket = reserveRoom(this.client, record);
    const room = new LiveRoom(record, {
      send: frame => { void this.client.call("room_send", roomParams(record, frame)).catch(() => {}); },
      leave: () => { void this.client.call("room_leave", roomParams(record)).catch(() => {}); },
      submit: (checkpoint, mutation) => submitCheckpoint(this.client, record, checkpoint, mutation),
    }, () => {
      if (this.open.get(record) === room) this.open.delete(record);
      ticket.release();
    });
    await ticket.previous;
    let session: Session;
    try {
      session = await this.client.ready();
      if (!servesRooms(session.hello)) throw mdbaseError("unavailable", "This replica does not serve live rooms.", "not_implemented");
    } catch (error) {
      room.end(false);
      throw error;
    }
    this.wire(session);
    this.open.set(room.record, room);
    try {
      room.start(roomJoinResult.dec(await session.request("room_join", roomParams(record))));
    } catch (error) {
      // The replica may have joined the session and its answer been lost.
      if (session.closed) room.end(false);
      else room.leave();
      throw error;
    }
    return room;
  }

  private wire(session: Session): void {
    if (this.wired.has(session)) return;
    this.wired.add(session);
    wirePushes(session.onPush.bind(session), record => this.open.get(record), () => session.closed);
  }
}

function wirePushes(listen: (type: string, fn: (value: CborValue) => void) => void, find: (record: Uuid) => LiveRoom | undefined, closed: () => boolean) {
  const on = <T extends { record: Uuid }>(type: string, codec: { dec(value: CborValue): T }, apply: (live: LiveRoom, push: T, room: Room) => void): void => {
    listen(type, (payload) => {
      let push: T;
      try {
        push = codec.dec(payload);
      } catch {
        return;
      }
      const live = find(push.record);
      live?.push((room) => apply(live, push, room));
    });
  };
  on("room_frame", roomFramePush, (_live, push, room) => room.receive(push.frame, member({ id: push.from, writer: push.writer })));
  on("room_members", roomMembersPush, (live, push) => live.roster(push.members.map(member), push.link, push.writer));
  on("room_entry", roomEntryPush, (live, push) => live.entry(push));
  // A buffered end from a replaced connection can arrive at the listener
  // after the client has already rejoined. Leave that membership too.
  on("room_end", roomEndPush, (live) => live.end(closed()));
}

const clients = new WeakMap<MdbaseClient, Rooms>();

/**
 * Join the record by UUID. Keep one handle per client and record. A second
 * join waits for the first handle to close or end, even when a record session
 * owns it. Waiting callers join in order, after the preceding leave.
 * The join requires `room-v1` and rejects on refusal or connection failure.
 * Take the handle, decide how to bind its initial text, and call `listen`
 * at once. Until then, incoming changes wait and the handle is stale.
 */
export function joinRoom(client: MdbaseClient, record: Uuid): Promise<RoomHandle>;
/** Take a single-use port served for one record on the application's original client. */
export function joinRoom(port: MessagePort): Promise<RoomHandle>;
export async function joinRoom(...args: [MdbaseClient, Uuid] | [MessagePort]): Promise<RoomHandle> {
  if (args.length === 1) {
    let live: LiveRoom | undefined;
    const remote = openRoomPort(args[0], () => live?.end(false));
    try {
      const reply = await remote.join;
      live = new LiveRoom(reply.record, remote, remote.close);
      live.start(roomJoinResult.dec(reply.value));
      wirePushes(remote.listen, id => id === reply.record ? live : undefined, () => false);
      remote.drain();
      return live;
    } catch (error) { remote.close(); throw error; }
  }
  const [client, record] = args;
  let rooms = clients.get(client);
  if (!rooms) clients.set(client, (rooms = new Rooms(client)));
  return rooms.join(record);
}

/** Pass to `records.open(ref, { room: liveRooms })` to edit in a record session. */
export const liveRooms: RoomProvider = { feature: ROOM_FEATURE, join: joinRoom };

/** The Yjs text of a record session's room, to bind the editor to. Null when
 * the session has no room or the room is still `joining`. */
export function roomText(snapshot: { readonly room: RecordRoom | null }): Y.Text | null {
  return (snapshot.room?.text ?? null) as Y.Text | null;
}
