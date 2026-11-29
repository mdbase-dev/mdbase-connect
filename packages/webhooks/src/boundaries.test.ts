import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { expect, it } from "vitest";
import { verifyNotificationWebhook } from "./index.js";

const now = 1_800_000_000_000;

function signingKey(kid: string, seedByte: number) {
  // PKCS#8 Ed25519 prefix followed by a fixed, test-only 32-byte seed.
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seedByte)]),
    format: "der",
    type: "pkcs8"
  });
  return { privateKey, publicKey: { ...createPublicKey(privateKey).export({ format: "jwk" }), kid } };
}

const oldKey = signingKey("old", 1);
const newKey = signingKey("new", 2);

function request(deliveryId = "delivery-1", key = oldKey, timestampMs = now) {
  const body = JSON.stringify({
    type: "mdbase.notification.webhook",
    version: 1,
    delivery_id: deliveryId,
    connection_id: "connection-1",
    notification: {
      type: "mdbase.notification",
      version: 1,
      signal_id: "same-signal",
      criterion_id: "task.changed",
      cursor: "42",
      presentation: { title: "Café changed" }
    }
  });
  const timestamp = String(timestampMs / 1_000);
  const signature = sign(null, Buffer.from(`${deliveryId}.${timestamp}.${body}`), key.privateKey);
  const headers = new Headers({
    "Mdbase-Webhook-Id": deliveryId,
    "Mdbase-Webhook-Timestamp": timestamp,
    "Mdbase-Webhook-Key-Id": key.publicKey.kid,
    "Mdbase-Webhook-Signature": `v1=${signature.toString("base64url")}`
  });
  return { body, headers, signature, keys: [oldKey.publicKey, newKey.publicKey], now };
}

it.each([-300_001, -300_000, -299_999, 0, 299_999, 300_000, 300_001])(
  "enforces the inclusive replay window at offset %i ms",
  (offset) => {
    const input = { ...request(), now: now + offset };
    if (Math.abs(offset) <= 300_000) {
      expect(verifyNotificationWebhook(input).delivery_id).toBe("delivery-1");
    } else {
      expect(() => verifyNotificationWebhook(input)).toThrowError(expect.objectContaining({ code: "stale_timestamp" }));
    }
  }
);

it.each([
  ["timestamp", "", "missing_header"],
  ["timestamp", "1.8e9", "invalid_timestamp"],
  ["timestamp", "1800000000000", "invalid_timestamp"],
  ["timestamp", "1800000001", "invalid_signature"],
  ["signature", "v2=abc", "invalid_signature"],
  ["signature", "v1=abc, v1=def", "invalid_signature"],
  ["key-id", "retired", "unknown_key"],
  ["key-id", "new", "invalid_signature"],
  ["id", "another-delivery", "invalid_signature"]
])("rejects a modified %s header (%s)", (header, value, code) => {
  const input = request();
  input.headers.set(`mdbase-webhook-${header}`, value);
  expect(() => verifyNotificationWebhook(input)).toThrowError(expect.objectContaining({ code }));
});

it("rejects changes to the raw UTF-8 body even when JSON meaning is unchanged", () => {
  const input = request();
  const body = input.body.replace("é", "\\u00e9");
  expect(JSON.parse(body)).toEqual(JSON.parse(input.body));
  expect(() => verifyNotificationWebhook({ ...input, body })).toThrowError(
    expect.objectContaining({ code: "invalid_signature" })
  );
});

it("rejects a changed signature byte at every position and lengths adjacent to 64 bytes", () => {
  const input = request();
  function reject(signature: Buffer) {
    input.headers.set("mdbase-webhook-signature", `v1=${signature.toString("base64url")}`);
    expect(() => verifyNotificationWebhook(input)).toThrowError(expect.objectContaining({ code: "invalid_signature" }));
  }
  // Exercise the native verifier's comparison boundaries without wall-clock assertions.
  for (let position = 0; position < input.signature.length; position++) {
    const changed = Buffer.from(input.signature);
    changed[position] ^= 1;
    reject(changed);
  }
  reject(input.signature.subarray(1));
  reject(Buffer.concat([input.signature, Buffer.alloc(1)]));
});

it("verifies retries across key rotation while preserving the receiver's deduplication identity", () => {
  const claimed = new Set<string>();
  const delivered: string[] = [];
  const accepted: string[] = [];
  let seed = 0x6154;
  for (let step = 0; step < 80; step++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const id = `delivery-${(seed >>> 16) % 8}`;
    const key = (seed >>> 24) % 2 === 0 ? oldKey : newKey;
    const input = request(id, key, now + step * 1_000);
    input.now = now + step * 1_000;
    // Overlap first, then retire the old signing key.
    if (step >= 40) input.keys = [newKey.publicKey];
    if (step >= 40 && key === oldKey) {
      expect(() => verifyNotificationWebhook(input), `step ${step}`).toThrowError(
        expect.objectContaining({ code: "unknown_key" })
      );
      continue;
    }
    accepted.push(id);
    const event = verifyNotificationWebhook(input);
    expect(event.delivery_id, `step ${step}`).toBe(id);
    // Model the documented verify-then-claim receiver across repeated signed deliveries.
    if (!claimed.has(event.delivery_id)) {
      claimed.add(event.delivery_id);
      delivered.push(event.delivery_id);
    }
  }
  expect(accepted.length).toBeGreaterThan(8);
  expect(delivered).toHaveLength(8);
  expect(delivered).toEqual([...new Set(accepted)]);
});
