/**
 * `host_sql`: file's bounded binary index ABI (`mdbn_store_file::index_codec`,
 * file binary index ABI) on the DO's SQLite.
 *
 * Little endian; every message starts `MDBIDX\0\x01` and an operation byte.
 * Requests: 0 Run (mode, statements), 1 Reset. Replies: 2 Results, 3 Error, 4 ResetOk.
 * Values: Null0, Integer1 (i64), Real2 (f64), Text3, Blob4.
 *
 * Numbers: DO bindings and cursors carry JS numbers. Integers outside ±2^53 are
 * refused in both directions. Type evidence: the shared SqlStore schema has no REAL
 * columns and binds no REAL values, so an integral result is INTEGER and any
 * non-integral number (or a REAL parameter) is refused as unexpected.
 *
 * A Run in transaction mode executes inside `transactionSync` (atomic). Results are
 * collected synchronously; nothing is retained across calls. Over the 4 MiB / 4,096
 * row budgets the reply is a typed Full error, never a truncated result.
 */
const MAGIC = [0x4d, 0x44, 0x42, 0x49, 0x44, 0x58, 0x00, 0x01];
const MAX_BYTES = 4 << 20;
const MAX_ROWS = 4096;
const MAX_PARAMS = 100;
const MAX_SQL = 100 << 10;
const MAX_STATEMENTS = 16_384;
const MAX_VALUES = 131_072;
const MAX_COLUMNS = 100;
const STATEMENT_HEADER_BYTES = 4 + 8 + 8 + 4;
const RESOURCE_METADATA = "SELECT path, length(CAST(doc AS BLOB)) FROM st_res WHERE (?1 IS NULL OR path > ?1) ORDER BY path LIMIT ?2";
const RESOURCE_METADATA_FIRST = "SELECT path, octet_length(doc) FROM st_res WHERE ?1 IS NULL ORDER BY path LIMIT ?2";
const RESOURCE_METADATA_AFTER = "SELECT path, octet_length(doc) FROM st_res WHERE path > ?1 ORDER BY path LIMIT ?2";

// SqlStore::resource_paths_page bounds the projected path before Rust copies it.
const PATH_COLUMNS = "SELECT CASE WHEN typeof(path) = 'text' AND length(CAST(path AS BLOB)) <= 4096 THEN path ELSE NULL END, CASE WHEN typeof(path) = 'text' THEN length(CAST(path AS BLOB)) ELSE NULL END FROM st_res";
const PATH_PAGE = PATH_COLUMNS + " WHERE (?1 IS NULL OR path > ?1) AND (?2 IS NULL OR substr(path, 1, length(?2)) = ?2) ORDER BY path LIMIT ?3";
// The host reads cursor.columnNames for its count. Short aliases avoid
// materializing both SQL expressions as JS strings on each page.
const ALL_PATH_COLUMNS = "SELECT CASE WHEN typeof(path) = 'text' AND octet_length(path) <= 4096 THEN path END AS p, " +
  "CASE WHEN typeof(path) = 'text' THEN octet_length(path) END AS n FROM st_res";
const PATH_FIRST = ALL_PATH_COLUMNS + " ORDER BY path LIMIT ?";
const PATH_AFTER = ALL_PATH_COLUMNS + " WHERE path > ? ORDER BY path LIMIT ?";
// In the binary path index, replacing the final slash with the next ASCII
// byte gives the exclusive upper bound for the entire folder.
const FOLDER_COLUMNS = PATH_COLUMNS.replaceAll("length(CAST(path AS BLOB))", "octet_length(path)");
const FOLDER_END = " AND path < (substr(?2, 1, length(?2) - 1) || '0') ORDER BY path LIMIT ?3";
const FOLDER_FIRST = FOLDER_COLUMNS + " WHERE path >= ?2" + FOLDER_END;
const FOLDER_AFTER = FOLDER_COLUMNS + " WHERE path > ?1" + FOLDER_END;

type Ex = { memory: WebAssembly.Memory; alloc(n: number): number };
type Val = null | number | string | ArrayBuffer;

