// Run with tsx against a disposable loopback PostgreSQL test database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createDatabase } from "../src/db.ts";
import { nativeCollectionMembers } from "../src/features/next/people.ts";

const url = new URL(process.env.MDBASE_CONNECT_TEST_DATABASE_URL);
assert(["postgres:", "postgresql:"].includes(url.protocol));
assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && /test/i.test(url.pathname));
assert.equal(process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL, "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS");

const base = process.argv[2] ?? "2c75a9c810c73cee4c79967ec6a8b92b31cdee4a";
const source = execFileSync("git", ["show", `${base}:services/server/src/features/next/people.ts`], { encoding: "utf8" });
const before = source.match(/`(SELECT u\.id,u\.public_subject,u\.name,m\.role FROM users u[\s\S]*?)`, \[collection\]/)?.[1];
assert(before?.includes("JOIN LATERAL"), "Expected the baseline per-user query");

const schema = "bench_native_people_" + randomUUID().replaceAll("-", "");
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
let db, connection;
try {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  console.log(JSON.stringify({ base, postgres: (await admin.query("SHOW server_version")).rows[0].server_version }));
  url.searchParams.set("options", `-csearch_path=${schema}`);
  db = await createDatabase(url.href);
  connection = await db.connect();
  const collection = randomUUID();

  // Capture the statement from the actual application entry point.
  const production = [];
  await nativeCollectionMembers({
    async query(sql, params) {
      assert.deepEqual(params, [collection]);
      production.push(sql);
      return { rows: [] };
    }
  }, collection, "https://bench.invalid");
  assert.equal(production.length, 1);
  const probes = { before, after: production[0] };

  for (const [users, history] of [[8, 8], [32, 25_000], [25_000, 8]]) {
    await connection.query("TRUNCATE users CASCADE");
    await connection.query(`INSERT INTO users (id,email,name)
      SELECT md5('account-' || i)::uuid, i || '@bench.invalid', 'Account ' || i
      FROM generate_series(1,$1::int) i`, [users]);
    await connection.query(`INSERT INTO next_collections (collection_id,owner_user_id,runtime,sync,root_key_id)
      VALUES ($1,md5('account-1')::uuid,'next','private','\\x00')`, [collection]);
    // Most history is unrelated to membership. Repeat some assignments across
    // batches and finish with a removal.
    await connection.query(`WITH batches AS (
      INSERT INTO next_policy_batches (collection_id,seq,prev,item,issued_at,state)
      SELECT $1,i,'\\x00','\\x00',i,'appended' FROM generate_series(1,$2::int) i
      RETURNING id,seq
    ) INSERT INTO next_policy_outbox (collection_id,batch_id,ops)
      SELECT $1,id,jsonb_build_object('version',1,'ops',jsonb_build_array(
        CASE WHEN seq IN (3,$2) THEN jsonb_build_object('op','member-remove','account',md5('account-3')::uuid)
             WHEN seq IN (1,2,4,5) OR seq % 23 = 0 THEN jsonb_build_object('op','member-set',
               'account',md5('account-' || (1 + (seq-1) % 3))::uuid,
               'role',CASE WHEN (seq-1)%3=0 THEN 'owner' WHEN (seq-1)%3=1 THEN 'viewer' ELSE 'editor' END)
             ELSE jsonb_build_object('op','device-enrol','account',md5('account-' || (1 + (seq-1)%3))::uuid,
               'device',md5('device-' || seq)::uuid) END))
      FROM batches ORDER BY seq`, [collection, history]);
    for (const table of ["users", "next_policy_batches", "next_policy_outbox"]) {
      await connection.query(`ANALYZE ${table}`);
    }

    const expected = (await connection.query(before, [collection])).rows;
    const actual = await nativeCollectionMembers(connection, collection, "https://bench.invalid");
    assert.equal(expected.length, 2);
    assert.deepEqual(actual.members, expected.map(row => ({
      account_id: row.id, issuer: "https://bench.invalid", subject: row.public_subject, name: row.name, role: row.role
    })));

    const samples = { before: [], after: [] };
    for (let pair = 0; pair < 36; pair++) {
      for (const arm of pair % 2 ? ["after", "before"] : ["before", "after"]) {
        const result = await connection.query(`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${probes[arm]}`, [collection]);
        const [{ Plan: plan, "Execution Time": ms }] = result.rows[0]["QUERY PLAN"];
        assert.equal(plan["Actual Rows"], expected.length);
        if (pair >= 5) samples[arm].push({ ms, blocks: plan["Shared Hit Blocks"] + plan["Shared Read Blocks"] });
      }
    }
    for (const [arm, runs] of Object.entries(samples)) {
      const percentile = (key, p) => runs.map(row => row[key]).sort((a, b) => a - b)[Math.ceil(runs.length * p) - 1];
      console.log(JSON.stringify({ users, history, arm, pairs: runs.length, statements: 1,
        medianMs: percentile("ms", .5), p95Ms: percentile("ms", .95),
        medianBlocks: percentile("blocks", .5), p95Blocks: percentile("blocks", .95) }));
    }
  }
} finally {
  connection?.release();
  await db?.end();
  try { await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
  finally { await admin.end(); }
}
