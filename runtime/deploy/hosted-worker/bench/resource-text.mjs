// Run with Node 24 after npm ci in runtime/deploy/hosted-worker.
// Pass the base revision's src/sql.ts as the first argument.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

function probe(before, after) {
  const enc = new TextEncoder();
  const path = i => `notes/resource-${String(i).padStart(6, "0")}.md`;
  function u32(n) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n, true);
    return [...b];
  }
  function str(s) {
    const bytes = enc.encode(s);
    return [...u32(bytes.length), ...bytes];
  }
  function param(v) {
    if (v === null) return [0];
    if (typeof v === "string") return [3, ...str(v)];
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, BigInt(v), true);
    return [1, ...b];
  }
  function request(sql, params) {
    return Uint8Array.from([77,68,66,73,68,88,0,1,0,1, ...u32(1), ...str(sql),
      ...u32(params.length), ...params.flatMap(param)]);
  }
  return class {
    constructor(ctx) { this.storage = ctx.storage; }
    fetch(req) {
      const [action, count, repeats] = new URL(req.url).pathname.slice(1).split("/");
      const n = Number(count);
      if (!this.requests) {
        this.requests = [];
        for (let i = 0; i <= n; i += 256) {
          this.requests.push(request("SELECT path, length(CAST(doc AS BLOB)) FROM st_res WHERE (?1 IS NULL OR path > ?1) ORDER BY path LIMIT ?2", [i ? path(i - 1) : null, 256]));
          if (i < n) this.requests.push(request("SELECT path, doc FROM st_res WHERE path >= ?1 AND path <= ?2 ORDER BY path", [path(i), path(Math.min(i + 255, n - 1))]));
        }
      }
      if (action === "seed") {
        this.storage.sql.exec("CREATE TABLE st_res(path TEXT PRIMARY KEY, doc TEXT NOT NULL) WITHOUT ROWID");
        this.storage.transactionSync(() => {
          for (let i = 0; i < n; i++) this.storage.sql.exec("INSERT INTO st_res VALUES(?,?)",
            path(i), `# Resource ${i}\n\n` + "A multilingual paragraph with café and 📝.\n".repeat(12));
        });
        for (const r of this.requests) {
          const original = before(this.storage, r), candidate = after(this.storage, r);
          if (original[8] !== 2 || original.length !== candidate.length ||
              !original.every((v, i) => candidate[i] === v)) throw Error("index replies differ or failed");
        }
        return new Response("ready");
      }
      if (action === "counters") {
        const counts = {};
        const encode = TextEncoder.prototype.encode;
        const Uint8 = Uint8Array;
        try {
          for (const [arm, run] of Object.entries({ before, after })) {
            const metrics = counts[arm] = { sql_calls: 0, rows_read: 0, temporary_text_arrays: 0,
              reply_buffers: 0, reply_buffer_bytes: 0 };
            const cursors = [];
            const storage = { sql: { exec: (...args) => {
              const cursor = this.storage.sql.exec(...args);
              cursors.push(cursor);
              return cursor;
            } } };
            TextEncoder.prototype.encode = function(text) {
              metrics.temporary_text_arrays++;
              return encode.call(this, text);
            };
            // The adapter constructs reply backing stores with numeric sizes.
            // Views over existing buffers do not allocate backing storage.
            globalThis.Uint8Array = new Proxy(Uint8, { construct(target, args) {
              if (typeof args[0] === "number") {
                metrics.reply_buffers++;
                metrics.reply_buffer_bytes += args[0];
              }
              return Reflect.construct(target, args);
            } });
            for (const r of this.requests) {
              if (run(storage, r)[8] !== 2) throw Error("inventory failed");
            }
            metrics.sql_calls = cursors.length;
            metrics.rows_read = cursors.reduce((total, cursor) => total + cursor.rowsRead, 0);
          }
        } finally {
          TextEncoder.prototype.encode = encode;
          globalThis.Uint8Array = Uint8;
        }
        return Response.json(counts);
      }
      const run = action === "before" ? before : after;
      let bytes = 0;
      for (let i = 0; i < Number(repeats); i++) for (const r of this.requests) {
        const reply = run(this.storage, r);
        if (reply[8] !== 2) throw Error("inventory failed");
        bytes += reply.length;
      }
      return new Response(String(bytes));
    }
  };
}

const root = fileURLToPath(new URL("../", import.meta.url));
const compiled = await build({ stdin: { resolveDir: root, contents: `
import { runIndex as before } from ${JSON.stringify(resolve(process.argv[2]))};
import { runIndex as after } from "./src/sql.ts";
export const Probe = (${probe})(before, after);
export default { fetch(req, env) { return env.LOG.getByName(new URL(req.url).pathname.split("/")[2]).fetch(req); } };
` }, bundle: true, write: false, format: "esm" });
const mf = new Miniflare(convertV4MiniflareOptions({ name: "resource-text-bench", modules: true,
  script: compiled.outputFiles[0].text, compatibilityDate: "2026-10-05",
  durableObjects: { LOG: { className: "Probe", useSQLite: true } } }));
async function call(path) {
  const r = await mf.dispatchFetch("http://bench.local/" + path);
  const body = await r.text();
  assert.equal(r.status, 200, body);
  return body;
}
const quantile = (samples, p) => [...samples].sort((a,b) => a-b)[Math.ceil(p*samples.length)-1].toFixed(3);
// Linux process accounting includes all workerd threads and excludes time
// spent waiting for the host to schedule the worker.
function cpuClock() {
  if (process.platform !== "linux") return () => NaN;
  const children = readFileSync(`/proc/self/task/${process.pid}/children`, "utf8").trim().split(/\s+/);
  const workers = children.filter(pid => readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "workerd");
  assert.equal(workers.length, 1);
  const tickMs = 1000 / Number(execFileSync("getconf", ["CLK_TCK"]));
  return () => {
    const fields = readFileSync(`/proc/${workers[0]}/stat`, "utf8").split(" ");
    return (Number(fields[13]) + Number(fields[14])) * tickMs;
  };
}
try {
  const results = [];
  for (const [rows, repeats] of [[1, 3000], [8, 1200], [10000, 5]]) {
    await call(`seed/${rows}`);
    const cpuMs = cpuClock();
    const samples = { before: {wall: [], cpu: []}, after: {wall: [], cpu: []} };
    for (let round = 0; round < 36; round++) {
      const order = round % 2 ? ["after", "before"] : ["before", "after"];
      let bytes;
      for (const arm of order) {
        const cpu = cpuMs(), start = performance.now();
        const result = Number(await call(`${arm}/${rows}/${repeats}`));
        const ms = (performance.now() - start) / repeats;
        const used = (cpuMs() - cpu) / repeats;
        if (round >= 4) {
          samples[arm].wall.push(ms);
          samples[arm].cpu.push(used);
        }
        assert.ok(result > 0);
        if (bytes !== undefined) assert.equal(bytes, result);
        bytes = result;
      }
    }
    for (const [arm, times] of Object.entries(samples)) results.push({
      rows, arm, repeats, samples: times.wall.length,
      median_ms: quantile(times.wall, 0.5), p95_ms: quantile(times.wall, 0.95),
      median_cpu_ms: quantile(times.cpu, 0.5), p95_cpu_ms: quantile(times.cpu, 0.95),
    });
  }
  // Instrumentation runs after timing, once per fixture.
  for (const rows of new Set(results.map(r => r.rows))) {
    const counts = JSON.parse(await call(`counters/${rows}`));
    for (const r of results.filter(r => r.rows === rows)) Object.assign(r, counts[r.arm]);
  }
  console.table(results);
} finally { await mf.dispose(); }
