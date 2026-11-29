// Unit tests of the DO host side of file's binary index ABI, over a fake storage.
// Run: node --experimental-transform-types --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { runIndex, sqlHost } from "../src/sql.ts";

const MAGIC = [0x4d, 0x44, 0x42, 0x49, 0x44, 0x58, 0x00, 0x01];

function req(stmts, mode = 0) {
  const out = [...MAGIC, 0, mode];
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); out.push(...b); };
  u32(stmts.length);
  for (const [sql, params] of stmts) {
    const s = Buffer.from(sql); u32(s.length); out.push(...s);
    u32(params.length);
    for (const p of params) {
      if (p === null) out.push(0);
      else if (typeof p === "bigint") { out.push(1); const b = Buffer.alloc(8); b.writeBigInt64LE(p); out.push(...b); }
      else if (typeof p === "number") { out.push(2); const b = Buffer.alloc(8); b.writeDoubleLE(p); out.push(...b); }
      else { out.push(3); const t = Buffer.from(p); u32(t.length); out.push(...t); }
    }
  }
  return Uint8Array.from(out);
}

function storage(rows, info = { c: 0, r: 0 }) {
  let execs = 0;
  return {
    execs: () => execs,
    transactionSync: (f) => f(),
    sql: {
      exec(sql) {
        execs++;
        if (sql.startsWith("SELECT changes()")) return { one: () => info };
        return { columnNames: rows[0] ? rows[0].map((_, i) => `c${i}`) : [], *raw() { yield* rows; } };
      },
    },
  };
}

const op = (b) => b[8];
const errKind = (b) => b[9];

test("preserves each statement header and mixed typed values across buffer growth", () => {
  const blob = Uint8Array.from({ length: 200 }, (_, i) => i);
  const s = storage([[null, -2, "é", blob.buffer]], { c: 3, r: -1 });
  const out = runIndex(s, req([["SELECT", []], ["SELECT", []]]));
  // Four columns, changes=3, rowid=-1, four values (all little endian).
  const header = Buffer.from("04000000 0300000000000000 ffffffffffffffff 04000000".replaceAll(" ", ""), "hex");
  const values = Buffer.from("00 01feffffffffffffff 0302000000c3a9 04c8000000".replaceAll(" ", ""), "hex");
  assert.deepEqual(Buffer.from(out), Buffer.concat([
    Buffer.from([...MAGIC, 2, 2, 0, 0, 0]), header, values, blob, header, values, blob,
  ]));
});

test("the complete reply fits at exactly 4 MiB and refuses the next byte", () => {
  // Run header (13), one statement header (24), blob tag and length (5).
  const exact = (4 << 20) - 42;
  const read = size => runIndex(storage([[new ArrayBuffer(size)]]), req([["SELECT", []]]));
  const reply = read(exact);
  assert.equal(op(reply), 2);
  assert.equal(reply.length, 4 << 20);
  const over = read(exact + 1);
  assert.equal(op(over), 3);
  assert.equal(errKind(over), 2);
});

test("text cells carry their UTF-8 byte lengths across growth and spare capacity", () => {
  // The initial 64-byte buffer has 22 bytes left for the first cell. Its
  // surrogate pair must move together to the next buffer.
  const cells = ["x".repeat(20) + "🔑", "中", "", "\uFEFFdoc", "\uD800", "a".repeat(1100), "end"];
  const reply = runIndex(storage([cells]), req([["SELECT", []]]));
  assert.equal(op(reply), 2);
  const view = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
  let at = 37;
  for (const cell of cells) {
    assert.equal(reply[at++], 3);
    const expected = new TextEncoder().encode(cell);
    assert.equal(view.getUint32(at, true), expected.length);
    at += 4;
    assert.deepEqual(reply.subarray(at, at + expected.length), expected);
    at += expected.length;
  }
  assert.equal(at, reply.length);
});

test("a multibyte suffix can fill the last reply byte, and the next byte is refused", () => {
  const capacity = (4 << 20) - 42;
  const fits = "a".repeat(capacity - 4) + "🔑";
  assert.equal(runIndex(storage([[fits]]), req([["SELECT", []]])).length, 4 << 20);
  const overflow = runIndex(storage([[fits + "a"]]), req([["SELECT", []]]));
  assert.equal(op(overflow), 3);
  assert.equal(errKind(overflow), 2);
});

