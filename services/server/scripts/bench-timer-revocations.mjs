// Run with tsx and the server's disposable PostgreSQL test settings.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { createDatabase } from "../src/db.ts";
import { cancelRevokedGrantTimers } from "../src/features/next/timers/store.ts";
import { percentile, samplePairs } from "./bench-pairs.mjs";

const base = "d17012b04c911f5b57c6be1a2548bdbf3597ae32";
const url = new URL(process.env.MDBASE_CONNECT_TEST_DATABASE_URL);
assert(["postgres:", "postgresql:"].includes(url.protocol));
assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && /test/i.test(url.pathname));
assert.equal(process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL, "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS");
const root = fileURLToPath(new URL("../../../", import.meta.url));
const schema = "bench_timer_" + randomUUID().replaceAll("-", "");
const baseline = await mkdtemp(join(tmpdir(), "bench-timer-revocations-"));
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
let db;
try {
  const archive = execFileSync("git", ["archive", base, "services/server/src", "services/server/package.json"],
    { cwd: root, maxBuffer: 32 * 1024 * 1024 });
  execFileSync("tar", ["-x", "-C", baseline], { input: archive });
  for (const dir of ["node_modules", "services/server/node_modules"]) await symlink(join(root, dir), join(baseline, dir));
  const old = await import(pathToFileURL(join(baseline, "services/server/src/features/next/timers/store.ts")));
  const services = { before: old.cancelRevokedGrantTimers, after: cancelRevokedGrantTimers };
  const queries = {};
  for (const [arm, run] of Object.entries(services)) {
    await run({ async query(sql, args) { queries[arm] = [sql, args]; return { rows: [] }; } });
  }

  await admin.query(`CREATE SCHEMA "${schema}"`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  db = await createDatabase(url.href);
  const [owner, app, collection, connector] = Array.from({ length: 4 }, () => randomUUID());
  await db.query("INSERT INTO users(id,email,name) VALUES($1,'bench@example.test','Bench')", [owner]);
  await db.query("INSERT INTO connectors(id,user_id,name,token_hash) VALUES($1,$2,'Bench','bench')", [connector, owner]);
  await db.query(`INSERT INTO collections(id,user_id,connector_id,local_id,display_name,spec_version,enabled)
    VALUES($1,$2,$3,$1,'Bench','0.3.0',true)`, [collection, owner, connector]);
  await db.query(`INSERT INTO applications(id,canonical_identity,name,homepage,redirect_uris)
    VALUES($1,'bench','Bench','https://app.test','[]')`, [app]);
  await db.query(`INSERT INTO grants(id,user_id,application_id,collection_id,operations,application_origin,
      application_authorization,application_installation_id,revoked_at)
    SELECT md5(i::text)::uuid,$1,$2,$3,'["list_timers"]','https://app.test','{"binding":{"protocol_version":4}}',
      md5(i::text)::uuid,CASE WHEN i<=2 THEN now() END FROM generate_series(1,102) i`, [owner, app, collection]);
  const targets = (await db.query("SELECT id AS grant_id FROM grants WHERE revoked_at IS NOT NULL ORDER BY id")).rows;
  await db.query(`INSERT INTO next_timers(grant_id,namespace,timer_id,criterion_id,fire_at,status)
    SELECT id,'reminders','target','reminder','2030-01-01','cancelled' FROM grants WHERE revoked_at IS NOT NULL`);
  console.log(JSON.stringify({ base, postgres: (await db.query("SHOW server_version")).rows[0].server_version }));
  const pairs = 128;
  let previous = 0;
  for (const timers of [1000, 10000, 25000]) {
    await db.query(`INSERT INTO next_timers(grant_id,namespace,timer_id,criterion_id,fire_at)
      SELECT md5((3+i%100)::text)::uuid,'reminders',i::text,'reminder','2030-01-01'
      FROM generate_series($1::int,$2::int) i`, [previous + 1, timers]);
    previous = timers;
    for (const table of ["grants", "next_background_grants", "next_timers"]) await db.query("VACUUM (ANALYZE) " + table);
    for (const busy of [false, true]) {
      const reset = () => db.query(`UPDATE next_timers SET status='scheduled' WHERE grant_id = ANY($1::uuid[])`,
        [targets.map(row => row.grant_id)]);
      if (busy) await reset();
      const expected = busy ? targets : [];
      for (const query of Object.values(queries)) assert.equal(JSON.stringify((await db.query(...query)).rows), JSON.stringify(expected));
      const sql = await samplePairs(pairs, async (arm, pair) => {
        const [statement, args] = queries[arm];
        const result = await db.query("EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) " + statement, args);
        const [plan] = result.rows[0]["QUERY PLAN"];
        if (pair === 0 && process.env.BENCH_EXPLAIN === "1") console.log(JSON.stringify({ timers, busy, arm, plan }));
        return { ms: plan["Execution Time"], hits: plan.Plan["Shared Hit Blocks"], reads: plan.Plan["Shared Read Blocks"] };
      });
      const service = await samplePairs(pairs, async arm => {
        if (busy) await reset();
        const start = performance.now();
        const count = await services[arm](db);
        const ms = performance.now() - start;
        assert.equal(count, expected.length);
        return { ms };
      });
      assert.deepEqual((await db.query("SELECT status, count(*)::int AS n FROM next_timers GROUP BY status ORDER BY status")).rows,
        [{ status: "cancelled", n: 2 }, { status: "scheduled", n: timers }]);
      for (const arm of ["before", "after"]) {
        const stats = (runs, key) => [0.5, 0.95].map(p => percentile(runs[arm], key, p));
        console.log(JSON.stringify({ timers, busy, arm, pairs, sqlMs: stats(sql, "ms"), hits: stats(sql, "hits"),
          reads: stats(sql, "reads"), serviceMs: stats(service, "ms") }));
      }
    }
  }
} finally {
  await db?.end();
  try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
  finally { await admin.end(); await rm(baseline, { recursive: true, force: true }); }
}
