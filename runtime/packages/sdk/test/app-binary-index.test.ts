import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { APP_INDEX_LIMITS, AppBinaryIndexHost, AppSqliteIndex, appSqlHost } from "../src/app-storage/app-sqlite-index.js";
import { IndexError, SqliteIndex, type Batch, type SqlValue } from "../src/app-storage/sqlite-index.js";

// Real sqlite-wasm in memory; no OPFS or power-loss claim.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let sqlite3: any;
beforeAll(async () => { sqlite3 = await (sqlite3InitModule as unknown as (o: object) => Promise<unknown>)({ print: () => {}, printErr: () => {} }); });
afterEach(() => vi.restoreAllMocks());
const MAGIC = new TextEncoder().encode("MDBIDX\0\x01");
const text = new TextEncoder();
const i64 = (n: bigint, unsigned = false) => { const b = new Uint8Array(8); const v = new DataView(b.buffer); if (unsigned) v.setBigUint64(0, n, true); else v.setBigInt64(0, n, true); return [...b]; };
const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return [...b]; };
const data = (b: Uint8Array) => [...u32(b.length), ...b];
function value(v: SqlValue): number[] {
  switch (v.kind) {
    case "Null": return [0];
    case "Integer": return [1, ...i64(v.value)];
    case "Real": { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v.value, true); return [2, ...b]; }
    case "Text": return [3, ...data(text.encode(v.value))];
    case "Blob": return [4, ...data(v.value)];
  }
}
function request(stmts: Batch["stmts"], mode: Batch["mode"] = "Transaction"): Uint8Array {
  return Uint8Array.from([...MAGIC, 0, mode === "Transaction" ? 0 : 1, ...u32(stmts.length),
    ...stmts.flatMap((s) => [...data(text.encode(s.sql)), ...u32(s.params.length), ...s.params.flatMap(value)])]);
}
const select = (sql = "SELECT 1", params: SqlValue[] = []) => request([{ sql, params }]);
function memory(exports = sqlite3.wasm.exports, wasm = sqlite3.wasm) {
  const db = new sqlite3.oo1.DB(":memory:");
  const inner = SqliteIndex.open({ ...sqlite3, wasm: { ...wasm, exports } }, db, { pragmas: false });
  const index = new AppSqliteIndex(inner);
  return { db, inner, index, host: new AppBinaryIndexHost(index) };
}
function expectError(bytes: Uint8Array, tag?: number) {
  expect([...bytes.slice(0, 9)]).toEqual([...MAGIC, 3]);
  if (tag !== undefined) expect(bytes[9]).toBe(tag);
  expect(new TextDecoder().decode(bytes)).toContain("reopen and reconcile");
}

