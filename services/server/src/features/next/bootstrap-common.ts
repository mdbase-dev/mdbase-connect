// Shared pieces of the next control plane's collection bootstrap routes (cloud copy
// and private): device proofs, current-identity and membership checks under locks,
// bounded transactions, enrolment lookups and refusals.
import { verify } from "node:crypto";
import type { FastifyReply } from "fastify";
import type { DatabaseConnection, DatabasePool, DatabaseQueryable } from "../../database-types.js";
import { apiError } from "../../platform/http-errors.js";
import { ACCOUNT_COLLECTION_QUOTA_MESSAGE } from "../../platform/collection-quota-copy.generated.js";
import { requireCollectionNotDeleted } from "./collection-deletion.js";
import { ed25519PublicKeyObject } from "./policy-keys.js";
import type { PolicyOp, RegisteredDeviceKind } from "./policy-wire.js";

/** Service devices belong to no account (policy.md: hosted and escrow enrol with the zero account). */
export const SERVICE_ACCOUNT = "00000000-0000-0000-0000-000000000000";
export const NIL = SERVICE_ACCOUNT;

export interface Proof { device_id: string; challenge: string; sig: string; capabilities?: string[] }
export interface Device { sign_pk: Buffer; kem_pk: Buffer; noise_pk: Buffer; kind: RegisteredDeviceKind }
export type AuthorityRead = "locked" | "snapshot";
export type Connector = { id: string; user_id: string; installation_device_id?: string };
/** PostgreSQL lock_timeout or statement_timeout: answer busy (fail closed), never the driver error. */
export const isLockTimeout = (error: unknown) => ["55P03", "57014"].includes(String((error as { code?: unknown } | null)?.code));

export class CreateError extends Error {
  constructor(readonly status: number, readonly code: string, readonly details?: {limit: number; used: number; plan: string | null}) { super(code); }
}

/** Refuse a collection ID that another account holds in any collection table; the
 * same account's hosted or local collection may become native. */
export async function refuseCollectionIdOfOther(client: DatabaseQueryable, collection: string, owner: string): Promise<void> {
  const held = await client.query(
    `SELECT 1 FROM hosted_collections WHERE id = $1 AND user_id <> $2
     UNION ALL SELECT 1 FROM collection_identities WHERE id = $1 AND owner_user_id <> $2
     UNION ALL SELECT 1 FROM collections WHERE local_id = $1 AND user_id <> $2 AND removed_at IS NULL`, [collection, owner]);
  if (held.rows.length) throw new CreateError(409, "collection_exists");
}

/** The collection's account name for a joining device; `null` when none was set. */
export async function joinedDisplayName(client: DatabaseQueryable, collection: string): Promise<string | null> {
  return (await client.query<{ display_name: string | null }>("SELECT display_name FROM next_collections WHERE collection_id = $1", [collection])).rows[0]?.display_name ?? null;
}

export const lock = (client: DatabaseConnection, collection: string) =>
  client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 20261005))", [collection]);

/** Verify a device's signature over `digest` and consume its challenge. */
export async function authenticate(client: DatabaseConnection, body: Proof, connector: Connector, digest: (challenge: Uint8Array) => Uint8Array): Promise<Device> {
  if (connector.installation_device_id && connector.installation_device_id!==body.device_id) throw new CreateError(403,"invalid_proof");
  const device = (await client.query<Device>(
    "SELECT sign_pk, kem_pk, noise_pk, kind FROM next_devices WHERE id = $1 AND connector_id = $2 AND user_id = $3",
    [body.device_id, connector.id, connector.user_id]
  )).rows[0];
  const challenge = Buffer.from(body.challenge, "hex");
  if (!device || !verify(null, digest(challenge), ed25519PublicKeyObject(device.sign_pk), Buffer.from(body.sig, "hex"))) throw new CreateError(403, "invalid_proof");
  const used = await client.query(
    "UPDATE next_device_challenges SET used_at = now() WHERE challenge = $1 AND connector_id = $2 AND used_at IS NULL AND expires_at > now()",
    [challenge, connector.id]
  );
  if (used.rowCount !== 1) throw new CreateError(403, "invalid_proof");
  return device;
}

/**
 * The connector, account and device are still current, with the exact keys
 * authenticated in phase 1. Writers hold the rows until commit. A read-only
 * snapshot compares the same keys and account state at its snapshot point.
 */
export async function currentIdentity(client: DatabaseConnection, connector: Connector, deviceId: string, device: Device, read: AuthorityRead = "locked"): Promise<void> {
  if (connector.installation_device_id && connector.installation_device_id!==deviceId) throw new CreateError(403,"identity_not_current");
  const row = await client.query(
    `SELECT 1 FROM connectors c JOIN users u ON u.id = c.user_id
       JOIN next_devices d ON d.connector_id = c.id AND d.user_id = u.id
     WHERE c.id = $1 AND u.id = $2 AND d.id = $3 AND c.revoked_at IS NULL AND u.suspended_at IS NULL
       AND d.sign_pk = $4 AND d.kem_pk = $5 AND d.noise_pk = $6 AND d.kind = $7
     ${read === "locked" ? "FOR SHARE OF c, u, d" : ""}`,
    [connector.id, connector.user_id, deviceId, device.sign_pk, device.kem_pk, device.noise_pk, device.kind]
  );
  if (!row.rows.length) throw new CreateError(403, "identity_not_current");
}

