// Linux, Node 24. Run with node bench/insert-refs.mjs after npm ci.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const source = readFileSync(new URL("../src/lib.rs", import.meta.url), "utf8");
const schema = [...source.matchAll(/"(CREATE (?:TABLE IF NOT EXISTS object_refs |INDEX IF NOT EXISTS object_refs_holder )[^"]+)"/g)].map(m => m[1]);
assert.equal(schema.length, 2);
const [, template] = source.match(/"(INSERT OR IGNORE INTO object_refs [^"]*\{values\})"/);
const [, tuple] = source.match(/vec!\["([^"]+)"; chunk.len\(\)\]/);
const [, limit] = source.match(/in addresses.chunks\((\d+)\)/);
const repeats = 64;

class Probe {
  constructor(ctx) { this.storage = ctx.storage; }
  fetch(req) {
    const { pathname, searchParams } = new URL(req.url);
    const sql = this.storage.sql;
    const size = Number(searchParams.get("size"));
    const unrelated = Number(searchParams.get("unrelated"));
    if (pathname === "/seed") {
      for (const statement of schema) sql.exec(statement);
      if (unrelated) sql.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
        INSERT INTO object_refs SELECT CAST(printf('%032d',i) AS BLOB), 0, -i FROM n`, unrelated);
      return Response.json(true);
    }
    if (pathname === "/verify") {
      // Visit every edge, including the second chunk, before resetting for the other arm.
      const rows = sql.exec("SELECT holder,holder_kind,address FROM object_refs WHERE holder>0 ORDER BY holder,address");
      let n = 0;
      for (const [holder, kind, address] of rows.raw()) {
        if (holder !== 1 + Math.floor(n / size) || kind !== holder % 2 ||
            new DataView(address).getUint32(28) !== n % size) throw new Error("unexpected persisted edge");
        n++;
      }
      if (n !== size * repeats) throw new Error("missing persisted edges");
      sql.exec("DELETE FROM object_refs WHERE holder>0");
      return Response.json(true);
    }
    const addresses = Array.from({ length: size }, (_, i) => {
      const address = new ArrayBuffer(32);
      new DataView(address).setUint32(28, i);
      return address;
    });
    let rowsRead = 0, rowsWritten = 0;
    const before = searchParams.get("arm") === "before";
    for (let holder = 1; holder <= repeats; holder++) {
      this.storage.transactionSync(() => {
        const kind = holder % 2;
        const step = before ? 1 : limit;
        for (let offset = 0; offset < addresses.length; offset += step) {
          let cursor;
          if (before) {
            const single = kind === 0
              ? "INSERT OR IGNORE INTO object_refs (address, holder_kind, holder) VALUES (?, 0, ?)"
              : "INSERT OR IGNORE INTO object_refs (address, holder_kind, holder) VALUES (?, 1, ?)";
            cursor = sql.exec(single, addresses[offset], holder);
          } else {
            const chunk = addresses.slice(offset, offset + step);
            cursor = sql.exec(template.replace("{values}", Array(chunk.length).fill(tuple).join(", ")), kind, holder, ...chunk);
          }
          rowsRead += cursor.rowsRead;
          rowsWritten += cursor.rowsWritten;
        }
      });
    }
    return Response.json({ rowsRead: rowsRead / repeats, rowsWritten: rowsWritten / repeats });
  }
}
const mf = new Miniflare(convertV4MiniflareOptions({
  name: "ref-write-bench", compatibilityDate: "2026-10-04", modules: true,
  durableObjects: { LOG: { className: "Probe", useSQLite: true } },
  script: `const [schema, template, tuple, limit, repeats] = ${JSON.stringify([schema, template, tuple, Number(limit), repeats])};
    export ${Probe.toString()}
    export default { fetch(req, env) { return env.LOG.getByName(new URL(req.url).searchParams.get("unrelated")).fetch(req); } };`
}));

function cpuMs(pid) {
  let ns = 0;
  for (const tid of readdirSync(`/proc/${pid}/task`)) {
    try { ns += Number(readFileSync(`/proc/${pid}/task/${tid}/schedstat`, "utf8").split(" ")[0]); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return ns / 1e6;
}
try {
  for (const unrelated of [0, 25000]) {
    const call = async (path, size, arm) => {
      const res = await mf.dispatchFetch(`http://bench.local/${path}?size=${size}&arm=${arm}&unrelated=${unrelated}`);
      if (!res.ok) throw new Error(await res.text());
      return res.json();
    };
    await call("seed", 0, "");
    const children = readFileSync(`/proc/self/task/${process.pid}/children`, "utf8").trim().split(/\s+/);
    const workers = children.filter(pid => readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "workerd");
    assert.equal(workers.length, 1);
    for (const size of [1, 16, 100]) {
      const samples = { before: [], after: [] };
      for (let pair = 0; pair < 34; pair++) {
        for (const arm of pair % 2 ? ["after", "before"] : ["before", "after"]) {
          const cpuStart = cpuMs(workers[0]), start = performance.now();
          const counts = await call("write", size, arm);
          const ms = (performance.now() - start) / repeats, cpu = (cpuMs(workers[0]) - cpuStart) / repeats;
          await call("verify", size, arm);
          if (pair >= 3) samples[arm].push({ ms, cpu, ...counts });
        }
      }
      for (const [arm, runs] of Object.entries(samples)) {
        const pct = (key, p) => runs.map(r => r[key]).sort((a,b) => a-b)[Math.ceil(runs.length*p)-1];
        console.log(JSON.stringify({ unrelated, size, arm, samples: runs.length, medianMs: pct("ms", .5), p95Ms: pct("ms", .95),
          medianCpuMs: pct("cpu", .5), p95CpuMs: pct("cpu", .95), rowsRead: pct("rowsRead", .5), rowsWritten: pct("rowsWritten", .5) }));
      }
    }
  }
} finally { await mf.dispose(); }
