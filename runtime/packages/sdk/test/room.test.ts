// Live rooms (ADR 0015): the room module against an in-memory log and stream.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { MdbaseError } from "../src/errors.js";
import { Frames, type Message } from "../src/room/messages.js";
import { Room, type RoomMember } from "../src/room/room.js";
import { Hub, type Session } from "./room.fixture.js";

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const append = (session: Session, text: string) => session.type((t) => t.insert(t.length, text));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a room of one", () => {
  it("sends nothing and saves at the pause", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    expect(a.room.status).toBe("live");
    append(a, "two\n");
    await wait(649);
    expect(a.flight).toBeNull();
    await wait(1);
    expect(a.flight!.checkpoint).toMatchObject({ base: "one\n", body: "one\ntwo\n", ifRevision: "r0" });
    expect(a.sent).toBe(0);
    await hub.settle();
    expect(hub.body).toBe("one\ntwo\n");
    expect(hub.log).toHaveLength(2);
    // Nothing left to save, so nothing more is written.
    await wait(60_000);
    expect(hub.log).toHaveLength(2);
  });

  it("saves at least every 30 seconds of unbroken typing", async () => {
    const hub = new Hub("");
    const a = hub.open("a");
    for (let i = 0; i < 70; i++) {
      append(a, "x");
      await wait(500);
    }
    expect(a.flight).not.toBeNull();
  });

  it("uses the revision a frontmatter change left", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    hub.append("one\n");
    await hub.settle();
    append(a, "two\n");
    await wait(650);
    expect(a.flight!.checkpoint.ifRevision).toBe("r1");
  });

  it("retries a refused checkpoint after reading the entry that beat it", async () => {
    const hub = new Hub("one\ntwo\n");
    const a = hub.open("a");
    a.type((t) => t.insert(0, "zero\n"));
    await wait(650);
    hub.append("one\ntwo\nthree\n");
    hub.land(a);
    await wait(5_000);
    // Refused, and not tried again against a revision it knows is old.
    expect(a.flight).toBeNull();
    hub.advance(a);
    expect(a.text).toBe("zero\none\ntwo\nthree\n");
    await wait(650);
    expect(a.flight!.checkpoint).toMatchObject({ base: "one\ntwo\nthree\n", body: "zero\none\ntwo\nthree\n", ifRevision: "r1" });
    await hub.settle();
    expect(hub.body).toBe("zero\none\ntwo\nthree\n");
  });

  it("merges an outside change into the line being typed in", async () => {
    const hub = new Hub("hello world\n");
    const a = hub.open("a");
    a.type((t) => t.insert(6, "brave "));
    hub.append("hello world!\n");
    hub.advance(a);
    expect(a.text).toBe("hello brave world!\n");
    await hub.settle();
    expect(hub.body).toBe("hello brave world!\n");
  });

  it("saves what was typed since the last save, not the document's history", async () => {
    const hub = new Hub("word ".repeat(4_000));
    const a = hub.open("a");
    // A sentence typed a key at a time is one run of text, not one item a key.
    for (let i = 0; i < 300; i++) a.type((t) => t.insert(100 + i, "x"));
    await wait(650);
    expect(a.flight!.checkpoint.data.length).toBeLessThan(360);
    await hub.settle();
    // A long session: three thousand scattered deletions, saved.
    for (let i = 3_000; i > 0; i--) a.type((t) => t.delete(i * 5, 1));
    await hub.settle();
    append(a, "ten chars.");
    await wait(650);
    expect(a.flight!.checkpoint.data.length).toBeLessThan(64);
    await hub.settle();
    for (let i = 0; i < 300; i++) a.type((t) => t.insert(100 + i, "y"));
    a.type((t) => t.delete(50, 10));
    await wait(650);
    expect(a.flight!.checkpoint.data.length).toBeLessThan(360);
    await hub.settle();
    expect(a.text).toBe(hub.body);
    // Every save carried the typed items themselves: nothing was imported as text.
    const clients = [...Y.decodeStateVector(Y.encodeStateVector(a.room.text!.doc!)).keys()];
    expect(clients.filter((client) => client < 2 ** 32)).toEqual([1]);
  });

  it("refuses entries out of log order, and a flush when it closes", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    expect(() => a.room.entry({ position: 0, revision: "r0", body: "one\n" })).toThrowError(MdbaseError);
    append(a, "two\n");
    const flushed = a.room.flush();
    // What it could not save is handed back for an ordinary write.
    expect(a.room.close()).toEqual({ base: "one\n", body: "one\ntwo\n" });
    await expect(flushed).rejects.toMatchObject({ code: "cancelled" });
    expect(a.room.status).toBe("closed");
    expect(a.room.close()).toBeNull();
    const b = hub.open("b");
    expect(b.room.close()).toBeNull();
  });

  it("starts again when its replica skipped entries, and hands back what it held", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a", { link: false });
    append(a, "mine\n");
    await wait(650);
    // The checkpoint is on its way when the replica installs a snapshot.
    hub.append("zero\none\n");
    hub.append("zero\none\ntwo\n");
    expect(hub.skip(a)).toEqual({ base: "one\n", body: "one\nmine\n" });
    expect(a.room.status).toBe("live");
    expect(a.text).toBe("zero\none\ntwo\n");
    // Its owner writes that as an ordinary edit, and it arrives like any other.
    hub.land(a);
    expect(hub.head).toBe(2);
    hub.append("zero\none\nmine\ntwo\n");
    append(a, "more\n");
    await hub.settle();
    expect(hub.body).toBe("zero\none\nmine\ntwo\nmore\n");
    expect(a.text).toBe(hub.body);
    // With nothing unsaved there is nothing to hand back.
    hub.append("zero\n");
    hub.append("zero\nlast\n");
    expect(hub.skip(a)).toBeNull();
    expect(a.text).toBe("zero\nlast\n");
  });

  it("flushes on request and rejects a body over 1 MiB", async () => {
    const hub = new Hub("");
    const a = hub.open("a");
    await a.room.flush();
    expect(a.room.saved).toBe(true);
    append(a, "x");
    expect(a.room.saved).toBe(false);
    let saved = false;
    void a.room.flush().then(() => (saved = true));
    await hub.settle();
    expect(saved).toBe(true);
    expect(a.room.saved).toBe(true);
    expect(hub.body).toBe("x");
    const open = () =>
      new Room({ self: a.member, head: { position: 0, revision: "r0", body: "x".repeat((1 << 20) + 1) }, members: [], link: true, port: { send() {}, checkpoint: async () => "confirmed" } });
    expect(open).toThrowError(MdbaseError);
  });
});

