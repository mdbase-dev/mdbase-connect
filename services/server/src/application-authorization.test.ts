import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ApplicationAuthorizationProof } from "@mdbase-dev/connect-protocol";
import {
  CONNECT_CONTRACT_SUPPORT,
  authorizationContractRequirements,
  createApplicationAuthorizationRequest
} from "@mdbase-dev/connect-protocol";
import { describe, expect, it } from "vitest";
import {
  ApplicationAuthorizationError,
  ApplicationContractMismatchError,
  verifyApplicationAuthorization
} from "./application-authorization.js";
import { verifiedClientNoiseKey } from "./features/next/client-key.js";

const fixture = JSON.parse(readFileSync(
  fileURLToPath(new URL(
    "../../../packages/protocol/test/fixtures/application-authorization-v4.json",
    import.meta.url
  )),
  "utf8"
)) as ApplicationAuthorizationProof & { signing_message_sha256: string };
const proof: ApplicationAuthorizationProof = {
  binding: fixture.binding,
  signature: fixture.signature
};
const beta55FixtureDocument = JSON.parse(readFileSync(
  fileURLToPath(new URL(
    "../../../packages/protocol/test/fixtures/application-authorization-beta55-v4.json",
    import.meta.url
  )),
  "utf8"
)) as ApplicationAuthorizationProof & { signing_message_sha256: string };
const beta55Fixture: ApplicationAuthorizationProof = {
  binding: beta55FixtureDocument.binding,
  signature: beta55FixtureDocument.signature
};

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Sets a spare low bit of the final character: same bytes, different text. */
function nonCanonicalBase64url(value: string): string {
  const last = BASE64URL.indexOf(value.at(-1)!);
  return `${value.slice(0, -1)}${BASE64URL[last ^ 1]}`;
}

const expected = {
  applicationId: fixture.binding.application_id,
  applicationDeclarationId: fixture.binding.application_declaration_id,
  applicationManifestDigest: fixture.binding.application_manifest_digest,
  flow: fixture.binding.flow,
  redirectUri: fixture.binding.redirect_uri,
  state: fixture.binding.state,
  codeChallenge: fixture.binding.code_challenge,
  requestedOperations: fixture.binding.requested_operations,
  requestedFiles: fixture.binding.requested_files,
  collectionId: fixture.binding.collection_id,
  now: new Date("2026-08-02T07:55:00.000Z")
} as const;

async function webCryptoSigner(name: "ECDSA" | "ECDH" = "ECDSA") {
  const pair = await crypto.subtle.generateKey(
    { name, namedCurve: "P-256" }, false, name === "ECDSA" ? ["sign", "verify"] : ["deriveBits"]
  ) as CryptoKeyPair;
  return {
    publicKey: Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url"),
    sign: async (message: Uint8Array) => new Uint8Array(await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" }, pair.privateKey, message as BufferSource
    ))
  };
}

