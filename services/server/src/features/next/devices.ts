// mdbase-next devices for daemons (interface note
// 2026-10-04-control-daemon-grant-feed-and-relay.md §1-§3).
//
// A daemon pairs as a connector as today, then registers a device with proof of
// possession of its signing key. The device needs no log. On the connector relay
// socket it proves the socket is its own with `device_bind` before any Noise pipe is
// routed to it, and its policy snapshots gain the Noise fields of each grant.
import { randomBytes, verify as edVerify } from "node:crypto";
import type { WebSocket } from "ws";
import {
  APPLICATION_CAPABILITY_DEFINITIONS,
  type ApplicationCapabilityId, type FileCapability
} from "@mdbase-dev/connect-protocol";
import { exactNextPermissionCapabilities } from "@mdbase-dev/connect-protocol/next-authorization";
import type { DatabasePool, DatabaseQueryable } from "../../database-types.js";
import { parseServingCollections } from "../relay/relay-compatibility.js";
import type { RelayBrokerReply } from "../relay/relay-broker.js";
import { ConnectorOperationError } from "../relay/relay-errors.js";
import { NOISE_PIPE_CAPABILITY, type NoisePipes } from "./noise-pipes.js";
import { ed25519PublicKeyObject } from "./policy-keys.js";
import { domainHash, uuidBytes } from "./policy-wire.js";
import { inTransaction } from "./bootstrap-common.js";
import { audit } from "../../platform/audit-events.js";

import { advertiseModeCapability, switchAware } from "./collection-mode-capability.js";

export const NEXT_DEVICE_CAPABILITY = "next_device_v1";

/** Stored consenting identity, not collection/device owner or client metadata. */
export function withAccountId<T extends object>(grant: T, accountId: unknown): T & { account_id: string } {
  if (typeof accountId !== "string" || accountId === "00000000-0000-0000-0000-000000000000"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(accountId)) {
    throw new ConnectorOperationError("capability_contract_incompatible", "The account-bound grant requires a canonical nonzero account UUID.");
  }
  return { ...grant, account_id: accountId };
}
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export class DeviceRegistrationError extends Error {
  constructor(readonly code: "invalid_device" | "challenge_invalid" | "device_keys_changed" | "device_already_bound" | "device_removed" | "identity_not_current", message: string) {
    super(message);
  }
}

// Encodings with the top bit masked, as libsodium compares them (SEC-039).
// Ed25519: the small-order points and the non-canonical y >= p encodings of y = 0, 1.
const WEAK_ED25519 = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
];
// X25519: the low-order u-coordinates, including 0 (all-zero is reserved for recovery devices).
const WEAK_X25519 = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
];

function masked(key: Uint8Array): string {
  const copy = Buffer.from(key);
  copy[31] = copy[31]! & 0x7f;
  return copy.toString("hex");
}

/** A non-canonical (y >= p) Ed25519 encoding: y read little-endian with the sign bit cleared. */
function nonCanonicalEd25519(key: Uint8Array): boolean {
  const y = BigInt(`0x${Buffer.from(key).reverse().toString("hex")}`) & ((1n << 255n) - 1n);
  return y >= (1n << 255n) - 19n;
}

/** Ed25519 public keys a device may not use: small order or non-canonical. */
export function weakSigningKey(key: Uint8Array): boolean {
  return WEAK_ED25519.includes(masked(key)) || nonCanonicalEd25519(key);
}

/** X25519 public keys a device may not use: all-zero or low order. */
export function weakAgreementKey(key: Uint8Array): boolean {
  return WEAK_X25519.includes(masked(key));
}

const bytes = (hex: unknown, size: number): Buffer | null =>
  typeof hex === "string" && new RegExp(`^[0-9a-f]{${size * 2}}$`).test(hex) ? Buffer.from(hex, "hex") : null;

const verifies = (publicKey: Uint8Array, digest: Uint8Array, signature: Uint8Array): boolean => {
  try {
    return edVerify(null, digest, ed25519PublicKeyObject(publicKey), signature);
  } catch {
    return false;
  }
};