describe("app binary index (file ABI v1)", () => {
  it.each([98, 99, 100, 101])("enforces the %i parameter boundary before SQL", count => {
    const { host, inner, index } = memory(), run = vi.spyOn(inner, "run");
    const params: SqlValue[] = Array.from({length: count}, () => ({kind: "Integer", value: 1n}));
    const reply = host.run(select(`SELECT 1 WHERE 1 IN (${params.map(() => "?").join(",")})`, params));
    if (count <= APP_INDEX_LIMITS.maxParameters) {
      expect(reply[8]).toBe(2);expect(run).toHaveBeenCalledOnce();expect(index.needsRecovery).toBe(false);
    } else {
      expectError(reply);expect(run).not.toHaveBeenCalled();expect(index.needsRecovery).toBe(true);
    }
    index.close();
  });
  it("preserves tags, extreme INTEGERs, integral REAL, negative zero, UTF-8/BOM and BLOB", () => {
    const { host, inner, index } = memory();
    const vals: SqlValue[] = [
      { kind: "Null" }, { kind: "Integer", value: -(1n << 63n) }, { kind: "Integer", value: (1n << 63n) - 1n },
      { kind: "Real", value: 2 }, { kind: "Real", value: -0 }, { kind: "Text", value: "\ufeff日é" }, { kind: "Blob", value: Uint8Array.of(0, 255) },
    ];
    const run = vi.spyOn(inner, "run").mockImplementation((batch) => [{ columns: vals.length, values: [...batch.stmts[0]!.params], changes: (1n << 64n) - 1n, lastInsertRowid: -(1n << 63n) }]);
    const reply = host.run(select("SELECT ?,?,?,?,?,?,?", vals));
    expect(run.mock.calls[0]![0].stmts[0]!.params).toEqual(vals);
    expect(Object.is((run.mock.calls[0]![0].stmts[0]!.params[4] as { value: number }).value, -0)).toBe(true);
    expect(reply).toEqual(Uint8Array.from([...MAGIC, 2, ...u32(1), ...u32(vals.length), ...i64((1n << 64n) - 1n, true), ...i64(-(1n << 63n)), ...u32(vals.length), ...vals.flatMap(value)]));
    index.close();
  });
  it("returns an exact-size result up to the byte limit and fences one byte over", () => {
    const { host, inner, index } = memory();
    // One statement has a 37-byte header; a blob adds a tag and a u32 length.
    const blob = new Uint8Array(APP_INDEX_LIMITS.maxBytes - 42);
    blob[blob.length - 1] = 255;
    const result = { columns: 1, values: [{ kind: "Blob" as const, value: blob }], changes: 0n, lastInsertRowid: 0n };
    const run = vi.spyOn(inner, "run").mockReturnValue([result]);
    try {
      const reply = host.run(select());
      expect(reply.byteLength).toBe(APP_INDEX_LIMITS.maxBytes);
      expect(reply.buffer.byteLength).toBe(reply.byteLength);
      expect(reply.at(-1)).toBe(255);
      run.mockReturnValue([{ ...result, values: [{ kind: "Blob", value: new Uint8Array(blob.length + 1) }] }]);
      expectError(host.run(select()), 2);
      expect(index.needsRecovery).toBe(true);
    } finally { index.close(); }
  });
  it("uses actual SQLite types, not JS integer/REAL inference", () => {
    const { host, index } = memory();
    const vals: SqlValue[] = [{ kind: "Integer", value: 9007199254740993n }, { kind: "Real", value: 2 }, { kind: "Blob", value: Uint8Array.of(1, 2) }];
    const reply = host.run(select("SELECT ?,CAST(? AS REAL),?", vals));
    expect(reply.slice(37)).toEqual(Uint8Array.from(vals.flatMap(value)));
    index.close();
  });
  it("binds a packet subarray once across cached statements, including trailing empty values", () => {
    const alloc = vi.fn(sqlite3.wasm.alloc);
    const dealloc = vi.fn(sqlite3.wasm.dealloc);
    const { host, db, index } = memory(sqlite3.wasm.exports, { ...sqlite3.wasm, alloc, dealloc });
    const sql = "INSERT INTO t VALUES (?, ?)";
    db.exec("CREATE TABLE t(a, b)");
    const bytes = request([
      { sql, params: [{ kind: "Text", value: "a\0雪𝄞" }, { kind: "Blob", value: Uint8Array.of(0, 255) }] },
      { sql, params: [{ kind: "Text", value: "" }, { kind: "Blob", value: new Uint8Array() }] },
    ]);
    const padded = new Uint8Array(bytes.length + 10);
    padded.set(bytes, 7);
    try {
      expect(host.run(padded.subarray(7, 7 + bytes.length))[8]).toBe(2);
      expect(alloc).toHaveBeenCalledOnce();
      expect(dealloc.mock.calls).toEqual([[alloc.mock.results[0]!.value]]);
      expect(db.selectArrays("SELECT typeof(a), hex(a), typeof(b), hex(b) FROM t ORDER BY rowid")).toEqual([
        ["text", "6100E99BAAF09D849E", "blob", "00FF"], ["text", "", "blob", ""],
      ]);
      alloc.mockClear();
      expect(host.run(request([]))[8]).toBe(2);
      expect(host.run(select("SELECT ?", [{ kind: "Integer", value: 42n }]))[8]).toBe(2);
      expect(alloc).not.toHaveBeenCalled();
    } finally { index.close(); }
  });
  it.each([false, true])("binds the validated snapshot after caller mutation (shared=%s)", shared => {
    const { host, inner, index } = memory();
    const vals: SqlValue[] = [
      { kind: "Blob", value: Uint8Array.of(0, 255) }, { kind: "Integer", value: -(1n << 63n) },
      { kind: "Text", value: "雪" }, { kind: "Real", value: 0.5 },
    ];
    const bytes = select("SELECT ?,?,?,?", vals);
    const input = shared ? new Uint8Array(new SharedArrayBuffer(bytes.length)) : bytes.slice();
    input.set(bytes);
    const run = inner.run.bind(inner);
    vi.spyOn(inner, "run").mockImplementation((batch, limits) => {
      expect(batch.stmts.length).toBe(1);
      expect(batch.stmts.some(s => s.sql === "SELECT ?,?,?,?")).toBe(true);
      const params = vi.spyOn(batch.stmts[0]!, "params", "get");
      input.fill(255);
      const result = run(batch, limits);
      expect(params).not.toHaveBeenCalled();
      const inspected = batch.stmts[0]!.params;
      expect(inspected).toEqual(vals);
      const blob = inspected[0]!;
      if (blob.kind !== "Blob") throw Error("expected blob");
      new Uint8Array(blob.value.buffer).fill(42);
      expect(run(batch, limits)).toEqual(result);
      return result;
    });
    try {
      expect(host.run(input).slice(37)).toEqual(Uint8Array.from(vals.flatMap(value)));
    } finally { index.close(); }
  });
  it("releases packet bindings on a partial bind failure and rolls the transaction back", () => {
    const alloc = vi.fn(sqlite3.wasm.alloc);
    const dealloc = vi.fn(sqlite3.wasm.dealloc);
    const { host, db, inner, index } = memory(sqlite3.wasm.exports, { ...sqlite3.wasm, alloc, dealloc });
    const sql = "INSERT INTO t VALUES (?)";
    db.exec("CREATE TABLE t(a)");
    try {
      const reply = host.run(request([
        { sql, params: [{ kind: "Text", value: "first" }] },
        { sql, params: [{ kind: "Text", value: "second" }, { kind: "Blob", value: Uint8Array.of(7) }] },
      ]));
      expectError(reply, 0);
      expect([...reply.subarray(10, 15)]).toEqual([1, ...u32(1)]);
      expect(host.needsRecovery).toBe(true);
      expect(db.selectValue("SELECT count(*) FROM t")).toBe(0);
      expect(dealloc.mock.calls).toEqual([[alloc.mock.results[0]!.value]]);
      // Inspect the shared engine's cached statement after the app handle fenced.
      inner.run({ mode: "Autocommit", stmts: [{ sql, params: [] }] });
      expect(db.selectValue("SELECT typeof(a) FROM t")).toBe("null");
    } finally { index.close(); }
  });
  it("rejects malformed UTF-8 in a bound value before executing an autocommit batch", () => {
    const { host, db, index } = memory();
    const bytes = request([
      { sql: "CREATE TABLE t(a)", params: [] },
      { sql: "INSERT INTO t VALUES (?)", params: [{ kind: "Text", value: "a" }] },
    ], "Autocommit");
    bytes[bytes.length - 1] = 255;
    try {
      expectError(host.run(bytes), 4);
      expect(db.selectValue("SELECT count(*) FROM sqlite_master WHERE name='t'")).toBe(0);
    } finally { index.close(); }
  });
  it("validates the complete batch before the first SQL effect, and fences malformed input", () => {
    const { host, db, inner, index } = memory();
    const run = vi.spyOn(inner, "run");
    const b = request([{ sql: "CREATE TABLE should_not_exist(id)", params: [] }, { sql: "SELECT ?", params: [{ kind: "Null" }] }]);
    b[b.length - 1] = 255;
    expectError(host.run(b), 4);
    expect(run).not.toHaveBeenCalled();
    expect(db.selectValue("SELECT count(*) FROM sqlite_master WHERE name='should_not_exist'")).toBe(0);
    expect(index.needsRecovery).toBe(true);
    expectError(host.run(select()), 4);
    expect(run).not.toHaveBeenCalled();
    const exec = vi.spyOn(db, "exec");
    index.close();
    expect(exec.mock.calls.some(([sql]) => String(sql).includes("('clean', 1)"))).toBe(false);
  });
  it("refuses every truncation and trailing bytes before any SQL", () => {
    const b = select("SELECT ?", [{ kind: "Text", value: "é" }]);
    for (let end = 0; end < b.length; end++) {
      const { host, inner, index } = memory();
      const run = vi.spyOn(inner, "run");
      expectError(host.run(b.subarray(0, end)));
      expect(run).not.toHaveBeenCalled(); index.close();
    }
    const { host, inner, index } = memory();
    const run = vi.spyOn(inner, "run");
    expectError(host.run(Uint8Array.from([...b, 0])), 4);
    expect(run).not.toHaveBeenCalled(); index.close();
  });
  it.each([
    Uint8Array.from([...MAGIC, 0, 2, ...u32(0)]),
    Uint8Array.from([...MAGIC, 0, 0, ...u32(1), ...u32(1), 255, ...u32(0)]),
    select("SELECT ?", [{ kind: "Real", value: Infinity }]),
    new Uint8Array(APP_INDEX_LIMITS.maxBytes + 1),
  ])("rejects invalid framing/counts/values before dispatch", (bytes) => {
    const { host, inner, index } = memory();
    const run = vi.spyOn(inner, "run");
    expectError(host.run(bytes)); expect(run).not.toHaveBeenCalled(); index.close();
  });
  it("reset golden request never erases tentative work", () => {
    const { host, db, index } = memory();
    db.exec("CREATE TABLE pending(id); INSERT INTO pending VALUES (1)");
    expectError(host.run(new TextEncoder().encode("MDBIDX\0\x01\x01")), 4);
    expect(db.selectValue("SELECT count(*) FROM pending")).toBe(1);
    expect(index.needsRecovery).toBe(true); index.close();
  });
  it("caps rows while iterating and rolls a transaction back (but still fences)", () => {
    const { host, db, index } = memory();
    db.exec("CREATE TABLE pending(id)");
    const reply = host.run(request([{ sql: "INSERT INTO pending VALUES (1)", params: [] },
      { sql: "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<4097) SELECT x FROM n", params: [] }]));
    expectError(reply, 2);
    expect(db.selectValue("SELECT count(*) FROM pending")).toBe(0);
    expect(index.needsRecovery).toBe(true); index.close();
  });
  it("checks native BLOB byte size before copying an oversized value to JS", () => {
    const getBlob = vi.fn(sqlite3.wasm.exports.sqlite3_column_blob);
    const { host, index } = memory({ ...sqlite3.wasm.exports, sqlite3_column_blob: getBlob });
    expectError(host.run(select(`SELECT zeroblob(${APP_INDEX_LIMITS.maxBytes})`)), 2);
    expect(getBlob).not.toHaveBeenCalled(); index.close();
  });
  it("caps cumulative values, columns and bytes during actual SQLite iteration", () => {
    for (const sql of [
      `SELECT ${Array(101).fill("1").join(",")}`,
      `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<4096) SELECT ${Array(33).fill("x").join(",")} FROM n`,
      "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<1000) SELECT zeroblob(5000) FROM n",
    ]) {
      const { host, index } = memory();
      expectError(host.run(select(sql)), 2); expect(index.needsRecovery).toBe(true); index.close();
    }
  });
  it("refuses unsafe integer evidence rather than silently rounding", () => {
    const { host, index } = memory({ ...sqlite3.wasm.exports, sqlite3_column_int64: () => 9007199254740992 });
    expectError(host.run(select()), 4); expect(index.needsRecovery).toBe(true); index.close();
  });
  it("does not leak backend SQL/secrets in error replies", () => {
    const { host, inner, index } = memory();
    vi.spyOn(inner, "run").mockImplementation(() => { throw new IndexError("Busy", "private key/path/SQL", 0); });
    const reply = host.run(select());
    expectError(reply, 3); expect(reply[10]).toBe(1);
    expect(new TextDecoder().decode(reply)).not.toContain("private"); index.close();
  });
});

