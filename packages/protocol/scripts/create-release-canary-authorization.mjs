import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign
} from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  applicationInstallationIdFromPublicKey,
  APPLICATION_AUTHORIZATION_PROTOCOL_VERSION,
  authorizationContractRequirements,
  authorizationSigningMessage,
  lowSP256Signature
} from "../dist/index.js";

export async function createReleaseCanaryAuthorization(
  applicationId,
  manifestDigest,
  baseUrl = "http://127.0.0.1:8787"
) {
  const installationSigning = keyPair();
  const grantAgreement = keyPair();
  const grantSigning = keyPair();
  const issuedAt = new Date();
  const redirectUri = `${baseUrl}/callback`;
  const codeChallenge = "A".repeat(43);
  const state = "release-canary";
  const binding = {
    protocol_version: APPLICATION_AUTHORIZATION_PROTOCOL_VERSION,
    authorization_id: randomUUID(),
    application_id: applicationId,
    application_declaration_id: "dev.mdbase.release-canary",
    application_manifest_digest: manifestDigest,
    application_installation_id: await applicationInstallationIdFromPublicKey(
      installationSigning.publicKey
    ),
    installation_signing_public_key: installationSigning.publicKey,
    grant_agreement_public_key: grantAgreement.publicKey,
    grant_signing_public_key: grantSigning.publicKey,
    flow: "authorization_code",
    authorization_nonce: randomBytes(32).toString("base64url"),
    issued_at: issuedAt.toISOString(),
    expires_at: new Date(issuedAt.getTime() + 10 * 60 * 1_000).toISOString(),
    redirect_uri: redirectUri,
    state,
    code_challenge: codeChallenge,
    // The upgrade canary registers an implicit v1 declaration. Keep its
    // selected semantics independent of the SDK's current issuance default.
    contracts: authorizationContractRequirements(["describe"], undefined, [], 1),
    requested_operations: ["describe"]
  };
  const signature = Buffer.from(lowSP256Signature(sign(
    "sha256",
    authorizationSigningMessage(binding),
    { key: installationSigning.privateKey, dsaEncoding: "ieee-p1363" }
  ))).toString("base64url");
  return {
    authorization_id: binding.authorization_id,
    form: {
      client_id: applicationId,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      operations: "describe",
      application_authorization: JSON.stringify({ binding, signature })
    }
  };
}

function keyPair() {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = pair.publicKey.export({ format: "jwk" });
  if (!jwk.x || !jwk.y) throw new Error("P-256 key export failed.");
  return {
    privateKey: pair.privateKey,
    publicKey: Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x, "base64url"),
      Buffer.from(jwk.y, "base64url")
    ]).toString("base64url")
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [applicationId, manifestDigest, baseUrl] = process.argv.slice(2);
  if (!applicationId || !manifestDigest) {
    console.error("Usage: create-release-canary-authorization.mjs APPLICATION_ID MANIFEST_DIGEST");
    process.exitCode = 2;
  } else {
    console.log(JSON.stringify(
      await createReleaseCanaryAuthorization(applicationId, manifestDigest, baseUrl)
    ));
  }
}