/**
 * The signed-in session is still the account's current credential (not revoked, not
 * expired, same session epoch, account not suspended); share-locked until the
 * transaction ends, so a sign-out or suspension either happened before or waits.
 */
export async function currentSession(client: DatabaseConnection, session: string, user: string): Promise<void> {
  const row = await client.query(
    `SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = $1 AND u.id = $2 AND s.revoked_at IS NULL AND s.expires_at > now()
       AND u.suspended_at IS NULL AND s.account_session_epoch = u.session_epoch
     FOR SHARE OF s, u`,
    [session, user]
  );
  if (!row.rows.length) throw new CreateError(403, "identity_not_current");
}

/** The account is still active; share-locked until the transaction ends. */
export async function currentAccount(client: DatabaseConnection, user: string): Promise<void> {
  const row = await client.query("SELECT 1 FROM users WHERE id = $1 AND suspended_at IS NULL FOR SHARE", [user]);
  if (!row.rows.length) throw new CreateError(403, "identity_not_current");
}

export async function inTransaction<T>(db: DatabasePool, run: (client: DatabaseConnection, read: AuthorityRead) => Promise<T>, read: AuthorityRead = "locked"): Promise<T> {
  const client = await db.connect();
  try {
    await client.query(read === "snapshot" ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
    // Bound lock waits and statement duration in one round trip.
    await client.query("SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '5s'");
    const result = await run(client, read);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export const enrolOp = (device: string, account: string, d: { kind: RegisteredDeviceKind | "hosted" | "escrow"; sign_pk: Buffer; kem_pk: Buffer; noise_pk: Buffer }): PolicyOp => ({
  op: "device-enrol", device, account, kind: d.kind, signPublicKey: d.sign_pk, kemPublicKey: d.kem_pk, noisePublicKey: d.noise_pk
});

/** The outbox row that enrols `device` in `collection`, if any (any keys, any account). */
export const ENROLMENT = `SELECT o.ops, b.seq, b.item, b.state FROM next_policy_outbox o
  LEFT JOIN next_policy_batches b ON b.id = o.batch_id AND b.lost_at IS NULL
  WHERE o.collection_id = $1 AND o.ops->'ops' @> $2::jsonb ORDER BY o.id LIMIT 1`;
export const enrolmentKey = (device: string) => JSON.stringify([{ op: "device-enrol", device }]);
/** The whole immutable enrolment tuple: device, account, kind and all three keys. */
export const exactEnrolment = (device: string, account: string, d: Device) => JSON.stringify([{
  op: "device-enrol", device, account, kind: d.kind,
  signPublicKey: { $hex: d.sign_pk.toString("hex") },
  kemPublicKey: { $hex: d.kem_pk.toString("hex") },
  noisePublicKey: { $hex: d.noise_pk.toString("hex") }
}]);

/** Canonical revocation relation over policy_ops(collection_id,outbox_id,ord,value).
 * Shared by individual guards and inventory discovery; removal permanently
 * denies every historical device enrolment, including earlier ops in one row. */
export const DEVICE_REVOCATIONS = `
  SELECT collection_id,value->>'device' AS device_id FROM policy_ops
  WHERE value->>'op'='device-revoke'
  UNION
  SELECT enrolled.collection_id,enrolled.value->>'device' AS device_id
  FROM policy_ops enrolled JOIN policy_ops removal ON removal.collection_id=enrolled.collection_id
    AND (removal.outbox_id>enrolled.outbox_id OR (removal.outbox_id=enrolled.outbox_id AND removal.ord>enrolled.ord))
  WHERE enrolled.value->>'op'='device-enrol' AND removal.value->>'op'='member-remove'
    AND removal.value->>'account'=enrolled.value->>'account'`;

/** A historical enrolment is never current once the device has been revoked. */
export async function refuseRevoked(client: DatabaseQueryable, collection: string, device: string): Promise<void> {
  const revoked = await client.query(
    `WITH policy_ops AS (
       SELECT o.collection_id,o.id AS outbox_id,e.ord,e.value FROM next_policy_outbox o
       CROSS JOIN LATERAL jsonb_array_elements(o.ops->'ops') WITH ORDINALITY AS e(value,ord)
       WHERE o.collection_id=$1
     ), revoked AS (${DEVICE_REVOCATIONS})
     SELECT 1 FROM revoked WHERE device_id=$2 LIMIT 1`,
    [collection, device]
  );
  if (revoked.rows.length) throw new CreateError(409, "device_revoked");
}

export function refuse(reply: FastifyReply, error: unknown, message: string) {
  if (error instanceof CreateError) {
    const status = error.status === 502 ? 503 : error.status;
    return reply.code(status).send(apiError(error.code, error.code === "account_collection_quota_exceeded"
      ? ACCOUNT_COLLECTION_QUOTA_MESSAGE
      : message, error.details));
  }
  if (isLockTimeout(error)) return reply.code(503).send(apiError("busy", message));
  throw error;
}

/**
 * The latest effective membership op (`op`, `role`) of one account in one
 * collection: native batch position, then row/op order. Queued/lost removals
 * count immediately; a pending member-set does not. One row at most. The
 * arguments are SQL expressions: the collection, the two `membershipFilters`
 * parameters and the account.
 */
export const latestMembership = (collection: string, memberSet: string, memberRemove: string, account: string) =>
  `SELECT e.value->>'op' AS op, e.value->>'role' AS role
       FROM next_policy_outbox o
       LEFT JOIN next_policy_batches b ON b.id = o.batch_id
       CROSS JOIN LATERAL jsonb_array_elements(o.ops->'ops') WITH ORDINALITY AS e(value, ord)
      WHERE o.collection_id = ${collection}
        AND (o.ops->'ops' @> ${memberSet}::jsonb OR o.ops->'ops' @> ${memberRemove}::jsonb)
        AND e.value->>'account' = ${account}
        AND (e.value->>'op' = 'member-remove' OR (e.value->>'op' = 'member-set' AND b.state = 'appended' AND b.lost_at IS NULL))
      ORDER BY CASE WHEN b.state = 'appended' AND b.lost_at IS NULL THEN 0 ELSE 1 END DESC,
        b.seq DESC NULLS LAST, o.id DESC, e.ord DESC
      LIMIT 1`;
/** Containment prefilters for `latestMembership`: member-set, then member-remove. */
export const membershipFilters = (account: string): [string, string] =>
  [JSON.stringify([{ op: "member-set", account }]), JSON.stringify([{ op: "member-remove", account }])];

/**
 * The account is a current member of the collection: its latest effective
 * membership op is a member-set acknowledged by the log. Returns the current role.
 */
export async function currentMember(client: DatabaseQueryable, collection: string, account: string, requiredRole?: "owner"): Promise<string> {
  const latest = await client.query<{ op: string; role: string }>(
    latestMembership("$1", "$2", "$3", "$4"),
    [collection, ...membershipFilters(account), account]
  );
  if (latest.rows[0]?.op !== "member-set") throw new CreateError(409, "not_member");
  if (requiredRole !== undefined && latest.rows[0].role !== requiredRole) throw new CreateError(403, "not_owner");
  return latest.rows[0].role;
}

/** Exact current native device authority, shared by People and background work.
 * Caller owns the transaction. Writers lock the account/owner before the collection;
 * pending removal denies immediately and historical enrolment never revives. */
export async function currentCollectionDevice(client: DatabaseConnection, connector: Connector, collection: string, deviceId: string, device: Device, read: AuthorityRead = "locked"): Promise<void> {
  await currentIdentity(client,connector,deviceId,device,read);
  const owner = (await client.query<{owner_user_id:string}>(
    `SELECT n.owner_user_id FROM next_collections n JOIN users u ON u.id=n.owner_user_id
     WHERE n.collection_id=$1 AND n.runtime='next' AND n.sync IN ('cloud_copy','private') AND n.left_sync_at IS NULL AND u.suspended_at IS NULL
     ${read === "locked" ? "FOR SHARE OF u" : ""}`, [collection]
  )).rows[0];
  if (!owner) throw new CreateError(409,"not_current_collection");
  if (read === "locked") {
    const current = await client.query(
      `SELECT 1 FROM next_collections WHERE collection_id=$1 AND owner_user_id=$2
       AND runtime='next' AND sync IN ('cloud_copy','private') AND left_sync_at IS NULL FOR UPDATE`, [collection,owner.owner_user_id]
    );
    if (!current.rows.length) throw new CreateError(409,"not_current_collection");
  }
  try { await requireCollectionNotDeleted(client,collection); }
  catch (error) {
    if (error instanceof Error && error.message === "collection_deleted") throw new CreateError(409,"collection_deleted");
    throw error;
  }
  await currentMember(client,collection,connector.user_id);
  await refuseRevoked(client,collection,deviceId);
  const enrolled = await client.query(
    `SELECT 1 FROM next_policy_outbox o JOIN next_policy_batches b ON b.id=o.batch_id
     WHERE o.collection_id=$1 AND b.state='appended' AND b.lost_at IS NULL AND o.ops->'ops' @> $2::jsonb LIMIT 1`,
    [collection,exactEnrolment(deviceId,connector.user_id,device)]
  );
  if (!enrolled.rows.length) throw new CreateError(409,"not_enrolled");
}
