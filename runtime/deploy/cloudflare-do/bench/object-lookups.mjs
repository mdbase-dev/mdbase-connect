// Linux, Node 24. Run after npm ci with two worker-build output directories,
// each stamped with its own git rev-parse HEAD in SOURCE_REVISION.
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { decode, encode } from "../tests/cbor.mjs";
import { arms, report } from "./workerd-sampling.mjs";

const collections = [1_000, 10_000, 25_000];
const widths = [1, 2, 32, 100, 1024];
const pairs = Number(process.env.PAIRS ?? 40);
assert.ok(Number.isInteger(pairs) && pairs >= 2 && pairs % 2 === 0);
assert.equal(process.argv.length, 4, "pass baseline and candidate worker-build directories");

const probe = (RustCollection) => class extends RustCollection {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }

  async fetch(req) {
    const { pathname, searchParams } = new URL(req.url);
    switch (pathname) {
      case "/bench/genesis": {
        return Response.json({
          meta: this.sql.exec("SELECT hex(id) AS id, hex(meta) AS meta FROM meta WHERE k = 0").one(),
          items: this.sql.exec("SELECT seq, kind, hex(bytes) AS bytes, appended_at FROM items ORDER BY seq").toArray(),
        });
      }
      case "/bench/copy-genesis": {
        const { meta, items } = await req.json();
        const bytes = (hex) => Uint8Array.fromHex(hex).buffer;
        this.sql.exec("INSERT INTO meta VALUES (0, ?, ?)", bytes(meta.id), bytes(meta.meta));
        for (const i of items) {
          this.sql.exec("INSERT INTO items VALUES (?, ?, ?, ?)", i.seq, i.kind, bytes(i.bytes), i.appended_at);
        }
        return new Response("ok");
      }
      case "/bench/seed": {
        const n = Number(searchParams.get("n"));
        this.sql.exec("DELETE FROM objects");
        this.sql.exec(`WITH RECURSIVE rows(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM rows WHERE i < ?)
          INSERT INTO objects SELECT CAST(printf('%032x', i) AS BLOB), 16 + i % 3, 256 + i,
          CAST(printf('%032x', 2 * i) AS BLOB), i % 11 <> 0, 1000 - i FROM rows`, n);
        return new Response("ok");
      }
      case "/bench/state": {
        const state = this.sql.exec("SELECT name, sql FROM sqlite_master ORDER BY name").toArray();
        const tables = this.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").toArray();
        for (const { name } of tables) {
          const rows = this.sql.exec(`SELECT * FROM "${name}" ORDER BY rowid`).raw();
          state.push(Array.from(rows, row => row.map(value =>
            value instanceof ArrayBuffer ? new Uint8Array(value).toHex() : value)));
        }
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(state)));
        return new Response(new Uint8Array(digest).toHex());
      }
      case "/bench/count":
        this.cursors = [];
        this.nativeExec = this.sql.exec;
        this.sql.exec = (query, ...bindings) => {
          const cursor = this.nativeExec.call(this.sql, query, ...bindings);
          if (query.includes("FROM objects WHERE address = ?")
              || query.includes("FROM requested CROSS JOIN objects")) this.cursors.push(cursor);
          return cursor;
        };
        return new Response("ok");
      case "/bench/counts": {
        this.sql.exec = this.nativeExec;
        const statements = this.cursors.length;
        const rowsRead = this.cursors.reduce((total, cursor) => total + cursor.rowsRead, 0);
        const rowsWritten = this.cursors.reduce((total, cursor) => total + cursor.rowsWritten, 0);
        this.cursors = undefined;
        return Response.json({ statements, rowsRead, rowsWritten });
      }
      default:
        return super.fetch(req);
    }
  }
};

const sha = (bytes) => createHash("sha256").update(bytes).digest();
const hash = (tag, bytes) => sha(Buffer.concat([Buffer.from([tag.length]), Buffer.from(tag), bytes]));
const key = (label) => createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), sha(Buffer.from(label))]),
  type: "pkcs8", format: "der",
});
const pk = (privateKey) => createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
const map = (entries) => new Map(entries);
const transport = key("conformance/policy");
const issuer = key("conformance/issuer");
const root = key("conformance/root");
const id = "77a1c63f-4647-4f6e-a4dd-2788c8135914";
const collection = Buffer.from(id.replaceAll("-", ""), "hex");
const rootId = sha(pk(root)).subarray(0, 16);
const cert = map([[0, pk(transport)], [1, 0], [2, 2 ** 50], [3, rootId]]);
cert.set(4, sign(null, hash("mdbase/v1/cp-cert", encode(cert)), root));
const genesis = map([[0, 1], [1, 2], [2, collection], [3, 1], [4, Buffer.alloc(32)],
  [6, sha(pk(transport)).subarray(0, 16)],
  [11, encode(map([[0, 1], [1, cert], [2, 1], [3, [map([
    [0, 1], [1, sha(Buffer.from("bench/owner")).subarray(0, 16)], [2, rootId], [3, 0],
  ])]]]))]]);
genesis.set(12, sign(null, hash("mdbase/v1/item-sig", encode(genesis)), transport));
const request = (id, method, params) => encode(map([[0, 0], [1, id], [2, method], [3, params]]));