class Fail extends Error {
  constructor(readonly kind: number, msg: string, readonly stmt?: number) {
    super(msg);
  }
}
const SQL = 0, FULL = 2, OTHER = 4;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class Reader {
  private off = 0;
  private view: DataView;
  constructor(private b: Uint8Array) {
    this.view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  need(n: number) {
    if (this.off + n > this.b.length) throw new Fail(OTHER, "truncated request");
  }
  u8() { this.need(1); return this.b[this.off++]!; }
  u32() { this.need(4); const v = this.view.getUint32(this.off, true); this.off += 4; return v; }
  i64() { this.need(8); const v = this.view.getBigInt64(this.off, true); this.off += 8; return v; }
  bytes(n: number) { this.need(n); const v = this.b.subarray(this.off, this.off + n); this.off += n; return v; }
  str(max: number) {
    const n = this.u32();
    if (n > max) throw new Fail(FULL, "string over budget");
    return decoder.decode(this.bytes(n));
  }
  end() { if (this.off !== this.b.length) throw new Fail(OTHER, "trailing bytes"); }
}

const utf8 = new TextEncoder();

/** One bounded reply buffer. Offsets remain valid when it grows. */
class Writer {
  private buffer = new Uint8Array(64);
  private view = new DataView(this.buffer.buffer);
  private length = 0;

  reserve(n: number) {
    const offset = this.length;
    const end = offset + n;
    if (end > MAX_BYTES) throw new Fail(FULL, "reply over budget");
    if (end > this.buffer.length) {
      const capacity = Math.min(MAX_BYTES, Math.max(end, this.buffer.length * 2));
      const next = new Uint8Array(capacity);
      next.set(this.buffer.subarray(0, offset));
      this.buffer = next;
      this.view = new DataView(next.buffer);
    }
    this.length = end;
    return offset;
  }
  u8(v: number) { const at = this.reserve(1); this.buffer[at] = v; }
  u32(v: number) { const at = this.reserve(4); this.view.setUint32(at, v, true); }
  i64(v: bigint) { const at = this.reserve(8); this.view.setBigInt64(at, v, true); }
  bytes(b: Uint8Array) {
    this.u32(b.length);
    const at = this.reserve(b.length);
    this.buffer.set(b, at);
  }
  // The cursor supplies the value count and SQLite change information only
  // after iteration. Fill its reserved statement header in the same buffer.
  statementHeader(at: number, columns: number, changes: number, rowid: number, count: number) {
    this.view.setUint32(at, columns, true);
    this.view.setBigUint64(at + 4, BigInt(changes), true);
    this.view.setBigInt64(at + 12, BigInt(rowid), true);
    this.view.setUint32(at + 20, count, true);
  }
  value(v: Val) {
    if (v === null) return this.u8(0);
    if (typeof v === "number") {
      if (!Number.isInteger(v)) throw new Fail(SQL, "unexpected REAL result");
      if (!Number.isSafeInteger(v)) throw new Fail(SQL, "integer beyond 2^53");
      this.u8(1);
      return this.i64(BigInt(v));
    }
    if (typeof v === "string") {
      this.u8(3);
      const prefix = this.reserve(4);
      // One byte per UTF-16 code unit is a lower bound. Use all spare
      // capacity before growing for a multibyte suffix.
      const start = this.reserve(v.length);
      const { read, written } = utf8.encodeInto(v, this.buffer.subarray(start));
      this.length = start + written;
      if (read < v.length) {
        const suffix = utf8.encode(v.slice(read));
        const at = this.reserve(suffix.length);
        this.buffer.set(suffix, at);
      }
      this.view.setUint32(prefix, this.length - start, true);
      return;
    }
    this.u8(4);
    this.bytes(new Uint8Array(v));
  }
  done() {
    return this.buffer.subarray(0, this.length);
  }
}

function readValue(r: Reader): Val {
  switch (r.u8()) {
    case 0: return null;
    case 1: {
      const v = r.i64();
      if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) throw new Fail(SQL, "integer beyond 2^53");
      return Number(v);
    }
    case 2: throw new Fail(SQL, "unexpected REAL parameter");
    case 3: return r.str(MAX_BYTES);
    case 4: return r.bytes(r.u32()).slice().buffer;
    default: throw new Fail(OTHER, "unknown value tag");
  }
}

