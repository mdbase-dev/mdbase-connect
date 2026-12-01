// Live rooms (ADR 0015 §11) as a randomised simulation of the real module:
// a lossy stream, people joining, leaving, crashing, losing the stream and
// returning, replicas at different log positions, viewers, and writers outside
// the room going through the runtime's three-way line merge.
//
// Each run ends by letting everything settle and checking that every session
// shows the log's body, that nothing typed or written appears twice, and that
// nothing is missing unless someone deleted it or every session that showed it
// crashed before it was saved.
//
// ROOM_SIMULATIONS sets how many runs (default 40), ROOM_SIMULATION_SEED the
// first seed, ROOM_SIMULATION the options as JSON.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Hub, type Session } from "./room.fixture.js";

interface Config {
  steps: number;
  loss: number;
  members: number;
  /** The share of typed lines that go at the end of the note. */
  append: number;
  /** Control: land a checkpoint made against an older revision through the
   * line merge instead of refusing it. */
  merge: boolean;
}

function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const lines = (s: string): string[] => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const tokens = (s: string): string[] => s.match(/[a-z]\d+/g) ?? [];

function common(a: string[], b: string[]): [number, number][] {
  const n = a.length;
  const m = b.length;
  const t = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i]![j] = a[i] === b[j] ? t[i + 1]![j + 1]! + 1 : Math.max(t[i + 1]![j]!, t[i]![j + 1]!);
  const out: [number, number][] = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (a[i] === b[j]) out.push([i++, j++]);
    else if (t[i + 1]![j]! >= t[i]![j + 1]!) i++;
    else j++;
  }
  return out;
}

/** `merge_body` of `runtime/crates/core/src/merge/body.rs`, for LF text. */
function mergeBody(base: string, first: string, second: string): string | null {
  if (first === second || second === base) return first;
  if (first === base) return second;
  if (first.startsWith(base) && second.startsWith(base)) {
    const ft = first.slice(base.length);
    let st = second.slice(base.length);
    if (base !== "" && !base.endsWith("\n") && ft.startsWith("\n") && st.startsWith("\n")) st = st.slice(1);
    return first + (ft !== "" && !ft.endsWith("\n") && !st.startsWith("\n") ? "\n" : "") + st;
  }
  const b = lines(base);
  const f = lines(first);
  const s = lines(second);
  const inF = new Array<number>(b.length).fill(-1);
  const inS = new Array<number>(b.length).fill(-1);
  for (const [i, j] of common(b, f)) inF[i] = j;
  for (const [i, j] of common(b, s)) inS[i] = j;
  let out = "";
  for (let bi = 0, fi = 0, si = 0; ; ) {
    let stable = -1;
    for (let i = bi; i < b.length; i++) {
      if (inF[i]! >= 0 && inS[i]! >= 0) {
        stable = i;
        break;
      }
    }
    const [bEnd, fEnd, sEnd] = stable >= 0 ? [stable, inF[stable]!, inS[stable]!] : [b.length, f.length, s.length];
    const bc = b.slice(bi, bEnd).join("\0");
    const fc = f.slice(fi, fEnd).join("\0");
    const sc = s.slice(si, sEnd).join("\0");
    if (fc === sc || sc === bc) out += f.slice(fi, fEnd).join("");
    else if (fc === bc) out += s.slice(si, sEnd).join("");
    else return null;
    if (stable < 0) return out;
    out += b[stable];
    bi = stable + 1;
    fi = fEnd + 1;
    si = sEnd + 1;
  }
}