export async function issueDeviceChallenge(db: DatabasePool, connectorId: string, now = Date.now()): Promise<{ challenge: string; expires_at: number }> {
  const challenge = randomBytes(32);
  await db.query("DELETE FROM next_device_challenges WHERE connector_id IS NOT NULL AND service_device_id IS NULL AND service_purpose IS NULL AND service_audience IS NULL AND expires_at < now() - interval '1 hour'");
  await db.query(
    "INSERT INTO next_device_challenges (challenge, connector_id, expires_at) VALUES ($1, $2, $3)",
    [challenge, connectorId, new Date(now + CHALLENGE_TTL_MS)]
  );
  return { challenge: challenge.toString("hex"), expires_at: now + CHALLENGE_TTL_MS };
}

/** `H("mdbase/v1/cp-enrol", challenge ‖ connector ‖ device ‖ sign_pk ‖ kem_pk ‖ noise_pk)`. */
export function deviceRegistrationDigest(input: { challenge: Uint8Array; connectorId: string; deviceId: string; signPk: Uint8Array; kemPk: Uint8Array; noisePk: Uint8Array }): Uint8Array {
  return domainHash("mdbase/v1/cp-enrol", Buffer.concat([
    input.challenge, uuidBytes(input.connectorId), uuidBytes(input.deviceId), input.signPk, input.kemPk, input.noisePk
  ]));
}

/**
 * Register (or re-register with identical keys) the daemon device of a connector.
 * A daemon that signed in again moves its device and collections to the new
 * connector and returns the old connectors it retired, for the caller to fence
 * on the relay.
 * The challenge is consumed in the same transaction.
 */
