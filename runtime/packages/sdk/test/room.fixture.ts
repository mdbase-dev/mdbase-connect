// What a room needs from a replica, in memory: the record's log, a lossy
// stream between the open sessions, and checkpoints that land when the test
// says so. Run it under fake timers.
import { vi } from "vitest";
import { Room, type RoomCheckpoint, type RoomMember, type RoomUnsaved } from "../src/room/index.js";

export interface LogEntry {
  revision: string;
  body: string;
  /** Absent on an entry that changed only the frontmatter. */
  changed: boolean;
  room?: Uint8Array;
}

export class Session {
  room!: Room;
  alive = true;
  /** A checkpoint the room has issued and the log has not answered. */
  flight: { checkpoint: RoomCheckpoint; resolve: (outcome: "confirmed" | "refused") => void } | null = null;
  /** Frames this session has sent. */
  sent = 0;
  constructor(
    readonly hub: Hub,
    readonly member: RoomMember,
    public link: boolean,
    /** The log position this session's replica has reached. */
    public seen: number,
  ) {}

  get text(): string | null {
    return this.room.text?.toString() ?? null;
  }

  /** Type into the live document, as an editor would. */
  type(change: (text: NonNullable<Room["text"]>) => void): void {
    const text = this.room.text!;
    text.doc!.transact(() => change(text), "typing");
  }
}

export class Hub {
  readonly log: LogEntry[];
  readonly sessions: Session[] = [];
  /** Sessions that are gone and still listed, as a cut-off member is. */
  readonly ghosts = new Set<Session>();
  /** The share of stream messages that never arrive. */
  loss = 0;
  /** Checkpoints whose base was not the body they were made against. */
  readonly problems: string[] = [];
  private queues = new Map<string, { from: Session; to: Session; bytes: Uint8Array }[]>();

  constructor(
    body: string,
    private readonly random: () => number = Math.random,
  ) {
    this.log = [{ revision: "r0", body, changed: true }];
  }

  get head(): number {
    return this.log.length - 1;
  }

  get body(): string {
    return this.log[this.head]!.body;
  }

  /** A write that lands in the log: from outside the room, or a checkpoint. */
  append(body: string, room?: Uint8Array): void {
    this.log.push({ revision: `r${this.log.length}`, body, changed: body !== this.body, room });
  }

  open(id: string, options: { writer?: boolean; link?: boolean; behind?: number } = {}): Session {
    const session = new Session(this, { id, writer: options.writer ?? true }, options.link ?? true, Math.max(0, this.head - (options.behind ?? 0)));
    this.sessions.push(session);
    const at = this.log[session.seen]!;
    session.room = new Room({
      self: session.member,
      head: { position: session.seen, revision: at.revision, body: at.body },
      members: this.reach(session),
      link: session.link,
      port: {
        send: (bytes) => this.send(session, bytes),
        checkpoint: (checkpoint) =>
          new Promise((resolve) => {
            session.flight = { checkpoint, resolve };
          }),
      },
    });
    this.rosters(session);
    return session;
  }

  private reach(session: Session): RoomMember[] {
    if (!session.link) return [];
    return this.sessions.filter((other) => other !== session && other.link && (other.alive || this.ghosts.has(other))).map((other) => other.member);
  }

  /** Tell every open room who it can reach now. */
  rosters(except?: Session): void {
    for (const session of this.sessions) if (session.alive && session !== except) session.room.roster(this.reach(session), session.link);
  }

  setLink(session: Session, link: boolean): void {
    session.link = link;
    this.rosters();
  }

  /** The session is gone without a word. It stays listed until `forget`. */
  crash(session: Session): void {
    session.alive = false;
    session.room.close();
    this.ghosts.add(session);
  }

  forget(session: Session): void {
    this.ghosts.delete(session);
    this.rosters();
  }

  close(session: Session): void {
    session.alive = false;
    session.room.close();
    this.rosters();
  }

  private send(from: Session, bytes: Uint8Array): void {
    from.sent++;
    if (!from.link) return;
    for (const to of this.sessions) {
      if (to === from || !to.alive || !to.link) continue;
      if (this.loss && this.random() < this.loss) continue;
      const key = `${this.sessions.indexOf(from)}>${this.sessions.indexOf(to)}`;
      let queue = this.queues.get(key);
      if (!queue) this.queues.set(key, (queue = []));
      queue.push({ from, to, bytes });
    }
  }

  get queued(): number {
    let n = 0;
    for (const queue of this.queues.values()) n += queue.length;
    return n;
  }

  /** Deliver one message: in order from each sender, in any order across them. */
  deliver(): boolean {
    const ready = [...this.queues.values()].filter((queue) => queue.length);
    if (!ready.length) return false;
    const { from, to, bytes } = ready[Math.floor(this.random() * ready.length)]!.shift()!;
    if (to.alive && to.link) to.room.receive(bytes, from.member);
    return true;
  }

  /** Lose whatever `from` has sent that has not arrived. */
  drop(from: Session): void {
    for (const [key, queue] of this.queues) if (key.startsWith(`${this.sessions.indexOf(from)}>`)) queue.length = 0;
  }

  /** Give a session's room the next log entry its replica has not seen. */
  advance(session: Session): boolean {
    if (!session.alive || session.seen >= this.head) return false;
    const entry = this.log[++session.seen]!;
    session.room.entry({ position: session.seen, revision: entry.revision, body: entry.changed ? entry.body : undefined, room: entry.room });
    return true;
  }

  /** The session's replica jumps to the head without the entries between,
   * as one that installed a snapshot does. */
  skip(session: Session): RoomUnsaved | null {
    session.seen = this.head;
    const at = this.log[session.seen]!;
    return session.room.reset({ position: session.seen, revision: at.revision, body: at.body });
  }

  /** The log answers a session's checkpoint. */
  land(session: Session): void {
    const flight = session.flight;
    if (!flight) return;
    session.flight = null;
    const head = this.log[this.head]!;
    if (flight.checkpoint.ifRevision !== head.revision) return flight.resolve("refused");
    if (flight.checkpoint.base !== head.body) this.problems.push(`a checkpoint at ${head.revision} was made against another body`);
    this.append(flight.checkpoint.body, flight.checkpoint.data);
    flight.resolve("confirmed");
  }

  /** Run until nothing moves: messages delivered, replicas at the head,
   * checkpoints answered, timers fired up to `ms` from now. */
  async settle(ms = 1_000): Promise<void> {
    for (let waited = 0; ; waited += 50) {
      let moved = false;
      while (this.deliver()) moved = true;
      for (const session of this.sessions) {
        while (this.advance(session)) moved = true;
        if (session.flight) {
          this.land(session);
          moved = true;
        }
      }
      if (!moved && waited >= ms) return;
      await vi.advanceTimersByTimeAsync(50);
    }
  }
}
