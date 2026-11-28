// Node 24, after building @mdbase-dev/connect-protocol. Set the same local test
// database URL and approval as the server PostgreSQL suites, then run:
// pnpm --filter @mdbase/connect-server exec tsx scripts/bench-account-computers.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createDatabase } from "../src/db.ts";
import { listAccountComputers } from "../src/features/account/computers.ts";

const url = new URL(process.env.MDBASE_CONNECT_TEST_DATABASE_URL);
assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && /test/i.test(url.pathname));
assert.equal(process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL, "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS");
const schema = "bench_computers_" + randomUUID().replaceAll("-", "");
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
await admin.query(`CREATE SCHEMA "${schema}"`);
url.searchParams.set("options", `-csearch_path=${schema}`);
let db, client;
try {
  db = await createDatabase(url.href);
  client = await db.connect();
  const owner = randomUUID();
  await client.query("INSERT INTO users(id, email, name) VALUES ($1,'owner@example.test','Owner')", [owner]);
  await client.query(`INSERT INTO connectors(id,user_id,name,token_hash,created_at,revoked_at)
    SELECT gen_random_uuid(),$1,'computer-' || i,gen_random_uuid()::text,
      now() - i * interval '1 day', CASE WHEN i = 3 THEN now() END FROM generate_series(1,3) i`, [owner]);
  const app = randomUUID();
  await client.query(`INSERT INTO applications(id,canonical_identity,family_identity,name,homepage,redirect_uris)
    VALUES($1,$1::uuid::text,'bundle:test.reader','Reader','https://reader.example','[]')`, [app]);
  for (const appId of [app, "unregistered"]) {
    const connector = randomUUID(), device = randomUUID(), key = Buffer.alloc(32);
    await client.query(`INSERT INTO connectors(id,user_id,name,token_hash,created_at)
      VALUES ($1,$2,$3,$1::uuid::text,now())`, [connector, owner, appId]);
    await client.query(`INSERT INTO next_devices(id,connector_id,user_id,kind,sign_pk,kem_pk,noise_pk)
      VALUES ($1,$2,$3,'app-runtime',$4,$4,$4)`, [device, connector, owner, key]);
    await client.query(`INSERT INTO installation_device_credentials(pairing_id,connector_id,device_id,installation_id,
      app_id,app_origin,kind,sign_pk,kem_pk,noise_pk,token_hash)
      VALUES(gen_random_uuid(),$1,$2,gen_random_uuid(),$3,'https://reader.example','app-runtime',$4,$4,$4,$1::uuid::text)`,
      [connector, device, appId, key]);
  }
  for (const unrelated of [0, 25000]) {
    if (unrelated) {
      await client.query(`INSERT INTO users(id,email,name)
        SELECT md5(i::text)::uuid,i || '@example.test','Other' FROM generate_series(1,1000) i`);
      await client.query(`INSERT INTO connectors(id,user_id,name,token_hash)
        SELECT gen_random_uuid(),md5((1+i%1000)::text)::uuid,'Other',gen_random_uuid()::text
        FROM generate_series(1,$1::int) i`, [unrelated]);
    }
    for (const table of ["connectors", "installation_device_credentials", "applications"]) await client.query("ANALYZE " + table);
    const expected = await listAccountComputers(client, owner);
    assert.deepEqual(expected.map(row => row.name), ["computer-2", "computer-1", "unregistered"]);
    const samples = { before: [], after: [] };
    for (let pair = 0; pair < 34; pair++) {
      for (const arm of pair % 2 ? ["after", "before"] : ["before", "after"]) {
        await client.query("BEGIN");
        try {
          if (arm === "before") await client.query("DROP INDEX connectors_active_user_created_idx");
          const rows = await listAccountComputers({ async query(sql, args) {
            const result = await client.query("EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) " + sql, args);
            const [{ Plan: plan, "Execution Time": ms }] = result.rows[0]["QUERY PLAN"];
            const nodes = node => [node, ...(node.Plans ?? []).flatMap(nodes)];
            const scan = nodes(plan).find(n => n["Relation Name"] === "connectors");
            if (pair >= 3) samples[arm].push({ ms, blocks: plan["Shared Hit Blocks"] + plan["Shared Read Blocks"],
              scan: nodes(scan).find(n => n["Index Name"])?.["Index Name"] ?? scan["Node Type"] });
            return client.query(sql, args);
          } }, owner);
          assert.deepEqual(rows, expected);
        } finally {
          await client.query("ROLLBACK");
        }
      }
    }
    for (const [arm, runs] of Object.entries(samples)) {
      const percentile = (key, p) => runs.map(r => r[key]).sort((a,b) => a-b)[Math.ceil(runs.length * p) - 1];
      console.log({ unrelated, arm, runs: runs.length, medianMs: percentile("ms", .5), p95Ms: percentile("ms", .95),
        medianBlocks: percentile("blocks", .5), scans: [...new Set(runs.map(r => r.scan))] });
    }
    if (unrelated) assert(samples.after.every(r => r.scan === "connectors_active_user_created_idx"));
  }
} finally {
  client?.release();
  await db?.end();
  await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  await admin.end();
}