function header(w: Writer, op: number) {
  for (const b of MAGIC) w.u8(b);
  w.u8(op);
}

function error(e: unknown): Uint8Array {
  const w = new Writer();
  header(w, 3);
  const f = e instanceof Fail ? e : new Fail(/SQLITE_FULL|storage limit|exceeded/i.test(String(e)) ? FULL : SQL, String(e));
  w.u8(f.kind);
  if (f.stmt === undefined) w.u8(0);
  else { w.u8(1); w.u32(f.stmt); }
  w.bytes(utf8.encode(f.message.slice(0, 512)));
  return w.done();
}

/** DO SQLite rejects file-header PRAGMA user_version (SQLITE_AUTH). Map the
 * store's canonical version statements to its own SQL namespace, not a guessed
 * zero after an error. The setter shares the caller's migration transaction.
 * A read of an unversioned cache does no DDL; an existing bad row stays bad. */
function execIndexStatement(storage: DurableObjectStorage, stmt: { sql: string; params: Val[] }, transactional: boolean) {
  if (stmt.params.length === 0 && stmt.sql === "PRAGMA user_version") {
    const exists = storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='st_schema'").toArray().length === 1;
    return storage.sql.exec(exists ? "SELECT v AS user_version FROM st_schema WHERE k=0" : "SELECT 0 AS user_version");
  }
  const version = stmt.params.length === 0 ? /^PRAGMA user_version=(0|[1-9][0-9]*)$/.exec(stmt.sql) : null;
  if (version) {
    const value = Number(version[1]);
    if (!Number.isSafeInteger(value) || value > 0x7fff_ffff) throw new Fail(SQL, "invalid schema version");
    const stamp = () => {
      storage.sql.exec("CREATE TABLE IF NOT EXISTS st_schema(k INTEGER PRIMARY KEY CHECK(k=0), v INTEGER NOT NULL)");
      return storage.sql.exec("INSERT INTO st_schema(k,v) VALUES(0,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", value);
    };
    return transactional ? stamp() : storage.transactionSync(stamp);
  }
  // SqlStore::resources sends one statement shape for both pages. With a
  // bound cursor, the optional OR makes SQLite scan the skipped prefix again.
  // Specialize just this statement so SQLite can seek the path primary key.
  // octet_length reads the byte length directly from the stored column metadata.
  if (stmt.sql === RESOURCE_METADATA && stmt.params.length === 2) {
    const [after, limit] = stmt.params;
    if (after === null) return storage.sql.exec(RESOURCE_METADATA_FIRST, after, limit);
    if (typeof after === "string") return storage.sql.exec(RESOURCE_METADATA_AFTER, after, limit);
  }
  if (stmt.sql === PATH_PAGE && stmt.params.length === 3) {
    const [after, folder, limit] = stmt.params;
    // SQLite length() stops at NUL. Keep unusual bindings on the original SQL.
    if (typeof folder === "string" && folder.endsWith("/") && !folder.includes("\0")) {
      if (after === null || (typeof after === "string" && after.startsWith(folder))) {
        return storage.sql.exec(after === null ? FOLDER_FIRST : FOLDER_AFTER,
          after, folder, limit);
      }
    }
    if (folder === null) {
      if (after === null) return storage.sql.exec(PATH_FIRST, limit);
      if (typeof after === "string") return storage.sql.exec(PATH_AFTER, after, limit);
    }
  }
  return storage.sql.exec(stmt.sql, ...stmt.params);
}