describe("a room of several", () => {
  it("shows typing before it is saved, and one member saves it", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const b = hub.open("b");
    await hub.settle();
    expect(b.room.status).toBe("live");
    append(b, "two\n");
    await wait(50);
    while (hub.deliver());
    expect(a.text).toBe("one\ntwo\n");
    expect(hub.log).toHaveLength(1);
    await wait(650);
    // The writer with the lowest ID saves, whoever typed.
    expect(a.flight).not.toBeNull();
    expect(b.flight).toBeNull();
    await hub.settle(10_000);
    expect(hub.log).toHaveLength(2);
    expect(hub.body).toBe("one\ntwo\n");
  });

  it("hands back only text that was typed here", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const b = hub.open("b");
    await hub.settle();
    append(b, "two\n");
    await wait(50);
    while (hub.deliver());
    expect(a.text).toBe("one\ntwo\n");
    // `a` typed none of it. `b` holds it and saves it.
    expect(a.room.close()).toBeNull();
    expect(b.room.close()).toEqual({ base: "one\n", body: "one\ntwo\n" });
  });

  it("says what was typed here and is not saved, each time more is typed", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const b = hub.open("b");
    await hub.settle();
    let typed = 0;
    a.room.subscribeTyped(() => typed++);
    append(b, "two\n");
    await wait(50);
    while (hub.deliver());
    // A peer's typing is the peer's to keep.
    expect([typed, a.room.draft]).toEqual([0, null]);
    append(a, "three\n");
    expect([typed, a.room.draft]).toEqual([1, { base: "one\n", body: "one\ntwo\nthree\n" }]);
    await hub.settle(10_000);
    expect([hub.body, a.room.draft, b.room.draft]).toEqual(["one\ntwo\nthree\n", null, null]);
  });

  it("hands back nothing a peer typed after this member's own text was saved", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const b = hub.open("b");
    await hub.settle();
    append(a, "two\n");
    await hub.settle(10_000);
    expect(hub.body).toBe("one\ntwo\n");
    append(b, "three\n");
    await wait(50);
    while (hub.deliver());
    expect(a.text).toBe("one\ntwo\nthree\n");
    expect(a.room.close()).toBeNull();
  });

  it("is saved by the next writer when the first does not", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const b = hub.open("b");
    await hub.settle();
    append(b, "two\n");
    await wait(50);
    hub.crash(a);
    await wait(5_500);
    expect(b.flight).toBeNull();
    await wait(200);
    expect(b.flight!.checkpoint.body).toBe("one\ntwo\n");
  });

  it("is saved at once by the next writer when the one that typed it has left", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const b = hub.open("b");
    await hub.settle();
    append(a, "two\n");
    await wait(200);
    while (hub.deliver());
    expect(b.text).toBe("one\ntwo\n");
    // a's page closes before the pause it would have saved at.
    hub.close(a);
    expect(b.flight!.checkpoint.body).toBe("one\ntwo\n");
  });

  it("leaves a departed writer's text to the writers ahead, and saves nothing while the stream is away", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const b = hub.open("b");
    const c = hub.open("c");
    await hub.settle();
    append(a, "two\n");
    await wait(200);
    while (hub.deliver());
    hub.setLink(c, false);
    expect(c.flight).toBeNull();
    hub.setLink(c, true);
    hub.close(a);
    expect(b.flight!.checkpoint.body).toBe("one\ntwo\n");
    expect(c.flight).toBeNull();
  });

  it("gives a joiner the document with what is typed and unsaved, in frames", async () => {
    const hub = new Hub("line\n".repeat(10_000));
    const a = hub.open("a");
    append(a, "typed\n");
    const b = hub.open("b");
    const statuses: string[] = [];
    b.room.subscribe(() => statuses.push(b.room.status));
    expect(b.room.status).toBe("joining");
    expect(b.text).toBeNull();
    for (let i = 0; i < 10 && b.room.status === "joining"; i++) {
      await wait(50);
      while (hub.deliver());
    }
    expect(statuses).toEqual(["live"]);
    expect(b.text).toBe(a.text);
    expect(a.sent).toBeGreaterThan(3);
    // The same document: what b types reaches a as typing, not through the log.
    append(b, "more\n");
    await wait(50);
    while (hub.deliver());
    expect(a.text).toBe(b.text);
    expect(hub.log).toHaveLength(1);
  });

  it("answers a joiner once, however many hold the document", async () => {
    const hub = new Hub("one\n");
    const members = ["a", "b", "c"].map((id) => hub.open(id));
    await hub.settle(3_000);
    const before = members.map((m) => m.sent);
    const d = hub.open("d");
    await hub.settle(3_000);
    expect(d.text).toBe("one\n");
    expect(members.map((m, i) => m.sent - before[i]!)).toEqual([1, 0, 0]);
  });

  it("waits out a long answer instead of asking again or answering too", async () => {
    const hub = new Hub("a line of the note\n".repeat(30_000));
    const members = ["a", "b", "c"].map((id) => hub.open(id));
    await hub.settle(3_000);
    const before = members.map((m) => m.sent);
    const d = hub.open("d");
    const statuses: string[] = [];
    d.room.subscribe(() => statuses.push(d.room.status));
    await hub.settle(3_000);
    // Some fifty frames at one per 50 ms: longer than the joiner waits for an answer.
    expect(members[0]!.sent - before[0]!).toBeGreaterThan(40);
    expect(members.slice(1).map((m, i) => m.sent - before[i + 1]!)).toEqual([0, 0]);
    expect(d.sent).toBe(1);
    expect(statuses).toEqual(["live"]);
    append(d, "typed\n");
    await wait(50);
    while (hub.deliver());
    expect(members.every((m) => m.text === d.text)).toBe(true);
  });

  it("starts the document itself when the listed members are gone", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    hub.crash(a);
    const b = hub.open("b");
    await wait(2_900);
    expect(b.room.status).toBe("joining");
    await wait(200);
    expect(b.room.status).toBe("live");
    expect(b.text).toBe("one\n");
  });

  it("notices a lost update and asks for it", async () => {
    const hub = new Hub("");
    const a = hub.open("a");
    const b = hub.open("b");
    await hub.settle();
    append(a, "one ");
    await wait(50);
    hub.drop(a);
    append(a, "two");
    await wait(50);
    while (hub.deliver());
    expect(b.text).toBe("");
    // b asks, a answers, and the text arrives before anything is saved.
    for (let i = 0; i < 4; i++) {
      await wait(50);
      while (hub.deliver());
    }
    expect(b.text).toBe("one two");
    expect(hub.log).toHaveLength(1);
  });

  it("keeps a document that lost the stream and merges it on return", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const b = hub.open("b");
    await hub.settle();
    hub.setLink(b, false);
    append(a, "from a\n");
    b.type((t) => t.insert(0, "from b\n"));
    await wait(50);
    while (hub.deliver());
    hub.setLink(b, true);
    for (let i = 0; i < 20; i++) {
      await wait(50);
      while (hub.deliver());
    }
    expect(a.text).toBe("from b\none\nfrom a\n");
    expect(b.text).toBe(a.text);
    await hub.settle(10_000);
    expect(hub.body).toBe(a.text);
    expect(b.text).toBe(a.text);
  });

  it("keeps the later of two documents and saves the other first", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a", { link: false });
    append(a, "from a\n");
    hub.append("zero\none\n");
    const b = hub.open("b");
    expect(b.room.status).toBe("live");
    hub.setLink(a, true);
    const statuses: string[] = [];
    a.room.subscribe(() => statuses.push(a.room.status));
    await hub.settle(5_000);
    expect(statuses).toEqual(["moving", "joining", "live"]);
    expect(hub.body).toBe("zero\none\nfrom a\n");
    expect(a.text).toBe(hub.body);
    expect(b.text).toBe(hub.body);
    // One document now: typing travels over the stream.
    append(a, "x");
    await wait(50);
    while (hub.deliver());
    expect(b.text).toBe(a.text);
  });

  it("takes the room's document when it joined before its replica reached the stream (#2648)", async () => {
    // b types in a document started at r0 while the log moves on. a leaves
    // and joins again; its replica rejoins the stream after the join, so a
    // starts with nobody listed.
    const hub = new Hub("one\n");
    const b = hub.open("b");
    append(b, "two ");
    await hub.settle();
    expect(hub.head).toBeGreaterThan(0);
    const statuses: string[] = [];
    b.room.subscribe(() => statuses.push(b.room.status));
    const a = hub.open("a", { link: false });
    expect(a.room.status).toBe("live");
    append(b, "three ");
    hub.setLink(a, true);
    for (let i = 0; i < 20; i++) {
      await wait(50);
      while (hub.deliver());
      if (i === 2) append(b, "four ");
    }
    // b never stopped taking keys.
    expect(statuses.filter((s) => s !== "live")).toEqual([]);
    expect(b.text).toBe("one\ntwo three four ");
    expect(a.text).toBe(b.text);
    await hub.settle(5_000);
    expect(hub.body).toBe(b.text);
  });

  it("keeps a document started without the stream once something was typed in it", async () => {
    const hub = new Hub("one\n");
    const b = hub.open("b");
    append(b, "two ");
    await hub.settle();
    const a = hub.open("a", { link: false });
    append(a, "mine ");
    const statuses: string[] = [];
    a.room.subscribe(() => statuses.push(a.room.status));
    hub.setLink(a, true);
    await hub.settle(5_000);
    // The later document stays, as before: b saves and moves to a's.
    expect(statuses).toEqual([]);
    expect(hub.body).toContain("mine ");
    expect(hub.body).toContain("two ");
    expect(b.text).toBe(a.text);
  });

  it("lets a viewer watch and applies nothing a viewer sends", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const v = hub.open("v", { writer: false });
    await hub.settle();
    expect(v.text).toBe("one\n");
    append(a, "two\n");
    await wait(50);
    while (hub.deliver());
    expect(v.text).toBe("one\ntwo\n");
    append(v, "from a viewer\n");
    await hub.settle(10_000);
    expect(v.sent).toBe(1);
    expect(v.flight).toBeNull();
    expect(a.text).toBe("one\ntwo\n");
    expect(hub.body).toBe("one\ntwo\n");
  });

  it("stops showing a viewer text whose writer went before saving it", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const v = hub.open("v", { writer: false });
    await hub.settle();
    append(a, "never saved\n");
    await wait(50);
    while (hub.deliver());
    hub.crash(a);
    hub.forget(a);
    expect(v.text).toBe("one\nnever saved\n");
    await wait(45_000);
    expect(v.text).toBe("one\n");
  });

  it("moves a viewer to the document the writers hold", async () => {
    const hub = new Hub("one\n");
    const v = hub.open("v", { writer: false });
    expect(v.room.status).toBe("live");
    hub.append("one\ntwo\n");
    const a = hub.open("a", { behind: 1 });
    await hub.settle(5_000);
    append(a, "typed\n");
    await wait(50);
    while (hub.deliver());
    expect(v.text).toBe(a.text);
  });
});

