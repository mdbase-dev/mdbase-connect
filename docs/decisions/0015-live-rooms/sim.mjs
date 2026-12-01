// A model of "log-anchored" live rooms, run as a randomised simulation.
//
// Every participant keeps two Yjs documents for a record:
//   shadow  the room as the log defines it. Only log entries change it.
//   live    shadow plus whatever people have typed that is not in the log yet.
//
// Rules under test:
//   1. A room document starts from one log entry (its anchor). The seed is a
//      deterministic function of that entry, so two people who seed alone from
//      the same entry hold the same document.
//   2. Every body-changing log entry is applied to the shadow by every
//      participant, in log order. An entry written by this room carries the
//      Yjs update for the text it saves, so typed text keeps its identity. Any
//      other difference is applied as a diff under a client ID derived from the
//      entry, so everyone creates the same items and applying twice is harmless.
//   3. A room checkpoint is refused unless it was made against the head of the
//      log. Nothing is merged by lines; the loser reads the newer entries and
//      tries again.
//   4. Anyone who may write may checkpoint. One member normally does.
//
// The stream is lossy and unordered across senders. People join, leave, crash,
// lose the stream and come back. Other writers (Obsidian, MCP) write through
// the ordinary three-way line merge.

import * as Y from "yjs";

const TYPIST = 2 ** 32; // typing client IDs sit above every import ID
const IDLE = 2 ** 40; // a shadow's client ID while it is not importing

function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const lines = (s) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];

function lcsPairs(a, b) {
  const n = a.length, m = b.length;
  const t = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      t[i][j] = a[i] === b[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push([i, j]); i++; j++; }
    else if (t[i + 1][j] >= t[i][j + 1]) i++;
    else j++;
  }
  return out;
}

// Port of merge_body in runtime/crates/core/src/merge/body.rs (LF only).
export function mergeBody(base, first, second) {
  if (first === second || second === base) return first;
  if (first === base) return second;
  if (first.startsWith(base) && second.startsWith(base)) {
    const ft = first.slice(base.length);
    let st = second.slice(base.length);
    if (base !== "" && !base.endsWith("\n") && ft.startsWith("\n") && st.startsWith("\n")) st = st.slice(1);
    let out = first;
    if (ft !== "" && !ft.endsWith("\n") && !st.startsWith("\n")) out += "\n";
    return out + st;
  }
  const b = lines(base), f = lines(first), s = lines(second);
  const inF = new Array(b.length).fill(-1), inS = new Array(b.length).fill(-1);
  for (const [i, j] of lcsPairs(b, f)) inF[i] = j;
  for (const [i, j] of lcsPairs(b, s)) inS[i] = j;
  let out = "", bi = 0, fi = 0, si = 0;
  for (;;) {
    let st = -1;
    for (let i = bi; i < b.length; i++) if (inF[i] >= 0 && inS[i] >= 0) { st = i; break; }
    const [bend, fend, send] = st >= 0 ? [st, inF[st], inS[st]] : [b.length, f.length, s.length];
    const bc = b.slice(bi, bend).join("\u0000"), fc = f.slice(fi, fend).join("\u0000"), sc = s.slice(si, send).join("\u0000");
    if (fc === sc || sc === bc) out += f.slice(fi, fend).join("");
    else if (fc === bc) out += s.slice(si, send).join("");
    else return null;
    if (st < 0) return out;
    out += b[st];
    bi = st + 1; fi = fend + 1; si = send + 1;
  }
}

// The deterministic diff every participant runs: whole lines, in order.
export function diffEdits(a, b) {
  const la = lines(a), lb = lines(b);
  const pairs = lcsPairs(la, lb);
  pairs.push([la.length, lb.length]);
  const edits = [];
  let i = 0, j = 0, off = 0;
  for (const [pi, pj] of pairs) {
    if (pi > i || pj > j) {
      const del = la.slice(i, pi).join("");
      edits.push({ start: off, end: off + del.length, insert: lb.slice(j, pj).join("") });
      off += del.length;
    }
    if (pi < la.length) off += la[pi].length;
    i = pi + 1; j = pj + 1;
  }
  return edits;
}

function applyEdits(text, edits) {
  for (let k = edits.length - 1; k >= 0; k--) {
    const e = edits[k];
    if (e.end > e.start) text.delete(e.start, e.end - e.start);
    if (e.insert) text.insert(e.start, e.insert);
  }
}

const ids = (s) => s.match(/[a-z]\d+/g) ?? [];

