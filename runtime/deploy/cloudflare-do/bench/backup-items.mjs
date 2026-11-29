// Linux, Node 24. After npm ci, run node bench/backup-items.mjs <baseline-commit>.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { arms, cpuMs, heapBytes, inspector, report, workerPid } from "./workerd-sampling.mjs";

assert.ok(process.argv[2], "pass the baseline commit");
const base = execFileSync("git", ["rev-parse", process.argv[2]], { encoding: "utf8" }).trim();
const old = execFileSync("git", ["show", base + ":runtime/deploy/cloudflare-do/src/backup.rs"], { encoding: "utf8" });
const current = readFileSync(new URL("../src/backup.rs", import.meta.url), "utf8");
const sql = {
  base: old.match(/1 => self\.exec\("(SELECT seq, kind, bytes,[^"]+)"/)[1],
  patch: current.match(/fn backup_items\([\s\S]*?"(SELECT seq, kind,[^"]+)"/)[1],
};
const adapter = readFileSync(new URL("../src/lib.rs", import.meta.url), "utf8");
const schema = adapter.match(/"(CREATE TABLE IF NOT EXISTS items [^"]+)"/)[1];
const pageBytes = 3 * 1024 ** 2;
assert.match(current, /const ITEM_BYTES: usize = 3 \* 1024 \* 1024/);

class Probe {
  constructor(ctx) { this.db = ctx.storage.sql; }
  fetch(req) {
    const { pathname, searchParams: p } = new URL(req.url);
    const n = Number(p.get("n"));
    if (pathname === "/seed") {
      this.db.exec(schema);
      // Distinct 256-byte payloads and metadata, with sequence gaps.
      this.db.exec(`WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<?)
        INSERT INTO items SELECT 2*i-1, 1+i%3, CAST(printf('%0256x', i) AS BLOB), 900-i FROM r`, n);
      return Response.json(true);
    }
    if (pathname === "/widen") {
      // Match the wide signed-entry test shape without storing GiBs at large n.
      this.db.exec("UPDATE items SET bytes=zeroblob(?) WHERE seq <= 63", 768 * 1024);
      return Response.json(true);
    }
    const arm = p.get("arm"), q = sql[arm];
    const [after, head, cap, repeats] = ["after", "head", "cap", "repeats"].map(k => Number(p.get(k)));
    const args = arm === "base" ? [after, head, cap] : [after, head];
    if (pathname === "/plan") {
      return Response.json(this.db.exec("EXPLAIN QUERY PLAN " + q, ...args).toArray().map(row => row.detail));
    }
    const verify = pathname === "/verify", output = [];
    let rowsRead = 0, bytes = 0, count = 0, cursorBytes = 0;
    for (let i = 0; i < repeats; i++) {
      const cursor = this.db.exec(q, ...args);
      let pageSize = 0;
      for (const [seq, kind, payload, at] of cursor.raw()) {
        cursorBytes += payload.byteLength;
        if (arm === "patch" && pageSize > 0 && pageSize + payload.byteLength > cap) break;
        pageSize += payload.byteLength;
        bytes += payload.byteLength;
        count++;
        if (verify) output.push([seq, kind, new Uint8Array(payload).toBase64(), at]);
      }
      rowsRead += cursor.rowsRead;
    }
    return Response.json({ rowsRead: rowsRead / repeats, bytes: bytes / repeats, cursorBytes: cursorBytes / repeats, count: count / repeats, output });
  }
}

const name = "backup-items-bench";
const mf = new Miniflare(convertV4MiniflareOptions({
  name, modules: true, inspectorPort: 0, compatibilityDate: "2026-10-04",
  durableObjects: { LOG: { className: "Probe", useSQLite: true } },
  script: `const [schema,sql] = ${JSON.stringify([schema, sql])};
    export ${Probe.toString()}
    export default { fetch(req, env) {
      return env.LOG.getByName(new URL(req.url).searchParams.get("n")).fetch(req);
    } };`,
}));
try {
  await mf.ready;
  const pid = workerPid();
  const cdp = await inspector(mf, name);
  try {
    console.log(JSON.stringify({ base, node: process.version }));
    for (const n of [1, 8, 10_000, 25_000]) {
      const call = async (path, arm, after = 0, head = 2 * n, cap = pageBytes, repeats = 1) => {
        const params = new URLSearchParams({ n, arm, after, head, cap, repeats });
        const res = await mf.dispatchFetch("http://bench.local/" + path + "?" + params);
        if (!res.ok) throw Error(await res.text());
        return res.json();
      };
      await call("seed", "base");
      for (const arm of arms(0)) {
        const plan = await call("plan", arm);
        console.log(JSON.stringify({ n, arm, plan }));
        assert.ok(plan.some(line => line.includes("SEARCH items USING INTEGER PRIMARY KEY")));
        assert.equal(plan.some(line => line.includes("TEMP B-TREE")), arm === "base");
      }
      // Verify every column and payload at both bounds, including exact and
      // exceeded byte limits, oversize first rows, full pages and empty tails.
      for (const [after, head] of [[0, 2 * n], [1, 2 * n - 1], [2 * n - 3, 2 * n - 1], [2 * n - 1, 2 * n], [0, 0]]) {
        for (const cap of [0, 255, 256, 511, 512, pageBytes]) {
          const before = await call("verify", "base", after, head, cap);
          const next = await call("verify", "patch", after, head, cap);
          assert.deepEqual(next.output, before.output);
        }
      }
      for (const wide of [false, true]) {
        if (wide) {
          await call("widen", "base");
          // Counts/metadata plus every byte of the first wide page and its successor.
          for (const after of [0, 7]) {
            const before = await call("verify", "base", after);
            const next = await call("verify", "patch", after);
            assert.deepEqual(next.output, before.output);
          }
        }
        const repeats = wide ? (n === 1 ? 16 : 4) : (n <= 8 ? 2048 : 256);
        const heapRepeats = wide ? 1 : 64;
        const label = wide ? "wide" : "ordinary";
        const timing = { base: [], patch: [] }, heap = { base: [], patch: [] };
        for (let pair = -4; pair < 32; pair++) {
          for (const arm of arms(pair)) {
            const cpu = cpuMs(pid), start = performance.now();
            const result = await call("run", arm, 0, 2 * n, pageBytes, repeats);
            const wallUs = (performance.now() - start) * 1000 / repeats;
            const cpuUs = (cpuMs(pid) - cpu) * 1000 / repeats;
            assert.equal(result.count, Math.min(wide ? 4 : 32, n));
            assert.equal(result.bytes, (wide ? 768 * 1024 : 256) * result.count);
            if (pair >= 0) timing[arm].push({ wallUs, cpuUs, rowsRead: result.rowsRead, cursorBytes: result.cursorBytes });
          }
        }
        for (const arm of arms(0)) report(n, label + "-" + arm, timing[arm]);
        for (let pair = 0; pair < 32; pair++) {
          for (const arm of arms(pair)) {
            await cdp.command("HeapProfiler.startSampling", { samplingInterval: 1024,
              includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
            await call("run", arm, 0, 2 * n, pageBytes, heapRepeats);
            const { profile } = await cdp.command("HeapProfiler.stopSampling");
            heap[arm].push({ sampledHeapBytes: heapBytes(profile.head) / heapRepeats });
          }
        }
        for (const arm of arms(0)) report(n, label + "-" + arm, heap[arm]);
      }
    }
  } finally { cdp.close(); }
} finally { await mf.dispose(); }