const revisions = {};
const workers = arms(0).map((arm, i) => {
  const dir = resolve(process.argv[i + 2]);
  revisions[arm] = readFileSync(resolve(dir, "SOURCE_REVISION"), "utf8").trim();
  assert.match(revisions[arm], /^[0-9a-f]{40}$/);
  return convertV4MiniflareOptions({
    name: arm, compatibilityDate: "2026-10-04",
    durableObjects: { LOG: { className: "Probe", useSQLite: true } },
    r2Buckets: { OBJECTS: `objects-${arm}` },
    bindings: { INSECURE_TEST_KEYS: "1", DEBUG_HOOKS: "1", TESTKIT_CP: "conformance",
      PUBLIC_BASE: "http://bench.local" },
    modulesRoot: dir,
    modules: [
      { type: "ESModule", path: resolve(dir, "probe.mjs"), contents: `
        import Worker, { LogCollection as RustCollection } from "./index.js";
        export const Probe = (${probe.toString()})(RustCollection);
        export default { fetch(req, env, ctx) {
          if (new URL(req.url).pathname.startsWith("/bench/"))
            return env.LOG.getByName(${JSON.stringify(id)}).fetch(req);
          return new Worker(ctx, env).fetch(req);
        } };
      ` },
      { type: "ESModule", path: resolve(dir, "index.js") },
      { type: "CompiledWasm", path: resolve(dir, "index_bg.wasm") },
    ],
  }).workers[0];
});
assert.notEqual(revisions.base, revisions.patch);
const mf = new Miniflare({ workers });
async function open(arm) {
  const worker = await mf.getWorker(arm);
  async function fetch(path, init) {
    const response = await worker.fetch("http://bench.local" + path, init);
    if (!response.ok && response.status !== 101) throw new Error(await response.text());
    return response;
  }
  const upgrade = await fetch("/v1/ws?c=" + id, { headers: { Upgrade: "websocket" } });
  assert.equal(upgrade.status, 101);
  const ws = upgrade.webSocket;
  ws.accept();
  const exchange = (frame) => new Promise((resolve) => {
    ws.addEventListener("message", (event) => resolve(Buffer.from(event.data)), { once: true });
    ws.send(frame);
  });
  const claims = encode(map([[0, 1], [2, pk(transport)], [3, Date.now() + 900_000], [4, "mdbase-log"]]));
  const token = `${claims.toString("hex")}.${sign(null, hash("mdbase/v1/ls-token", claims), issuer).toString("hex")}`;
  const proof = sign(null, hash("mdbase/v1/ls-hello", Buffer.concat([
    Buffer.from(upgrade.headers.get("x-mdbase-nonce"), "hex"), Buffer.from(token),
  ])), transport);
  const hello = decode(await exchange(request(1, "hello", map([[0, [1, 0]], [1, token], [3, proof]]))));
  assert.ok(hello.has(2), JSON.stringify([...hello]));
  return { fetch, exchange, close: () => ws.close() };
}

function addresses(n, width) {
  return Array.from({ length: width }, (_, i) => {
    // Scattered hits, misses, pending uploads, and duplicates.
    if (i % 13 === 2) return n + i;
    const pos = i % 13 === 3 ? i - 3 : i;
    return 1 + (Math.floor(n / 3) + pos * 977) % n;
  });
}

try {
  console.log(JSON.stringify({ ...revisions, node: process.version }));
  const base = await open("base");
  const patch = await open("patch");
  const endpoints = { base, patch };
  const created = decode(await base.exchange(request(2, "create_log", map([[0, collection], [1, encode(genesis)]]))));
  assert.ok(created.has(2), JSON.stringify([...created]));
  const state = await (await base.fetch("/bench/genesis")).json();
  await patch.fetch("/bench/copy-genesis", { method: "POST", body: JSON.stringify(state) });
  let id = 3;
  for (const n of collections) {
    for (const { fetch } of Object.values(endpoints)) await fetch("/bench/seed?n=" + n);
    const digest = await (await base.fetch("/bench/state")).text();
    for (const width of widths) {
      const keys = addresses(n, width);
      const params = map([[0, collection], [1, keys.map(i => Buffer.from(i.toString(16).padStart(32, "0")))]]);
      const presence = keys.map(i => i <= n && i % 11 !== 0);
      const rowsRead = keys.filter(i => i <= n).length;
      const checkFrames = (id) => [
        request(id, "has_objects", params),
        encode(map([[0, 1], [1, id], [2, map([[0, presence]])]])),
      ];

      const counts = {};
      for (const arm of arms(0)) {
        const { fetch, exchange } = endpoints[arm];
        const [frame, expected] = checkFrames(id);
        await fetch("/bench/count");
        assert.deepEqual(await exchange(frame), expected);
        counts[arm] = await (await fetch("/bench/counts")).json();
        assert.equal(counts[arm].rowsRead, rowsRead);
        assert.equal(counts[arm].rowsWritten, 0);
      }
      id++;
      assert.equal(counts.base.statements, width);
      assert.equal(counts.patch.statements, Math.ceil(width / 100));
      const samples = { base: [], patch: [] };
      const repeats = width <= 2 ? 128 : width === 1024 ? 12 : 48;
      for (let pair = -6; pair < pairs; pair++) {
        const batch = Array.from({ length: repeats }, () => checkFrames(id++));
        for (const arm of arms(pair)) {
          const { fetch, exchange } = endpoints[arm];
          const outputs = [];
          const start = performance.now();
          for (const [frame] of batch) outputs.push(await exchange(frame));
          const wallUs = (performance.now() - start) * 1000 / repeats;
          for (let i = 0; i < repeats; i++) assert.deepEqual(outputs[i], batch[i][1]);
          assert.equal(await (await fetch("/bench/state")).text(), digest);
          if (pair >= 0) samples[arm].push({ wallUs, ...counts[arm] });
        }
      }
      for (const arm of arms(0)) report(n, width + "-" + arm, samples[arm]);
    }
  }
  for (const { close } of Object.values(endpoints)) close();
} finally {
  await mf.dispose();
}