test("a malformed request string leaves the next UTF-8 decode independent", () => {
  const bad = req([["SELECT", ["x"]]]);
  bad[bad.length - 1] = 0xc3; // truncated UTF-8 sequence
  const s = storage([]);
  assert.equal(op(runIndex(s, bad)), 3);
  assert.equal(s.execs(), 0);
  let bound;
  const realExec = s.sql.exec;
  s.sql.exec = (sql, ...params) => {
    if (sql === "SELECT") bound = params;
    return realExec(sql, ...params);
  };
  assert.equal(op(runIndex(s, req([["SELECT", ["\uFEFF文", "📝"]]]))), 2);
  assert.deepEqual(bound, ["\uFEFF文", "📝"]);
});

test("a REAL parameter or unsafe integer is refused before any SQL", () => {
  const s = storage([[1]]);
  assert.equal(op(runIndex(s, req([["SELECT", [1.5]]]))), 3);
  assert.equal(op(runIndex(s, req([["SELECT", [2n ** 60n]]]))), 3);
  assert.equal(s.execs(), 0);
});

test("an oversized result is a typed Full error, not an allocation of the whole cursor", () => {
  const big = "x".repeat(1 << 20);
  const rows = Array.from({ length: 6 }, () => [big]);
  const out = runIndex(storage(rows), req([["SELECT", []]]));
  assert.equal(op(out), 3);
  assert.equal(errKind(out), 2);
});

test("a budget refusal logs the read that hit it, never its values", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const big = "x".repeat(1 << 20);
  const rows = Array.from({ length: 6 }, () => [big]);
  const sql = "SELECT doc FROM st_res WHERE path > ?";
  runIndex(storage(rows), req([[sql, ["private/path.md"]]]));
  assert.equal(warn.mock.callCount(), 1);
  const line = warn.mock.calls[0].arguments[0];
  assert.deepEqual(JSON.parse(line), {
    event: "hosted_sql_budget", reason: "reply over budget", verb: "select", table: "st_res",
  });

  runIndex(storage([]), new Uint8Array((4 << 20) + 1));
  assert.deepEqual(JSON.parse(warn.mock.calls[1].arguments[0]), {
    event: "hosted_sql_budget", reason: "request over budget", verb: null, table: null,
  });

  runIndex(storage([[1]]), req([["SELECT", [1.5]]]));
  assert.equal(warn.mock.callCount(), 2);
});

test("many NULL values hit the value budget", () => {
  const rows = Array.from({ length: 4000 }, () => Array(40).fill(null));
  const out = runIndex(storage(rows), req([["SELECT", []]]));
  assert.equal(op(out), 3);
  assert.equal(errKind(out), 2);
});

test("unsafe changes()/rowid are refused", () => {
  const out = runIndex(storage([], { c: 0, r: 2 ** 60 }), req([["UPDATE", []]]));
  assert.equal(op(out), 3);
});

test("a fractional result (unexpected REAL) is refused", () => {
  assert.equal(op(runIndex(storage([[0.5]]), req([["SELECT", []]]))), 3);
});

test("bad magic, trailing bytes and too many statements are refused", () => {
  const bad = req([["SELECT", []]]); bad[0] = 0;
  assert.equal(op(runIndex(storage([]), bad)), 3);
  const trailing = Uint8Array.from([...req([["SELECT", []]]), 0]);
  assert.equal(op(runIndex(storage([]), trailing)), 3);
  const many = [...MAGIC, 0, 0, ...(() => { const b = Buffer.alloc(4); b.writeUInt32LE(20000); return b; })()];
  assert.equal(op(runIndex(storage([]), Uint8Array.from(many))), 3);
});

test("the SQL host consumes its input before the reply allocation grows Wasm memory", () => {
  const input = req([["SELECT", ["héllo"]]]);
  const db = storage([["héllo"]]);
  const expected = runIndex(db, input);
  const memory = new WebAssembly.Memory({ initial: 1 });
  const offset = 16;
  new Uint8Array(memory.buffer, offset, input.length).set(input);
  const host = sqlHost(db, () => ({ memory, alloc() { return memory.grow(1) * 65536; } }));
  const reply = host(offset, input.length);
  assert.equal(Number(reply >> 32n), 65536);
  assert.deepEqual(new Uint8Array(memory.buffer, 65536, Number(reply & 0xffffffffn)), expected);
});
