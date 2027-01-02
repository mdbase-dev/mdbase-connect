import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  applicationInstallationIdFromPublicKey,
  authorizationContractRequirements,
  authorizationSigningMessage,
  clientKeyAttachMessage,
  clientNoiseKeyMessage,
  createApplicationAuthorizationRequest,
  lowSP256Signature
} from "../dist/index.js";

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

const P256_ORDER = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
const sValue = signature => BigInt(`0x${Buffer.from(signature.subarray(32)).toString("hex")}`);

async function webCryptoSigner(usages = ["sign", "verify"], name = "ECDSA") {
  const pair = await crypto.subtle.generateKey({ name, namedCurve: "P-256" }, false, usages);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url");
  return {
    publicKey,
    verifyKey: pair.publicKey,
    sign: async message => new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, message))
  };
}

test("the client Noise key message has its pinned bytes and refuses other key sizes", () => {
  const message = clientNoiseKeyMessage("4c18af2e-b04a-4b77-b83e-493c3695962e", new Uint8Array(32).fill(0x0c));
  assert.equal(Buffer.from(message).toString("hex"),
    Buffer.from("mdbase-next client noise key v1\0").toString("hex")
    + "00000010" + "4c18af2eb04a4b77b83e493c3695962e" + "00000020" + "0c".repeat(32));
  assert.deepEqual(clientNoiseKeyMessage("4C18AF2E-B04A-4B77-B83E-493C3695962E", new Uint8Array(32).fill(0x0c)), message);
  assert.throws(() => clientNoiseKeyMessage("4c18af2e-b04a-4b77-b83e-493c3695962e", new Uint8Array(31)), /Noise public key is invalid/);
  assert.throws(() => clientNoiseKeyMessage("not-a-uuid", new Uint8Array(32)), /Invalid UUID/);
});

test("the client key attach message has its pinned bytes", () => {
  const message = clientKeyAttachMessage("4c18af2e-b04a-4b77-b83e-493c3695962e", new Uint8Array(32).fill(0x0c),
    "2026-10-12T00:00:00.000Z", new Uint8Array(32).fill(0x0d));
  assert.equal(Buffer.from(message).toString("hex"),
    Buffer.from("mdbase-next client noise key attach v1\0").toString("hex")
    + "00000010" + "4c18af2eb04a4b77b83e493c3695962e"
    + "00000020" + "0c".repeat(32)
    + "00000018" + Buffer.from("2026-10-12T00:00:00.000Z").toString("hex")
    + "00000020" + "0d".repeat(32));
});

test("lowSP256Signature flips high S, keeps low S and refuses out-of-range values", () => {
  const r = new Uint8Array(32).fill(7);
  const encode = s => Uint8Array.from([...r, ...Buffer.from(s.toString(16).padStart(64, "0"), "hex")]);
  const high = encode(P256_ORDER - 5n);
  const flipped = lowSP256Signature(high);
  assert.equal(sValue(flipped), 5n);
  assert.deepEqual(flipped.subarray(0, 32), r);
  assert.equal(sValue(high), P256_ORDER - 5n, "the input is not modified");
  assert.deepEqual(lowSP256Signature(encode(5n)), encode(5n));
  assert.deepEqual(lowSP256Signature(encode(P256_ORDER / 2n)), encode(P256_ORDER / 2n));
  for (const bad of [encode(0n), encode(P256_ORDER), new Uint8Array(63)]) {
    assert.throws(() => lowSP256Signature(bad), /signature is invalid/);
  }
});

test("createApplicationAuthorizationRequest signs a v5 binding and attests the Noise key", async () => {
  const installation = await webCryptoSigner();
  const grantSigning = await webCryptoSigner();
  const agreement = await webCryptoSigner(["deriveBits"], "ECDH");
  const noisePublicKey = crypto.getRandomValues(new Uint8Array(32));
  const now = new Date("2026-12-08T00:00:00.000Z");
  const request = await createApplicationAuthorizationRequest({
    applicationId: "6f1c9a52-7d0b-4a8e-9b3f-2c4d5e6f7a8b",
    manifestDigest: "a".repeat(64),
    declarationId: "dev.mdbase.example",
    redirectUri: "https://app.example/callback",
    operations: ["collection.read"],
    files: { actions: ["list", "read"], scope: { kind: "collection" } },
    contracts: authorizationContractRequirements(["collection.read"], { actions: ["list", "read"], scope: { kind: "collection" } }, undefined, 2),
    collectionId: "4c18af2e-b04a-4b77-b83e-493c3695962e",
    installation, grantSigning,
    grantAgreementPublicKey: agreement.publicKey,
    noisePublicKey, now
  });
  const { binding: signed, form } = request;
  assert.equal(signed.protocol_version, 5);
  assert.equal(signed.authorization_id, request.authorizationId);
  assert.equal(signed.state, request.state);
  assert.equal(signed.issued_at, now.toISOString());
  assert.equal(signed.expires_at, "2026-12-08T00:10:00.000Z");
  assert.equal(signed.application_installation_id, await applicationInstallationIdFromPublicKey(installation.publicKey));
  assert.equal(signed.code_challenge, createHash("sha256").update(request.codeVerifier).digest("base64url"));
  assert.deepEqual([...form.keys()], ["client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "operations", "collection_id", "application_authorization", "client_noise_key"]);
  assert.equal(form.get("operations"), "collection.read");

  const proof = JSON.parse(form.get("application_authorization"));
  assert.deepEqual(proof.binding, signed);
  const proofSignature = Buffer.from(proof.signature, "base64url");
  assert.ok(sValue(proofSignature) <= P256_ORDER / 2n);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, installation.verifyKey, proofSignature, authorizationSigningMessage(signed)));

  const noise = JSON.parse(form.get("client_noise_key"));
  assert.deepEqual(Object.keys(noise), ["public_key", "signature"]);
  assert.equal(noise.public_key, Buffer.from(noisePublicKey).toString("base64url"));
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, grantSigning.verifyKey,
    Buffer.from(noise.signature, "base64url"), clientNoiseKeyMessage(request.authorizationId, noisePublicKey)));
});

test("createApplicationAuthorizationRequest keeps a caller's PKCE values and returns no verifier", async () => {
  const pkce = { authorizationId: "4c18af2e-b04a-4b77-b83e-493c3695962e", state: "s".repeat(32), codeChallenge: "c".repeat(43) };
  const request = await createApplicationAuthorizationRequest({
    applicationId: "6f1c9a52-7d0b-4a8e-9b3f-2c4d5e6f7a8b", manifestDigest: "b".repeat(64), declarationId: "dev.mdbase.example",
    redirectUri: "https://app.example/callback", operations: ["collection.read"],
    contracts: authorizationContractRequirements(["collection.read"], undefined, undefined, 2),
    installation: await webCryptoSigner(), grantSigning: await webCryptoSigner(),
    grantAgreementPublicKey: (await webCryptoSigner(["deriveBits"], "ECDH")).publicKey,
    noisePublicKey: new Uint8Array(32).fill(1), pkce
  });
  assert.equal(request.codeVerifier, undefined);
  assert.equal(request.authorizationId, pkce.authorizationId);
  assert.equal(request.form.get("code_challenge"), pkce.codeChallenge);
  assert.equal(request.form.has("collection_id"), false);
  assert.equal(request.binding.collection_id, undefined);
});
