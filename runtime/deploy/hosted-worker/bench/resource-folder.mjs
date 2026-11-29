// Linux, Node 24. Pass the base revision's src/sql.ts. The fixture replays the
// path-selection step of list_resources(limit=64), including lookahead.
// Pass --all-paths to omit the folder filter.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { allocated, arms, cpuClock, order, profiler, quantile } from "./workerd-metrics.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const allPaths = process.argv.includes("--all-paths");
const rust = readFileSync(resolve(root, "../../crates/store-file/src/sql.rs"), "utf8");
const sql = rust.match(/"(SELECT CASE WHEN typeof\(path\).*?LIMIT \?3)"/s)[1].replace(/\\\n\s*/g, "");

function probe(before, after, sql, allPaths) {
  const enc = new TextEncoder();
  function u32(n) {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, n, true);
    return [...bytes];
  }
  function string(s) {
    const bytes = enc.encode(s);
    return [...u32(bytes.length), ...bytes];
  }
  function request(cursor, prefix) {
    return Uint8Array.from([77,68,66,73,68,88,0,1,0,1,...u32(1),...string(sql),
      ...u32(3),...(cursor === null ? [0] : [3,...string(cursor)]),
      ...(prefix === null ? [0] : [3,...string(prefix)]),1,65,0,0,0,0,0,0,0]);
  }
  return class {
    constructor(ctx) {
      this.storage = ctx.storage;
      // The two disjoint Wasm regions hold the request and at most 65 fixture paths.
      this.memory = new WebAssembly.Memory({ initial: 1 });
      this.exports = { memory: this.memory, alloc: () => 4096 };
    }
    host(factory, storage) {
      const host = factory(storage, () => this.exports);
      const memory = new Uint8Array(this.memory.buffer);
      return request => {
        memory.set(request, 0);
        const packed = host(0, request.length);
        const ptr = Number(packed >> 32n);
        return memory.subarray(ptr, ptr + Number(packed & 0xffffffffn));
      };
    }
    fetch(req) {
      const [arm, size, iterations] = new URL(req.url).pathname.slice(1).split("/");
      const rows = Number(size), prefix = "notes/文%_/";
      const paths = [];
      const path = i => (i % 8 === 0 ? prefix : i % 2 ? "archive/" : "other/") + String(i).padStart(6, "0") + ".md";
      if (arm === "seed") {
        this.storage.sql.exec("CREATE TABLE st_res(path TEXT PRIMARY KEY, doc TEXT NOT NULL) WITHOUT ROWID");
        this.storage.transactionSync(() => {
          for (let i = 0; i < rows; i++) {
            this.storage.sql.exec("INSERT INTO st_res VALUES(?,?)", path(i), "# Resource");
            if (allPaths || i % 8 === 0) paths.push(path(i));
          }
        });
        paths.sort();
        this.hosts = { before: this.host(before, this.storage), after: this.host(after, this.storage) };
        this.requests = [];
        for (let i = 0; i < paths.length; i += 64) {
          this.requests.push(request(i ? paths[i - 1] : null, allPaths ? null : prefix));
        }
        const counters = {};
        for (const [label, run] of Object.entries({ before, after })) {
          let calls = 0, read = 0;
          this.requests.forEach((r, page) => {
            const cursors = [];
            const observed = { sql: { exec: (...args) => {
              const c = this.storage.sql.exec(...args);
              cursors.push(c);
              return c;
            } } };
            const bytes = this.host(run, observed)(r).slice();
            const original = this.hosts.before(r);
            if (bytes[8] !== 2 || bytes.length !== original.length ||
                !bytes.every((v, i) => v === original[i])) throw Error("index replies differ");
            const values = new DataView(bytes.buffer, bytes.byteOffset).getUint32(33, true);
            if (values !== 2 * Math.min(65, paths.length - 64 * page)) throw Error("wrong number of paths");
            calls += cursors.length;
            read += cursors.reduce((sum,c) => sum + c.rowsRead, 0);
          });
          counters[label] = { sql_calls: calls, rows_read: read };
        }
        return Response.json(counters);
      }
      if (arm.startsWith("verify-")) {
        const run = this.hosts[arm.slice(7)];
        // Each reply borrows the same Wasm output region. Blob snapshots its
        // input at construction, before the next call overwrites the region.
        return new Response(new Blob(this.requests.map(r => new Blob([run(r)]))));
      }
      if (arm === "state") {
        let i = 0;
        // Iterate by path within each of the three fixture folders.
        const expected = Array.from({ length: rows }, (_, n) => path(n)).sort();
        for (const [p, doc] of this.storage.sql.exec("SELECT path, doc FROM st_res ORDER BY path").raw()) {
          if (p !== expected[i++] || doc !== "# Resource") throw Error("stored resource differs");
        }
        return new Response(String(i));
      }
      const run = this.hosts[arm];
      let bytes = 0;
      for (let n = 0; n < Number(iterations); n++) for (const r of this.requests) {
        const reply = run(r);
        if (reply[8] !== 2) throw Error("path page failed");
        bytes += reply.length;
      }
      return new Response(String(bytes));
    }
  };
}