describe("application authorization proofs", () => {
  it("accepts a request built by the protocol's createApplicationAuthorizationRequest", async () => {
    const noisePublicKey = crypto.getRandomValues(new Uint8Array(32));
    const files = { actions: ["list", "read"], scope: { kind: "collection" } } as const;
    const request = await createApplicationAuthorizationRequest({
      applicationId: fixture.binding.application_id,
      manifestDigest: fixture.binding.application_manifest_digest,
      declarationId: fixture.binding.application_declaration_id,
      redirectUri: "https://app.example/callback",
      operations: ["collection.read"],
      files,
      contracts: authorizationContractRequirements(["collection.read"], files, undefined, 2),
      collectionId: fixture.binding.collection_id,
      installation: await webCryptoSigner(),
      grantAgreementPublicKey: (await webCryptoSigner("ECDH")).publicKey,
      grantSigning: await webCryptoSigner(),
      noisePublicKey
    });
    const verified = await verifyApplicationAuthorization(
      JSON.parse(request.form.get("application_authorization")!),
      {
        applicationId: fixture.binding.application_id,
        applicationDeclarationId: fixture.binding.application_declaration_id,
        applicationManifestDigest: fixture.binding.application_manifest_digest,
        flow: "authorization_code",
        redirectUri: "https://app.example/callback",
        state: request.state,
        codeChallenge: request.binding.code_challenge,
        requestedOperations: ["collection.read"],
        requestedFiles: files,
        collectionId: fixture.binding.collection_id
      }
    );
    expect(verified.binding).toEqual(request.binding);
    expect(verifiedClientNoiseKey(request.form.get("client_noise_key")!, verified.binding)?.publicKey)
      .toEqual(Buffer.from(noisePublicKey));
  });

  it("verifies the shared Rust/browser fixture", async () => {
    await expect(verifyApplicationAuthorization(proof, expected))
      .resolves.toEqual(expect.objectContaining({ signature: fixture.signature }));
  });

  it("accepts the unchanged predecessor signature only with explicit v1 dispatch", async () => {
    await expect(verifyApplicationAuthorization(beta55Fixture, {
      ...expected,
      semanticCapabilityContractVersion: 1,
      requestedOperations: beta55Fixture.binding.requested_operations,
      requestedFiles: beta55Fixture.binding.requested_files
    })).resolves.toEqual(beta55Fixture);
    await expect(verifyApplicationAuthorization(proof, {
      ...expected,
      semanticCapabilityContractVersion: 1
    })).rejects.toMatchObject({
      code: "capability_contract_incompatible",
      details: { required: [1], supported: [2] }
    });
  });

  it("rejects the frozen semantic-v1 proof at the default v2 boundary", async () => {
    await expect(verifyApplicationAuthorization(beta55Fixture, {
      ...expected,
      requestedOperations: beta55Fixture.binding.requested_operations,
      requestedFiles: beta55Fixture.binding.requested_files
    })).rejects.toMatchObject({
      code: "capability_contract_incompatible",
      details: { required: [2], supported: [1] }
    });
  });

  it("rejects every substituted security boundary", async () => {
    const mutations: ApplicationAuthorizationProof[] = [
      { ...proof, signature: `${fixture.signature.slice(0, -1)}B` },
      { ...proof, binding: { ...fixture.binding, application_declaration_id: "dev.mdbase.other" } },
      { ...proof, binding: { ...fixture.binding, application_manifest_digest: "f".repeat(64) } },
      { ...proof, binding: { ...fixture.binding, requested_operations: ["describe"] } },
      { ...proof, binding: { ...fixture.binding, collection_id: undefined } },
      {
        ...proof,
        binding: {
          ...fixture.binding,
          installation_signing_public_key: nonCanonicalBase64url(fixture.binding.installation_signing_public_key)
        }
      }
    ];
    for (const mutation of mutations) {
      await expect(verifyApplicationAuthorization(mutation, expected))
        .rejects.toBeInstanceOf(ApplicationAuthorizationError);
    }
  });

  it("rejects expired, future, and overlong proofs", async () => {
    await expect(verifyApplicationAuthorization(proof, {
      ...expected,
      now: new Date("2026-08-02T08:00:00.000Z")
    })).rejects.toBeInstanceOf(ApplicationAuthorizationError);
    await expect(verifyApplicationAuthorization(proof, {
      ...expected,
      now: new Date("2026-08-02T07:47:59.999Z")
    })).rejects.toBeInstanceOf(ApplicationAuthorizationError);
    const overlong = {
      ...proof,
      binding: {
        ...fixture.binding,
        expires_at: "2026-08-02T08:05:00.001Z"
      }
    };
    await expect(verifyApplicationAuthorization(overlong, {
      ...expected,
      now: new Date("2026-08-02T07:55:00.000Z")
    })).rejects.toBeInstanceOf(ApplicationAuthorizationError);
  });

  it("classifies every independently versioned authorization contract", async () => {
    const cases = [
      ["operation_transport", 99, "transport_protocol_incompatible"],
      ["authorization_binding", 99, "authorization_binding_incompatible"],
      ["semantic_capabilities", 99, "capability_contract_incompatible"]
    ] as const;
    for (const [axis, version, code] of cases) {
      await expect(verifyApplicationAuthorization({
        ...proof,
        binding: {
          ...proof.binding,
          contracts: { ...proof.binding.contracts, [axis]: version }
        }
      }, expected)).rejects.toMatchObject({
        code,
        // Acceptance is version-dispatched by declaration; peer support is not
        // permission to change this signed request's selected semantic version.
        details: { contract: axis, required: axis === "semantic_capabilities"
          ? [2]
          : CONNECT_CONTRACT_SUPPORT[axis] }
      });
    }
  });

  it("reports a v2 binding as incompatible instead of malformed", async () => {
    const legacy = JSON.stringify({
      ...proof,
      binding: { ...proof.binding, protocol_version: 2 }
    });
    await expect(verifyApplicationAuthorization(legacy, expected))
      .rejects.toBeInstanceOf(ApplicationContractMismatchError);
    await expect(verifyApplicationAuthorization(legacy, expected)).rejects.toMatchObject({
      code: "authorization_binding_incompatible",
      details: {
        contract: "authorization_binding",
        required: [5, 4],
        supported: [2],
        peer: "application"
      }
    });
  });

  it("requires durable mutation v1 only when the authorization can write", async () => {
    await expect(verifyApplicationAuthorization({
      ...proof,
      binding: {
        ...proof.binding,
        requested_operations: ["create"],
        contracts: { ...proof.binding.contracts }
      }
    }, {
      ...expected,
      requestedOperations: ["create"]
    })).rejects.toMatchObject({
      code: "durable_mutation_unsupported",
      details: {
        contract: "durable_mutation",
        required: [1],
        supported: [],
        peer: "application",
        operation: "create"
      }
    });
  });
});