describe("same-Worker resource inventory isolation", () => {
  it("finishes all binary SQL batches before a queued resource write can run", async () => {
    const { host, inner, db, index } = memory();
    const metadata = "SELECT path, length(CAST(doc AS BLOB)) FROM st_res ORDER BY path";
    const group = "SELECT path, doc FROM st_res WHERE path >= ?1 AND path <= ?2 ORDER BY path";
    inner.run({ mode: "Transaction", stmts: [
      { sql: "CREATE TABLE st_res(path TEXT PRIMARY KEY,doc TEXT)", params: [] },
      ...Array.from({ length: 80 }, (_, n) => ({ sql: "INSERT INTO st_res VALUES(?,?)", params: [
        { kind: "Text" as const, value: `r${String(n).padStart(3, "0")}` },
        { kind: "Text" as const, value: "x".repeat(60_000) },
      ] })),
    ] });
    const run = inner.run.bind(inner), trace: string[] = [];
    let written = false;
    let finish!: () => void;
    const writer = new Promise<void>(resolve => { finish = resolve; });
    const spy = vi.spyOn(inner, "run").mockImplementation((batch, limits) => {
      const result = run(batch, limits);
      if (batch.stmts[0]?.sql === metadata) {
        trace.push("metadata");
        queueMicrotask(() => {
          db.exec({ sql: "UPDATE st_res SET doc=?", bind: ["y".repeat(60_001)] });
          written = true; trace.push("write"); finish();
        });
      } else trace.push("group");
      return result;
    });
    try {
      expect(host.run(request([{ sql: metadata, params: [] }], "Autocommit"))[8]).toBe(2);
      for (const [first, last] of [["r000", "r033"], ["r034", "r067"], ["r068", "r079"]]) {
        expect(host.run(request([{ sql: group, params: [
          { kind: "Text", value: first! }, { kind: "Text", value: last! },
        ] }], "Autocommit"))[8]).toBe(2);
      }
      expect(written).toBe(false);
      const results = spy.mock.results.map(result => result.value[0]);
      expect(results[0].values.filter((_: SqlValue, n: number) => n % 2 === 1))
        .toEqual(Array(80).fill({ kind: "Integer", value: 60_000n }));
      const docs = results.slice(1).flatMap(result => result.values.filter((_: SqlValue, n: number) => n % 2 === 1));
      expect(docs).toHaveLength(80);
      expect(docs.every((v: SqlValue) => v.kind === "Text" && v.value === "x".repeat(60_000))).toBe(true);
      trace.push("read-return");
      await writer;
      expect(trace).toEqual(["metadata", "group", "group", "group", "read-return", "write"]);
      expect(db.selectValue("SELECT count(*) FROM st_res WHERE length(CAST(doc AS BLOB))=60001")).toBe(80);
      expect(host.needsRecovery).toBe(false);
    } finally { index.close(); }
  });
});

