// Run with tsx against an approved disposable loopback test database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { createDatabase } from "../src/db.ts";

const source = readFileSync(new URL("../src/features/auth/external-auth.ts", import.meta.url), "utf8");
const [, cleanup] = source.match(/"(DELETE FROM sessions WHERE expires_at <= now\(\))"/);
const index = "sessions_expiry_idx";
const url = new URL(process.env.MDBASE_CONNECT_TEST_DATABASE_URL);
assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && /test/i.test(url.pathname));
assert.equal(process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL, "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS");
const schema = "bench_sessions_" + randomUUID().replaceAll("-", "");
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
let db, client;
try {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  db = await createDatabase(url.href);
  client = await db.connect();
  const owner = randomUUID();
  await client.query("INSERT INTO users(id,email,name) VALUES($1,'owner@example.test','Owner')", [owner]);
  await client.query(`INSERT INTO sessions(id,user_id,token_hash,expires_at)
    SELECT gen_random_uuid(), $1, 'live', now() + interval '1 day'`, [owner]);
  const insertExpired = `INSERT INTO sessions(id,user_id,token_hash,expires_at)
    VALUES(gen_random_uuid(),$1,'expired',now()-interval '1 day'),(gen_random_uuid(),$1,'boundary',now())`;
  for (const unrelated of [0, 25000]) {
    if (unrelated) await client.query(`INSERT INTO sessions(id,user_id,token_hash,expires_at)
      SELECT gen_random_uuid(), $1, i::text, now() + (1 + i % 30) * interval '1 day'
      FROM generate_series(1,$2::int) i`, [owner, unrelated]);
    await client.query("ANALYZE sessions");
    for (const expired of [0, 2]) {
      const samples = { before: [], after: [] };
      for (let pair = 0; pair < 34; pair++) {
        for (const arm of pair % 2 ? ["after", "before"] : ["before", "after"]) {
          await client.query("BEGIN");
          try {
            if (arm === "before") await client.query("DROP INDEX " + index);
            if (expired) await client.query(insertExpired, [owner]);
            const result = await client.query("EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) " + cleanup);
            const [{ Plan: plan, "Execution Time": ms }] = result.rows[0]["QUERY PLAN"];
            const [scan] = plan.Plans;
            assert.equal(scan["Actual Rows"], expired);
            const remaining = await client.query("SELECT count(*)::int AS n FROM sessions WHERE token_hash IN ('expired','boundary')");
            assert.equal(remaining.rows[0].n, 0);
            if (unrelated && arm === "after") assert.equal(scan["Index Name"], index);
            if (pair >= 3) samples[arm].push({ ms, scan: scan["Node Type"],
              blocks: scan["Shared Hit Blocks"] + scan["Shared Read Blocks"] });
          } finally {
            await client.query("ROLLBACK");
          }
        }
      }
      for (const [arm, runs] of Object.entries(samples)) {
        const percentile = (key, p) => runs.map(r => r[key]).sort((a, b) => a - b)[Math.ceil(runs.length * p) - 1];
        console.log(JSON.stringify({ unrelated, expired, arm, samples: runs.length, medianMs: percentile("ms", .5),
          p95Ms: percentile("ms", .95), medianScanBlocks: percentile("blocks", .5), scan: runs[0].scan }));
      }
    }
  }
} finally {
  client?.release();
  await db?.end();
  await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await admin.end();
}
