// Linux, Node 24, npm ci in cloudflare-do. Run node bench/control-pull.mjs.
// Compare the same workerd cursor with and without the production partial index.
import assert from "node:assert/strict";
import { once } from "node:events";
import WebSocket from "ws";
import { readFileSync, readdirSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const source = readFileSync(new URL("../src/lib.rs", import.meta.url), "utf8");
const schema = source.match(/"(CREATE TABLE IF NOT EXISTS items [^"]+)"/)[1];
const index = source.match(/"(CREATE INDEX IF NOT EXISTS items_control_seq [^"]+)"/)[1];
const method = source.slice(source.indexOf("    async fn items("), source.indexOf("    async fn tokens("));
const filter = method.match(/if control_only \{ "([^"]+)"/)[1];
const query = method.match(/let q = format!\(\s*"([^"]+)"/)[1].replace("{filter}", filter);

// Serialized into the worker below; schema, index and query come from the adapter.
class Probe {
  constructor(ctx) { this.sql = ctx.storage.sql; }
  fetch(request) {
    const { searchParams, pathname } = new URL(request.url);
    const n = Number(searchParams.get("n"));
    if (pathname === "/seed") {
      this.sql.exec(schema);
      this.sql.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
        INSERT INTO items SELECT i, CASE WHEN i = 1 THEN 2 WHEN i = ? THEN 3 ELSE 1 END,
        zeroblob(256), i FROM n`, n, n);
      const tableSize = this.sql.databaseSize;
      if (searchParams.get("arm") === "after") this.sql.exec(index);
      const indexBytes = this.sql.databaseSize - tableSize;
      const plan = this.sql.exec("EXPLAIN QUERY PLAN " + query, 128, 1, 8).toArray().map(row => row.detail);
      // Include the write bill for each kind after the index has been installed.
      const appendWrites = [1, 2].map(kind =>
        this.sql.exec("INSERT INTO items VALUES(?,?,zeroblob(256),?)", n + kind, kind, n + kind).rowsWritten);
      return Response.json({ plan, appendWrites, indexBytes });
    }
    const repeats = Number(searchParams.get("repeats"));
    let rowsRead = 0, rowsWritten = 0, payloadBytes = 0;
    let result;
    for (let i = 0; i < repeats; i++) {
      // A full first item advances even with a 128-byte cap. Stop on SQL NULL
      // before converting the next control payload, as the Wasm adapter does.
      const cursor = this.sql.exec(query, 128, 1, 8);
      result = [];
      for (const row of cursor) {
        if (row.bytes === null) break;
        payloadBytes += row.bytes.byteLength;
        result.push([row.seq, row.kind, row.appended_at, row.bytes.byteLength]);
      }
      rowsRead += cursor.rowsRead;
      rowsWritten += cursor.rowsWritten;
    }
    return Response.json({ rowsRead, rowsWritten, payloadBytes, result });
  }
}

// Workerd executes the local isolate in this process's child. Sum its OS thread
// running times (nanoseconds); Node client CPU is outside that measurement.
function workerCpuMs(pid) {
  let ns = 0;
  for (const tid of readdirSync(`/proc/${pid}/task`)) {
    try { ns += Number(readFileSync(`/proc/${pid}/task/${tid}/schedstat`, "utf8").split(" ")[0]); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return ns / 1e6;
}
function workerPid() {
  const children = readFileSync(`/proc/self/task/${process.pid}/children`, "utf8").trim().split(/\s+/);
  const ids = children.filter(pid => readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "workerd");
  assert.equal(ids.length, 1);
  return ids[0];
}

// Sample isolate allocations separately so inspector overhead stays out of the
// CPU and latency measurements. Include short-lived objects collected during a batch.
async function profileAllocations(mf, call, repeats) {
  const url = await mf.getInspectorURL();
  url.protocol = "http:";
  const targets = await (await fetch(new URL("/json/list", url))).json();
  const target = targets.find(t => t.id === "core:user:control-pull-bench");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket, "open");
  let id = 0;
  async function command(method, params = {}) {
    socket.send(JSON.stringify({ id: ++id, method, params }));
    for (;;) {
      const [message] = await once(socket, "message");
      const response = JSON.parse(message);
      if (response.id !== id) continue;
      assert.ok(!response.error, JSON.stringify(response.error));
      return response.result;
    }
  }
  try {
    const samples = { before: [], after: [] };
    await command("HeapProfiler.enable");
    for (let pair = 0; pair < 9; pair++) {
      for (const arm of pair % 2 ? ["after", "before"] : ["before", "after"]) {
        await command("HeapProfiler.startSampling", { samplingInterval: 256,
          includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
        await call("page", arm);
        const { profile } = await command("HeapProfiler.stopSampling");
        const allocated = node => node.selfSize + node.children.reduce((n, c) => n + allocated(c), 0);
        samples[arm].push(allocated(profile.head) / repeats);
      }
    }
    for (const [arm, values] of Object.entries(samples)) {
      values.sort((a,b) => a-b);
      console.log({ arm, medianSampledHeapBytesPerPage: values[4], p95SampledHeapBytesPerPage: values[8] });
    }
  } finally { socket.terminate(); }
}

const mf = new Miniflare(convertV4MiniflareOptions({
  name: "control-pull-bench", compatibilityDate: "2026-10-04", modules: true, inspectorPort: 0,
  durableObjects: { LOG: { className: "Probe", useSQLite: true } },
  script: `const [schema,index,query] = ${JSON.stringify([schema, index, query])};
    export ${Probe.toString()}
    export default { fetch(req, env) {
      const q = new URL(req.url).searchParams;
      return env.LOG.getByName(q.get("n") + q.get("arm")).fetch(req);
    } };`,
}));
try {
  const repeats = 64;
  for (const n of [8, 25000]) {
    const call = async (path, arm) => {
      const res = await mf.dispatchFetch(`http://bench.local/${path}?arm=${arm}&n=${n}&repeats=${repeats}`);
      assert.equal(res.status, 200);
      return res.json();
    };
    const samples = { before: [], after: [] };
    for (const arm of Object.keys(samples)) {
      const { plan, appendWrites, indexBytes } = await call("seed", arm);
      assert.deepEqual(appendWrites, arm === "before" ? [1, 1] : [1, 2]);
      console.log({ n, arm, plan, appendWrites, indexBytes });
    }
    const pid = workerPid();
    for (let pair = 0; pair < 18; pair++) {
      for (const arm of pair % 2 ? ["after", "before"] : ["before", "after"]) {
        const start = performance.now(), cpu = workerCpuMs(pid);
        const result = await call("page", arm);
        const wallMs = (performance.now() - start) / repeats, cpuMs = (workerCpuMs(pid) - cpu) / repeats;
        assert.deepEqual(result.result, [[n, 3, n, 256]]);
        assert.equal(result.payloadBytes, repeats * 256);
        assert.equal(result.rowsWritten, 0);
        if (pair >= 3) samples[arm].push({ wallMs, cpuMs, rowsRead: result.rowsRead / repeats });
      }
    }
    for (const [arm, runs] of Object.entries(samples)) {
      const percentile = (key, p) => runs.map(r => r[key]).sort((a,b) => a-b)[Math.ceil(runs.length * p) - 1];
      console.log({ n, arm, samples: runs.length, medianMs: percentile("wallMs", .5), p95Ms: percentile("wallMs", .95),
        medianCpuMs: percentile("cpuMs", .5), p95CpuMs: percentile("cpuMs", .95), rowsRead: percentile("rowsRead", .5) });
    }
    if (n === 25000) assert(samples.after.every(run => run.rowsRead < 10));
    await profileAllocations(mf, call, repeats);
  }
} finally { await mf.dispose(); }
