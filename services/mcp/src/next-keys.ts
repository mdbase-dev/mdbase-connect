// The per-connection X25519 Noise key an mdbase-next replica authenticates the MCP
// connector by. It lives beside the grant key in `mcp_grant_keys` (handle
// `mcp-noise:<grant key handle>`, existing columns), and is attested by the grant
// signing key, at consent (`client_noise_key`) or by the one-time attach route.
import { randomBytes } from "node:crypto";
import { clientKeyAttachMessage, clientNoiseKeyMessage } from "@mdbase-dev/connect-protocol";
import { keyPairFromSecret, type KeyPair } from "@mdbase-dev/sdk/thin-client";
import type { GrantKeyRecord } from "./grant-crypto.js";
import type { DatabasePool, DatabaseQueryable } from "./db.js";
import { SecretBox } from "./security.js";

async function signP1363(grantKey: GrantKeyRecord, message: Uint8Array): Promise<string> {
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, grantKey.signingPrivateKey, Uint8Array.from(message));
  return Buffer.from(signature).toString("base64url");
}

const noiseHandle = (grantKeyHandle: string) => `mcp-noise:${grantKeyHandle}`;

export class NoiseKeyStore {
  constructor(private readonly db: DatabasePool, private readonly secrets: SecretBox) {}

  async create(grantKeyHandle: string): Promise<KeyPair> {
    const secret = randomBytes(32);
    const pair = keyPairFromSecret(Uint8Array.from(secret));
    await this.db.query(
      `INSERT INTO mcp_grant_keys (handle, public_key, private_key_ciphertext) VALUES ($1, $2, $3)
       ON CONFLICT (handle) DO UPDATE SET public_key = excluded.public_key, private_key_ciphertext = excluded.private_key_ciphertext`,
      [noiseHandle(grantKeyHandle), Buffer.from(pair.publicKey).toString("base64url"), this.secrets.encrypt(secret.toString("base64url"))]
    );
    secret.fill(0);
    return pair;
  }

  async get(grantKeyHandle: string, db: DatabaseQueryable = this.db): Promise<KeyPair | null> {
    const row = (await db.query<{ public_key: string; private_key_ciphertext: string }>(
      "SELECT public_key, private_key_ciphertext FROM mcp_grant_keys WHERE handle = $1", [noiseHandle(grantKeyHandle)]
    )).rows[0];
    if (!row) return null;
    const pair = keyPairFromSecret(Uint8Array.from(Buffer.from(this.secrets.decrypt(row.private_key_ciphertext), "base64url")));
    if (Buffer.from(pair.publicKey).toString("base64url") !== row.public_key) throw new Error("The stored Noise key is inconsistent.");
    return pair;
  }

  async delete(grantKeyHandle: string): Promise<void> {
    await this.db.query("DELETE FROM mcp_grant_keys WHERE handle = $1", [noiseHandle(grantKeyHandle)]);
  }
}

/** Body for `POST /v1/next/grants/client-key`. */
export async function clientKeyAttachBody(grantKey: GrantKeyRecord, grantId: string, authorizationId: string, noise: KeyPair, now = Date.now()) {
  const nonce = randomBytes(32), expiresAt = new Date(now + 2 * 60_000).toISOString();
  return {
    grant_id: grantId,
    public_key: Buffer.from(noise.publicKey).toString("base64url"),
    attestation: await signP1363(grantKey, clientNoiseKeyMessage(authorizationId, noise.publicKey)),
    nonce: nonce.toString("base64url"),
    expires_at: expiresAt,
    signature: await signP1363(grantKey, clientKeyAttachMessage(grantId, noise.publicKey, expiresAt, nonce))
  };
}