describe("same-Worker WASM import memory ownership", () => {
  it("copies borrowed input, survives memory grow, and packs the owned reply", () => {
    const { host, index } = memory();
    const wasm = new WebAssembly.Memory({ initial: 1 });
    const bytes = select();
    new Uint8Array(wasm.buffer, 8, bytes.length).set(bytes);
    const alloc = vi.fn((length: number) => { wasm.grow(1); new Uint8Array(wasm.buffer, 8, bytes.length).fill(255); expect(length).toBeGreaterThan(0); return 65536; });
    const packed = appSqlHost(host, () => ({ memory: wasm, alloc }))(8, bytes.length);
    expect(Number(packed >> 32n)).toBe(65536);
    const reply = new Uint8Array(wasm.buffer, 65536, Number(packed & 0xffffffffn));
    expect(reply[8]).toBe(2); expect(alloc).toHaveBeenCalledOnce(); index.close();
  });
  it.each([[65535, 2], [0.5, 2]])("invalid pointer/length throws and fences", (ptr, len) => {
    const { host, index } = memory();
    const wasm = new WebAssembly.Memory({ initial: 1 });
    const alloc = vi.fn();
    expect(() => appSqlHost(host, () => ({ memory: wasm, alloc }))(ptr, len)).toThrow();
    expect(alloc).not.toHaveBeenCalled(); expect(index.needsRecovery).toBe(true); index.close();
  });
  it("allocation failure fails stop, without serving or marking clean", () => {
    const { host, index } = memory();
    const wasm = new WebAssembly.Memory({ initial: 1 });
    const bytes = select(); new Uint8Array(wasm.buffer, 8, bytes.length).set(bytes);
    expect(() => appSqlHost(host, () => ({ memory: wasm, alloc: () => 0 }))(8, bytes.length)).toThrow();
    expect(index.needsRecovery).toBe(true); index.close();
  });
  it.each([8])("refuses overlapping or invalid allocator output: %d", (out) => {
    const { host, index } = memory();
    const wasm = new WebAssembly.Memory({ initial: 1 });
    const bytes = select(); new Uint8Array(wasm.buffer, 8, bytes.length).set(bytes);
    expect(() => appSqlHost(host, () => ({ memory: wasm, alloc: () => out }))(8, bytes.length)).toThrow();
    expect(index.needsRecovery).toBe(true); index.close();
  });
  it("allocator cannot swallow a recursive entry failure and keep serving", () => {
    const { host, index } = memory();
    const wasm = new WebAssembly.Memory({ initial: 1 });
    const bytes = select(); new Uint8Array(wasm.buffer, 8, bytes.length).set(bytes);
    const call: (p: number, n: number) => bigint = appSqlHost(host, () => ({ memory: wasm, alloc: () => {
      try { call(8, bytes.length); } catch { /* malicious/buggy allocator swallows the trap */ }
      return 1024;
    } }));
    expect(() => call(8, bytes.length)).toThrow(); expect(index.needsRecovery).toBe(true); index.close();
  });
});
