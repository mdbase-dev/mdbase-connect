// Node 24, with @mdbase-dev/connect-protocol built and the local PostgreSQL test
// URL and approval set. Run: pnpm --filter @mdbase/connect-server exec tsx scripts/bench-pending-authorizations.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { createDatabase } from "../src/db.ts";

const index = "authorization_requests_pending_user_expiry_idx";
function routeQuery(file) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const query = [...source.matchAll(/`(SELECT[^`]+)`/g)]
    .map(([, sql]) => sql).find(sql => sql.includes("FROM authorization_requests ar"));
  assert.ok(query, file);
  return query;
}
const routes = {
  portal: routeQuery("../src/features/account/me-routes.ts"),
  connector: routeQuery("../src/features/connectors/control-routes.ts")
};
const url = new URL(process.env.MDBASE_CONNECT_TEST_DATABASE_URL);
assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && /test/i.test(url.pathname));
assert.equal(process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL, "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS");
const schema = "bench_pending_" + randomUUID().replaceAll("-", "");
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
let db, client;
try {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  db = await createDatabase(url.href);
  client = await db.connect();
  const owner = randomUUID(), app = randomUUID(), connector = randomUUID();
  const first = randomUUID(), second = randomUUID();
  await client.query("INSERT INTO users(id,email,name) VALUES($1,'owner@example.test','Owner')", [owner]);
  await client.query(`INSERT INTO applications(id,canonical_identity,family_identity,name,homepage,redirect_uris)
    VALUES($1,$1::uuid::text,'bundle:test.reader','Reader','https://reader.example','[]')`, [app]);
  await client.query(`INSERT INTO connectors(id,user_id,name,token_hash) VALUES($1,$2,'Computer',$1::uuid::text)`, [connector, owner]);
  const binding = { binding: { protocol_version: "5" } };
  await client.query(`INSERT INTO authorization_requests(id,user_id,application_id,requested_operations,
      application_authorization,application_installation_id,expires_at,completed_at,denied_at)
    VALUES ($1,$3,$4,'[]',$5,gen_random_uuid(),now()+interval '1 hour',NULL,NULL),
           ($2,$3,$4,'[]',$5,gen_random_uuid(),now()+interval '2 hours',NULL,NULL),
           (gen_random_uuid(),$3,$4,'[]',$5,gen_random_uuid(),now()-interval '1 hour',NULL,NULL),
           (gen_random_uuid(),$3,$4,'[]',$5,gen_random_uuid(),now()+interval '1 hour',now(),NULL),
           (gen_random_uuid(),$3,$4,'[]',$5,gen_random_uuid(),now()+interval '1 hour',NULL,now())`,
    [first, second, owner, app, binding]);
  const version = (await client.query("SHOW server_version")).rows[0].server_version;
  const nodes = node => [node, ...(node.Plans ?? []).flatMap(nodes)];
  const explain = "EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ";
  for (const unrelated of [0, 25000]) {
    if (unrelated) {
      await client.query(`INSERT INTO users(id,email,name)
        SELECT md5(i::text)::uuid, i || '@example.test', 'Other' FROM generate_series(1,1000) i`);
      await client.query(`INSERT INTO authorization_requests(id,user_id,application_id,requested_operations,
          application_authorization,application_installation_id,expires_at,completed_at,denied_at)
        SELECT gen_random_uuid(),md5((1+i%1000)::text)::uuid,$1,'[]',$2,gen_random_uuid(),
          CASE WHEN i % 4 = 0 THEN now()+interval '1 hour' ELSE now()-interval '1 day' END,
          CASE WHEN i % 4 = 1 THEN now()-interval '2 days' END,
          CASE WHEN i % 4 = 2 THEN now()-interval '2 days' END
        FROM generate_series(1,$3::int) i`, [app, binding, unrelated]);
    }
    await client.query("ANALYZE authorization_requests");
    for (const [route, query] of Object.entries(routes)) {
      const args = route === "portal" ? [owner] : [owner, connector];
      const expected = (await client.query(query, args)).rows;
      assert.deepEqual(expected.map(r => r.id), [first, second]);
      const samples = { before: [], after: [] };
      for (let pair = 0; pair < 34; pair++) {
        for (const arm of pair % 2 ? ["after", "before"] : ["before", "after"]) {
          await client.query("BEGIN");
          try {
            if (arm === "before") await client.query("DROP INDEX " + index);
            const result = await client.query(explain + query, args);
            const [{ Plan: plan, "Execution Time": ms }] = result.rows[0]["QUERY PLAN"];
            const scan = nodes(plan).find(n => n["Relation Name"] === "authorization_requests");
            const scanName = nodes(scan).find(n => n["Index Name"])?.["Index Name"] ?? scan["Node Type"];
            if (pair >= 3) samples[arm].push({ ms, scanName,
              blocks: scan["Shared Hit Blocks"] + scan["Shared Read Blocks"] });
            assert.deepEqual((await client.query(query, args)).rows, expected);
          } finally {
            await client.query("ROLLBACK");
          }
        }
      }
      for (const [arm, runs] of Object.entries(samples)) {
        const percentile = (key, p) => runs.map(r => r[key]).sort((a, b) => a - b)[Math.ceil(runs.length * p) - 1];
        const scans = [...new Set(runs.map(r => r.scanName))];
        if (unrelated) assert.deepEqual(scans, [arm === "after" ? index : "Seq Scan"]);
        console.log(JSON.stringify({ version, unrelated, route, arm, samples: runs.length,
          medianMs: percentile("ms", .5), p95Ms: percentile("ms", .95), medianRequestBlocks: percentile("blocks", .5), scans }));
      }
    }
  }
} finally {
  client?.release();
  await db?.end();
  await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await admin.end();
}
