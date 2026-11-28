// Run from services/mcp with NODE_ENV=test node --import tsx bench/concurrent.mjs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Session } from "node:inspector/promises";
import { buildApp } from "../src/app.ts";
import { createDatabase } from "../src/db.ts";
import { SecretBox, tokenHash } from "../src/security.ts";
import { PostgresGrantKeyStore } from "../src/key-store.ts";

// --view-sample measures the host consuming the query result as well as the gateway.
import { shownResult, typeOfResults } from "../view/model.ts";
const viewSample = process.argv.includes("--view-sample");
let viewMs = 0;

const db = await createDatabase("memory");
const masterKey = new SecretBox(Buffer.alloc(32, 7));
const resource = "https://mcp.example/mcp";
const collectionId = randomUUID();
const store = new PostgresGrantKeyStore(db, masterKey);
const clients = [];
const records = new Map();
let queryRows = [];
let serial = 0;
let routeRequests = 0;
let editorRequests = 0;

// Stub only the upstream network. Exercise the gateway's token and grant lookups,
// signing, route discovery, request validation and HTTP response serialization.
globalThis.fetch = async (url, options) => {
  const path = new URL(url).pathname;
  if (path.endsWith("/route")) {
    routeRequests++;
    return Response.json({}, { status: 404 });
  }
  if (path === "/v1/ui-configuration") {
    editorRequests++;
    return Response.json({ editor_url: "https://editor.example" });
  }
  assert.match(path, /^\/operations\/(read|query|create|update)$/);
  const { input, request_id, protocol_version } = JSON.parse(options.body);
  let result;
  if (path.endsWith("/query")) {
    result = { results: queryRows.slice(input.offset, input.offset + input.limit), ...(viewSample ? { meta: { total_count: queryRows.length } } : {}) };
  } else if (path.endsWith("/create")) {
    assert.ok(!records.has(input.path));
    result = { path: input.path, frontmatter: input.frontmatter };
    records.set(input.path, result);
  } else {
    result = records.get(input.path);
    assert.ok(result);
    if (input.patch) Object.assign(result.frontmatter, input.patch);
  }
  return Response.json({ ok: true, request_id, protocol_version, result });
};

const { app, oauth } = await buildApp({
  db, config: { publicUrl: "https://mcp.example", connectUrl: "https://connect.example", resource, masterKey, trustProxy: false },
  view: { page: "", assets: new Map() }
});

async function seed() {
  const set = randomUUID();
  const id = randomUUID();
  const bearer = randomUUID();
  const { client_id } = await oauth.registerClient({ redirect_uris: ["https://client.example/callback"] });
  const key = await store.create(randomUUID());
  const expires = new Date(Date.now() + 3_600_000);
  await db.query("INSERT INTO mcp_connection_sets (id) VALUES ($1)", [set]);
  await db.query(`INSERT INTO mcp_access_tokens (id, token_hash, client_id, connection_set_id, resource, scopes, expires_at)
    VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`, [randomUUID(), tokenHash(bearer), client_id, set, resource, '["mdbase:read","mdbase:write"]', expires]);
  const credentials = { accessToken: randomUUID(), refreshToken: randomUUID(), authority: {
    operationsUrl: "https://authority.example/operations", accessToken: randomUUID(), proofPublicKey: key.signingPublicKey
  } };
  await db.query(`INSERT INTO mcp_connections (id,connection_set_id,upstream_url,upstream_client_id,collection_id,grant_id,
    display_name,operations,scope,key_handle,credentials_ciphertext,access_expires_at,refresh_expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,'Notes',$7::jsonb,'{}'::jsonb,$8,$9,$10,$10)`, [
    id, set, "https://connect.example", randomUUID(), collectionId, randomUUID(),
    '["read","query","create","update"]', key.handle, masterKey.encrypt(JSON.stringify(credentials)), expires
  ]);
  return { id, bearer };
}

