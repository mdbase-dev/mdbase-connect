// Run with tsx against a disposable loopback PostgreSQL test database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Fastify from "fastify";
import pg from "pg";
import { createDatabase } from "../src/db.ts";
import { tokenHash } from "../src/security.ts";
import { exactEnrolment } from "../src/features/next/bootstrap-common.ts";
import { collectionLogTokenDigest, registerCollectionLogTokenRoute } from "../src/features/next/collection-log-token.ts";
import { issueDeviceChallenge } from "../src/features/next/devices.ts";
import { LogServiceClient } from "../src/features/next/log-service-client.ts";
import { ed25519RawPublicKey } from "../src/features/next/policy-keys.ts";
import { percentile, samplePairs } from "./bench-pairs.mjs";

const base = process.argv[2] ?? "883d35d06eaacb46a6d6ec22338dc5e816534a2f";
const url = new URL(process.env.MDBASE_CONNECT_TEST_DATABASE_URL);
assert(["postgres:", "postgresql:"].includes(url.protocol));
assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && /test/i.test(url.pathname));
assert.equal(process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL, "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS");

const root = fileURLToPath(new URL("../../../", import.meta.url));
const baseline = await mkdtemp(join(tmpdir(), "bench-log-refresh-"));
const admin = new pg.Client({ connectionString: url.href });
const schema = "bench_refresh_" + randomUUID().replaceAll("-", "");
const collection = "00000000-0000-4000-8000-000000000001";
const account = "00000000-0000-4000-8000-000000000002";
const device = "00000000-0000-4000-8000-000000000003";
const token = "bench-connector";
const key = generateKeyPairSync("ed25519").privateKey;
const keys = { kind: "desktop", sign_pk: ed25519RawPublicKey(key), kem_pk: Buffer.alloc(32, 2), noise_pk: Buffer.alloc(32, 3) };
const pem = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const log = new LogServiceClient({ url: "https://bench.invalid", tokenIssuerKeyPem: pem, transportKeyPem: pem });
const apps = { before: Fastify(), after: Fastify() };
let db;
await admin.connect();
try {
  const archive = execFileSync("git", ["archive", base, "services/server/src", "services/server/package.json"], { cwd: root, maxBuffer: 32 * 1024 * 1024 });
  execFileSync("tar", ["-x", "-C", baseline], { input: archive });
  for (const dir of ["node_modules", "services/server/node_modules"]) await symlink(join(root, dir), join(baseline, dir));
  const old = await import(pathToFileURL(join(baseline, "services/server/src/features/next/collection-log-token.ts")));

  await admin.query(`CREATE SCHEMA "${schema}"`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  db = await createDatabase(url.href);
  await db.query("INSERT INTO users(id,email,name) VALUES($1,'bench@example.test','Bench')", [account]);
  await db.query("INSERT INTO connectors(id,user_id,name,token_hash) VALUES($1,$2,'Bench',$3)", [device, account, tokenHash(token)]);
  await db.query(`INSERT INTO next_devices(id,connector_id,user_id,kind,sign_pk,kem_pk,noise_pk)
    VALUES($1,$1,$2,$3,$4,$5,$6)`, [device, account, keys.kind, keys.sign_pk, keys.kem_pk, keys.noise_pk]);
  await db.query(`INSERT INTO next_collections(collection_id,owner_user_id,runtime,sync,root_key_id)
    VALUES($1,$2,'next','private',$3)`, [collection, account, Buffer.alloc(16)]);

  const queries = {};
  let capture = false;
  for (const [arm, register] of Object.entries({ before: old.registerCollectionLogTokenRoute, after: registerCollectionLogTokenRoute })) {
    register(apps[arm], { log, now: () => 1_800_000_000_000, db: {
      ...db, async connect() {
        const client = await db.connect();
        if (!capture) return client;
        return { ...client, query(sql, args) {
          if (sql.startsWith("SELECT 1 FROM next_policy_outbox o") && sql.includes("e.ord")) queries[arm] = [sql, args];
          return client.query(sql, args);
        } };
      }
    } });
  }
  async function refresh(arm) {
    const { challenge } = await issueDeviceChallenge(db, device);
    const sig = sign(null, collectionLogTokenDigest({ challenge: Buffer.from(challenge, "hex"), connector: device, device, collection }), key);
    const request = { method: "POST", url: `/v1/next/collections/${collection}/log-token`, headers: { authorization: "Bearer " + token },
      payload: { device_id: device, challenge, sig: sig.toString("hex") } };
    const start = performance.now();
    const response = await apps[arm].inject(request);
    return { ms: performance.now() - start, response };
  }

  const first = [{ op: "member-set", account, role: "owner" }, ...JSON.parse(exactEnrolment(device, account, keys))];
  const pairs = 64;
  console.log(JSON.stringify({ base, postgres: (await db.query("SHOW server_version")).rows[0].server_version, pairs }));
  for (const history of [1000, 10000, 25000]) {
    await db.query("TRUNCATE next_policy_outbox, next_policy_batches CASCADE");
    await db.query(`WITH batches AS (
      INSERT INTO next_policy_batches(collection_id,seq,prev,item,issued_at,state)
      SELECT $1,i,'x','x',i,'appended' FROM generate_series(1,$2::int) i RETURNING id,seq
    ) INSERT INTO next_policy_outbox(collection_id,batch_id,ops)
      SELECT $1,id,jsonb_build_object('version',1,'ops', CASE WHEN seq=1 THEN $3::jsonb
        WHEN seq%5=0 THEN jsonb_build_array(jsonb_build_object('op','device-revoke','device',md5(seq::text)::uuid))
        ELSE jsonb_build_array(jsonb_build_object('op','member-set','account',md5(seq::text)::uuid,'role','editor')) END)
      FROM batches ORDER BY seq`, [collection, history, JSON.stringify(first)]);
    for (const denied of [false, true]) {
      if (denied) await db.query(`INSERT INTO next_policy_outbox(collection_id,ops)
        VALUES($1,jsonb_build_object('version',1,'ops',jsonb_build_array(jsonb_build_object('op','device-revoke','device',$2::text))))`, [collection, device]);
      for (const table of ["next_policy_batches", "next_policy_outbox"]) await db.query("VACUUM (ANALYZE) " + table);
      capture = true;
      const expected = (await refresh("before")).response;
      const candidate = (await refresh("after")).response;
      capture = false;
      assert.equal(expected.statusCode, denied ? 409 : 200, expected.body);
      if (denied) assert.equal(expected.json().error.code, "device_revoked");
      assert.deepEqual(candidate.rawPayload, expected.rawPayload);
      for (const args of Object.values(queries)) assert.equal((await db.query(...args)).rowCount, denied ? 1 : 0);
      const sql = await samplePairs(pairs, async (arm, pair) => {
        const [statement, args] = queries[arm];
        const result = await db.query("EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) " + statement, args);
        const [plan] = result.rows[0]["QUERY PLAN"];
        if (pair === 0 && process.env.BENCH_EXPLAIN === "1") console.log(JSON.stringify({ history, denied, arm, plan }));
        return { ms: plan["Execution Time"], hits: plan.Plan["Shared Hit Blocks"], reads: plan.Plan["Shared Read Blocks"] };
      });
      const route = await samplePairs(pairs, async arm => {
        const { ms, response } = await refresh(arm);
        assert.equal(response.statusCode, expected.statusCode);
        assert.deepEqual(response.rawPayload, expected.rawPayload);
        return { ms };
      });
      for (const arm of ["before", "after"]) {
        const stats = (samples, key) => [.5, .95].map(p => percentile(samples[arm], key, p));
        console.log(JSON.stringify({ history, denied, arm, sqlMs: stats(sql, "ms"), hits: stats(sql, "hits"),
          reads: stats(sql, "reads"), routeMs: stats(route, "ms") }));
      }
    }
  }
} finally {
  await Promise.all(Object.values(apps).map(app => app.close()));
  await db?.end();
  try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
  finally { await admin.end(); await rm(baseline, { recursive: true, force: true }); }
}
