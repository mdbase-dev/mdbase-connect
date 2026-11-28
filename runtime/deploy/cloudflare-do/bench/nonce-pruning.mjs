// Linux and Node 24, after npm ci. Run: node bench/nonce-pruning.mjs <base-commit>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import WebSocket from "ws";

const base = process.argv[2];
assert.ok(base, "pass a base commit");
const path = "runtime/deploy/cloudflare-do/src/lib.rs";
const candidate = readFileSync(new URL("../src/lib.rs", import.meta.url), "utf8");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const baseline = git("show", `${base}:${path}`);
const head = git("rev-parse", "HEAD").trim();
assert.equal(candidate, git("show", `${head}:${path}`), "commit the candidate before benchmarking");
const schema = candidate.match(/"(CREATE TABLE IF NOT EXISTS used_http_nonces [^"]+)"/)[1];
const auth = git("show", `${head}:runtime/crates/log-service/src/auth.rs`);
const ttl = Number(auth.match(/HTTP_NONCE_TTL_MS: i64 = ([\d_]+);/)[1].replaceAll("_", ""));
function statements(source) {
  const start = source.indexOf("    fn consume_http_nonce(");
  const method = source.slice(start, source.indexOf("    fn route(", start));
  return [
    method.match(/"(DELETE FROM used_http_nonces WHERE [^"]+)"/)[1],
    method.match(/"(INSERT OR IGNORE INTO used_http_nonces [^"]+)"/)[1],
  ];
}
const variants = { base: statements(baseline), patch: statements(candidate) };

// Uses the same raw cursors, BLOB bindings and two statements as the adapter.
// This probe measures storage work independently of the Wasm HTTP dispatcher.
class Probe {
  constructor(ctx) { this.sql = ctx.storage.sql; }

  key(issued, id, length = 32) {
    const key = new ArrayBuffer(length);
    const view = new DataView(key);
    view.setBigUint64(0, BigInt(issued));
    if (length === 32) view.setUint32(28, id);
    return key;
  }

  fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    const n = Number(searchParams.get("n"));
    const arm = searchParams.get("arm");
    const repeats = Number(searchParams.get("repeats"));
    const [prune, insert] = variants[arm];
    const now = 1_800_000_000_000;
    const cutoff = now - ttl;
    const cutoffBytes = new Uint8Array(this.key(cutoff, 0, 8));
    const put = "INSERT INTO used_http_nonces VALUES (?, ?)";
    if (pathname === "/seed") {
      this.sql.exec(schema);
      this.sql.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < ?)
        INSERT INTO used_http_nonces
        SELECT unhex(printf('%016x%048x', ?, i)), ? FROM n`, n, cutoff, now);
      return Response.json({ rows: this.sql.exec("SELECT count(*) AS n FROM used_http_nonces").one().n });
    }
    const pruneArgs = () => arm === "patch" ? [cutoffBytes.slice().buffer, now] : [now];
    if (pathname === "/verify") {
      const expired = this.key(cutoff - 1, 1);
      const earlierPrefix = this.key(cutoff - 1, 2);
      const future = this.key(now + 1000, 1);
      this.sql.exec(put, expired, now - 1);
      this.sql.exec(put, earlierPrefix, now + 1);
      this.sql.exec(put, future, now + ttl + 1000);
      // Exercise the whole cutoff group, including a fresh insert and its replay.
      const nonce = this.key(cutoff, n + 1);
      const pruneCursor = this.sql.exec(prune, ...pruneArgs());
      const first = this.sql.exec(insert, nonce, now);
      const firstResult = [...first.raw()].length;
      const replay = this.sql.exec(insert, nonce, now);
      const replayResult = [...replay.raw()].length;
      const keys = this.sql.exec("SELECT hex(nonce) AS key FROM used_http_nonces ORDER BY nonce").toArray();
      return Response.json({ keys, deleted: pruneCursor.rowsWritten, inserted: first.rowsWritten,
        replay: replay.rowsWritten, firstResult, replayResult,
        plan: this.sql.exec("EXPLAIN QUERY PLAN " + prune, ...pruneArgs()).one().detail });
    }

    let rowsRead = 0, rowsWritten = 0, statements = 0, blobBuffers = 0, blobBytes = 0;
    for (let i = 0; i < repeats; i++) {
      const erase = this.sql.exec(prune, ...pruneArgs());
      const nonce = this.key(now, i);
      const added = this.sql.exec(insert, nonce, now + ttl);
      if (arm === "base") {
        for (const [echo] of added.raw()) {
          blobBuffers++;
          blobBytes += echo.byteLength;
        }
      } else {
        blobBuffers++;
        blobBytes += 8;
      }
      blobBuffers++;
      blobBytes += nonce.byteLength;
      if (added.rowsWritten === 0) throw new Error("Fresh nonce was not inserted");
      statements += 2;
      rowsRead += erase.rowsRead + added.rowsRead;
      rowsWritten += erase.rowsWritten + added.rowsWritten;
      // Restore the fixture cardinality for every operation, in both arms.
      this.sql.exec("DELETE FROM used_http_nonces WHERE nonce = ?", nonce);
    }
    return Response.json({ rowsRead, rowsWritten, statements, blobBuffers, blobBytes });
  }
}

const name = "nonce-pruning-bench";
const mf = new Miniflare(convertV4MiniflareOptions({
  name, modules: true, inspectorPort: 0, compatibilityDate: "2026-10-04",
  durableObjects: { LOG: { className: "Probe", useSQLite: true } },
  script: `const [schema, variants, ttl] = ${JSON.stringify([schema, variants, ttl])};
    export ${Probe.toString()}
    export default { fetch(req, env) {
      const { pathname, searchParams } = new URL(req.url);
      const fixture = pathname === "/verify" || searchParams.has("verify") ? "verify" : "timing";
      return env.LOG.getByName(fixture + searchParams.get("n") + searchParams.get("arm")).fetch(req);
    } };`,
}));

function workerPid() {
  const children = readFileSync(`/proc/self/task/${process.pid}/children`, "utf8").trim().split(/\s+/);
  const workers = children.filter(pid => readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "workerd");
  assert.equal(workers.length, 1);
  return workers[0];
}

function cpuMs(pid) {
  let ns = 0;
  for (const tid of readdirSync(`/proc/${pid}/task`)) {
    try {
      ns += Number(readFileSync(`/proc/${pid}/task/${tid}/schedstat`, "utf8").split(" ")[0]);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return ns / 1e6;
}

async function inspector() {
  const url = await mf.getInspectorURL();
  url.protocol = "http:";
  const targets = await (await fetch(new URL("/json/list", url))).json();
  const socket = new WebSocket(targets.find(t => t.id === `core:user:${name}`).webSocketDebuggerUrl);
  await once(socket, "open");
  let id = 0;
  return {
    async command(method, params = {}) {
      socket.send(JSON.stringify({ id: ++id, method, params }));
      for (;;) {
        const [message] = await once(socket, "message");
        const response = JSON.parse(message);
        if (response.id !== id) continue;
        assert.ok(!response.error, JSON.stringify(response.error));
        return response.result;
      }
    },
    close() { socket.terminate(); },
  };
}

const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * q) - 1];
const report = (n, arm, runs) => {
  const summary = Object.fromEntries(Object.keys(runs[0]).map(key => [key,
    [quantile(runs.map(run => run[key]), 0.5), quantile(runs.map(run => run[key]), 0.95)]]));
  console.log(JSON.stringify({ n, arm, pairs: runs.length, ...summary }));
};
const heapBytes = node => node.selfSize + node.children.reduce((sum, child) => sum + heapBytes(child), 0);
const arms = pair => pair % 2 ? ["patch", "base"] : ["base", "patch"];

try {
  console.log(JSON.stringify({ base: git("rev-parse", base).trim(), head, node: process.version }));
  const probe = async (pathname, n, arm, repeats = 0, verify = false) => {
    const query = new URLSearchParams({ n, arm, repeats });
    if (verify) query.set("verify", "1");
    const res = await mf.dispatchFetch(`http://bench.local/${pathname}?${query}`);
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  };
  for (const arm of arms(0)) {
    assert.deepEqual(await probe("seed", 8, arm, 0, true), { rows: 8 });
  }
  const control = {};
  for (const arm of arms(0)) {
    const { plan, firstResult, replayResult, ...outcome } = await probe("verify", 8, arm);
    assert.match(plan, arm === "base" ? /SCAN used_http_nonces/ : /SEARCH used_http_nonces.*\(nonce<\?\)/);
    assert.equal(firstResult, arm === "base" ? 1 : 0);
    assert.equal(replayResult, 0);
    assert.equal(outcome.keys.length, 11);
    assert.ok(outcome.deleted > 0);
    assert.ok(outcome.inserted > 0);
    assert.equal(outcome.replay, 0);
    control[arm] = outcome;
    console.log(JSON.stringify({ arm, plan }));
  }
  assert.deepEqual(control.patch, control.base);

  const pid = workerPid();
  const cdp = await inspector();
  try {
    for (const [n, repeats] of [[1, 2048], [8, 2048], [10_000, 96], [25_000, 96]]) {
      for (const arm of arms(0)) assert.deepEqual(await probe("seed", n, arm), { rows: n });
      const reads = {};
      for (const arm of arms(0)) reads[arm] = (await probe("run", n, arm, 1)).rowsRead;
      assert.ok(reads.base >= n && reads.patch < reads.base && reads.patch <= 1);
      const timing = { base: [], patch: [] };
      const warmups = 4, pairs = 32;
      for (let pair = -warmups; pair < pairs; pair++) {
        for (const arm of arms(pair)) {
          const cpu = cpuMs(pid), start = performance.now();
          const metrics = await probe("run", n, arm, repeats);
          const wallMs = (performance.now() - start) / repeats;
          const workerdCpuMs = (cpuMs(pid) - cpu) / repeats;
          assert.equal(metrics.rowsRead, reads[arm] * repeats);
          assert.equal(metrics.rowsWritten, control[arm].inserted * repeats);
          assert.equal(metrics.statements, 2 * repeats);
          assert.equal(metrics.blobBuffers, 2 * repeats);
          const perNonce = Object.fromEntries(Object.entries(metrics).map(([key, value]) => [key, value / repeats]));
          if (pair >= 0) timing[arm].push({ wallMs, workerdCpuMs, ...perNonce });
        }
      }
      for (const arm of arms(0)) report(n, arm, timing[arm]);

      // Sample JS heap allocations separately, including short-lived allocations.
      const heap = { base: [], patch: [] };
      for (let pair = 0; pair < 24; pair++) {
        for (const arm of arms(pair)) {
          await cdp.command("HeapProfiler.startSampling", { samplingInterval: 256,
            includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
          await probe("run", n, arm, repeats);
          const { profile } = await cdp.command("HeapProfiler.stopSampling");
          heap[arm].push({ sampledHeapBytes: heapBytes(profile.head) / repeats });
        }
      }
      for (const arm of arms(0)) report(n, arm, heap[arm]);
    }
  } finally {
    cdp.close();
  }
} finally {
  await mf.dispose();
}
