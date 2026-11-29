// Run with tsx, a built protocol package and the server's disposable PG test settings.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import pg from "pg";
import { createDatabase } from "../src/db.ts";
import { registerCloudCopyRoutes } from "../src/features/next/cloud-copy-bootstrap.ts";
import { tokenHash } from "../src/security.ts";
import { samplePairs, percentile } from "./bench-pairs.mjs";

const url = new URL(process.env.MDBASE_CONNECT_TEST_DATABASE_URL);
assert(["postgres:", "postgresql:"].includes(url.protocol));
assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && /test/i.test(url.pathname));
assert.equal(process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL, "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS");

const base = "fa6b2c1897bac61072467bee399467d1edc0317b";
const source = execFileSync("git", ["show", base + ":services/server/src/features/next/installation-scope.ts"], { encoding: "utf8" });
const template = source.match(/`(SELECT n\.collection_id,[\s\S]*?LIMIT 1001)`, \[account/)?.[1];
assert(template, "Missing baseline query");
// Instantiate the optional file_actions projection that this route requests.
const before = template.replace(/\$\{fileActions \? `([\s\S]*?)` : ""\}/, "$1");
assert(!before.includes("${"));

const schema = "bench_installation_" + randomUUID().replaceAll("-", "");
const app = Fastify();
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
let db;
try {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  db = await createDatabase(url.href);
  console.log(JSON.stringify({ base, postgres: (await db.query("SHOW server_version")).rows[0].server_version }));
  const account = randomUUID(), connector = randomUUID(), device = randomUUID(), collection = randomUUID();
  const token = "idev_" + randomUUID();
  await db.query("INSERT INTO users(id,email,name,account_backend) VALUES($1,$2,'Test','next')", [account, account + "@example.test"]);
  await db.query("INSERT INTO connectors(id,user_id,name,token_hash) VALUES($1,$2,'Test',$3)", [connector, account, tokenHash(randomUUID())]);
  await db.query(`INSERT INTO next_devices(id,connector_id,user_id,kind,sign_pk,kem_pk,noise_pk)
    VALUES($1,$2,$3,'app-runtime',$4,$4,$4)`, [device, connector, account, Buffer.alloc(32)]);
  await db.query(`INSERT INTO installation_device_credentials(pairing_id,connector_id,device_id,installation_id,token_hash,app_id,app_origin,kind,sign_pk,kem_pk,noise_pk)
    SELECT $1,connector_id,id,$2,$3,'bench','https://app.test',kind,sign_pk,kem_pk,noise_pk FROM next_devices WHERE id=$4`,
    [randomUUID(), randomUUID(), tokenHash(token), device]);
  await db.query(`INSERT INTO next_collections(collection_id,owner_user_id,runtime,sync,root_key_id)
    VALUES($1,$2,'next','cloud_copy',$3)`, [collection, account, Buffer.alloc(16)]);
  await db.query("INSERT INTO installation_collection_scopes(connector_id,collection_id,file_actions) VALUES($1,$2,'{read}')", [connector, collection]);

  let variant = "after", query, params;
  let dbCalls = 0;
  // The production handler authenticates the bearer, opens a transaction and locks
  // the current credential in both arms. Replay the baseline timeout round trips.
  const execute = async (client, sql, values) => {
    dbCalls++;
    if (variant === "before" && sql === "SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '5s'") {
      dbCalls++;
      await client.query("SET LOCAL lock_timeout = '5s'");
      return client.query("SET LOCAL statement_timeout = '5s'");
    }
    if (sql.startsWith("SELECT n.collection_id,")) {
      query = sql;
      params = values;
      if (variant === "before") return client.query(before, values.slice(0, 4));
    }
    return client.query(sql, values);
  };
  registerCloudCopyRoutes(app, {
    db: {
      query: (sql, values) => execute(db, sql, values),
      async connect() {
        const client = await db.connect();
        return { query: (sql, values) => execute(client, sql, values), release: () => client.release() };
      }
    },
    next: { cloudCopyBootstrap: {}, policyCert: { root_key_id: "00".repeat(16) }, logService: {} }
  });
  const route = () => app.inject({ method: "GET", url: "/v1/next/collections?include=file_actions", headers: { authorization: `Bearer ${token}` } });
  for (const history of [8, 1_000, 10_000, 25_000]) {
    await db.query("TRUNCATE next_policy_outbox, next_policy_batches CASCADE");
    await db.query(`WITH batches AS (
      INSERT INTO next_policy_batches(collection_id,seq,prev,item,issued_at,state)
      SELECT $1,i,'\\x00','\\x00',i,'appended' FROM generate_series(1,$2::int) i RETURNING id,seq
    ) INSERT INTO next_policy_outbox(collection_id,batch_id,ops)
      SELECT $1,id,jsonb_build_object('version',1,'ops',jsonb_build_array(
        CASE WHEN seq=1 THEN jsonb_build_object('op','member-set','account',$3::text,'role','owner')
             WHEN seq%11=0 THEN jsonb_build_object('op','member-remove','account',md5('other-'||seq)::uuid)
             ELSE jsonb_build_object('op','grant','grant',md5('grant-'||seq)::uuid,'account',$3::text,
               'installation','bench','appId','bench','capabilities',jsonb_build_array('read'),
               'clientPublicKey',jsonb_build_object('$hex',repeat('01',32))) END))
      FROM batches ORDER BY seq`, [collection, history, account]);
    for (const table of ["next_policy_batches","next_policy_outbox","next_collections","users","connectors","next_devices",
      "installation_device_credentials","installation_collection_scopes","next_collection_deletion_facts"]) {
      await db.query(`VACUUM (ANALYZE) ${table}`);
    }
    variant = "after";
    dbCalls = 0;
    const initial = await route();
    assert.equal(initial.statusCode, 200, initial.body);
    assert.deepEqual(initial.json().collections, [{ collection_id: collection, display_name: "New collection", role: "owner", file_actions: ["read"] }]);
    assert.equal(dbCalls, 7);
    const after = [query, params];
    const baseline = [before, params.slice(0, 4)];
    const expected = (await db.query(...baseline)).rows;
    assert.deepEqual(expected, initial.json().collections);
    const pairs = history === 8 ? 1024 : 32;
    const sql = await samplePairs(pairs, async (arm, pair) => {
      const [statement, values] = arm === "before" ? baseline : after;
      assert.deepEqual((await db.query(statement, values)).rows, expected);
      const result = await db.query("EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) " + statement, values);
      const [plan] = result.rows[0]["QUERY PLAN"];
      if (pair === 0 && process.env.BENCH_EXPLAIN === "1") console.log(JSON.stringify({ history, arm, plan }));
      return { ms: plan["Execution Time"], blocks: plan.Plan["Shared Hit Blocks"] + plan.Plan["Shared Read Blocks"] };
    });
    const http = await samplePairs(pairs, async arm => {
      variant = arm;
      dbCalls = 0;
      const started = performance.now();
      const response = await route();
      const ms = performance.now() - started;
      assert.equal(dbCalls, arm === "before" ? 8 : 7);
      assert.equal(response.statusCode, 200);
      for (const header of ["content-type", "content-length", "cache-control"]) {
        assert.equal(response.headers[header], initial.headers[header]);
      }
      assert.deepEqual(response.rawPayload, initial.rawPayload);
      return { ms, dbCalls };
    });
    for (const arm of ["before", "after"]) {
      console.log(JSON.stringify({ history, arm, pairs, dbCalls: http[arm][0].dbCalls,
        sqlMedian: percentile(sql[arm], "ms", .5), sqlP95: percentile(sql[arm], "ms", .95),
        blocks: percentile(sql[arm], "blocks", .5),
        routeMedian: percentile(http[arm], "ms", .5), routeP95: percentile(http[arm], "ms", .95) }));
    }
  }
} finally {
  await app.close();
  await db?.end();
  try { await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
  finally { await admin.end(); }
}
