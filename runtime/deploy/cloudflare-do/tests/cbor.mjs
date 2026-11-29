import assert from 'node:assert/strict';

// The small canonical CBOR subset needed for these independent auth probes.
function prefix(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n <= 255) return Buffer.from([(major << 5) | 24, n]);
  if (n <= 65535) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
  if (n <= 0xffffffff) { const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b; }
  const b = Buffer.alloc(9); b[0] = (major << 5) | 27; b.writeBigUInt64BE(BigInt(n), 1); return b;
}
export function encode(v) {
  if (v === null) return Buffer.from([0xf6]);
  if (typeof v === 'bigint') {
    assert.ok(v >= 0n && v <= (1n << 64n) - 1n);
    if (v <= BigInt(Number.MAX_SAFE_INTEGER)) return prefix(0, Number(v));
    const b = Buffer.alloc(9); b[0] = 27; b.writeBigUInt64BE(v, 1); return b;
  }
  if (typeof v === 'boolean') return Buffer.from([v ? 0xf5 : 0xf4]);
  if (typeof v === 'number') return prefix(0, v);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([prefix(3, b.length), b]); }
  if (Buffer.isBuffer(v)) return Buffer.concat([prefix(2, v.length), v]);
  if (Array.isArray(v)) return Buffer.concat([prefix(4, v.length), ...v.map(encode)]);
  if (v instanceof Map) return Buffer.concat([prefix(5, v.size), ...[...v].flatMap(([k, x]) => [encode(k), encode(x)])]);
  throw new Error('unsupported test CBOR');
}
export function decode(bytes) {
  let i = 0;
  function value() {
    const tag = bytes[i++]; const major = tag >> 5; const a = tag & 31;
    let n = a;
    if (a === 24) n = bytes[i++];
    else if (a === 25) { n = bytes.readUInt16BE(i); i += 2; }
    else if (a === 26) { n = bytes.readUInt32BE(i); i += 4; }
    else if (a === 27) {
      const wide = bytes.readBigUInt64BE(i); i += 8;
      if (major === 0 && wide > BigInt(Number.MAX_SAFE_INTEGER)) return wide;
      assert.ok(wide <= BigInt(Number.MAX_SAFE_INTEGER), 'bounded length/non-u64 response');
      n = Number(wide);
    }
    else assert.ok(a < 24, 'no indefinite CBOR');
    if (major === 0) return n;
    if (major === 1) return -1 - n;
    if (major === 2 || major === 3) { const b = bytes.subarray(i, i += n); return major === 2 ? b : b.toString(); }
    if (major === 4) return Array.from({ length: n }, value);
    if (major === 5) { const m = new Map(); for (let j = 0; j < n; j++) m.set(value(), value()); return m; }
    if (major === 7 && a === 20) return false;
    if (major === 7 && a === 21) return true;
    if (major === 7 && a === 22) return null;
    throw new Error(`unsupported response CBOR ${tag}`);
  }
  const v = value(); assert.equal(i, bytes.length); return v;
}
