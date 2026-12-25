// The room profile (ADR 0015 §2 and §4): every participant must turn the same
// log entries into the same Yjs items.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { decode, encode } from "../src/cbor.js";
import { Frames } from "../src/room/messages.js";
import { applyEntry, diff, encodeData, forward, liveDoc, seed, shadowDoc, textOf, type Edit } from "../src/room/profile.js";

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

const apply = (text: string, edits: Edit[]): string => {
  for (let k = edits.length - 1; k >= 0; k--) text = text.slice(0, edits[k]!.start) + edits[k]!.insert + text.slice(edits[k]!.end);
  return text;
};

function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("the profile's diff", () => {
  it("changes only the words that changed in an edited line", () => {
    expect(diff("one\nhello world\nthree\n", "one\nhello brave world!\nthree\n")).toEqual([
      { start: 10, end: 10, insert: "brave " },
      { start: 15, end: 15, insert: "!" },
    ]);
    expect(diff("- [ ] water the plants\n", "- [x] water the plants\n")).toEqual([{ start: 3, end: 4, insert: "x" }]);
  });

  it("replaces whole lines when the new text is not the old text edited", () => {
    // "- [ ] " and the line break are in both, and belong to neither's words.
    expect(diff("- [ ] buy milk\n", "- [ ] call the plumber\n")).toEqual([{ start: 0, end: 15, insert: "- [ ] call the plumber\n" }]);
  });

  it("inserts and deletes whole lines where they are", () => {
    expect(diff("a\nb\nc\n", "a\nx\nb\nc\n")).toEqual([{ start: 2, end: 2, insert: "x\n" }]);
    expect(diff("a\nb\nc\n", "a\nc\n")).toEqual([{ start: 2, end: 4, insert: "" }]);
    expect(diff("a\nb", "a\nb\nc")).toEqual([{ start: 2, end: 3, insert: "b\nc" }]);
    expect(diff("same", "same")).toEqual([]);
  });

  it("keeps accented words whole and splits scripts without spaces by character", () => {
    expect(diff("call Zoë about the café\n", "call Zoé about the café tomorrow\n")).toEqual([
      { start: 5, end: 8, insert: "Zoé" },
      { start: 23, end: 23, insert: " tomorrow" },
    ]);
    expect(diff("読んだ本 — 山田さん、ありがとう\n", "読んだ本 — 田中さん、ありがとう\n")).toEqual([
      { start: 7, end: 8, insert: "" },
      { start: 9, end: 9, insert: "中" },
    ]);
    expect(diff("สวัสดีครับ\n", "สวัสดีค่ะ\n")).toEqual([{ start: 7, end: 10, insert: "่ะ" }]);
    expect(diff("a\u00a0b c\n", "a\u00a0b d\n")).toEqual([{ start: 4, end: 5, insert: "d" }]);
  });

  it("never splits a surrogate pair", () => {
    const edits = diff("a 😀 b\n", "a 😁 b\n");
    expect(edits).toEqual([{ start: 2, end: 4, insert: "😁" }]);
  });

  it("turns any text into any other", () => {
    const random = prng(7);
    const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)]!;
    const pieces = ["alpha", "beta", "gamma", " ", " ", "\n", "\n", "- ", "😀", "é", ".", "x"];
    const text = (): string => Array.from({ length: Math.floor(random() * 40) }, () => pick(pieces)).join("");
    for (let i = 0; i < 2_000; i++) {
      const a = text();
      // Half the time an edit of `a`, half the time unrelated text.
      const b = random() < 0.5 ? text() : apply(a, [{ start: Math.floor(random() * a.length), end: a.length - Math.floor(random() * 3), insert: text() }].filter((e) => e.start <= e.end));
      const edits = diff(a, b);
      expect(apply(a, edits)).toBe(b);
      for (let k = 0; k < edits.length; k++) {
        expect(edits[k]!.start).toBeLessThanOrEqual(edits[k]!.end);
        if (k) expect(edits[k]!.start).toBeGreaterThanOrEqual(edits[k - 1]!.end);
        for (const at of [edits[k]!.start, edits[k]!.end]) {
          const unit = a.charCodeAt(at);
          expect(unit >= 0xdc00 && unit <= 0xdfff).toBe(false);
        }
      }
    }
  });

  it("gives up on a rewrite and stays quick on a body of 1 MiB", () => {
    const a = Array.from({ length: 30_000 }, (_, i) => `line ${i} of the old text\n`).join("");
    const b = Array.from({ length: 30_000 }, (_, i) => `row ${i * 7} in the new text\n`).join("");
    const started = performance.now();
    expect(diff(a, b)).toEqual([{ start: 0, end: a.length, insert: b }]);
    const one = a.replace("line 15000 of", "line 15000 in");
    expect(diff(a, one)).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("applying the log", () => {
  const bodies = ["one\ntwo\n", "one\ntwo and a half\n", "zero\none\ntwo and a half\n", "zero\ntwo and a half\nthree\n"];

  function replay(): Y.Doc {
    const shadow = shadowDoc();
    seed(shadow, 4, bodies[0]!);
    bodies.slice(1).forEach((body, i) => applyEntry(shadow, 4, 5 + i, body));
    return shadow;
  }

  it("builds the same document from the same entries, whoever does it", () => {
    const a = replay();
    const b = replay();
    expect(textOf(a).toString()).toBe(bodies[3]);
    expect(Y.encodeStateAsUpdate(b)).toEqual(Y.encodeStateAsUpdate(a));
    // Applying what a peer already imported changes nothing.
    const before = Y.encodeStateAsUpdate(a);
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    expect(Y.encodeStateAsUpdate(a)).toEqual(before);
  });

  it("uses client IDs below every typing ID, one per entry", () => {
    const clients = [...Y.decodeStateVector(Y.encodeStateVector(replay())).keys()].sort((x, y) => x - y);
    expect(clients).toEqual([5, 6, 7, 8]);
    expect(liveDoc().clientID).toBeGreaterThanOrEqual(2 ** 32);
    expect(Number.isSafeInteger(liveDoc().clientID)).toBe(true);
  });

  it("keeps typed text's identity when its checkpoint comes back from the log", () => {
    const shadow = shadowDoc();
    seed(shadow, 0, "one\n");
    const live = liveDoc();
    forward(shadow, live);
    const typed: Uint8Array[] = [];
    live.on("update", (update: Uint8Array) => typed.push(update));
    textOf(live).insert(4, "two\n");
    applyEntry(shadow, 0, 1, "one\ntwo\n", encodeData(0, Y.mergeUpdates(typed)));
    forward(shadow, live);
    expect(textOf(live).toString()).toBe("one\ntwo\n");
    // No import was needed: the only clients are the seed and the typist.
    expect([...Y.decodeStateVector(Y.encodeStateVector(shadow)).keys()].sort((x, y) => x - y)).toEqual([1, live.clientID]);
  });

  it("imports a checkpoint of another document or profile, or one that is not Yjs, as text", () => {
    const otherProfile = encode(new Map<number, number | Uint8Array>([[0, 2], [1, 0], [2, new Uint8Array([0, 0])]]));
    for (const room of [encodeData(9, new Uint8Array([0, 0])), encodeData(0, new Uint8Array([255, 1, 2])), otherProfile, new Uint8Array([1, 2, 3])]) {
      const shadow = shadowDoc();
      seed(shadow, 0, "one\n");
      applyEntry(shadow, 0, 1, "one\ntwo\n", room);
      expect(textOf(shadow).toString()).toBe("one\ntwo\n");
      expect([...Y.decodeStateVector(Y.encodeStateVector(shadow)).keys()].sort((x, y) => x - y)).toEqual([1, 2]);
    }
  });
});

// Every participant, on every engine and every release, must build these exact
// bytes. If this fails, the change is a new profile, not a fix to this one.
describe("the profile's fixed results", () => {
  const bodies = [
    "# Plan\n\n- [ ] buy milk\n- [ ] call Zoë about the café\n\nNotes — draft.\n",
    "# Plan\n\n- [x] buy milk\n- [ ] call Zoë about the café tomorrow\n\nNotes — draft.\n",
    "# Plan\n\n- [x] buy milk\n- [ ] 山田さんに手紙を書く\n\nNotes — draft.\nA new line 😀 here.\n",
    "# Plan\n\n- [ ] 田中さんに手紙を書く\n\nA new line 😁 here.\n",
  ];

  it("diffs the same way", () => {
    expect(diff(bodies[0]!, bodies[1]!)).toEqual([
      { start: 11, end: 12, insert: "x" },
      { start: 52, end: 52, insert: " tomorrow" },
    ]);
    expect(diff(bodies[1]!, bodies[2]!)).toEqual([
      { start: 23, end: 62, insert: "- [ ] 山田さんに手紙を書く\n" },
      { start: 78, end: 78, insert: "A new line 😀 here.\n" },
    ]);
    expect(diff(bodies[2]!, bodies[3]!)).toEqual([
      { start: 8, end: 40, insert: "- [ ] 田中さんに手紙を書く\n" },
      { start: 41, end: 56, insert: "" },
      { start: 67, end: 69, insert: "😁" },
    ]);
  });

  it("builds the same Yjs document from a seed at 41 and entries at 50, 53 and 56", () => {
    const shadow = shadowDoc();
    seed(shadow, 41, bodies[0]!);
    bodies.slice(1).forEach((body, i) => applyEntry(shadow, 41, 50 + i * 3, body));
    expect(textOf(shadow).toString()).toBe(bodies[3]);
    expect(hex(Y.encodeStateAsUpdate(shadow))).toBe(
      "04023900c4360c360d04f09f9881c436242a35252d205b205d20e794b0e4b8ade38195e38293e381abe6898be7b499e38292e69bb8e3818f0a043600842a440b41206e6577206c696e652081360a0284360c0720686572652e0ac12a342a3511023300c12a332a3409c12a0b2a0c01062a00040104626f6479082320506c616e0a0a812a0704812a0b28812a3301842a34010a812a350f0336020b0214113301000a2a02082d360f",
    );
  });

  it("encodes a checkpoint's data and a frame the same way", () => {
    expect(hex(encodeData(41, new Uint8Array([0, 0])))).toBe("a3000101182902420000");
    const [frame] = new Frames().split({ t: "update", anchor: 41, update: new Uint8Array([0, 0]) });
    const fields = decode(frame!) as Map<number, unknown>;
    expect([...fields.keys()]).toEqual([0, 1, 2, 3, 4, 5]);
    expect([fields.get(0), fields.get(2), fields.get(3), fields.get(4)]).toEqual([1, 0, 0, 1]);
    expect(hex(fields.get(5) as Uint8Array)).toBe("a3000102182905420000");
    // A frame of another profile is not this room's.
    const other = encode(new Map([...fields].map(([key, value]) => [key, key === 0 ? 2 : value]) as [number, never][]));
    expect(new Frames().join(other, "a")).toBeNull();
    expect(new Frames().join(frame!, "a")).toEqual({ t: "update", anchor: 41, update: new Uint8Array([0, 0]) });
  });
});

describe("putting frames back together", () => {
  const long = { t: "update" as const, anchor: 1, update: new Uint8Array(30_000).fill(7) };

  it("keeps a member's message whole whatever another member sends under its sender number", () => {
    const frames = new Frames().split(long);
    expect(frames).toHaveLength(3);
    const sender = (decode(frames[0]!) as Map<number, unknown>).get(1) as number;
    const forged = (index: number) => encode(new Map<number, number | Uint8Array>([[0, 1], [1, sender], [2, 9], [3, index], [4, 3], [5, new Uint8Array(1)]]));
    const receiver = new Frames();
    expect(receiver.join(frames[0]!, "writer")).toBe("partial");
    expect(receiver.join(forged(0), "viewer")).toBe("partial");
    expect(receiver.join(frames[1]!, "writer")).toBe("partial");
    expect(receiver.join(forged(1), "viewer")).toBe("partial");
    expect(receiver.join(frames[2]!, "writer")).toEqual(long);
  });

  it("keeps a few unfinished messages per member, so one member cannot push out another's", () => {
    const frames = new Frames().split(long);
    const receiver = new Frames();
    expect(receiver.join(frames[0]!, "writer")).toBe("partial");
    for (let sender = 0; sender < 200; sender++) {
      const first = encode(new Map<number, number | Uint8Array>([[0, 1], [1, sender], [2, 0], [3, 0], [4, 1024], [5, new Uint8Array(12 * 1024)]]));
      expect(receiver.join(first, "viewer")).toBe("partial");
    }
    expect(receiver.join(frames[1]!, "writer")).toBe("partial");
    expect(receiver.join(frames[2]!, "writer")).toEqual(long);
  });
});

describe("what a room document holds", () => {
  it("takes no embed from a checkpoint's data: the text comes from the body", () => {
    const shadow = shadowDoc();
    seed(shadow, 0, "one\n");
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(shadow));
    textOf(peer).insertEmbed(4, { image: "x" });
    textOf(peer).insert(4, "two\n");
    const update = Y.encodeStateAsUpdate(peer, Y.encodeStateVector(shadow));
    applyEntry(shadow, 0, 1, "one\ntwo\n", encodeData(0, update));
    expect(textOf(shadow).toString()).toBe("one\ntwo\n");
    expect(textOf(shadow).toDelta()).toEqual([{ insert: "one\ntwo\n" }]);
  });
});