const compiled = await build({ stdin: { resolveDir: root, contents: `
  import { sqlHost as before } from ${JSON.stringify(resolve(process.argv[2]))};
  import { sqlHost as after } from "./src/sql.ts";
  export const Probe = (${probe})(before, after, ${JSON.stringify(sql)}, ${allPaths});
  export default { fetch(req, env) { return env.DB.getByName(new URL(req.url).pathname.split("/")[2]).fetch(req); } };
` }, bundle: true, format: "esm", write: false });
const name = "resource-folder-bench";
const mf = new Miniflare(convertV4MiniflareOptions({ name, modules: true,
  script: compiled.outputFiles[0].text, compatibilityDate: "2026-10-05", inspectorPort: 0,
  durableObjects: { DB: { className: "Probe", useSQLite: true } } }));
async function call(path) {
  const res = await mf.dispatchFetch("http://bench.local/" + path);
  const body = await res.text();
  assert.equal(res.status, 200, body);
  return body;
}
let cdp;
try {
  await mf.ready;
  const cpuMs = cpuClock();
  const smallRepeats = allPaths ? 2048 : 512;
  for (const [rows, repeats] of [[1, smallRepeats], [8, smallRepeats], [10000, 1], [25000, 1]]) {
    const counters = JSON.parse(await call(`seed/${rows}`));
    const stats = Object.fromEntries(arms.map(arm => [arm, { wall: [], cpu: [], heap: [] }]));
    let expected;
    const measure = async arm => {
      const body = await call(`${arm}/${rows}/${repeats}`);
      expected ??= body;
      assert.equal(body, expected);
    };
    for (let pair = 0; pair < 36; pair++) for (const arm of order(pair)) {
      const cpu = cpuMs(), start = performance.now();
      await measure(arm);
      const elapsed = performance.now() - start, used = cpuMs() - cpu;
      if (pair >= 4) {
        stats[arm].wall.push(elapsed / repeats);
        stats[arm].cpu.push(used / repeats);
      }
    }
    cdp = await profiler(mf, name);
    for (let pair = 0; pair < 32; pair++) for (const arm of order(pair)) {
      await cdp.command("HeapProfiler.startSampling", { samplingInterval: 4096,
        includeObjectsCollectedByMinorGC: true, includeObjectsCollectedByMajorGC: true });
      await measure(arm);
      const { profile } = await cdp.command("HeapProfiler.stopSampling");
      stats[arm].heap.push(allocated(profile.head) / repeats);
    }
    cdp.close();
    cdp = undefined;
    let reference, headers;
    for (const arm of arms) {
      const reply = await mf.dispatchFetch(`http://bench.local/verify-${arm}/${rows}`);
      assert.equal(reply.status, 200);
      headers ??= [...reply.headers];
      assert.deepEqual([...reply.headers], headers);
      const body = new Uint8Array(await reply.arrayBuffer());
      assert.ok(body.length > 0);
      reference ??= body;
      assert.deepEqual(body, reference);
      assert.equal(await call(`state/${rows}`), String(rows));
    }
    for (const arm of arms) {
      const { wall, cpu, heap } = stats[arm];
      console.log(JSON.stringify({ rows, arm, repeats, pairs: wall.length, ...counters[arm],
        wall50: quantile(wall,.5), wall95: quantile(wall,.95), cpu50: quantile(cpu,.5),
        cpu95: quantile(cpu,.95), heap50: quantile(heap,.5), heap95: quantile(heap,.95) }));
    }
  }
} finally {
  cdp?.close();
  await mf.dispose();
}