/** Fixed statement shape only: a budget failure names the read, never its values. */
function budgetLine(e: Fail, sql: string | undefined): string {
  const verb = sql?.match(/^\s*(SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i)?.[1]?.toLowerCase() ?? null;
  const table = sql?.match(/\b(?:FROM|INTO|UPDATE)\s+"?(st_[A-Za-z0-9_]+)/i)?.[1] ?? null;
  return JSON.stringify({ event: "hosted_sql_budget", reason: e.message, verb, table });
}

export function runIndex(storage: DurableObjectStorage, request: Uint8Array): Uint8Array {
  let stmts: { sql: string; params: Val[] }[] = [];
  let at: number | undefined;
  try {
    if (request.length > MAX_BYTES) throw new Fail(FULL, "request over budget");
    const r = new Reader(request);
    for (const b of MAGIC) if (r.u8() !== b) throw new Fail(OTHER, "bad magic or version");
    const op = r.u8();
    if (op === 1) {
      r.end();
      const names = storage.sql
        // A virtual table first: it drops its shadow tables, which refuse a
        // direct DROP.
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'st\\_%' ESCAPE '\\' ORDER BY sql LIKE 'CREATE VIRTUAL TABLE%' DESC")
        .toArray()
        .map((x) => x.name)
        .filter((n) => /^st_[A-Za-z0-9_]+$/.test(n));
      storage.transactionSync(() => {
        for (const n of names) storage.sql.exec(`DROP TABLE IF EXISTS "${n}"`);
      });
      const w = new Writer();
      header(w, 4);
      return w.done();
    }
    if (op !== 0) throw new Fail(OTHER, "unknown operation");
    const mode = r.u8();
    if (mode > 1) throw new Fail(OTHER, "unknown mode");
    const count = r.u32();
    if (count > MAX_STATEMENTS) throw new Fail(FULL, "too many statements");
    let paramValues = 0;
    for (let i = 0; i < count; i++) {
      const sql = r.str(MAX_SQL);
      const n = r.u32();
      if (n > MAX_PARAMS) throw new Fail(FULL, "too many parameters", i);
      if ((paramValues += n) > MAX_VALUES) throw new Fail(FULL, "too many values", i);
      const params: Val[] = [];
      for (let j = 0; j < n; j++) params.push(readValue(r));
      stmts.push({ sql, params });
    }
    r.end();
    // Validated in full before any SQL runs.
    const w = new Writer();
    header(w, 2);
    w.u32(stmts.length);
    let rows = 0, values = 0;
    const run = () => {
      stmts.forEach((s, i) => {
        at = i;
        let cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
        try {
          cursor = execIndexStatement(storage, s, mode === 0);
        } catch (e) {
          throw new Fail(SQL, String(e), i);
        }
        const columns = cursor.columnNames.length;
        if (columns > MAX_COLUMNS) throw new Fail(FULL, "too many columns", i);
        // Encode while iterating: the shared budget stops a large result long
        // before it is materialized.
        const headerOffset = w.reserve(STATEMENT_HEADER_BYTES);
        let count = 0;
        for (const row of cursor.raw()) {
          if (++rows > MAX_ROWS) throw new Fail(FULL, "rows over budget", i);
          for (const v of row) {
            if (++values > MAX_VALUES) throw new Fail(FULL, "too many values", i);
            w.value(v as Val);
            count++;
          }
        }
        const info = storage.sql.exec<{ c: number; r: number }>("SELECT changes() c, last_insert_rowid() r").one();
        if (!Number.isSafeInteger(info.c) || info.c < 0 || !Number.isSafeInteger(info.r)) {
          throw new Fail(OTHER, "unsafe changes/rowid", i);
        }
        w.statementHeader(headerOffset, columns, info.c, info.r, count);
      });
    };
    if (mode === 0) storage.transactionSync(run);
    else run();
    return w.done();
  } catch (e) {
    if (e instanceof Fail && e.kind === FULL) {
      try { console.warn(budgetLine(e, stmts[e.stmt ?? at ?? -1]?.sql)); } catch { /* Logging is not authority. */ }
    }
    return error(e);
  }
}

export function resetIndex(storage: DurableObjectStorage): void {
  const reply = runIndex(storage, Uint8Array.of(...MAGIC, 1));
  if (reply[MAGIC.length] !== 4) throw new Error("hosted index reset failed");
}

export function sqlHost(storage: DurableObjectStorage, ex: () => Ex) {
  return (p: number, n: number): bigint => {
    // runIndex decodes all bindings before executing SQL. The borrowed input
    // is fully consumed before alloc can grow Wasm memory.
    const reply = n > MAX_BYTES ? error(new Fail(FULL, "request over budget"))
      : runIndex(storage, new Uint8Array(ex().memory.buffer, p, n));
    const ptr = ex().alloc(reply.length);
    new Uint8Array(ex().memory.buffer, ptr, reply.length).set(reply);
    return (BigInt(ptr) << 32n) | BigInt(reply.length);
  };
}
