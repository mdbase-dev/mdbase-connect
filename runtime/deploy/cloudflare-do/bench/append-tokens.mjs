// Linux, Node 24, npm ci in cloudflare-do. Run: node bench/append-tokens.mjs
// Workerd SQLite probe of the append token lookups, without the rest of append.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const source = readFileSync(new URL("../src/lib.rs", import.meta.url), "utf8");
const method = source.slice(source.indexOf("    async fn tokens("), source.indexOf("    async fn objects("));
const schema = source.match(/"(CREATE TABLE IF NOT EXISTS tokens [^"]+)"/)[1];
const single = method.match(/"(SELECT seq FROM tokens WHERE [^"]+)"/)[1];
const bulk = method.match(/"(\(SELECT seq FROM tokens WHERE [^"]+\))"/)[1];

const repeats = 512;
const sizes = [1, 2, 16, 64];
const queries = Object.fromEntries(sizes.map(size => [size, "SELECT " + Array(size).fill(bulk).join(", ")]));

class Probe {
  constructor(ctx) { this.sql = ctx.storage.sql; }
  key(n) {
    const key = new ArrayBuffer(16);
    new DataView(key).setInt32(12, n);
    return key;
  }
  fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    const unrelated = Number(searchParams.get("unrelated"));
    const size = Number(searchParams.get("size"));
    const arm = searchParams.get("arm");
    const fresh = searchParams.get("profile") === "fresh";
    const now = 100;
    const keys = Array.from({ length: size }, (_, i) => this.key(fresh ? i + 1 : i - size + 1));
    const expected = keys.map((_, i) => !fresh && i === size - 1 ? 44 : null);
    if (pathname === "/seed") {
      this.sql.exec(schema);
      if (unrelated) this.sql.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
        INSERT INTO tokens SELECT CAST(printf('other-%010d', i) AS BLOB), i, 200 FROM n`, unrelated);
      this.sql.exec("INSERT INTO tokens VALUES(?,?,?),(?,?,?)", this.key(0), 44, now + 1, this.key(-1), 17, now);
      return Response.json({ seeded: unrelated });
    }
    const useBulk = arm === "after" && size > 1;
    if (pathname === "/plan") {
      const sql = useBulk ? queries[size] : single;
      const bindings = useBulk ? [now, ...keys] : [keys[0], now];
      const plan = this.sql.exec("EXPLAIN QUERY PLAN " + sql, ...bindings).toArray().map(r => r.detail);
      return Response.json({ steps: [...new Set(plan.map(step => step.replace(/SUBQUERY \d+$/, "SUBQUERY")))],
        indexProbes: plan.filter(step => step.startsWith("SEARCH tokens USING INDEX")).length });
    }
    let rowsRead = 0, rowsWritten = 0;
    for (let i = 0; i < repeats; i++) {
      const seqs = [];
      if (useBulk) {
        const cursor = this.sql.exec(queries[size], now, ...keys);
        for (const row of cursor.raw()) seqs.push(...row);
        rowsRead += cursor.rowsRead;
        rowsWritten += cursor.rowsWritten;
      } else {
        for (const key of keys) {
          const cursor = this.sql.exec(single, key, now);
          seqs.push([...cursor.raw()][0]?.[0] ?? null);
          rowsRead += cursor.rowsRead;
          rowsWritten += cursor.rowsWritten;
        }
      }
      if (seqs.length !== size || seqs.some((seq, j) => seq !== expected[j])) throw new Error("Lookup mismatch");
    }
    return Response.json({ rowsRead: rowsRead / repeats, rowsWritten: rowsWritten / repeats });
  }
}

const mf = new Miniflare(convertV4MiniflareOptions({
  name: "append-token-bench", compatibilityDate: "2026-10-04", modules: true,
  durableObjects: { LOG: { className: "Probe", useSQLite: true } },
  script: `const [schema, single, queries, repeats] = ${JSON.stringify([schema, single, queries, repeats])};
    export ${Probe.toString()}
    export default { fetch(req, env) {
      return env.LOG.getByName(new URL(req.url).searchParams.get("unrelated")).fetch(req);
    } };`
}));
function workerCpuMs(pid) {
  let ns = 0;
  for (const tid of readdirSync(`/proc/${pid}/task`)) {
    try { ns += Number(readFileSync(`/proc/${pid}/task/${tid}/schedstat`, "utf8").split(" ")[0]); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return ns / 1e6;
}
try {
  for (const unrelated of [0, 25000]) {
    const call = async (path, size, arm, profile = "mixed") => {
      const res = await mf.dispatchFetch(`http://bench.local/${path}?size=${size}&arm=${arm}&unrelated=${unrelated}&profile=${profile}`);
      assert.equal(res.status, 200);
      return res.json();
    };
    assert.deepEqual(await call("seed", 1, "before"), { seeded: unrelated });
    const children = readFileSync(`/proc/self/task/${process.pid}/children`, "utf8").trim().split(/\s+/);
    const workers = children.filter(pid => readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "workerd");
    assert.equal(workers.length, 1);
    const [pid] = workers;
    const workloads = sizes.map(size => ({ size, profile: "mixed" }));
    if (unrelated) workloads.push({ size: 64, profile: "fresh" });
    for (const { size, profile } of workloads) {
      const samples = { before: [], after: [] };
      for (const arm of Object.keys(samples)) {
        const plan = await call("plan", size, arm, profile);
        assert.equal(plan.indexProbes, arm === "before" || size === 1 ? 1 : size);
        console.log(JSON.stringify({ unrelated, size, profile, arm, plan }));
      }
      for (let pair = 0; pair < 34; pair++) {
        for (const arm of pair % 2 ? ["after", "before"] : ["before", "after"]) {
          const start = performance.now(), cpu = workerCpuMs(pid);
          const result = await call("read", size, arm, profile);
          const wallMs = (performance.now() - start) / repeats, cpuMs = (workerCpuMs(pid) - cpu) / repeats;
          assert.equal(result.rowsWritten, 0);
          assert.equal(result.rowsRead, profile === "fresh" ? 0 : Math.min(size, 2));
          if (pair >= 3) samples[arm].push({ wallMs, cpuMs, ...result });
        }
      }
      for (const [arm, runs] of Object.entries(samples)) {
        const percentile = (key, p) => runs.map(r => r[key]).sort((a, b) => a - b)[Math.ceil(runs.length * p) - 1];
        console.log(JSON.stringify({ unrelated, size, profile, arm, samples: runs.length, medianMs: percentile("wallMs", .5),
          p95Ms: percentile("wallMs", .95), medianCpuMs: percentile("cpuMs", .5),
          p95CpuMs: percentile("cpuMs", .95), rowsRead: percentile("rowsRead", .5) }));
      }
    }
  }
} finally {
  await mf.dispose();
}
