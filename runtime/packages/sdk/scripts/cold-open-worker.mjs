import { MdbaseClient } from "../src/client.ts";
import { inProcessConnector } from "../src/transport/inprocess.ts";
// Synthetic encrypted log from mdbn-bench. AppWasmRuntime verifies and applies
// each reply. Only the fixture transport is in memory.
import { AppWasmRuntime } from "../src/app-host/wasm-runtime.ts";
import {
  AppBinaryIndexHost,
  appSqlHost,
  openAppSahpoolIndex,
} from "../src/app-storage/app-sqlite-index.ts";
import { decode, encode } from "../src/cbor.ts";
import { uuidFromBytes } from "../src/codec.ts";
import { sha256 } from "@noble/hashes/sha2.js";
import { ed25519 } from "@noble/curves/ed25519.js";

const bytes = (n) => new Uint8Array(32).fill(n);
const id = (n) => uuidFromBytes(bytes(n).subarray(0, 16));
const hex = (bytes) =>
  Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
const load = async (name) =>
  new Uint8Array(await (await fetch(name)).arrayBuffer());

function fixtureLog([genesis, head, behind, control, tail, sealed]) {
  const objects = new Map(
    sealed.map(([address, body]) => [
      hex(address),
      { body, checksum: sha256(body) },
    ]),
  );
  const snapshot = head.get(3).get(0);
  function result(method, params) {
    switch (method) {
      case "head":
        return head;
      case "get_snapshot":
        return new Map([[0, [head.get(3)]]]);
      case "get_object": {
        const { body, checksum } = objects.get(hex(params.get(1)));
        const [start, len] = params.get(2) ?? [0, body.length];
        return new Map([
          [0, body.subarray(start, start + len)],
          [2, body.length],
          [3, checksum],
        ]);
      }
      case "read": {
        const after = params.get(1),
          limit = params.get(2);
        const controls = params.get(3) === 1;
        if (!controls && after < snapshot) return behind;
        const page = new Map(controls ? control : tail);
        const items = page.get(0).filter(([seq]) => seq > after);
        page.set(0, items.slice(0, limit));
        page.set(6, items.length > limit);
        return page;
      }
      default:
        throw Error("unexpected fixture request: " + method);
    }
  }
  return {
    genesis,
    head: head.get(0),
    snapshot,
    reply(call) {
      const frame = decode(call.frame),
        id = frame.get(1);
      return [
        BigInt(id),
        encode(
          new Map([
            [0, 1],
            [1, id],
            [2, result(frame.get(2), frame.get(3))],
          ]),
        ),
      ];
    },
  };
}
const metrics = () => ({
  hostMs: 0,
  sqlMs: 0,
  rebuildMs: 0,
  writeMs: 0,
  flushMs: 0,
  readMs: 0,
  fixtureMs: 0,
  statements: 0,
  calls: 0,
  requestBytes: 0,
});
// Outside timed runs. Hash typed, length-delimited row values in primary-key
// order, including serialized record bytes and the contentless FTS shadow tables.
function indexDigest(index) {
  const query = (sql) =>
    index.run({ mode: "Autocommit", stmts: [{ sql, params: [] }] })[0];
  const hash = sha256.create();
  const tables = query(
    "SELECT name FROM sqlite_schema WHERE type='table' AND (name IN ('st_rec','st_res','st_link','st_uniq','st_field') OR name GLOB 'st_q*') AND name != 'st_qbody' ORDER BY name",
  ).values;
  for (const { value: table } of tables) {
    if (!/^st_[a-z_]+$/.test(table)) throw Error("unexpected table " + table);
    const keys = query(
      `SELECT name FROM pragma_table_info('${table}') WHERE pk>0 ORDER BY pk`,
    ).values;
    const order = keys.map((k) => '"' + k.value + '"').join(",") || "rowid";
    hash.update(encode(table));
    for (let offset = 0; ; offset += 500) {
      const result = query(
        `SELECT * FROM "${table}" ORDER BY ${order} LIMIT 500 OFFSET ${offset}`,
      );
      for (let at = 0; at < result.values.length; at += result.columns) {
        const row = result.values.slice(at, at + result.columns);
        hash.update(encode(row.map((v) => [v.kind, v.value ?? null])));
      }
      if (result.values.length < 500 * result.columns) break;
    }
  }
  return hex(hash.digest());
}