async function call(client, name, args, { status = 200, errorCode } = {}) {
  const id = ++serial;
  const response = await app.inject({ method: "POST", url: "/mcp",
    remoteAddress: `127.0.0.${clients.indexOf(client) + 1}`,
    headers: { authorization: `Bearer ${client.bearer}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
    payload: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id, params: { name, arguments: args } })
  });
  assert.equal(response.statusCode, status, response.body.slice(0, 200));
  if (status !== 200) return;
  const rpc = response.json();
  assert.equal(rpc.id, id);
  if (errorCode) {
    assert.equal(rpc.result?.isError, true);
    assert.equal(rpc.result.structuredContent.error.code, errorCode);
    return;
  }
  assert.ok(rpc.result && !rpc.result.isError, response.body.slice(0, 200));
  if (name === "query_records") {
    assert.equal(rpc.result.structuredContent.results.length, Math.min(args.limit, queryRows.length - args.offset));
    if (viewSample) {
      const start = performance.now();
      const shown = shownResult(rpc.result, args);
      const type = typeOfResults(args, shown.rows);
      viewMs += performance.now() - start;
      assert.equal(type, "note");
      assert.equal(shown.rows.length, rpc.result.structuredContent.results.length);
      assert.equal(shown.columns.length, 6);
    }
  }
}

async function mixed() {
  const [query, read, create, update, list] = clients;
  await Promise.all([
    call(query, "query_records", { connection_id: query.id, offset: 0, limit: 25 }),
    call(read, "read_record", { connection_id: read.id, path: "notes/0.md" }),
    call(create, "create_record", { connection_id: create.id, path: `created/${serial}.md`, frontmatter: { title: "Created" } }),
    call(update, "update_record", { connection_id: update.id, path: "notes/1.md", patch: { title: "Updated" } }),
    call(list, "list_connections", {})
  ]);
}

async function pages() {
  for (let batch = 0; batch < 2; batch++) {
    await Promise.all(clients.map((client, i) => call(client, "query_records", {
      connection_id: client.id, limit: 1000, offset: queryRows.length <= 1000 ? 0 : (batch * clients.length + i) * 1000
    })));
  }
}

const inspector = new Session();
inspector.connect();
async function sampleAllocation(run) {
  await inspector.post("HeapProfiler.startSampling", { samplingInterval: 32768, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  await run();
  const { profile } = await inspector.post("HeapProfiler.stopSampling");
  return profile.samples.reduce((sum, sample) => sum + sample.size, 0) / 1048576;
}
const summary = (values) => {
  values.sort((a, b) => a - b);
  return [0.5, 0.95].map(p => +values[Math.ceil(p * values.length) - 1].toFixed(2));
};

try {
  for (let i = 0; i < 5; i++) clients.push(await seed());
  for (const size of [32, 10_000]) {
    queryRows = Array.from({ length: size }, (_, i) => ({
      path: `notes/${i}.md`, revision: `rev-${i}`, types: ["note"],
      frontmatter: { title: `Sample note ${i}`, tags: ["work", "benchmark"], ...(viewSample ? {
        status: "open", priority: 2, owner: "team", project: "notes", category: "work", order: i
      } : {}) }, body: "Collection record. ".repeat(8)
    }));
    records.clear();
    for (const row of queryRows) records.set(row.path, row);
    for (const run of [mixed, pages]) {
      for (let i = 0; i < 3; i++) await run();
      const times = [];
      const allocations = [];
      let timedViewMs;
      for (let i = 0; i < (viewSample ? 1 : 21); i++) {
        viewMs = 0;
        const start = performance.now();
        await run();
        times.push(performance.now() - start);
        timedViewMs = viewMs;
      }
      for (let i = 0; i < (viewSample ? 1 : 11); i++) allocations.push(await sampleAllocation(run));
      console.log(JSON.stringify({ size, workload: run.name, batchMs: summary(times), sampledMiB: summary(allocations), ...(viewSample ? { viewMs: timedViewMs } : {}) }));
    }
  }
  await db.query("UPDATE mcp_access_tokens SET revoked_at = now() WHERE token_hash = $1", [tokenHash(clients[0].bearer)]);
  await db.query("UPDATE mcp_access_tokens SET expires_at = $1 WHERE token_hash = $2", [new Date(0), tokenHash(clients[1].bearer)]);
  for (const client of clients.slice(0, 2)) await call(client, "list_connections", {}, { status: 401 });
  await call(clients[2], "read_record", { connection_id: clients[3].id, path: "notes/0.md" }, { errorCode: "connection_not_found" });
  console.log(JSON.stringify({ routeRequests, editorRequests }));
} finally {
  inspector.disconnect();
  await app.close();
  await db.end();
}
