/** Canonical synchronous SQLite batch engine for trusted native Worker hosts.
 * Shared with obsidian-runtime: statement cache, exact i64 values,
 * error classification, bounded results and original _mdbn_host clean flag.
 * Callers choose their original VFS/database and NORMAL or FULL profile.
 * The index remains Disposable; pragmas are not physical-durability proof. */

/** `SqlValue`. Integers are `bigint` (SQLite's 64-bit range). */
export type SqlValue =
  | { readonly kind: "Null" }
  | { readonly kind: "Integer"; readonly value: bigint }
  | { readonly kind: "Real"; readonly value: number }
  | { readonly kind: "Text"; readonly value: string }
  | { readonly kind: "Blob"; readonly value: Uint8Array };

/** `Stmt`. */
export interface Stmt {
  readonly sql: string;
  readonly params: readonly SqlValue[];
}

/** `Batch`. */
export interface Batch {
  readonly mode: "Transaction" | "Autocommit";
  readonly stmts: readonly Stmt[];
}

interface ValidatedPacket {
  readonly view: DataView;
  /** Each offset follows the statement's validated u32 parameter count. */
  readonly offsets: Uint32Array;
  readonly hasPayload: boolean;
}

// Only the binary decoder registers batches. A Batch crossing the public run
// boundary cannot supply byte offsets or a pointer into SQLite memory.
export const validatedPackets = new WeakMap<Batch, ValidatedPacket>();

/** `StmtResult`. */
export interface StmtResult {
  readonly columns: number;
  readonly values: SqlValue[];
  readonly changes: bigint;
  readonly lastInsertRowid: bigint;
}

// The encoder can allocate once for this exact result. It still validates the
// envelope independently, including output from an observing or test host.
export const resultByteLengths = new WeakMap<StmtResult[], number>();

/** Optional app binary transport result envelope; enforced during row iteration. */
export interface IndexResultLimits {
  readonly maxBytes: number;
  readonly maxRows: number;
  readonly maxValues: number;
  readonly maxColumns: number;
}

/** `IndexErrorKind`. */
export type IndexErrorKind = "Corrupt" | "Full" | "Busy" | "Sql" | "Other";

/** `IndexError`. */
export class IndexError extends Error {
  constructor(
    readonly kind: IndexErrorKind,
    readonly detail: string,
    readonly stmt: number | null = null,
  ) {
    super(`${kind}${stmt === null ? "" : `@${stmt}`}(${detail})`);
    this.name = "IndexError";
  }
}

/** `IndexInfo`. */
export interface IndexInfo {
  readonly durability: "Durable" | "Disposable";
  readonly opened: "Fresh" | "Existing" | "Unclean";
  readonly sqliteVersion: number;
  /** `navigator.storage.estimate()` reported implausible usage (quota sanity check). */
  readonly quotaSuspect: boolean;
}

// ---- the subset of sqlite-wasm used -------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
type Sqlite3 = any;
type DB = any;
type PreparedStmt = any;

const textEncoder = new TextEncoder();
const SQLITE_INTEGER = 1;
const SQLITE_FLOAT = 2;
const SQLITE_TEXT = 3;
const SQLITE_BLOB = 4;
const SQLITE_NULL = 5;
const SQLITE_ROW = 100;
const SQLITE_DONE = 101;

/** Map an exception from sqlite-wasm (or OPFS) to an `IndexError`. */
export function classifyError(e: unknown, stmt: number | null = null): IndexError {
  if (e instanceof IndexError) return e;
  const name = (e as { name?: string })?.name ?? "";
  const msg = e instanceof Error ? e.message : String(e);
  const rc = (e as { resultCode?: number })?.resultCode;
  const primary = typeof rc === "number" ? rc & 0xff : null;
  if (name === "QuotaExceededError" || /quota/i.test(msg) || primary === 13) return new IndexError("Full", msg, stmt);
  if (primary === 11 || primary === 26 || /malformed|not a database|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(msg)) return new IndexError("Corrupt", msg, stmt);
  if (name === "NoModificationAllowedError" || primary === 5 || primary === 6 || /SQLITE_BUSY|SQLITE_LOCKED|NoModificationAllowed/i.test(msg)) return new IndexError("Busy", msg, stmt);
  if (primary === 1 || primary === 19 || primary === 20 || primary === 25 || /SQLITE_ERROR|SQLITE_CONSTRAINT|syntax/i.test(msg)) return new IndexError("Sql", msg, stmt);
  return new IndexError("Other", msg, stmt);
}

