// Run with tsx against a disposable loopback PostgreSQL test database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { createDatabase } from "../src/db.ts";
import { ENROLMENT, enrolmentKey, latestMembership, membershipFilters } from "../src/features/next/bootstrap-common.ts";

const url = new URL(process.env.MDBASE_CONNECT_TEST_DATABASE_URL);
assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && /test/i.test(url.pathname));
assert.equal(process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL, "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS");
const index = "next_policy_outbox_ops_lookup_idx";
const schema = "bench_policy_ops_" + randomUUID().replaceAll("-", "");
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
let db, connection;
try {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  db = await createDatabase(url.href);
  connection = await db.connect();
  const account = randomUUID(), collection = randomUUID(), missing = randomUUID();
  await connection.query("INSERT INTO users (id, email, name) VALUES ($1, 'bench@example.invalid', 'Bench')", [account]);
  await connection.query(`INSERT INTO next_collections (collection_id, owner_user_id, runtime, sync, root_key_id)
    VALUES ($1, $2, 'next', 'private', '\\x00')`, [collection, account]);
  const fixture = (ops) => JSON.stringify({ version: 1, ops });
  const enrol = { op: "device-enrol", device: account, account };
  const member = { op: "member-set", account, role: "owner" };
  const write = "INSERT INTO next_policy_outbox (collection_id, ops, batch_id) VALUES ($1, $2, $3)";
  const membership = latestMembership("$1", "$2", "$3", "$4");
  for (const n of [8, 25000]) {
    await connection.query("TRUNCATE next_policy_batches, next_policy_outbox CASCADE");
    // Build after fixture loading so both arms start warm and the GIN pending
    // list does not reflect one artificial bulk transaction.
    await connection.query(`DROP INDEX ${index}`);
    await connection.query(`WITH batches AS (
      INSERT INTO next_policy_batches (collection_id, seq, prev, item, issued_at, state)
      SELECT $1, i, '\\x00', '\\x00', i, 'appended' FROM generate_series(1, $2::int) i
      RETURNING id, seq
    ) INSERT INTO next_policy_outbox (collection_id, ops, batch_id)
      SELECT $1, CASE WHEN seq = $2 THEN $3::jsonb ELSE jsonb_build_object('version', 1, 'ops', jsonb_build_array(
        jsonb_build_object('op', 'member-set', 'account', md5('account-' || seq)::uuid, 'role', 'reader'),
        jsonb_build_object('op', 'device-enrol', 'device', md5('device-' || seq)::uuid))) END, id
      FROM batches ORDER BY seq`, [collection, n, fixture([enrol, member])]);
    await connection.query(readFileSync(new URL("../migrations/0117_policy_outbox_ops_lookup.sql", import.meta.url), "utf8"));
    await connection.query("ANALYZE next_policy_outbox");
    await connection.query("ANALYZE next_policy_batches");
    const { bytes } = (await connection.query("SELECT pg_relation_size($1::regclass)::int AS bytes", [index])).rows[0];
    console.log(JSON.stringify({ n, indexBytes: bytes }));
    const probes = [
      ["membership hit", membership, [collection, ...membershipFilters(account), account], [{ op: "member-set", role: "owner" }]],
      ["membership miss", membership, [collection, ...membershipFilters(missing), missing], []],
      ["enrolment hit", ENROLMENT, [collection, enrolmentKey(account)], [{ seq: String(n) }]],
      ["enrolment miss", ENROLMENT, [collection, enrolmentKey(missing)], []],
      ["append", write, [collection, fixture([enrol, member]), null], null],
    ];
    for (const [probe, sql, params, expected] of probes) {
      const samples = { before: [], after: [] };
      for (let pair = 0; pair < 34; pair++) {
        for (const arm of pair % 2 ? ["after", "before"] : ["before", "after"]) {
          await connection.query("BEGIN");
          try {
            if (arm === "before") await connection.query(`DROP INDEX ${index}`);
            if (expected && pair === 0) {
              const result = await connection.query(sql, params);
              const rows = probe.startsWith("enrolment") ? result.rows.map(({ seq }) => ({ seq })) : result.rows;
              assert.deepEqual(rows, expected);
            }
            const explained = await connection.query(`EXPLAIN (ANALYZE, BUFFERS, WAL, TIMING OFF, FORMAT JSON) ${sql}`, params);
            const [{ Plan: plan, "Execution Time": ms }] = explained.rows[0]["QUERY PLAN"];
            if (expected) assert.equal(plan["Actual Rows"], expected.length);
            const blocks = plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
            const walBytes = plan["WAL Bytes"];
            const scans = (node) => [node["Index Name"] ?? node["Node Type"], ...(node.Plans ?? []).flatMap(scans)];
            if (pair >= 3) samples[arm].push({ ms, blocks, walBytes, plan: scans(plan).join(" / ") });
          } finally {
            await connection.query("ROLLBACK");
          }
        }
      }
      for (const [arm, runs] of Object.entries(samples)) {
        const percentile = (key, p) => runs.map(row => row[key]).sort((a, b) => a - b)[Math.ceil(runs.length * p) - 1];
        console.log(JSON.stringify({ n, probe, arm, statements: 1, samples: runs.length, medianMs: percentile("ms", .5),
          p95Ms: percentile("ms", .95), medianBlocks: percentile("blocks", .5), p95Blocks: percentile("blocks", .95),
          medianWalBytes: percentile("walBytes", .5), plan: runs[0].plan }));
      }
    }
  }
} finally {
  connection?.release();
  await db?.end();
  try { await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
  finally { await admin.end(); }
}