async function run() {
  const params = new URL(location.href).searchParams;
  const records = Number(params.get("records"));
  const verify = params.get("verify") === "true";
  const digests = {};
  const log = fixtureLog(decode(await load("/fixture")));
  const bootstrapStart = performance.now();
  const runtimeBytes = await load("/runtime.wasm");
  const { default: initialize } = await import(
    /* @vite-ignore */ new URL("/sqlite3.js", location.origin).href
  );
  globalThis.sqlite3ApiConfig = {
    disable: { vfs: { opfs: true, "opfs-wl": true } },
  };
  let m = metrics();
  for (const [method, key] of [
    ["write", "writeMs"],
    ["flush", "flushMs"],
    ["read", "readMs"],
  ]) {
    const proto = FileSystemSyncAccessHandle.prototype,
      original = proto[method];
    proto[method] = function (...args) {
      const start = performance.now();
      try {
        return original.apply(this, args);
      } finally {
        m[key] += performance.now() - start;
      }
    };
  }
  let sqlite = await initialize({ wasmBinary: await load("/sqlite3.wasm") });
  // One diagnostic run only. Attribute SQLite stepping (including VFS I/O)
  // to the statement itself, even inside multi-statement rebuild transactions.
  if (params.get("profile") === "true") {
    const { DB, Stmt } = sqlite.oo1;
    const prepare = DB.prototype.prepare,
      step = Stmt.prototype.step;
    const names = new Map();
    DB.prototype.prepare = function (sql) {
      const stmt = prepare.call(this, sql);
      const verb = sql.split(" ", 1)[0],
        table = sql.match(/\b(?:st|sg)_\w+/)?.[0] ?? "";
      names.set(stmt.pointer, (verb + " " + table).trim());
      return stmt;
    };
    const timedStep = (pointer, run) => {
      const name = names.get(pointer);
      if (!name) return run();
      const start = performance.now();
      try {
        return run();
      } finally {
        const times = (m.stepMs ??= {});
        times[name] = (times[name] ?? 0) + (performance.now() - start);
      }
    };
    // DB.exec and older SDKs step through OO1. The SDK batch engine calls
    // the export directly. Wrap only its copy of the exports to count once.
    Stmt.prototype.step = function (...args) {
      return timedStep(this.pointer, () => step.apply(this, args));
    };
    const raw = sqlite.wasm.exports;
    sqlite = { ...sqlite, wasm: { ...sqlite.wasm, exports: {
      ...raw, sqlite3_step: pointer => timedStep(pointer, () => raw.sqlite3_step(pointer)),
    } } };
  }
  const collection = id(7),
    deviceId = id(101);
  const { index, pool } = await openAppSahpoolIndex(sqlite, {
    account: id(1),
    installation: id(2),
    collection,
  });
  let result, closeStart, rebuildStart;
  try {
    const bridge = new AppBinaryIndexHost({
      get needsRecovery() {
        return index.needsRecovery;
      },
      fence: () => index.fence(),
      run(batch, limits) {
        m.statements += batch.stmts.length;
        const start = performance.now();
        try {
          // From the spec-replacement batch to the batch publishing coverage.
          // Includes Rust projection and SQL between those two synchronous calls.
          if (batch.stmts.some(s => s.sql === "DELETE FROM st_qspec")) rebuildStart = start;
          const out = index.run(batch, limits);
          if (rebuildStart !== undefined && batch.stmts.some(s => s.sql.startsWith("UPDATE st_qstate SET ready=CASE WHEN"))) {
            m.rebuildMs += performance.now() - rebuildStart;
            rebuildStart = undefined;
          }
          return out;
        } finally {
          m.sqlMs += performance.now() - start;
        }
      },
    });
    const runtime = await AppWasmRuntime.create(runtimeBytes, {
      get needsRecovery() {
        return bridge.needsRecovery;
      },
      fence: () => bridge.fence(),
      import(exports) {
        const run = appSqlHost(bridge, exports);
        return (ptr, len) => {
          m.calls++;
          m.requestBytes += len;
          const start = performance.now();
          try {
            return run(ptr, len);
          } finally {
            m.hostMs += performance.now() - start;
          }
        };
      },
    });
    const root = ed25519.getPublicKey(bytes(0x71)),
      policy = ed25519.getPublicKey(bytes(0x72));
    const kid = (key) => sha256(key).slice(0, 16);
    runtime.openAppConsuming({
      collection,
      deviceId,
      replicaId: id(1),
      endpoint: 1,
      trustedRoots: [root],
      policyPins: encode([
        [[kid(root), root]],
        [[kid(policy), policy, kid(root)]],
      ]),
      trustedSigners: [deviceId],
      expectedGenesis: "sha256:" + hex(log.genesis),
      state: "e2e",
      cloudCopyOptIn: false,
      signSecretKey: bytes(101),
      kemSecretKey: bytes(101),
      opened: "fresh",
      sqliteVersion: index.info.sqliteVersion,
    });
    runtime.bindLogTransport({
      endpoint: 1,
      collection,
      isCurrent: () => true,
    });
    const bootstrapMs = performance.now() - bootstrapStart;
    m = metrics();
    let start = performance.now(),
      install;
    for (let round = 0; round < 2000; round++) {
      for (const call of runtime.takeLogCalls()) {
        const begin = performance.now(),
          [id, reply] = log.reply(call);
        m.fixtureMs += performance.now() - begin;
        if (!runtime.acceptLogReply(id, reply))
          throw Error("fixture reply refused");
      }
      runtime.tick();
      const status = runtime.observations().status;
      if (!install && status.confirmedThrough === log.snapshot) {
        install = { ...m, wallMs: performance.now() - start };
        if (verify) digests.install = indexDigest(index);
        m = metrics();
        start = performance.now();
      }
      if (status.confirmedThrough === log.head) {
        const replay = { ...m, wallMs: performance.now() - start };
        if (!install || status.incidents.length)
          throw Error("invalid run " + JSON.stringify(status));
        const rows = index.run({
          mode: "Autocommit",
          stmts: [
            {
              sql: "SELECT (SELECT count(*) FROM st_rec), (SELECT count(*) FROM st_qrecord), (SELECT ready FROM st_qstate), (SELECT ready FROM st_qraw_state)",
              params: [],
            },
          ],
        });
        if (
          rows[0].values.map((v) => String(v.value)).join(",") !==
          `${records},${records},1,1`
        )
          throw Error("incomplete index");
        if (verify) digests.replay = indexDigest(index);
        const queryStart = performance.now();
        const client = await MdbaseClient.connect({
          connector: inProcessConnector(runtime, { collection }),
          app: { name: "cold-open-bench", version: "1" },
          timezone: "UTC",
          reconnect: false,
        });
        try {
          const page = await client.query({
            types: ["task"], where: "priority >= 2",
            order_by: [{ field: "priority", direction: "desc" }], limit: 50,
          });
          const firstPage = performance.now();
          const queryMs = firstPage - queryStart;
          if (page.records.length !== 50) throw Error("incomplete query page");
          if (verify) {
            digests.query = hex(sha256(encode(page.records.map(r => [r.id, r.path, r.revision]))));
          }
          result = {
            bootstrapMs, install, replay, queryMs,
            ...(!verify && { firstUsableMs: firstPage - bootstrapStart }),
            ...(verify && { digests }),
          };
        } finally {
          client.close();
        }
        closeStart = performance.now();
        if (!(await runtime.close())) throw Error("unclean close");
        return result;
      }
      if (round === 1999)
        throw Error("did not catch up " + JSON.stringify(status));
    }
  } finally {
    index.close();
    pool.pauseVfs();
    if (result) result.closeMs = performance.now() - closeStart;
  }
}
run().then(
  (value) => postMessage({ value }),
  (e) => postMessage({ error: String(e.stack ?? e) }),
);