export async function registerDevice(
  db: DatabasePool,
  connector: { id: string; user_id: string },
  body: Record<string, unknown>,
  originalTokenHash: string
): Promise<{ device_id: string; retired?: Array<{ connector_id: string; fence_generation: string }> }> {
  if (typeof originalTokenHash !== "string" || originalTokenHash.length === 0) {
    throw new DeviceRegistrationError("identity_not_current", "The connector credential is no longer current.");
  }
  const deviceId = typeof body.device_id === "string" && /^[0-9a-f-]{36}$/.test(body.device_id) ? body.device_id : null;
  const kind = body.kind === "desktop" || body.kind === "mobile" || body.kind === "app-runtime" || body.kind === "cli" ? body.kind : null;
  const signPk = bytes(body.sign_pk, 32);
  const kemPk = bytes(body.kem_pk, 32);
  const noisePk = bytes(body.noise_pk, 32);
  const challenge = bytes(body.challenge, 32);
  const sig = bytes(body.sig, 64);
  if (!deviceId || !kind || !signPk || !kemPk || !noisePk || !challenge || !sig) {
    throw new DeviceRegistrationError("invalid_device", "The device registration is malformed.");
  }
  if (weakSigningKey(signPk) || weakAgreementKey(kemPk) || weakAgreementKey(noisePk)) {
    throw new DeviceRegistrationError("invalid_device", "A device key is weak, small order or non-canonical.");
  }
  const digest = deviceRegistrationDigest({ challenge, connectorId: connector.id, deviceId, signPk, kemPk, noisePk });
  if (!verifies(signPk, digest, sig)) throw new DeviceRegistrationError("invalid_device", "The device signature does not verify.");
  return inTransaction(db, async client => {
    // The target connector lock is shared with legacy retirement. An identity
    // loaded before BEGIN is never enough: recheck the ORIGINAL request digest,
    // owner and account currentness before consuming a challenge or inserting.
    // Account FIRST, as inventory and retirement do: a user/connector lock
    // inversion could otherwise deadlock an inventory against this enrollment.
    const account = await client.query(
      "SELECT id FROM users WHERE id = $1 AND suspended_at IS NULL FOR SHARE",
      [connector.user_id]
    );
    if (!account.rows.length) {
      throw new DeviceRegistrationError("identity_not_current", "The connector account is no longer current.");
    }
    const current = await client.query(
      `SELECT id FROM connectors WHERE id = $1 AND user_id = $2 AND token_hash = $3
         AND revoked_at IS NULL FOR UPDATE`,
      [connector.id, connector.user_id, originalTokenHash]
    );
    if (!current.rows.length) {
      throw new DeviceRegistrationError("identity_not_current", "The connector credential is no longer current.");
    }
    const used = await client.query(
      `UPDATE next_device_challenges SET used_at = now()
       WHERE challenge = $1 AND connector_id = $2 AND service_device_id IS NULL
         AND service_purpose IS NULL AND service_audience IS NULL AND used_at IS NULL AND expires_at > now()`,
      [challenge, connector.id]
    );
    if (used.rowCount !== 1) throw new DeviceRegistrationError("challenge_invalid", "The challenge is unknown, used or expired.");
    const existing = await client.query<{ id: string; connector_id: string; user_id: string; kind: string; sign_pk: Buffer; kem_pk: Buffer; noise_pk: Buffer }>(
      "SELECT id, connector_id, user_id, kind, sign_pk, kem_pk, noise_pk FROM next_devices WHERE id = $1 OR connector_id = $2 FOR UPDATE",
      [deviceId, connector.id]
    );
    if (existing.rows.some(row => row.id !== deviceId)) {
      throw new DeviceRegistrationError("device_already_bound", "This connector or device is already registered to another.");
    }
    const row = existing.rows[0];
    // Any subsequent identity refusal rolls this advertisement back too.
    if (row) await advertiseModeCapability(client, deviceId, body.capabilities);
    if (!row) {
      await client.query(
        `INSERT INTO next_devices (id, connector_id, user_id, kind, sign_pk, kem_pk, noise_pk, mode_switch_v2_advertised)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [deviceId, connector.id, connector.user_id, kind, signPk, kemPk, noisePk, switchAware(body.capabilities)]
      );
      return { device_id: deviceId };
    }
    const sameKeys = row.sign_pk.equals(signPk) && row.kem_pk.equals(kemPk) && row.noise_pk.equals(noisePk);
    if (row.connector_id === connector.id) {
      if (!sameKeys) throw new DeviceRegistrationError("device_keys_changed", "A device's keys never change; register a new device.");
      return { device_id: deviceId };
    }
    // The same computer signed in again (sign-out forgets the connector token
    // locally, so the device row still names the old connector). Move the
    // device to the new connector and retire the old one, but only for the same
    // account's desktop/CLI device with identical keys (the signature above
    // proves possession of them) whose old connector is still live. A connector
    // that was revoked (computer removed, account revoked) keeps its device
    // retired: the caller, which proved it holds this device's keys, is told so
    // and registers a new device instead. Device enrolments and revocations in
    // collection logs are untouched.
    if (row.user_id !== connector.user_id || row.kind !== kind || (kind !== "desktop" && kind !== "cli") || !sameKeys) {
      throw new DeviceRegistrationError("device_already_bound", "This connector or device is already registered to another.");
    }
    const retired = await client.query<{ fence_generation: string | number }>(
      `UPDATE connectors SET revoked_at = now(), relay_generation = relay_generation + 1
       WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
       RETURNING relay_generation AS fence_generation`,
      [row.connector_id, connector.user_id]
    );
    if (!retired.rows[0]) {
      throw new DeviceRegistrationError("device_removed", "This device belongs to a computer that was removed; register a new device.");
    }
    const generation = String(retired.rows[0].fence_generation);
    await client.query("UPDATE next_devices SET connector_id = $2 WHERE id = $1", [deviceId, connector.id]);
    await moveConnectorCollections(client, connector.user_id, row.connector_id, connector.id);
    await audit(client, connector.user_id, "connector.revoked", row.connector_id, {
      reason: "device_signed_in_again", device_id: deviceId, replaced_by: connector.id, fence_generation: generation
    });
    // Earlier sign-ins on this computer whose device registration was refused
    // (before devices could move) left connectors that nothing can use: their
    // tokens were forgotten locally and they never had a device. Retire them,
    // as removing a computer would, but only this computer's: same account and
    // name, created after the device's previous connector and before this one,
    // never a legacy connector (those report a relay key), an app installation
    // or anything with a device.
    const leftovers = await client.query<{ id: string; fence_generation: string }>(
      `UPDATE connectors c SET revoked_at = now(), relay_generation = c.relay_generation + 1
       FROM connectors current_connector, connectors previous_connector
       WHERE current_connector.id = $2 AND previous_connector.id = $3
         AND c.user_id = $1 AND c.revoked_at IS NULL AND c.id <> $2
         AND c.name = current_connector.name AND c.relay_public_key IS NULL
         AND c.created_at > previous_connector.created_at AND c.created_at < current_connector.created_at
         AND NOT EXISTS (SELECT 1 FROM next_devices d WHERE d.connector_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM installation_device_credentials i WHERE i.connector_id = c.id)
       RETURNING c.id, c.relay_generation::text AS fence_generation`,
      [connector.user_id, connector.id, row.connector_id]
    );
    for (const leftover of leftovers.rows) {
      await audit(client, connector.user_id, "connector.revoked", leftover.id, {
        reason: "unregistered_sign_in_replaced", device_id: deviceId, replaced_by: connector.id, fence_generation: leftover.fence_generation
      });
    }
    return {
      device_id: deviceId,
      retired: [
        { connector_id: row.connector_id, fence_generation: generation },
        ...leftovers.rows.map(leftover => ({ connector_id: leftover.id, fence_generation: leftover.fence_generation }))
      ]
    };
  });
}

/**
 * Move a rebound device's collection rows from its retired connector to its new
 * one, keeping their IDs, authority and grants, so apps the user approved keep
 * working without approving again. A row the new connector already reported
 * (as a candidate, while the old connector still held authority) is replaced
 * when nothing refers to it. Grants are not otherwise changed: a revoked grant
 * stays revoked; one still awaiting the old connector's acknowledgement is bound
 * again by the new connector's next policy snapshot, which never contains it.
 */
async function moveConnectorCollections(client: DatabaseQueryable, userId: string, from: string, to: string): Promise<void> {
  await client.query(
    `DELETE FROM collections r
     WHERE r.connector_id = $3 AND r.user_id = $1 AND r.authority_state = 'candidate'
       AND EXISTS (SELECT 1 FROM collections o WHERE o.connector_id = $2 AND o.user_id = $1
                     AND o.local_id = r.local_id AND o.authority_state = 'active')
       AND NOT EXISTS (SELECT 1 FROM grants g WHERE g.collection_id = r.id)
       AND NOT EXISTS (SELECT 1 FROM authority_transfers t WHERE t.local_collection_id = r.id)
       AND NOT EXISTS (SELECT 1 FROM hosted_collections h WHERE h.transferred_collection_id = r.id)`,
    [userId, from, to]
  );
  // The new connector's inventory revisions start again: the next inventory it
  // sends confirms or removes each moved row, exactly as for its own rows.
  const moved = await client.query<{ id: string }>(
    `UPDATE collections o SET connector_id = $3, last_inventory_revision = 0
     WHERE o.connector_id = $2 AND o.user_id = $1
       AND NOT EXISTS (SELECT 1 FROM collections r WHERE r.connector_id = $3 AND r.local_id = o.local_id)
     RETURNING o.id`,
    [userId, from, to]
  );
  if (!moved.rows.length) return;
  // Revocation barriers were sequences of the retired connector's policy, which
  // can never be acknowledged now. Clearing them lets the new connector's next
  // snapshot bind them (buildPolicySnapshot) and its acknowledgement confirm them.
  await client.query(
    `UPDATE grants SET revocation_policy_sequence = NULL
     WHERE collection_id = ANY($1::uuid[]) AND revoked_at IS NOT NULL
       AND revocation_confirmed_at IS NULL AND hosted_replica_id IS NULL`,
    [moved.rows.map(r => r.id)]
  );
}

/** `H("mdbase/v1/relay-device", connector ‖ session ‖ device_nonce)`; session is the relay generation. */
export function deviceBindDigest(connectorId: string, sessionId: string, nonce: Uint8Array): Uint8Array {
  return domainHash("mdbase/v1/relay-device", Buffer.concat([uuidBytes(connectorId), Buffer.from(sessionId, "utf8"), nonce]));
}

/**
 * Per-socket device state on the connector relay. Nothing here changes a socket that
 * did not offer `next_device_v1`.
 */
export class NextRelayDevices {
  private readonly sockets = new WeakMap<WebSocket, {
    nonce: Buffer;
    pipes: boolean;
    binding: boolean;
    deviceId?: string;
    oldConnectorRunning: boolean;
    servingCollections?: ReadonlySet<string>;
    capabilities: readonly string[];
  }>();

  constructor(private readonly db: DatabasePool, private readonly pipes?: NoisePipes) {}

  /** Text messages from the daemon that this module handles. */
  handlesMessage(type: unknown): boolean {
    return type === "device_bind" || type === "pipe_close" || type === "serving_collections";
  }

  async handleMessage(socket: WebSocket, connectorId: string, sessionId: string, message: Record<string, unknown>): Promise<void> {
    if (message.type === "device_bind") return this.bind(socket, connectorId, sessionId, message);
    if (!this.boundDevice(socket)) return;
    if (message.type === "serving_collections") {
      const state = this.sockets.get(socket);
      const parsed = parseServingCollections(message.collections);
      if (state && parsed !== undefined) state.servingCollections = new Set(parsed);
      return;
    }
    this.pipes?.handleDeviceClose(socket, message);
  }

  /** Binary frames from the daemon: true when consumed as a Noise pipe frame. */
  handleBinary(socket: WebSocket, raw: Buffer): boolean {
    return this.boundDevice(socket) !== undefined && (this.pipes?.handleDeviceBinary(socket, raw) ?? false);
  }

  negotiated(capabilities: readonly string[]): boolean {
    return capabilities.includes(NEXT_DEVICE_CAPABILITY);
  }

  /** Extra `relay_welcome` fields: a fresh nonce when the connector offered the capability. */
  /** `oldConnectorRunning` and `servingCollections` are the daemon's `relay_hello` reports, held in memory for this socket only. */
  welcome(socket: WebSocket, capabilities: readonly string[], oldConnectorRunning = false, servingCollections?: readonly string[]): { device_nonce?: string } {
    if (!this.negotiated(capabilities)) return {};
    const nonce = randomBytes(32);
    this.sockets.set(socket, {
      nonce,
      binding: false,
      pipes: this.pipes !== undefined && capabilities.includes(NOISE_PIPE_CAPABILITY),
      oldConnectorRunning,
      ...(servingCollections !== undefined ? { servingCollections: new Set(servingCollections) } : {}),
      capabilities: [...capabilities]
    });
    return { device_nonce: nonce.toString("hex") };
  }

  /** Handle `device_bind`; replies `device_bound` or `device_bind_failed`. */
  private async bind(socket: WebSocket, connectorId: string, sessionId: string, message: Record<string, unknown>): Promise<void> {
    const state = this.sockets.get(socket);
    const reply = (value: Record<string, unknown>) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(value));
    };
    const deviceId = typeof message.device_id === "string" ? message.device_id : "";
    const sig = bytes(message.sig, 64);
    if (state?.binding || state?.deviceId) return reply({ type: "device_bind_failed", reason: "already_bound" });
    if (!state || !sig) return reply({ type: "device_bind_failed", reason: "invalid" });
    // Message handlers overlap. Reserve the socket before lookup, but expose a
    // bound device only after verification and subscription both succeed.
    state.binding = true;
    try {
      const device = await this.db.query<{ sign_pk: Buffer }>(
        `SELECT d.sign_pk FROM next_devices d JOIN connectors c ON c.id = d.connector_id
         WHERE d.id = $1 AND d.connector_id = $2 AND c.revoked_at IS NULL`,
        [deviceId, connectorId]
      ).catch(() => ({ rows: [] as Array<{ sign_pk: Buffer }> }));
      const row = device.rows[0];
      if (!row || !verifies(row.sign_pk, deviceBindDigest(connectorId, sessionId, state.nonce), sig)) {
        return reply({ type: "device_bind_failed", reason: "unknown_device_or_signature" });
      }
      await advertiseModeCapability(this.db, deviceId, state.capabilities);
      if (socket.readyState !== 1) return;
      if (state.pipes) await this.pipes!.attach(socket, connectorId, sessionId, deviceId);
      if (socket.readyState !== 1) return;
      state.deviceId = deviceId;
      reply({ type: "device_bound", device_id: deviceId, noise_pipes: state.pipes });
    } finally {
      state.binding = false;
    }
  }

  /** Internal owner query; never pushes policy, opens a pipe, or sends a daemon frame. */
  presence(socket: WebSocket, generation: string, message: unknown): RelayBrokerReply {
    const body = message as { device_id?: unknown; collection_id?: unknown } | null;
    const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const validKeys = keys.length > 0 && keys.every((key) => key === "device_id" || key === "collection_id");
    const collectionId = typeof body?.collection_id === "string" ? body.collection_id.toLowerCase() : undefined;
    if (!body || !validKeys
        || typeof body.device_id !== "string" || !uuid.test(body.device_id)
        || (body.collection_id !== undefined && (!collectionId || !uuid.test(collectionId)))) {
      return { version: 1, ok: false, error: { kind: "internal", code: "invalid_broker_command", message: "The relay command was invalid." } };
    }
    const bound = this.pipes?.isBound(socket, generation, body.device_id) ?? false;
    const state = this.sockets.get(socket);
    // A bound daemon whose collections are still held by a legacy connector, or that
    // reports it is not serving this collection, cannot serve it right now.
    const detail: Record<string, unknown> = {};
    if (bound && state?.oldConnectorRunning) detail.old_connector_running = true;
    if (bound && collectionId && state?.servingCollections !== undefined && !state.servingCollections.has(collectionId)) {
      detail.not_serving = true;
    }
    return { version: 1, ok: true, value: bound, ...(Object.keys(detail).length > 0 ? { detail } : {}) };
  }

  boundDevice(socket: WebSocket): string | undefined {
    return socket.readyState === 1 ? this.sockets.get(socket)?.deviceId : undefined;
  }
}

/**
 * The v2 capability groups a grant's operations cover exactly, for the daemon's access
 * list. `offline.replica` is never offered for a local collection. V1 requires
 * a published next binding and an exact record/file pair; unbound grants retain
 * their envelope compatibility behavior.
 */
export function grantCapabilityGroups(semanticCapabilities: number | undefined, operations: readonly string[], nextBound = false, files?: FileCapability | null): string[] | undefined {
  if (semanticCapabilities === 1 && nextBound) return exactNextPermissionCapabilities(operations, files?.actions ?? []);
  if (semanticCapabilities !== 2) return undefined;
  const granted = new Set(operations);
  return (Object.keys(APPLICATION_CAPABILITY_DEFINITIONS) as ApplicationCapabilityId[]).filter((group) =>
    group !== "offline.replica" && APPLICATION_CAPABILITY_DEFINITIONS[group].every((operation) => granted.has(operation)));
}

/** Canonical policy.md H(client-fp) prefix: first 16 hex, xxxx-xxxx-xxxx-xxxx. */
export function clientFingerprint(clientPk: Uint8Array): string {
  const hex = Buffer.from(domainHash("mdbase/v1/client-fp", clientPk)).toString("hex").slice(0, 16);
  return hex.match(/.{4}/g)!.join("-");
}
