import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { beforeAll, describe, expect, it } from "vitest";
import { classifyError, IndexError, SqliteIndex, type SqlValue } from "../src/app-storage/sqlite-index.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let sqlite3: any;
beforeAll(async () => {
  sqlite3 = await (sqlite3InitModule as unknown as (o: object) => Promise<unknown>)({ print: () => {}, printErr: () => {} });
});
const I = (v: number | bigint): SqlValue => ({ kind: "Integer", value: BigInt(v) });
const T = (value: string): SqlValue => ({ kind: "Text", value });

function mem() {
  const db = new sqlite3.oo1.DB(":memory:");
  return { db, index: SqliteIndex.open(sqlite3, db, { pragmas: false }) };
}

describe("SqliteIndex (IndexStorage)", () => {
  it("runs batches with typed values, 64-bit integers and blobs", () => {
    const { index } = mem();
    expect(index.info.opened).toBe("Fresh");
    const r = index.run({
      mode: "Transaction",
      stmts: [
        { sql: "CREATE TABLE t(a INTEGER, b TEXT, c BLOB, d REAL)", params: [] },
        { sql: "INSERT INTO t VALUES (?, ?, ?, ?)", params: [I(2n ** 62n), T("héllo"), { kind: "Blob", value: new Uint8Array([1, 2, 3]) }, { kind: "Real", value: 1.5 }] },
        { sql: "INSERT INTO t VALUES (?, ?, NULL, NULL)", params: [I(-7), T("x")] },
      ],
    });
    expect(r[1]!.changes).toBe(1n);
    expect(r[2]!.lastInsertRowid).toBe(2n);
    const q = index.run({ mode: "Autocommit", stmts: [{ sql: "SELECT a, b, c, d FROM t ORDER BY rowid", params: [] }] });
    expect(q[0]!.columns).toBe(4);
    expect(q[0]!.values).toEqual([I(2n ** 62n), T("héllo"), { kind: "Blob", value: new Uint8Array([1, 2, 3]) }, { kind: "Real", value: 1.5 }, I(-7), T("x"), { kind: "Null" }, { kind: "Null" }]);
  });

  it("clears borrowed text and blob bindings on reuse and after a failed bind", () => {
    const { index } = mem();
    const blob = (values: number[]): SqlValue => ({ kind: "Blob", value: Uint8Array.from(values) });
    const sql = "SELECT ?, ?, ?";
    const run = (params: SqlValue[]) => index.run({ mode: "Autocommit", stmts: [{ sql, params }] })[0]!.values;
    expect(run([blob([1, 2]), blob([]), blob([3])])).toEqual([blob([1, 2]), blob([]), blob([3])]);
    expect(run([T(""), blob([]), T("𝄞雪")])).toEqual([T(""), blob([]), T("𝄞雪")]);
    expect(() => run([blob([]), blob([4]), blob([]), blob([5])])).toThrow(IndexError);
    expect(run([blob([6])])).toEqual([blob([6]), { kind: "Null" }, { kind: "Null" }]);
    index.close();
  });

  it("rolls the whole transaction back on a failing statement and names it", () => {
    const { index } = mem();
    index.run({ mode: "Transaction", stmts: [{ sql: "CREATE TABLE u(k INTEGER PRIMARY KEY)", params: [] }] });
    let err: IndexError | null = null;
    try {
      index.run({
        mode: "Transaction",
        stmts: [
          { sql: "INSERT INTO u VALUES (1)", params: [] },
          { sql: "INSERT INTO u VALUES (1)", params: [] },
        ],
      });
    } catch (e) {
      err = e as IndexError;
    }
    expect(err).toMatchObject({ kind: "Sql", stmt: 1 });
    expect(index.run({ mode: "Autocommit", stmts: [{ sql: "SELECT count(*) FROM u", params: [] }] })[0]!.values).toEqual([I(0)]);
  });

  it("detects an unclean shutdown and a clean one", () => {
    const db = new sqlite3.oo1.DB(":memory:");
    SqliteIndex.open(sqlite3, db, { pragmas: false }); // never closed
    expect(SqliteIndex.open(sqlite3, db, { pragmas: false }).info.opened).toBe("Unclean");
    db.exec("UPDATE _mdbn_host SET v = 1 WHERE k = 'clean'"); // what close() writes
    expect(SqliteIndex.open(sqlite3, db, { pragmas: false }).info.opened).toBe("Existing");
  });

  it("classifies errors the store branches on", () => {
    expect(classifyError(Object.assign(new Error("QuotaExceededError"), { name: "QuotaExceededError" })).kind).toBe("Full");
    expect(classifyError(Object.assign(new Error("x"), { resultCode: 11 })).kind).toBe("Corrupt");
    expect(classifyError(new Error("database disk image is malformed")).kind).toBe("Corrupt");
    expect(classifyError(Object.assign(new Error("in use"), { name: "NoModificationAllowedError" })).kind).toBe("Busy");
    expect(classifyError(Object.assign(new Error("x"), { resultCode: 13 })).kind).toBe("Full");
  });

});