async function simulate(seed: number, options: Partial<Config>): Promise<{ problems: string[]; stats: Record<string, number> }> {
  const cfg: Config = { steps: 400, loss: 0.15, members: 4, append: 0.5, merge: false, ...options };
  const R = prng(seed);
  const ri = (n: number): number => Math.floor(R() * n);
  const pick = <T>(items: T[]): T => items[ri(items.length)]!;
  vi.spyOn(crypto, "getRandomValues").mockImplementation(((array: Uint32Array) => {
    for (let i = 0; i < array.length; i++) array[i] = Math.floor(R() * 2 ** 32);
    return array;
  }) as typeof crypto.getRandomValues);

  let token = 0;
  const hub = new Hub(Array.from({ length: 4 }, () => `s${token++}\n`).join(""), R);
  hub.loss = cfg.loss;
  const stats = { opened: 0, typed: 0, outside: 0, outsideConflict: 0, landed: 0, refused: 0, crashes: 0, leaves: 0, skips: 0 };
  const inserted = new Set<string>();
  const deleted = new Set<string>();
  const maybeLost = new Set<string>();
  const leaving = new Set<Session>();
  const problems: string[] = [];

  const alive = (): Session[] => hub.sessions.filter((s) => s.alive);
  const typists = (): Session[] => alive().filter((s) => s.member.writer && s.room.status === "live" && !leaving.has(s));

  function open(): void {
    hub.open(`${String(ri(1000)).padStart(3, "0")}-${stats.opened++}`, { writer: R() < 0.85, behind: ri(3) });
  }

  function type(p: Session): void {
    stats.typed++;
    p.type((t) => {
      const ls = lines(t.toString());
      const r = R();
      if (ls.length && r < 0.25) {
        const k = ri(ls.length);
        t.delete(ls.slice(0, k).join("").length, ls[k]!.length);
        for (const id of tokens(ls[k]!)) deleted.add(id);
      } else if (ls.length && r < 0.6) {
        // a word inside a line, before its line break
        const k = ri(ls.length);
        const end = ls.slice(0, k + 1).join("").length;
        const id = `w${token++}`;
        t.insert(ls[k]!.endsWith("\n") ? end - 1 : end, `+${id}`);
        inserted.add(id);
      } else {
        // people mostly type at the end of a note
        const k = R() < cfg.append ? ls.length : ri(ls.length + 1);
        const id = `r${token++}`;
        t.insert(ls.slice(0, k).join("").length, `${id}\n`);
        inserted.add(id);
      }
    });
  }

  /** A writer that is not in the room: Obsidian, MCP, another app. */
  function outside(): void {
    if (R() < 0.2) return hub.append(hub.body);
    const from = Math.max(0, hub.head - ri(3));
    const base = hub.log[from]!.body;
    const ls = lines(base);
    const r = R();
    let edited: string;
    let added: string | null = null;
    let gone: string[] = [];
    if (ls.length > 1 && r < 0.25) {
      const k = ri(ls.length);
      gone = tokens(ls[k]!);
      edited = ls.filter((_, i) => i !== k).join("");
    } else if (ls.length && r < 0.5) {
      const k = ri(ls.length);
      added = `o${token++}`;
      edited = ls.map((l, i) => (i === k ? l.replace(/\n?$/, `~${added}\n`) : l)).join("");
    } else {
      const k = ri(ls.length + 1);
      added = `o${token++}`;
      edited = [...ls.slice(0, k), `${added}\n`, ...ls.slice(k)].join("");
    }
    const merged = from === hub.head ? edited : mergeBody(base, hub.body, edited);
    if (merged === null) return void stats.outsideConflict++;
    if (merged === hub.body) return;
    if (added) inserted.add(added);
    for (const id of gone) deleted.add(id);
    hub.append(merged);
    stats.outside++;
  }

  function land(p: Session): void {
    const flight = p.flight;
    if (!flight) return;
    const at = hub.log.findIndex((entry) => entry.revision === flight.checkpoint.ifRevision);
    if (cfg.merge && at !== hub.head) {
      // The control: no compare-and-swap, so the room's text is merged by lines.
      p.flight = null;
      const merged = mergeBody(hub.log[at]!.body, hub.body, flight.checkpoint.body);
      if (merged === null) return flight.resolve("refused");
      if (merged !== hub.body) hub.append(merged, flight.checkpoint.data);
      return flight.resolve("confirmed");
    }
    const before = hub.head;
    hub.land(p);
    if (hub.head > before) stats.landed++;
    else stats.refused++;
  }

  function crash(p: Session): void {
    // What only this session showed may be lost with it.
    // A viewer that shows it too cannot save it.
    const kept = new Set(tokens(hub.body + alive().filter((q) => q !== p && q.member.writer).map((q) => q.text ?? "").join("")));
    for (const id of tokens(p.text ?? "")) if (!kept.has(id)) maybeLost.add(id);
    if (R() < 0.5) p.flight = null;
    hub.crash(p);
    stats.crashes++;
  }

  /** Text only `p` shows, which no other writer could save. */
  const onlyIn = (p: Session): string[] => {
    const kept = new Set(tokens(hub.body + alive().filter((q) => q !== p && q.member.writer).map((q) => q.text ?? "").join("")));
    return tokens(p.text ?? "").filter((id) => !kept.has(id));
  };

  /** A replica that was away long enough to come back by snapshot: it jumps
   * to the head without the entries between. After that long nothing it sent
   * is still on its way, and the text it shows is what its replica had
   * confirmed or what it alone holds, so only such sessions are picked. */
  function skip(): void {
    const c = alive().filter((s) => {
      if (s.link || s.room.status !== "live" || s.seen >= hub.head - 1) return false;
      const confirmed = hub.log[s.seen]!.body;
      const own = onlyIn(s);
      return tokens(s.text ?? "").every((id) => confirmed.includes(id) || (own.includes(id) && !hub.body.includes(id)));
    });
    if (!c.length) return;
    const p = pick(c);
    for (const session of hub.sessions) hub.drop(session);
    const mine = onlyIn(p);
    const unsaved = hub.skip(p);
    stats.skips++;
    if (!unsaved) return;
    // The session writes it back the ordinary way, merged by lines.
    const merged = mergeBody(unsaved.base, hub.body, unsaved.body);
    if (merged === null) for (const id of mine) maybeLost.add(id);
    else if (merged !== hub.body) hub.append(merged);
  }

  /** Save, then go. An app closes in the turn its flush resolves. Here a
   * peer's typing can arrive in between, so look again before closing. */
  function leave(p: Session): void {
    void p.room.flush().then(
      () => {
        if (!p.alive) return;
        if (p.room.saved) hub.close(p);
        else leave(p);
      },
      () => {},
    );
  }

  open();
  for (let i = 0; i < cfg.steps; i++) {
    const r = R() * 100;
    if (r < 30) {
      const c = typists();
      if (c.length) type(pick(c));
    } else if (r < 52) hub.deliver();
    else if (r < 66) await vi.advanceTimersByTimeAsync(pick([20, 20, 20, 20, 100, 100, 100, 700, 700, 3_000, 8_000]));
    else if (r < 76) {
      const c = alive().filter((s) => s.seen < hub.head);
      if (c.length) hub.advance(pick(c));
    } else if (r < 84) {
      const c = hub.sessions.filter((s) => s.flight);
      if (c.length) {
        land(pick(c));
        await vi.advanceTimersByTimeAsync(0);
      }
    } else if (r < 88) outside();
    else if (r < 91) {
      if (alive().length < cfg.members) open();
    } else if (r < 92) {
      const c = typists();
      if (c.length > 1) {
        const p = pick(c);
        leaving.add(p);
        stats.leaves++;
        leave(p);
      }
    } else if (r < 92.7) {
      if (alive().length > 1) crash(pick(alive()));
    } else if (r < 95) {
      const c = alive().filter((s) => s.link);
      if (c.length) hub.setLink(pick(c), false);
    } else if (r < 95.6) skip();
    else if (r < 98) {
      const c = alive().filter((s) => !s.link);
      if (c.length) hub.setLink(pick(c), true);
    } else if (hub.ghosts.size) hub.forget(pick([...hub.ghosts]));
  }

  // Settle: no more faults, everything delivered, everyone saved.
  hub.loss = 0;
  for (const ghost of [...hub.ghosts]) hub.forget(ghost);
  for (const s of alive()) if (!s.link) hub.setLink(s, true);
  const settled = (): boolean => alive().every((s) => s.room.status === "live" && s.text === hub.body) && !hub.queued && !hub.sessions.some((s) => s.flight);
  for (let round = 0; round < 40; round++) {
    for (const s of hub.sessions) if (s.flight) land(s);
    await hub.settle(3_000);
    if (settled()) break;
  }
  if (!settled()) {
    problems.push(`did not settle: ${alive().map((s) => `${s.member.id} ${s.room.status} ${s.text === hub.body ? "ok" : "differs"}`).join(", ")}`);
  } else {
    // One document. Two can stand side by side unnoticed while nobody types,
    // so the first typing may still be bringing them together.
    const writer = typists()[0];
    if (writer) {
      writer.type((t) => t.insert(0, "z0\n"));
      await hub.settle(8_000);
      if (!settled()) problems.push("did not settle after typing");
      const entries = hub.log.length;
      writer.type((t) => t.insert(0, "z1\n"));
      await vi.advanceTimersByTimeAsync(100);
      while (hub.deliver());
      for (const s of alive()) if (!s.text?.startsWith("z1\n")) problems.push(`${s.member.id} is not in ${writer.member.id}'s document`);
      if (hub.log.length !== entries) problems.push("typing was saved before it was shown");
      await hub.settle(3_000);
    }
  }
  problems.push(...hub.problems);
  const count = new Map<string, number>();
  for (const id of tokens(hub.body)) count.set(id, (count.get(id) ?? 0) + 1);
  for (const [id, n] of count) if (n > 1) problems.push(`${id} appears ${n} times`);
  for (const id of inserted) if (!count.has(id) && !deleted.has(id) && !maybeLost.has(id)) problems.push(`${id} was lost`);
  for (const s of alive()) s.room.close();
  return { problems, stats: { ...stats, entries: hub.log.length - 1 } };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("keeps every session on the log's body with nothing lost or repeated", { timeout: 0 }, async () => {
  const runs = Number(process.env.ROOM_SIMULATIONS ?? 40);
  const first = Number(process.env.ROOM_SIMULATION_SEED ?? 1);
  const options = JSON.parse(process.env.ROOM_SIMULATION ?? "{}") as Partial<Config>;
  const failed: string[] = [];
  const total: Record<string, number> = {};
  for (let seed = first; seed < first + runs; seed++) {
    const { problems, stats } = await simulate(seed, options);
    vi.clearAllTimers();
    for (const [key, value] of Object.entries(stats)) total[key] = (total[key] ?? 0) + value;
    if (problems.length) failed.push(`seed ${seed}: ${problems.slice(0, 3).join("; ")}`);
  }
  if (process.env.ROOM_SIMULATIONS) console.log(JSON.stringify({ runs, failed: failed.length, options, total }));
  expect(failed).toEqual([]);
});
