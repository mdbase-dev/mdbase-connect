// The room profile (ADR 0015 §2 and §4): every participant must turn the same
// log entries into the same Yjs items.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { applyEntry, diff, encodeState, forward, liveDoc, seed, shadowDoc, textOf, type Edit } from "../src/room/profile.js";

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
    applyEntry(shadow, 0, 1, "one\ntwo\n", encodeState(0, Y.mergeUpdates(typed)));
    forward(shadow, live);
    expect(textOf(live).toString()).toBe("one\ntwo\n");
    // No import was needed: the only clients are the seed and the typist.
    expect([...Y.decodeStateVector(Y.encodeStateVector(shadow)).keys()].sort((x, y) => x - y)).toEqual([1, live.clientID]);
  });

  it("imports a checkpoint of another document, or one that is not Yjs, as text", () => {
    for (const room of [encodeState(9, new Uint8Array([0, 0])), encodeState(0, new Uint8Array([255, 1, 2])), new Uint8Array([1, 2, 3])]) {
      const shadow = shadowDoc();
      seed(shadow, 0, "one\n");
      applyEntry(shadow, 0, 1, "one\ntwo\n", room);
      expect(textOf(shadow).toString()).toBe("one\ntwo\n");
      expect([...Y.decodeStateVector(Y.encodeStateVector(shadow)).keys()].sort((x, y) => x - y)).toEqual([1, 2]);
    }
  });
});
