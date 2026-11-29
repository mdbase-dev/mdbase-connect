// Node 24, tsx and the server's disposable PostgreSQL test settings.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { createDatabase } from "../src/db.ts";
import { activatePendingServices } from "../src/features/next/service-activation.ts";
import { percentile, samplePairs } from "./bench-pairs.mjs";

const base = "44c0fa81578f8fb61bce18bc64eed9d43c6ea7ef";
const url = new URL(process.env.MDBASE_CONNECT_TEST_DATABASE_URL);
assert(["postgres:", "postgresql:"].includes(url.protocol));
assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && /test/i.test(url.pathname));
assert.equal(process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL, "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS");
const schema = "bench_wake_" + randomUUID().replaceAll("-", "");
const baseline = await mkdtemp(join(tmpdir(), "bench-service-activation-"));
const deployments = Object.fromEntries(["escrow", "hosted"].map(kind => [kind, { url: "https://" + kind + ".test", token: kind.repeat(10) }]));
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
let db, client;
try {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const archive = execFileSync("git", ["archive", base, "services/server/src", "services/server/package.json"],
    { cwd: root, maxBuffer: 32 * 1024 * 1024 });
  execFileSync("tar", ["-x", "-C", baseline], { input: archive });
  for (const dir of ["node_modules", "services/server/node_modules"]) await symlink(join(root, dir), join(baseline, dir));
  const old = await import(pathToFileURL(join(baseline, "services/server/src/features/next/service-activation.ts")));
  const services = { before: old.activatePendingServices, after: activatePendingServices };
  await admin.query(`CREATE SCHEMA "${schema}"`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  db = await createDatabase(url.href);
  client = await db.connect();
  const account = randomUUID(), collection = randomUUID();
  await client.query("INSERT INTO users(id,email,name) VALUES($1,'bench@example.test','Bench')", [account]);
  await client.query(`INSERT INTO next_collections(collection_id,owner_user_id,runtime,sync,root_key_id)
    VALUES($1,$2,'next','cloud_copy',$3)`, [collection, account, Buffer.alloc(16)]);
  await client.query(`INSERT INTO next_service_devices(collection_id,kind,device_id,sign_pk,kem_pk,noise_pk,wrapped_keys,kms_key_arn)
    SELECT $1,kind,gen_random_uuid(),$2,$2,$2,$2,'test' FROM unnest(ARRAY['hosted','escrow']) kind`, [collection, Buffer.alloc(32)]);
  console.log(JSON.stringify({ base, postgres: (await client.query("SHOW server_version")).rows[0].server_version }));
  const queries = {};
  for (const [arm, run] of Object.entries(services)) {
    const capture = async target => {
      const statements = [];
      await run({ async query(sql, args) { statements.push([sql, args]); return { rows: [] }; } }, deployments, undefined, target);
      return statements;
    };
    queries[arm] = { scoped: await capture(collection), poll: await capture(undefined) };
  }
  assert.deepEqual(queries.before.poll, queries.after.poll);
  assert.deepEqual(queries.before.scoped[1], queries.after.scoped[1]);
  let previous = 0;
  for (const history of [8, 1000, 10000, 25000]) {
    const { rows } = await client.query(`INSERT INTO next_policy_batches(collection_id,seq,prev,item,issued_at,state)
      SELECT $1,i,'\\x00','\\x00',i,'appended' FROM generate_series($2::int,$3::int) i RETURNING id`, [collection, previous + 1, history]);
    const latest = rows.at(-1).id;
    await client.query(`INSERT INTO next_policy_outbox(collection_id,batch_id,ops)
      SELECT collection_id,id,jsonb_build_object('version',1,'region','weur','ops',jsonb_build_array())
      FROM next_policy_batches WHERE collection_id=$1 AND seq>$2`, [collection, previous]);
    previous = history;
    for (const table of ["next_service_devices", "next_collections", "next_policy_batches", "next_policy_outbox"]) await client.query("VACUUM (ANALYZE) " + table);
    const query = Object.fromEntries(Object.entries(queries).map(([arm, { scoped }]) => [arm, scoped[0]]));
    const expected = (await client.query(...query.before)).rows;
    assert.deepEqual(expected.map(row => [row.kind, row.batch_id]), [["escrow", latest], ["hosted", latest]]);
    assert.deepEqual((await client.query(...query.after)).rows, expected);
    const pairs = history === 8 ? 512 : 128;
    const sql = await samplePairs(pairs, async (arm, pair) => {
      const result = await client.query("EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) " + query[arm][0], query[arm][1]);
      const [plan] = result.rows[0]["QUERY PLAN"];
      if (pair === 0 && process.env.BENCH_EXPLAIN === "1") console.log(JSON.stringify({ history, arm, plan }));
      return { ms: plan["Execution Time"], hits: plan.Plan["Shared Hit Blocks"], reads: plan.Plan["Shared Read Blocks"] };
    });
    const service = await samplePairs(pairs, async arm => {
      // Restore the same unacknowledged rows for each measured service call.
      await client.query("BEGIN");
      try {
        const calls = [];
        const start = performance.now();
        await services[arm](client, deployments, async (url, init) => {
            calls.push([url.hostname, init.body]);
            return Response.json({ activated: true });
          }, collection);
        const ms = performance.now() - start;
        assert.deepEqual(calls, ["escrow.test", "hosted.test"].map(host => [host, JSON.stringify({ collection, region: "weur" })]));
        const acks = await client.query("SELECT activation_batch_id FROM next_service_devices WHERE collection_id=$1 ORDER BY kind", [collection]);
        assert.deepEqual(acks.rows.map(row => row.activation_batch_id), [latest, latest]);
        return { ms };
      } finally { await client.query("ROLLBACK"); }
    });
    for (const arm of ["before", "after"]) {
      const summary = (runs, key) => [.5, .95].map(p => percentile(runs[arm], key, p));
      console.log(JSON.stringify({ history, arm, pairs, sqlMs: summary(sql, "ms"), hits: summary(sql, "hits"),
        reads: summary(sql, "reads"), serviceMs: summary(service, "ms") }));
    }
  }
} finally {
  client?.release();
  await db?.end();
  try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
  finally { await admin.end(); await rm(baseline, { recursive: true, force: true }); }
}
