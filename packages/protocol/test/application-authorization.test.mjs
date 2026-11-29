import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { applicationInstallationIdFromPublicKey, authorizationSigningMessage } from "../dist/index.js";

const { binding, signing_message_sha256 } = JSON.parse(readFileSync(
  new URL("./fixtures/application-authorization-v4.json", import.meta.url), "utf8"
));
const digest = value => createHash("sha256").update(authorizationSigningMessage(value)).digest("hex");

test("authorization messages preserve the fixture and exact Unicode folder spellings", () => {
  assert.equal(digest(binding), signing_message_sha256);
  const folders = ["notes/café", "notes/cafe\u0301", "資料/🗂️", "a/../b"];
  for (const [version, expected] of [
    [4, "d42c51c28bf8c37656b45c48a4f5e27753239897285d7af2a0e693021a3c9df0"],
    [5, "18920e605eaf5e43151f44bd3416d4a42b828da52ed86b8eb70a1ec3f7aefded"]
  ]) {
    assert.equal(digest({
      ...binding, protocol_version: version,
      contracts: { ...binding.contracts, authorization_binding: version },
      requested_files: { actions: ["read"], scope: { kind: "selected_folders", folders } }
    }), expected);
  }
});

test("canonical base64url accepts exactly the canonical spelling of each terminal sextet", async () => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  for (const length of [64, 65, 66]) {
    const bytes = Buffer.alloc(length, 255);
    bytes[0] = 4;
    const prefix = bytes.toString("base64url").slice(0, -1);
    for (const last of alphabet) {
      const encoded = prefix + last;
      const decoded = Buffer.from(encoded, "base64url");
      const result = applicationInstallationIdFromPublicKey(encoded);
      if (decoded.toString("base64url") !== encoded) {
        await assert.rejects(result, /Non-canonical base64url/);
      } else if (length !== 65) {
        await assert.rejects(result, /public key is invalid/);
      } else {
        // The installation ID takes the first 16 digest bytes with UUIDv8 bits.
        const hash = createHash("sha256").update("mdbase-connect application installation id v2\0")
          .update(Buffer.from([0, 0, 0, 65])).update(decoded).digest();
        hash[6] = (hash[6] & 15) | 128;
        hash[8] = (hash[8] & 63) | 128;
        assert.equal((await result).replaceAll("-", ""), hash.subarray(0, 16).toString("hex"));
      }
    }
  }
});

test("authorization rejects malformed base64url and discarded nonce or challenge bits", () => {
  for (const field of ["authorization_nonce", "code_challenge"]) {
    for (const value of ["", "a+b", "a/b", "a=b", "é", "AB\n", "a b"]) {
      assert.throws(() => authorizationSigningMessage({ ...binding, [field]: value }), /Invalid base64url/);
    }
    assert.throws(() => authorizationSigningMessage({ ...binding, [field]: "A" }), { name: "InvalidCharacterError" });
    assert.throws(() => authorizationSigningMessage({ ...binding, [field]: "_".repeat(43) }), /Non-canonical/);
  }
});
