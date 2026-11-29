// Linux, Node 24. From cloudflare-do after npm ci: node bench/replay-pages.mjs <base-commit>.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { arms, cpuMs, heapBytes, inspector, report, workerPid } from "./workerd-sampling.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
assert.ok(process.argv[2], "pass the baseline commit");
const base = git("rev-parse", process.argv[2]);
const head = git("rev-parse", "HEAD");
const source = rev => git("show", rev + ":runtime/deploy/cloudflare-do/src/lib.rs");
const candidate = source(head);
const schema = [...candidate.matchAll(/"(CREATE (?:TABLE IF NOT EXISTS items |INDEX IF NOT EXISTS items_control_seq )[^"]+)"/g)].map(m => m[1]);
assert.equal(schema.length, 2);
const windowSql = src => src.match(/let q = format!\(\s*"([^"]+)"/)[1];
const bounded = windowSql(candidate);
const queries = { base: windowSql(source(base)), patch: candidate.match(/let query = format!\(\s*"(SELECT seq, kind, appended_at, bytes FROM items[^"]+)"/)[1] };
assert.equal(bounded.replace(/\s+/g, " "), queries.base.replace(/\s+/g, " "));
const filter = candidate.match(/if control_only \{ "([^"]+)"/)[1];
const cases = {
  single: { limit: 1, cap: 128, control: true },
  replay: { limit: 64, cap: 2 ** 52, control: false, unlimited: true },
};

class Probe {
  constructor(ctx) { this.sql = ctx.storage.sql; }
  fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    const n = Number(searchParams.get("n"));
    if (pathname === "/seed") {
      for (const ddl of schema) this.sql.exec(ddl);
      // Gaps, distinct row payloads, and sparse controls. 256-byte first item > 128-byte cap.
      this.sql.exec(`WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<?)
        INSERT INTO items SELECT 2*i-1, CASE WHEN (i-1)%37=0 THEN 2 ELSE 1 END,
        CAST(printf('%0256x',i) AS BLOB), i+137 FROM r`, n);
      return Response.json(true);
    }
    const arm = searchParams.get("arm");
    const { limit, cap, control, unlimited } = JSON.parse(searchParams.get("page"));
    const after = Number(searchParams.get("after"));
    const direct = arm === "patch" && (limit === 1 || unlimited);
    const q = (direct ? queries.patch : arm === "patch" ? bounded : queries.base)
      .replace("{filter}", control ? filter : "");
    const args = direct ? [after, limit] : [cap, after, limit];
    if (pathname === "/plan") {
      return Response.json(this.sql.exec("EXPLAIN QUERY PLAN " + q, ...args).toArray().map(r => r.detail));
    }
    const repeats = Number(searchParams.get("repeats"));
    const verify = pathname === "/verify";
    let rowsRead = 0, count = 0, bytes = 0;
    const output = [];
    for (let i = 0; i < repeats; i++) {
      const c = this.sql.exec(q, ...args);
      for (const [seq, kind, timestamp, payload] of c.raw()) {
        if (payload === null) break;
        count++;
        bytes += payload.byteLength;
        if (verify) output.push([seq, kind, timestamp, new TextDecoder().decode(payload)]);
      }
      rowsRead += c.rowsRead;
    }
    return Response.json({ rowsRead: rowsRead / repeats, count: count / repeats, bytes: bytes / repeats, output });
  }
}

const name = "replay-page-bench";
const mf = new Miniflare(convertV4MiniflareOptions({
  name, modules: true, inspectorPort: 0, compatibilityDate: "2026-10-04",
  durableObjects: { LOG: { className: "Probe", useSQLite: true } },
  script: `const [schema, queries, bounded, filter] = ${JSON.stringify([schema, queries, bounded, filter])};
    export ${Probe.toString()}
    export default { fetch(req, env) {
      return env.LOG.getByName(new URL(req.url).searchParams.get("n")).fetch(req);
    } };`,
}));
try {
  console.log(JSON.stringify({ base, head, node: process.version }));
  await mf.ready;
  const pid = workerPid();
  const cdp = await inspector(mf, name);
  try {
    for (const n of [1, 8, 10_000, 25_000]) {
      const call = async (path, arm, page, after = 0, repeats = 1) => {
        const params = new URLSearchParams({ arm, page: JSON.stringify(page), after, repeats, n });
        const response = await mf.dispatchFetch("http://bench.local/" + path + "?" + params);
        if (!response.ok) throw new Error(await response.text());
        return response.json();
      };
      await call("seed", "base", cases.replay);
      for (const control of [false, true]) {
        for (const [limit, cap, unlimited] of [[0, 0, false], [1, 0, false], [8, 255, false],
          [8, 512, false], [64, 2 ** 52, true]]) {
          for (const after of [0, n, 2 * n - 1]) {
            const page = { limit, cap, control, unlimited };
            const before = await call("verify", "base", page, after);
            const next = await call("verify", "patch", page, after);
            assert.deepEqual(next.output, before.output);
            assert.equal(next.bytes, before.bytes);
            const [basePlan, patchPlan] = await Promise.all(arms(0).map(arm => call("plan", arm, page, after)));
            if (limit !== 1 && !unlimited) assert.deepEqual(patchPlan, basePlan);
            else {
              assert.equal(patchPlan.length, 1);
              assert.ok(basePlan.includes(patchPlan[0]));
              assert.match(patchPlan[0], control ? /items_control_seq/ : /INTEGER PRIMARY KEY/);
            }
          }
        }
      }
      for (const [workload, page] of Object.entries(cases)) {
        const repeats = workload === "single" || n < 10 ? 1024 : 128;
        const timing = { base: [], patch: [] };
        const heap = { base: [], patch: [] };
        for (let pair = -4; pair < 32; pair++) {
          for (const arm of arms(pair)) {
            const cpu = cpuMs(pid), start = performance.now();
            const result = await call("run", arm, page, 0, repeats);
            const wallUs = (performance.now() - start) * 1000 / repeats;
            const cpuUs = (cpuMs(pid) - cpu) * 1000 / repeats;
            assert.equal(result.count, Math.min(n, page.limit));
            assert.equal(result.bytes, 256 * result.count);
            if (pair >= 0) timing[arm].push({ wallUs, cpuUs, rowsRead: result.rowsRead });
          }
        }
        for (const arm of arms(0)) report(n, workload + "-" + arm, timing[arm]);
        for (let pair = 0; pair < 32; pair++) {
          for (const arm of arms(pair)) {
            await cdp.command("HeapProfiler.startSampling", { samplingInterval: 1024,
              includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
            await call("run", arm, page, 0, Math.min(repeats, 64));
            const { profile } = await cdp.command("HeapProfiler.stopSampling");
            heap[arm].push({ sampledHeapBytes: heapBytes(profile.head) / Math.min(repeats, 64) });
          }
        }
        for (const arm of arms(0)) report(n, workload + "-" + arm, heap[arm]);
      }
    }
  } finally { cdp.close(); }
} finally { await mf.dispose(); }
