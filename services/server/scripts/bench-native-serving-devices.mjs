// Run with tsx against a disposable loopback PostgreSQL test database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import pg from "pg";
import { createDatabase } from "../src/db.ts";
import { DEVICE_REVOCATIONS, exactEnrolment } from "../src/features/next/bootstrap-common.ts";
import { localGrantFixture } from "../src/features/next/next-fixtures.test-helper.ts";
import { registerNextRouteRoutes } from "../src/features/next/route-routes.ts";
import { tokenHash } from "../src/security.ts";

const url = new URL(process.env.MDBASE_CONNECT_TEST_DATABASE_URL);
assert(["postgres:", "postgresql:"].includes(url.protocol));
assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && /test/i.test(url.pathname));
assert.equal(process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL, "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS");

const base = process.argv[2] ?? "ffae4d1fd4e831a6f62b145bde8321ee82aee1a5";
const source = execFileSync("git", ["show", `${base}:services/server/src/features/next/native-grant-target.ts`], { encoding: "utf8" });
const before = source.match(/`(WITH devices AS[\s\S]*?)`,\s*\[ids, account, only/)?.[1]
  .replace("${DEVICE_REVOCATIONS}", DEVICE_REVOCATIONS);
assert(before?.includes("first_enrolment"), "Expected the baseline serving-device query");

const schema = "bench_native_serving_devices_" + randomUUID().replaceAll("-", "");
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
let db, connection;
const app = Fastify();
try {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  console.log(JSON.stringify({ base, postgres: (await admin.query("SHOW server_version")).rows[0].server_version }));
  url.searchParams.set("options", `-csearch_path=${schema}`);
  db = await createDatabase(url.href);
  connection = await db.connect();

  const collection = await localGrantFixture(connection);
  await connection.query(`INSERT INTO next_collections(collection_id, owner_user_id, runtime, sync, root_key_id)
    VALUES($1,$1,'next','private',$2)`, [collection, Buffer.alloc(16)]);
  await connection.query(`UPDATE grants SET activated_at = now(), collection_id = NULL,
    next_collection_id = $1, next_collection_sync = 'private' WHERE id = $1`, [collection]);
  await connection.query("INSERT INTO next_grant_client_keys(grant_id, client_pk) VALUES($1,$2)", [collection, Buffer.alloc(32)]);
  await connection.query("INSERT INTO next_grant_bindings(grant_id,collection_id,log_grant_id,terms_digest) VALUES($1,$1,$1,$2)", [collection, Buffer.alloc(32)]);
  const token = "at_" + randomUUID();
  await connection.query("INSERT INTO access_tokens(id,token_hash,grant_id,expires_at) VALUES($1,$2,$3,now() + interval '1 hour')", [randomUUID(), tokenHash(token), collection]);

  const keys = { kind: "desktop", sign_pk: Buffer.alloc(32, 1), kem_pk: Buffer.alloc(32, 2), noise_pk: Buffer.alloc(32, 3) };
  const deviceIds = Array.from({ length: 3 }, () => randomUUID());
  for (const device of deviceIds) {
    await connection.query("INSERT INTO connectors(id,user_id,name,token_hash) VALUES($1,$2,'Bench device',$1::uuid::text)", [device, collection]);
    await connection.query(`INSERT INTO next_devices(id,connector_id,user_id,kind,sign_pk,kem_pk,noise_pk)
      VALUES($1,$1,$2,$3,$4,$5,$6)`, [device, collection, keys.kind, keys.sign_pk, keys.kem_pk, keys.noise_pk]);
  }
  const firstOps = [
    { op: "member-set", account: collection, role: "owner" },
    ...deviceIds.flatMap(device => JSON.parse(exactEnrolment(device, collection, keys))),
  ];

  let arm = "after", statement, statements = 0;
  registerNextRouteRoutes(app, {
    db: { query(sql, params) {
      statements++;
      if (!sql.startsWith("WITH devices AS")) return connection.query(sql, params);
      statement = { sql, params };
      return connection.query(arm === "before" ? before : sql, params);
    } },
    publicUrl: "https://bench.invalid",
    broker: { request: async () => ({ version: 1, ok: true, value: true }) },
  });
  const route = () => app.inject({ method: "GET", url: `/v1/next/collections/${collection}/route`, headers: { authorization: `Bearer ${token}` } });

  for (const history of [8, 1_000, 10_000, 25_000]) {
    await connection.query("TRUNCATE next_policy_outbox, next_policy_batches CASCADE");
    await connection.query(`WITH batches AS (
      INSERT INTO next_policy_batches (collection_id,seq,prev,item,issued_at,state)
      SELECT $1,i,'\\x00','\\x00',i,'appended' FROM generate_series(1,$2::int) i RETURNING id,seq
    ) INSERT INTO next_policy_outbox (collection_id,batch_id,ops)
      SELECT $1,id,jsonb_build_object('version',1,'ops',
        CASE WHEN seq = 1 THEN $3::jsonb
             WHEN seq = $2 THEN jsonb_build_array(jsonb_build_object('op','device-revoke','device',$4::text))
             WHEN seq % 67 = 0 THEN jsonb_build_array(jsonb_build_object('op','member-remove','account',md5('historical-' || seq)::uuid))
             WHEN seq % 3 <> 0 THEN jsonb_build_array(jsonb_build_object('op','grant','grant',md5('grant-' || seq)::uuid,
               'installation','bench-installation','appId','bench-app','account',$1::uuid,
               'capabilities',jsonb_build_array('read'),'clientPublicKey',jsonb_build_object('$hex',repeat('01',32))))
             ELSE jsonb_build_array(jsonb_build_object('op','device-enrol','device',md5('other-' || seq)::uuid,
               'account',md5('historical-' || seq)::uuid,'kind','desktop',
               'signPublicKey',jsonb_build_object('$hex',repeat('01',32)),
               'kemPublicKey',jsonb_build_object('$hex',repeat('02',32)),
               'noisePublicKey',jsonb_build_object('$hex',repeat('03',32)))) END)
      FROM batches ORDER BY seq`, [collection, history, JSON.stringify(firstOps), deviceIds[2]]);
    for (const table of ["next_devices", "next_policy_batches", "next_policy_outbox"]) {
      await connection.query(`VACUUM (ANALYZE) ${table}`);
    }

    arm = "after";
    const initial = await route();
    assert.equal(initial.statusCode, 200, initial.body);
    assert.deepEqual(initial.json().targets.map(target => target.device), deviceIds.slice(0, 2).sort());
    assert(statement, "Route did not reach device discovery");
    const probes = { before, after: statement.sql };
    const { params } = statement;
    const expected = (await connection.query(before, params)).rows;
    assert.deepEqual((await connection.query(probes.after, params)).rows, expected);

    const measured = history === 8 ? 256 : 32;
    const sql = await samplePairs(measured, async (variant, pair) => {
      const result = await connection.query(`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${probes[variant]}`, params);
      const [{ Plan: plan, "Execution Time": ms, "Planning Time": planningMs }] = result.rows[0]["QUERY PLAN"];
      assert.equal(plan["Actual Rows"], expected.length);
      if (process.env.BENCH_EXPLAIN === "1" && pair === 0) console.log(JSON.stringify({ history, variant, plan }));
      return { ms, planningMs, blocks: plan["Shared Hit Blocks"] + plan["Shared Read Blocks"] };
    });
    // Run the independent HTTP samples without a preceding EXPLAIN of either arm.
    const http = await samplePairs(measured, async (variant) => {
      arm = variant;
      statements = 0;
      const started = performance.now();
      const response = await route();
      const ms = performance.now() - started;
      assert.equal(response.statusCode, initial.statusCode);
      assert.equal(response.body, initial.body);
      return { ms, statements };
    });
    for (const variant of ["before", "after"]) {
      const routeStatements = http[variant][0].statements;
      assert(http[variant].every(row => row.statements === routeStatements));
      console.log(JSON.stringify({ history, variant, pairs: measured, discoveryStatements: 1, routeStatements,
        sqlMedianMs: percentile(sql[variant], "ms", .5), sqlP95Ms: percentile(sql[variant], "ms", .95),
        planningMedianMs: percentile(sql[variant], "planningMs", .5),
        routeMedianMs: percentile(http[variant], "ms", .5), routeP95Ms: percentile(http[variant], "ms", .95),
        medianBlocks: percentile(sql[variant], "blocks", .5), p95Blocks: percentile(sql[variant], "blocks", .95) }));
    }
  }
} finally {
  await app.close();
  connection?.release();
  await db?.end();
  try { await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
  finally { await admin.end(); }
}

async function samplePairs(measured, run) {
  const samples = { before: [], after: [] };
  for (let pair = -6; pair < measured; pair++) {
    for (const variant of pair % 2 ? ["after", "before"] : ["before", "after"]) {
      const result = await run(variant, pair);
      if (pair >= 0) samples[variant].push(result);
    }
  }
  return samples;
}

function percentile(runs, key, fraction) {
  const sorted = runs.map(row => row[key]).sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}
