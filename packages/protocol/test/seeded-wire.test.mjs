import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import {
  FILE_FRAME_PREFIX_BYTES,
  FileFrameError,
  RelayFileFrameError,
  decodeFileFrame,
  decodeRelayFileFrame,
  encodeFileFrame,
  encodeRelayFileFrame,
} from "../dist/files.js";

const id = "01911111-1111-7111-8111-111111111111";
const unicode = ["é", "e\u0301", "🧪", "漢字", "\u2028", '"\\', "\u0000"];

function seeded(seed) {
  return (bound) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * bound);
  };
}

function rewriteHeader(frame, transform) {
  const end = FILE_FRAME_PREFIX_BYTES + new DataView(frame.buffer).getUint32(8);
  const header = transform(frame.subarray(FILE_FRAME_PREFIX_BYTES, end));
  const output = new Uint8Array(frame.length - end + FILE_FRAME_PREFIX_BYTES + header.length);
  output.set(frame.subarray(0, FILE_FRAME_PREFIX_BYTES));
  new DataView(output.buffer).setUint32(8, header.length);
  output.set(header, FILE_FRAME_PREFIX_BYTES);
  output.set(frame.subarray(end), FILE_FRAME_PREFIX_BYTES + header.length);
  return output;
}

for (const seed of [0x5eed, 0xc0ffee, 0xdeadbeef]) {
  test(`seed ${seed}: nested file frames have one canonical encoding`, () => {
    const next = seeded(seed);
    const encoder = new TextEncoder();
    for (let step = 0; step < 24; step++) {
      const chunkIndex = next(2 ** 20);
      const chunkSize = 64 * 1024;
      const length = step === 0 ? 0 : step === 1 ? chunkSize : next(512);
      const offset = chunkIndex * chunkSize;
      const kind = "upload_chunk";
      const file = {
        kind,
        header: {
          protocol_version: 1, protection: "grant_aead_v1",
          grant_id: id, authority_id: id, collection_id: id, transfer_id: id,
          direction: "upload", chunk_size: chunkSize, chunk_index: chunkIndex,
          offset, plaintext_length: length, total_size: offset + length,
          scope_epoch: step === 0 ? Number.MAX_SAFE_INTEGER : next(1000) + 1,
          key_id: unicode[step % unicode.length].repeat(next(32) + 1),
        },
        payload: Uint8Array.from({ length: length + 16 }, () => next(256)),
      };
      const inner = encodeFileFrame(file);
      const relay = {
        kind,
        header: { protocol_version: 1, type: kind, request_id: id, grant_id: id, transfer_id: id, chunk_index: chunkIndex },
        payload: inner,
      };
      const outer = encodeRelayFileFrame(relay);
      const padded = new Uint8Array(outer.length + 7);
      padded.set(outer, 3);
      const decodedRelay = decodeRelayFileFrame(padded.subarray(3, 3 + outer.length));
      const context = `seed ${seed}, step ${step}`;
      assert.deepEqual(decodedRelay, relay, context);
      assert.deepEqual(decodeFileFrame(decodedRelay.payload), file, context);
      assert.deepEqual(encodeRelayFileFrame(decodedRelay), outer, context);
      const reversed = Object.fromEntries(Object.entries(file.header).reverse());
      assert.deepEqual(encodeFileFrame({ ...file, header: reversed }), inner, context);

      for (const [bytes, decode, ErrorType] of [
        [inner, decodeFileFrame, FileFrameError],
        [outer, decodeRelayFileFrame, RelayFileFrameError],
      ]) {
        const malformed = [
          [bytes.subarray(0, next(bytes.length)), "invalid_length"],
          [rewriteHeader(bytes, (header) => Uint8Array.of(0xef, 0xbb, 0xbf, ...header)), "invalid_header"],
          [rewriteHeader(bytes, (header) => Uint8Array.of(0xff, ...header)), "invalid_header"],
          [rewriteHeader(bytes, (header) => Uint8Array.of(0x20, ...header)), "invalid_header"],
          [rewriteHeader(bytes, (header) =>
            encoder.encode(new TextDecoder().decode(header).replace("{", '{"protocol_version":1,'))), "invalid_header"],
        ];
        for (const [invalid, code] of malformed) {
          assert.throws(() => decode(invalid), (error) => error instanceof ErrorType && error.code === code, context);
        }
      }
    }
  });
}

test("seeded sync change envelopes preserve cursor and tombstone fields across JSON", () => {
  const schema = JSON.parse(readFileSync(new URL("../schemas/sync.v1.schema.json", import.meta.url), "utf8"));
  const ajv = new Ajv2020({ strict: true, strictRequired: false });
  addFormats(ajv);
  ajv.addSchema(JSON.parse(readFileSync(new URL("../schemas/files.v1.schema.json", import.meta.url), "utf8")));
  ajv.addSchema(schema);
  const validate = ajv.getSchema(`${schema.$id}#/$defs/changesPage`);
  const seed = 0x51ac;
  const next = seeded(seed);
  for (let step = 0; step < 48; step++) {
    const cursor = [0, 1, Number.MAX_SAFE_INTEGER][step % 3];
    const events = cursor === 0 ? [] : [{
      sequence: cursor, type: "remove", record_id: id,
      previous_path: `Notes/${unicode[next(unicode.length - 1)]}-${step}.md`,
      revision: `rev-${step}`,
    }];
    const page = { protocol_version: 1, scope_epoch: 1, events, cursor, head: cursor, has_more: false, reset_required: false };
    const context = `seed ${seed}, step ${step}`;
    const roundTrip = JSON.parse(JSON.stringify(page));
    assert.equal(validate(roundTrip), true, `${context}: ${JSON.stringify(validate.errors)}`);
    assert.deepEqual(roundTrip, page, context);
    for (const invalid of [
      { ...page, cursor: -1 },
      { ...page, cursor: String(cursor) },
      { ...page, head: 0.5 },
      { ...page, scope_epoch: 0 },
      { ...page, has_more: 0 },
      ...events.flatMap((event) => [
        { ...page, events: [{ ...event, sequence: 0 }] },
        { ...page, events: [{ ...event, previous_path: "" }] },
        { ...page, events: [{ ...event, type: "file_remove" }] },
      ]),
    ]) {
      assert.equal(validate(invalid), false, context);
    }
  }
});
