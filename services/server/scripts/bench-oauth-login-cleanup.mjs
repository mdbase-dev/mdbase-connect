// Run with tsx against an approved disposable loopback test database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { createDatabase } from "../src/db.ts";

const source = readFileSync(new URL("../src/features/auth/external-routes.ts", import.meta.url), "utf8");
const [, cleanup] = source.match(/"(DELETE FROM oauth_login_states WHERE expires_at <= now\(\) OR consumed_at IS NOT NULL)"/);

const url = new URL(process.env.MDBASE_CONNECT_TEST_DATABASE_URL);
assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && /test/i.test(url.pathname));
assert.equal(process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL, "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS");
const schema = "bench_oauth_" + randomUUID().replaceAll("-", "");
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
let db, client;
try {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  db = await createDatabase(url.href);
  client = await db.connect();
  const seed = `INSERT INTO oauth_login_states
    (id,provider,state_hash,return_to,code_verifier,expires_at,consumed_at)
    SELECT gen_random_uuid(),'example',i::text,'/','verifier',now()+interval '1 day',NULL
    FROM generate_series(1,$1::int) i`;
  for (const live of [1, 25000]) {
    await client.query("TRUNCATE oauth_login_states");
    await client.query(seed, [live]);
    await client.query("ANALYZE oauth_login_states");
    for (const eligible of [0, 2]) {
      const samples = { before: [], after: [] };
      for (let pair = 0; pair < 34; pair++) {
        for (const arm of pair % 2 ? ["after", "before"] : ["before", "after"]) {
          await client.query("BEGIN");
          try {
            if (arm === "before") await client.query("DROP INDEX oauth_login_states_expiry_idx, oauth_login_states_consumed_idx");
            if (eligible) await client.query(`INSERT INTO oauth_login_states
              (id,provider,state_hash,return_to,code_verifier,expires_at,consumed_at) VALUES
              (gen_random_uuid(),'example','expired','/','v',now(),NULL),
              (gen_random_uuid(),'example','used','/','v',now()+interval '1 day',now())`);
            const result = await client.query("EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) " + cleanup);
            const [{ Plan: plan, "Execution Time": ms }] = result.rows[0]["QUERY PLAN"];
            const [scan] = plan.Plans;
            assert.equal(scan["Actual Rows"], eligible);
            if (pair >= 3) samples[arm].push({ ms, scan: scan["Node Type"],
              blocks: plan["Shared Hit Blocks"] + plan["Shared Read Blocks"] });
          } finally {
            await client.query("ROLLBACK");
          }
        }
      }
      for (const [arm, runs] of Object.entries(samples)) {
        const percentile = (key, p) => runs.map(r => r[key]).sort((a, b) => a - b)[Math.ceil(runs.length * p) - 1];
        console.log(JSON.stringify({ live, eligible, arm, statements: 1, samples: runs.length, medianMs: percentile("ms", .5),
          p95Ms: percentile("ms", .95), medianBlocks: percentile("blocks", .5), p95Blocks: percentile("blocks", .95), scan: runs[0].scan }));
      }
    }
  }
} finally {
  client?.release();
  await db?.end();
  await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await admin.end();
}