/** Never turn an already-rounded JS number into a purported exact SQLite integer. */
function exactInteger(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  throw new IndexError("Other", "SQLite integer is not losslessly represented");
}

/** Host bookkeeping, outside the store's schema: the clean-shutdown flag. */
const HOST_TABLE = "CREATE TABLE IF NOT EXISTS _mdbn_host(k TEXT PRIMARY KEY, v) WITHOUT ROWID";

/** One open index database. Synchronous, as `IndexStorage` is. */
export class SqliteIndex {
  private readonly cache = new Map<string, PreparedStmt>();
  private closed = false;

  constructor(
    private readonly sqlite3: Sqlite3,
    private readonly db: DB,
    readonly info: IndexInfo,
  ) {}

  /**
   * Open `db` (already constructed on the right VFS): apply the pragmas, read and
   * set the clean-shutdown flag.
   */
  static open(sqlite3: Sqlite3, db: DB, opts: { pragmas?: boolean; quotaSuspect?: boolean; synchronous?: "NORMAL" | "FULL"; verifyPragmas?: boolean } = {}): SqliteIndex {
    try {
      const synchronous = opts.synchronous ?? "NORMAL";
      if (synchronous !== "NORMAL" && synchronous !== "FULL") throw new IndexError("Other", "unsupported synchronous profile");
      if (opts.pragmas !== false) {
        db.exec("PRAGMA page_size=32768");
        db.exec("PRAGMA locking_mode=EXCLUSIVE");
        db.exec("PRAGMA journal_mode=WAL");
        db.exec(`PRAGMA synchronous=${synchronous}`);
        if (synchronous === "FULL") {
          // SQLite keeps the stored page size on reopen. The 10k indexed open
          // uses an 11 MiB pager with 32 KiB pages and a 16 MiB WAL checkpoint.
          const pageSize = db.selectValue("PRAGMA page_size");
          if (pageSize === 32768) {
            db.exec("PRAGMA cache_size=-11264; PRAGMA wal_autocheckpoint=512");
          } else {
            // Keep the previous profile for other layouts. A small cache on
            // 64 KiB pages amplifies OPFS reads during projection.
            db.exec("PRAGMA cache_size=-65536");
            db.exec(`PRAGMA wal_autocheckpoint=${pageSize === 65536 ? 2048 : 4096}`);
          }
        }
      }
      if (opts.verifyPragmas && (
        String(db.selectValue("PRAGMA locking_mode")).toLowerCase() !== "exclusive" ||
        String(db.selectValue("PRAGMA journal_mode")).toLowerCase() !== "wal" ||
        db.selectValue("PRAGMA synchronous") !== (synchronous === "FULL" ? 2 : 1)
      )) throw new IndexError("Other", "SQLite did not apply the requested storage profile");
      const hadHost = db.selectValue("SELECT count(*) FROM sqlite_master WHERE name='_mdbn_host'") > 0;
      const tables = db.selectValue("SELECT count(*) FROM sqlite_master") as number;
      db.exec(HOST_TABLE);
      let opened: IndexInfo["opened"] = "Fresh";
      if (hadHost) {
        const clean = db.selectValue("SELECT v FROM _mdbn_host WHERE k='clean'");
        opened = clean === 1 ? "Existing" : "Unclean";
      } else if (tables > 0) {
        opened = "Unclean"; // tables but no flag: treat as untrusted
      }
      db.exec("INSERT OR REPLACE INTO _mdbn_host(k, v) VALUES ('clean', 0)");
      return new SqliteIndex(sqlite3, db, {
        durability: "Disposable",
        opened,
        sqliteVersion: sqlite3.capi.sqlite3_libversion_number(),
        quotaSuspect: opts.quotaSuspect ?? false,
      });
    } catch (e) {
      throw classifyError(e);
    }
  }