describe("what others may ask of a room", () => {
  const frames = new Frames();
  const send = (to: Session, from: RoomMember, message: Message) => {
    for (const frame of frames.split(message)) to.room.receive(frame, from);
  };

  it("answers one member's requests at most once a half second", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const v = hub.open("v", { writer: false });
    await hub.settle();
    const before = a.sent;
    for (let nonce = 0; nonce < 50; nonce++) send(a, v.member, { t: "sync", nonce, anchor: null, position: 0 });
    await hub.settle(400);
    expect(a.sent - before).toBe(1);
    send(a, v.member, { t: "sync", nonce: 98, anchor: null, position: 0 });
    await hub.settle();
    expect(a.sent - before).toBe(1);
    await wait(500);
    send(a, v.member, { t: "sync", nonce: 99, anchor: null, position: 0 });
    await hub.settle();
    expect(a.sent - before).toBe(2);
  });

  it("answers a member that left and joined again at once", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const b = hub.open("b");
    await hub.settle(0);
    expect(b.room.status).toBe("live");
    hub.close(b);
    const again = hub.open("b");
    expect(again.room.status).not.toBe("live");
    await hub.settle(100);
    expect(again.room.status).toBe("live");
    expect(again.text).toBe(a.text);
  });

  it("leaves out answers that would queue more than a bounded number of frames", async () => {
    const hub = new Hub("a line of the note\n".repeat(30_000));
    const a = hub.open("a");
    hub.open("v", { writer: false });
    await hub.settle(3_000);
    const before = a.sent;
    // Fifty frames an answer, asked by many members at once.
    for (let i = 0; i < 20; i++) send(a, { id: `p${i}`, writer: false }, { t: "sync", nonce: i, anchor: null, position: 0 });
    await hub.settle(30_000);
    const sent = a.sent - before;
    expect(sent).toBeGreaterThan(100);
    expect(sent).toBeLessThanOrEqual(256 + 60);
  });

  it("takes a document whose shadow is ahead of its replica only once the log shows it", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    await hub.settle();
    const b = hub.open("b");
    // Before a's answer: a document claimed to be far ahead.
    const forged = new Y.Doc();
    forged.getText("body").insert(0, "forged\n");
    send(b, a.member, { t: "state", re: 0, anchor: 0, update: new Uint8Array([0, 0]), shadow: { position: 1_000, update: Y.encodeStateAsUpdate(forged) } });
    expect(b.room.status).toBe("joining");
    await hub.settle();
    expect(b.text).toBe("one\n");
    hub.append("one\ntwo\n");
    await hub.settle();
    expect(b.text).toBe("one\ntwo\n");
  });

  it("takes a document from a member whose replica is ahead once its own catches up", async () => {
    const hub = new Hub("one\n");
    hub.append("one\ntwo\n");
    const a = hub.open("a");
    await hub.settle();
    append(a, "typed\n");
    const b = hub.open("b", { behind: 1 });
    expect(b.room.status).toBe("joining");
    for (let i = 0; i < 10; i++) {
      await wait(50);
      while (hub.deliver());
    }
    expect(b.room.status).toBe("joining");
    hub.advance(b);
    expect(b.room.status).toBe("live");
    expect(b.text).toBe("one\ntwo\ntyped\n");
    expect(b.sent).toBe(1);
  });

  it("applies no update that puts anything but text in the document", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const b = hub.open("b");
    await hub.settle();
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(a.room.text!.doc!));
    const vector = Y.encodeStateVector(peer);
    peer.getText("body").insertEmbed(0, { image: "x" });
    send(a, b.member, { t: "update", anchor: 0, update: Y.encodeStateAsUpdate(peer, vector) });
    expect(a.room.text!.toDelta()).toEqual([{ insert: "one\n" }]);
    append(b, "two\n");
    await hub.settle();
    expect(a.text).toBe("one\ntwo\n");
  });
});