export function run(seed, opt = {}) {
  const cfg = { steps: 500, loss: 0.15, maxMembers: 4, merged: false, randomIds: false, appendBias: 0, ...opt };
  const R = prng(seed);
  const ri = (n) => Math.floor(R() * n);
  const pick = (a) => a[ri(a.length)];
  let tok = 0;
  const log = [{ body: Array.from({ length: 4 }, () => `s${tok++}\n`).join(""), room: null }];
  const head = () => log.length - 1;
  const ps = [];
  const queues = new Map();
  const deleted = new Set(), maybeLost = new Set(), inserted = new Set();
  const stats = {
    entries: 0, checkpoints: 0, refused: 0, fixups: 0, outside: 0, outsideConflict: 0, saves: 0, rejoins: 0,
    joins: 0, leaves: 0, crashes: 0, dropped: 0, uBytes: 0, savedChars: 0,
  };
  let lossy = true, nextId = 0;

  const lt = (p) => p.live.getText("body");
  const st = (p) => p.shadow.getText("body");
  const alive = () => ps.filter((p) => p.alive);
  const holders = () => alive().filter((p) => p.live);

  function mk() {
    const p = { id: nextId++, gen: 0, alive: true, link: true, live: null, shadow: null, anchor: -1, pos: -1, seen: Math.max(0, head() - ri(3)), inflight: null };
    ps.push(p);
    stats.joins++;
    return p;
  }

  function newDocs(p) {
    p.shadow = new Y.Doc();
    p.shadow.clientID = IDLE;
    p.live = new Y.Doc();
    p.live.clientID = TYPIST + p.id * 1000 + ++p.gen;
    p.live.on("update", (u, origin) => {
      if (origin === "local") broadcast(p, { t: "update", anchor: p.anchor, u });
    });
  }

  const forward = (p) => Y.applyUpdate(p.live, Y.encodeStateAsUpdate(p.shadow, Y.encodeStateVector(p.live)), "log");

  function importAs(p, n, fn) {
    p.shadow.clientID = cfg.randomIds ? 2 ** 33 + ri(2 ** 20) : n + 1;
    p.shadow.transact(fn);
    p.shadow.clientID = IDLE;
  }

  function seedAt(p, a) {
    newDocs(p);
    p.anchor = a;
    importAs(p, a, () => st(p).insert(0, log[a].body));
    forward(p);
    p.pos = a;
  }

  // Rule 2: apply the next log entry to the shadow, then to the live document.
  function step(p) {
    const n = p.pos + 1, e = log[n], s = st(p);
    const ours = e.room !== null && e.room.anchor === p.anchor;
    if (ours) Y.applyUpdate(p.shadow, e.room.u, "log");
    if (s.toString() !== e.body) {
      if (ours) stats.fixups++;
      importAs(p, n, () => applyEdits(s, diffEdits(s.toString(), e.body)));
    }
    if (s.toString() !== e.body) throw new Error(`shadow of ${p.id} differs from entry ${n}`);
    forward(p);
    p.pos = n;
  }

  function send(from, to, m) {
    if (!from.link || !to.alive || !to.link) return;
    if (lossy && R() < cfg.loss) { stats.dropped++; return; }
    const k = `${from.id}>${to.id}`;
    if (!queues.has(k)) queues.set(k, []);
    queues.get(k).push({ from, to, m });
  }
  function broadcast(from, m) { for (const q of ps) if (q.alive && q !== from) send(from, q, m); }
  function deliverOne() {
    const ks = [...queues.keys()].filter((k) => queues.get(k).length);
    if (!ks.length) return false;
    const { from, to, m } = queues.get(pick(ks)).shift();
    if (to.alive && to.link) recv(to, from, m);
    return true;
  }

  function drain() {
    for (let n = 0; deliverOne(); n++) if (n > 100000) throw new Error("messages never stop");
  }

  const askToJoin = (p) => broadcast(p, { t: "sync", anchor: -1 });
  const sv = (p) => Y.encodeStateVector(p.live);

  function recv(p, from, m) {
    if (!p.live) {
      if (m.t === "state" && m.shadow) {
        newDocs(p);
        p.anchor = m.anchor;
        Y.applyUpdate(p.shadow, m.shadow.u, "log");
        p.pos = m.shadow.pos;
        p.seen = Math.max(p.seen, p.pos);
        Y.applyUpdate(p.live, m.u, "remote");
        forward(p);
      }
      return;
    }
    if (m.anchor === -1) {
      send(p, from, { t: "state", anchor: p.anchor, u: Y.encodeStateAsUpdate(p.live), shadow: { u: Y.encodeStateAsUpdate(p.shadow), pos: p.pos } });
      return;
    }
    if (m.anchor !== p.anchor) {
      // Two documents for one record: the one seeded from the later entry stays.
      if (m.anchor > p.anchor) { saveAll(p); drop(p); stats.rejoins++; askToJoin(p); }
      else send(p, from, { t: "sync", anchor: p.anchor, sv: sv(p) });
      return;
    }
    if (m.u) Y.applyUpdate(p.live, m.u, "remote");
    if (m.sv) send(p, from, { t: "state", anchor: p.anchor, u: Y.encodeStateAsUpdate(p.live, m.sv), sv: m.t === "sync" ? sv(p) : undefined });
    // Evidence of loss: an update that depends on something not here yet.
    if (m.t === "update" && p.live.store.pendingStructs) send(p, from, { t: "sync", anchor: p.anchor, sv: sv(p) });
  }

  function drop(p) { p.live = null; p.shadow = null; p.anchor = -1; p.pos = -1; }

  // Read the log to its head and write whatever this document holds that the log lacks.
  function saveAll(p) {
    p.seen = head();
    while (p.pos < p.seen) step(p);
    const text = lt(p).toString();
    if (text === st(p).toString()) return;
    append(text, { anchor: p.anchor, u: Y.encodeStateAsUpdate(p.live, Y.encodeStateVector(p.shadow)) }, p.pos);
    stats.saves++;
  }

  function append(body, room, base) {
    if (room) {
      stats.uBytes += room.u.length;
      stats.savedChars += diffEdits(log[base].body, body).reduce((n, e) => n + e.insert.length + 8, 0);
    }
    log.push({ body, room });
    stats.entries++;
  }

  // Rule 3 and 4.
  function tryCheckpoint(p) {
    if (!p.live || p.inflight || p.pos !== p.seen) return;
    const text = lt(p).toString();
    if (text === st(p).toString()) return;
    p.inflight = { base: p.pos, text, anchor: p.anchor, u: Y.encodeStateAsUpdate(p.live, Y.encodeStateVector(p.shadow)) };
  }
  function land(p) {
    const f = p.inflight;
    p.inflight = null;
    if (!f) return;
    let body = f.text;
    if (f.base !== head()) {
      if (!cfg.merged) { stats.refused++; return; }
      body = mergeBody(log[f.base].body, log[head()].body, f.text);
      if (body === null) { stats.refused++; return; }
    }
    if (body === log[head()].body) return;
    append(body, { anchor: f.anchor, u: f.u }, f.base);
    stats.checkpoints++;
  }

  function type(p) {
    const t = lt(p), ls = lines(t.toString());
    p.live.transact(() => {
      const r = R();
      if (ls.length && r < 0.25) {
        const k = ri(ls.length), off = ls.slice(0, k).join("").length;
        t.delete(off, ls[k].length);
        for (const id of ids(ls[k])) deleted.add(id);
      } else if (ls.length && r < 0.6) {
        // a word inside a line, before its line break
        const k = ri(ls.length), end = ls.slice(0, k + 1).join("").length;
        const id = `w${tok++}`;
        t.insert(ls[k].endsWith("\n") ? end - 1 : end, `+${id}`);
        inserted.add(id);
      } else {
        // people mostly type at the end of a note
        const k = R() < cfg.appendBias ? ls.length : ri(ls.length + 1), off = ls.slice(0, k).join("").length;
        const id = `r${tok++}`;
        t.insert(off, `${id}\n`);
        inserted.add(id);
      }
    }, "local");
  }

  function outside() {
    const b = Math.max(0, head() - ri(3)), base = log[b].body, ls = lines(base);
    const r = R();
    let edited, add = null, gone = [];
    if (ls.length > 1 && r < 0.25) {
      const k = ri(ls.length);
      gone = ids(ls[k]);
      edited = ls.filter((_, i) => i !== k).join("");
    } else if (ls.length && r < 0.5) {
      const k = ri(ls.length);
      add = `o${tok++}`;
      edited = ls.map((l, i) => (i === k ? l.replace(/\n?$/, `~${add}\n`) : l)).join("");
    } else {
      const k = ri(ls.length + 1);
      add = `o${tok++}`;
      edited = [...ls.slice(0, k), `${add}\n`, ...ls.slice(k)].join("");
    }
    const merged = b === head() ? edited : mergeBody(base, log[head()].body, edited);
    if (merged === null) { stats.outsideConflict++; return; }
    if (merged === log[head()].body) return;
    if (add) inserted.add(add);
    for (const id of gone) deleted.add(id);
    append(merged, null, head());
    stats.outside++;
  }

  function pullAll(p) {
    if (!p.link) return;
    for (const q of holders()) if (q !== p && q.link && q.anchor === p.anchor) Y.applyUpdate(p.live, Y.encodeStateAsUpdate(q.live, sv(p)), "remote");
  }

  function event() {
    const a = alive(), h = holders();
    const r = R() * 100;
    if (r < 34) { if (h.length) type(pick(h)); }
    else if (r < 62) deliverOne();
    else if (r < 74) { const c = h.filter((p) => p.seen < head()); if (c.length) { const p = pick(c); p.seen++; while (p.pos < p.seen) step(p); } }
    else if (r < 82) {
      const linked = h.filter((p) => p.link);
      const scribe = linked.length ? linked.reduce((x, y) => (x.id < y.id ? x : y)) : null;
      const p = scribe && R() < 0.75 ? scribe : h.length ? pick(h) : null;
      if (p) tryCheckpoint(p);
    }
    else if (r < 88) { const c = ps.filter((p) => p.inflight); if (c.length) land(pick(c)); }
    else if (r < 91) outside();
    else if (r < 93) {
      if (a.length < cfg.maxMembers) {
        const p = mk();
        if (holders().some((q) => q !== p && q.link)) askToJoin(p); else seedAt(p, p.seen);
      }
    }
    else if (r < 94) {
      if (h.length > 1) { const p = pick(h); pullAll(p); saveAll(p); p.alive = false; stats.leaves++; }
    }
    else if (r < 94.7) {
      if (a.length > 1) {
        const p = pick(a);
        // What only this session showed may be lost with it.
        if (p.live) {
          const kept = log[head()].body + holders().filter((q) => q !== p).map((q) => lt(q).toString()).join("");
          for (const id of ids(lt(p).toString())) if (!ids(kept).includes(id)) maybeLost.add(id);
        }
        if (R() < 0.5) p.inflight = null;
        p.alive = false;
        stats.crashes++;
      }
    }
    else if (r < 96) { if (a.length) pick(a).link = false; }
    else if (r < 98) {
      const c = a.filter((p) => !p.link);
      if (c.length) { const p = pick(c); p.link = true; if (p.live) broadcast(p, { t: "sync", anchor: p.anchor, sv: sv(p) }); else askToJoin(p); }
    }
    else {
      // someone still waiting for the room's state asks again, or starts the room
      const c = a.filter((p) => !p.live);
      if (c.length) { const p = pick(c); if (p.link && holders().some((q) => q.link)) askToJoin(p); else seedAt(p, p.seen); }
    }
  }

  for (let i = 0; i < cfg.steps; i++) event();

  // Settle: no more faults, everything delivered, everyone saved.
  lossy = false;
  for (const p of ps) if (p.inflight) land(p);
  let settled = false;
  for (let round = 0; round < 40 && !settled; round++) {
    for (const p of alive()) p.link = true;
    for (const p of alive()) {
      if (!p.live) { if (holders().length) askToJoin(p); else seedAt(p, p.seen); }
    }
    drain();
    for (const p of holders()) { p.seen = head(); while (p.pos < p.seen) step(p); }
    for (const p of holders()) broadcast(p, { t: "sync", anchor: p.anchor, sv: sv(p) });
    drain();
    const h = holders();
    if (h.length) { const s = h.reduce((x, y) => (x.id < y.id ? x : y)); tryCheckpoint(s); land(s); }
    for (const p of holders()) { p.seen = head(); while (p.pos < p.seen) step(p); }
    const body = log[head()].body;
    settled = alive().every((p) => p.live && lt(p).toString() === body && st(p).toString() === body)
      && new Set(holders().map((p) => p.anchor)).size <= 1 && ![...queues.values()].some((q) => q.length);
  }

  const body = log[head()].body;
  const problems = [];
  if (!settled) problems.push("did not settle: " + alive().map((p) => `${p.id}:${p.live ? (lt(p).toString() === body ? "ok" : "differs") : "no doc"}`).join(" "));
  const count = new Map();
  for (const id of ids(body)) count.set(id, (count.get(id) ?? 0) + 1);
  for (const [id, n] of count) if (n > 1) problems.push(`${id} appears ${n} times`);
  for (const id of inserted) if (!count.has(id) && !deleted.has(id) && !maybeLost.has(id)) problems.push(`${id} was lost`);
  const debug = cfg.debug && alive().map((p) => ({ id: p.id, link: p.link, anchor: p.anchor, pos: p.pos, seen: p.seen, head: head(), pending: !!p.live?.store.pendingStructs, inflight: !!p.inflight, live: p.live && lt(p).toString(), shadow: p.shadow && st(p).toString(), body }));
  return { ok: problems.length === 0, problems, stats, log, body, debug };
}