  private prepare(sql: string): PreparedStmt {
    let st = this.cache.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      this.cache.set(sql, st);
    }
    return st;
  }

  private statementBuffer(params: readonly SqlValue[]): number {
    let bytes = 0;
    for (const p of params) {
      if (p.kind === "Blob") bytes += Math.max(1, p.value.byteLength);
      if (p.kind === "Text") bytes += Math.max(1, p.value.length * 3);
    }
    return bytes ? this.sqlite3.wasm.alloc(bytes) : 0;
  }

  private bind(st: PreparedStmt, params: readonly SqlValue[], buffer: number): void {
    const pointer = st.pointer;
    const wasm = this.sqlite3.wasm;
    let offset = buffer;
    for (let i = 0; i < params.length; i++) {
      const p = params[i]!;
      const idx = i + 1;
      let rc: number;
      switch (p.kind) {
        case "Null":
          rc = wasm.exports.sqlite3_bind_null(pointer, idx);
          break;
        case "Integer":
          // Let the OO1 binder report integers outside SQLite's signed range.
          if (BigInt.asIntN(64, p.value) !== p.value) {
            st.bind(idx, p.value);
            continue;
          }
          rc = wasm.exports.sqlite3_bind_int64(pointer, idx, p.value);
          break;
        case "Real":
          st.bind(idx, p.value);
          continue;
        case "Text": {
          const target = wasm.heap8u().subarray(offset, offset + p.value.length * 3);
          const { written } = textEncoder.encodeInto(p.value, target);
          rc = wasm.exports.sqlite3_bind_text(pointer, idx, offset, written, 0);
          offset += Math.max(1, written);
          break;
        }
        case "Blob":
          wasm.heap8u().set(p.value, offset);
          rc = wasm.exports.sqlite3_bind_blob(pointer, idx, offset, p.value.length, 0);
          offset += Math.max(1, p.value.length);
          break;
      }
      if (rc) this.db.checkRc(rc);
    }
  }

  private bindPacket(st: PreparedStmt, packet: ValidatedPacket, i: number, base: number): void {
    const raw = this.sqlite3.wasm.exports;
    const pointer = st.pointer, view = packet.view;
    let at = packet.offsets[i]!;
    const count = view.getUint32(at - 4, true);
    for (let idx = 1; idx <= count; idx++) {
      const tag = view.getUint8(at++);
      let rc: number;
      switch (tag) {
        case 0: rc = raw.sqlite3_bind_null(pointer, idx); break;
        case 1:
          rc = raw.sqlite3_bind_int64(pointer, idx, view.getBigInt64(at, true));
          at += 8;
          break;
        case 2:
          // Preserve the ordinary engine's OO1 number binding semantics.
          st.bind(idx, view.getFloat64(at, true));
          at += 8;
          continue;
        case 3:
        case 4: {
          const length = view.getUint32(at, true);
          at += 4;
          rc = tag === 3
            ? raw.sqlite3_bind_text(pointer, idx, base + at, length, 0)
            : raw.sqlite3_bind_blob(pointer, idx, base + at, length, 0);
          at += length;
          break;
        }
        default: throw new IndexError("Other", "invalid tag in validated packet");
      }
      if (rc) this.db.checkRc(rc);
    }
  }

  private column(pointer: number, i: number, tag: number, addBytes: (n: number) => void): SqlValue {
    const raw = this.sqlite3.wasm.exports;
    switch (tag) {
      case SQLITE_NULL:
        addBytes(1);
        return { kind: "Null" };
      case SQLITE_INTEGER:
        addBytes(9);
        return { kind: "Integer", value: exactInteger(raw.sqlite3_column_int64(pointer, i)) };
      case SQLITE_FLOAT:
        addBytes(9);
        return { kind: "Real", value: raw.sqlite3_column_double(pointer, i) };
      case SQLITE_TEXT:
        addBytes(5 + raw.sqlite3_column_bytes(pointer, i));
        return { kind: "Text", value: this.sqlite3.capi.sqlite3_column_text(pointer, i) };
      case SQLITE_BLOB: {
        const length = raw.sqlite3_column_bytes(pointer, i);
        addBytes(5 + length);
        const start = raw.sqlite3_column_blob(pointer, i);
        if (length && !start) throw new IndexError("Other", "SQLite blob unavailable");
        return { kind: "Blob", value: this.sqlite3.wasm.heap8u().slice(start, start + length) };
      }
      default:
        throw new IndexError("Other", "unknown SQLite value type");
    }
  }

  /** `IndexStorage::run`. */
  run(batch: Batch, limits?: IndexResultLimits): StmtResult[] {
    if (this.closed) throw new IndexError("Other", "index closed");
    const packet = validatedPackets.get(batch);
    if (!packet?.hasPayload) return this.runBatch(batch, limits, packet);

    const wasm = this.sqlite3.wasm;
    const view = packet.view;
    // One extra byte keeps a trailing empty payload inside the allocation.
    const buffer: number = wasm.alloc(view.byteLength + 1);
    try {
      wasm.heap8u().set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength), buffer);
      return this.runBatch(batch, limits, packet, buffer);
    } finally {
      wasm.dealloc(buffer);
    }
  }

  private runBatch(batch: Batch, limits?: IndexResultLimits, packet?: ValidatedPacket, packetBase = 0): StmtResult[] {
    const raw = this.sqlite3.wasm.exports;
    const tx = batch.mode === "Transaction";
    const out: StmtResult[] = [];
    let rows = 0, valueCount = 0, bytes = 13;
    const addBytes = (n: number): void => {
      if (!limits) return;
      if (!Number.isSafeInteger(n) || n < 0 || n > limits.maxBytes - bytes) throw new IndexError("Full", "index reply byte budget exceeded");
      bytes += n;
    };
    if (limits && ([limits.maxBytes, limits.maxRows, limits.maxValues, limits.maxColumns].some((n) => !Number.isSafeInteger(n) || n < 0) || limits.maxBytes < bytes)) {
      throw new IndexError("Full", "invalid index reply budget");
    }
    if (tx) {
      try {
        this.db.exec("BEGIN IMMEDIATE");
      } catch (e) {
        throw classifyError(e);
      }
    }
    for (let i = 0; i < (packet?.offsets.length ?? batch.stmts.length); i++) {
      const s = batch.stmts[i]!;
      try {
        const st = this.prepare(s.sql);
        const pointer = st.pointer;
        // Clear SQLITE_STATIC references before releasing either binding buffer.
        let buffer = 0;
        try {
          if (packet) {
            this.bindPacket(st, packet, i, packetBase);
          } else {
            const params = s.params;
            buffer = this.statementBuffer(params);
            this.bind(st, params, buffer);
          }
          const columns = raw.sqlite3_column_count(pointer) as number;
          if (limits && (!Number.isSafeInteger(columns) || columns < 0 || columns > limits.maxColumns)) {
            throw new IndexError("Full", "index reply column budget exceeded");
          }
          addBytes(24);
          const values: SqlValue[] = [];
          let rc: number;
          while ((rc = raw.sqlite3_step(pointer)) === SQLITE_ROW) {
            if (limits && ++rows > limits.maxRows) throw new IndexError("Full", "index reply row budget exceeded");
            for (let c = 0; c < columns; c++) {
              if (limits && ++valueCount > limits.maxValues) throw new IndexError("Full", "index reply value budget exceeded");
              const tag = raw.sqlite3_column_type(pointer, c);
              values.push(this.column(pointer, c, tag, addBytes));
            }
          }
          if (rc !== SQLITE_DONE) this.db.checkRc(rc);
          out.push({
            columns,
            values,
            changes: exactInteger(raw.sqlite3_changes(this.db.pointer)),
            lastInsertRowid: exactInteger(raw.sqlite3_last_insert_rowid(this.db.pointer)),
          });
        } finally {
          try {
            const clear = raw.sqlite3_clear_bindings(pointer);
            const reset = raw.sqlite3_reset(pointer);
            if (clear || reset) this.db.checkRc(clear || reset);
          } finally {
            if (buffer) this.sqlite3.wasm.dealloc(buffer);
          }
        }
      } catch (e) {
        if (tx) {
          try {
            this.db.exec("ROLLBACK");
          } catch {
            /* already rolled back */
          }
        }
        throw classifyError(e, i);
      }
    }
    if (tx) {
      try {
        this.db.exec("COMMIT");
      } catch (e) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          /* ignore */
        }
        throw classifyError(e);
      }
    }
    if (limits) resultByteLengths.set(out, bytes);
    return out;
  }

  /** Finalize statements and close. A fenced/uncertain handle must not be marked clean. */
  close(opts: { markClean?: boolean } = {}): void {
    if (this.closed) return;
    this.closed = true;
    for (const st of this.cache.values()) {
      try {
        st.finalize();
      } catch {
        /* ignore */
      }
    }
    this.cache.clear();
    if (opts.markClean !== false) {
      try {
        this.db.exec("INSERT OR REPLACE INTO _mdbn_host(k, v) VALUES ('clean', 1)");
      } catch {
        /* best effort: next open reports Unclean */
      }
    }
    this.db.close();
  }
}

