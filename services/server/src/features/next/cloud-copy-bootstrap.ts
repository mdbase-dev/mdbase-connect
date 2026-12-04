// Cloud-copy collection bootstrap on the next control plane. Service-assisted
// keying applies to cloud copies only; private collections never enter these routes.
// Mounted only with MDBASE_NEXT_CLOUD_COPY_BOOTSTRAP=1.
//
// - Service-created (`POST /v1/next/collections/cloud-copy/service`): an account with
//   no user device gets a cloud copy. Genesis enrols the hosted and escrow service
//   devices only; hosted, the first member, generates the epoch key and wraps it for
//   hosted and escrow.
// - Owner-device (`POST /v1/next/collections/cloud-copy`): an owner's registered device
//   creates it; genesis also enrols that device, whose initial rekey keys everyone.
// - Device join (`POST /v1/next/collections/:id/devices`): a device registered under the
//   owner's authenticated connector is enrolled (control-signed); hosted, or escrow,
//   then wraps the current epoch key to it. Refused for anything but a current cloud
//   copy, so a private collection never enrols a device this way.
//
// The control plane never holds a collection key. Each deployment generates its own
// service device; the first committed record wins, and nothing is ever deleted on a
// failure path.
import { requireDesktopSyncVersion } from "./desktop-sync-minimum.js";
import { advertiseModeCapability, modeCapabilitySchema, requireModeMintCapability } from "./collection-mode-capability.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { DatabaseConnection, DatabasePool } from "../../database-types.js";
import { apiError } from "../../platform/http-errors.js";
import { requireInstallationDeviceConnector, requireSessionContext, requireUser, type ConnectorIdentity } from "../../platform/request-authentication.js";
import { LOG_TOKEN_LIFETIME_MS, type LogServiceClient } from "./log-service-client.js";
import {
  authenticate, CreateError, currentAccount, currentIdentity, currentMember, currentSession, ENROLMENT, enrolmentKey, enrolOp, exactEnrolment,
  inTransaction, joinedDisplayName, lock, NIL, refuse as refuseCommon, refuseRevoked, SERVICE_ACCOUNT, type Device, type Proof
} from "./bootstrap-common.js";
import { queueNextPolicy, registerNextCollection, type PolicyEmitter } from "./policy-outbox.js";
import { domainHash, encodeCbor, uuidBytes } from "./policy-wire.js";
import { ServiceDeviceError, storeServiceDevice } from "./service-devices.js";
import { pitrCollection, pitrLabel, pitrLogUrl } from "./lab-pitr-config.js";
import { appendedCloudCopyBatch, appendedCloudCopyGenesis, cloudCopyMetadata, createServiceCloudCopy, currentCloudCopy,
  existingCloudCopy as existing, generateCloudCopyServices, loadCloudCopyRecords, type CloudCopyBootstrapOptions } from "./service-cloud-copy.js";

import { installationCollections, privateDeviceCollections, requireInstallationScope } from "./installation-scope.js";
import { collectionDisplayName, DEFAULT_COLLECTION_DISPLAY_NAME, validateInitialCollectionName } from "./collection-display-name.js";
import { registerCollectionNameRoutes } from "./collection-name-routes.js";
import { requireCollectionNotDeleted } from "./collection-deletion.js";

function refuse(reply: FastifyReply, error: unknown, message: string) {
  if (error instanceof ServiceDeviceError) {
    const status = error.status === 502 ? 503 : error.status;
    return reply.code(status).send(apiError(error.code, message));
  }
  return refuseCommon(reply, error, message);
}

/** `H("mdbase/v1/cloud-copy-create", cbor[challenge, connector, device, collection])`, signed by the owner's device. */
export function cloudCopyCreateDigest(input: { challenge: Uint8Array; connector: string; device: string; collection: string }): Uint8Array {
  return domainHash("mdbase/v1/cloud-copy-create", encodeCbor([input.challenge, uuidBytes(input.connector), uuidBytes(input.device), uuidBytes(input.collection)]));
}

/** `H("mdbase/v1/cloud-copy-join", cbor[challenge, connector, device, collection])`, signed by the joining device. */
export function cloudCopyJoinDigest(input: { challenge: Uint8Array; connector: string; device: string; collection: string }): Uint8Array {
  return domainHash("mdbase/v1/cloud-copy-join", encodeCbor([input.challenge, uuidBytes(input.connector), uuidBytes(input.device), uuidBytes(input.collection)]));
}

async function currentJoiningCloudCopy(client: DatabaseConnection, collection: string, connector: ConnectorIdentity): Promise<void> {
  await requireInstallationScope(client,connector,collection);
  const current = await client.query<{ current: boolean }>("SELECT n.runtime='next' AND n.sync='cloud_copy' AND n.left_sync_at IS NULL AND owner.suspended_at IS NULL AS current FROM next_collections n JOIN users owner ON owner.id=n.owner_user_id WHERE n.collection_id=$1 FOR UPDATE OF n",[collection]);
  if (!current.rows.length) throw new CreateError(404,"not_found");
  try {
    await currentMember(client,collection,connector.user_id);
  } catch (error) {
    if (error instanceof CreateError && error.code === "not_member") throw new CreateError(404,"not_found");
    throw error;
  }
  if (!current.rows[0].current) throw new CreateError(409,"not_current_cloud_copy");
  try {
    await requireCollectionNotDeleted(client, collection);
  } catch (error) {
    if (error instanceof Error && error.message === "collection_deleted") throw new CreateError(409, "collection_deleted");
    throw error;
  }
}

export function registerCloudCopyRoutes(app: FastifyInstance, options: {
  db: DatabasePool; next: CloudCopyBootstrapOptions["next"]; emitter: PolicyEmitter;
  log: Pick<LogServiceClient, "controlItemAt" | "controlItemsAfter" | "head" | "mintToken">;
  /** Native registry floor for owner deletion; absent in tests that need none. */
  deletionFloor?: Pick<LogServiceClient, "recordCollectionDeletion">; fetchImpl?: typeof fetch; now?: () => number;
  tailscaleAuth?: boolean;
}): void {
  const deployments = options.next.cloudCopyBootstrap;
  if (!deployments) throw new Error("cloud-copy routes need MDBASE_NEXT_CLOUD_COPY_BOOTSTRAP=1");
  registerCollectionNameRoutes(app, options.db, options.log, options.deletionFloor, { tailscaleAuth: options.tailscaleAuth });
  const rootKeyId = Buffer.from(options.next.policyCert.root_key_id, "hex");
  const uuid = { type: "string", pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$" };
  const proof = { device_id: uuid, challenge: { type: "string", pattern: "^[0-9a-f]{64}$" }, sig: { type: "string", pattern: "^[0-9a-f]{128}$" }, capabilities: modeCapabilitySchema };
  const limited = { bodyLimit: 4096, config: { rateLimit: { max: 6, timeWindow: "1 minute" } } };
  const generateFor = generateCloudCopyServices.bind(null, options);
  const appendedBatch = appendedCloudCopyBatch.bind(null, options);
  const appendedGenesis = appendedCloudCopyGenesis.bind(null, options);
  const loadRecords = loadCloudCopyRecords;
  const created = cloudCopyMetadata.bind(null, options);
  const pitr = options.next.logService.labPitr;
  const existingFor = (client: DatabaseConnection, collection: string, owner: string) => existing(client, collection, owner, pitr);
  const fixtureName = (collection: string, owner: string, name: string) => {
    if (pitrCollection(pitr, collection) && (owner !== pitr!.owner || name !== pitrLabel(pitr!, collection))) throw new CreateError(403, "lab_pitr_fixture_required");
  };

  const mint = async (client: DatabaseConnection, device: string, signPk: Buffer, collection: string, capabilities?: string[]) => {
    await requireModeMintCapability(client, collection, capabilities);
    await advertiseModeCapability(client, device, capabilities);
    const expiresAt = (options.now ?? Date.now)() + LOG_TOKEN_LIFETIME_MS;
    return { device_id: device, token: options.log.mintToken({ device, signPublicKey: signPk, collection, expiresAt }), expires_at: expiresAt };
  };

  // Metadata is installation-scoped, never an account inventory or readiness claim.
  app.get("/v1/next/collections", async (request,reply) => {
    reply.header("cache-control","no-store");
    const connector = await requireInstallationDeviceConnector(request,reply,options.db);
    if (!connector) return reply;
    if (!connector.installation_device_id) return reply.code(403).send(apiError("installation_credential_required","Use an installation credential."));
    // Opt-in (`?include=file_actions,mode`), so SDKs that check the exact row shape
    // keep working. `mode` adds each row's mode and, with it, the Private collections
    // this installation has device consent for (docs/installation-private-device.md).
    const include = (request.query as {include?: unknown} | undefined)?.include;
    const included = typeof include === "string" ? include.split(",") : [];
    const fileActions = included.includes("file_actions");
    try {
      return await inTransaction(options.db,async client=> {
        await requireInstallationScope(client,connector);
        const cloudCopies = await installationCollections(client,connector.user_id,connector.id,connector.installation_device_id,fileActions);
        if (!included.includes("mode")) return {collections:cloudCopies};
        const collections = [
          ...cloudCopies.map(row=>({...row,mode:"cloud_copy" as const})),
          ...(await privateDeviceCollections(client,options.next,connector,fileActions)).map(row=>({...row,mode:"private" as const})),
        ].sort((a,b)=>a.collection_id<b.collection_id?-1:1);
        if (collections.length>1000) throw new CreateError(409,"installation_scope_limit");
        return {collections};
      });
    } catch (error) { return refuse(reply,error,"The approved collection list is unavailable."); }
  });

  // ---- Service-created: the account, no device. ----
  app.post<{ Body: { collection_id: string; display_name?: string } }>("/v1/next/collections/cloud-copy/service", {
    ...limited,
    preValidation: validateInitialCollectionName,
    schema: { body: { type: "object", additionalProperties: false, required: ["collection_id"], properties: { collection_id: uuid, display_name: { type: "string" } } } }
  }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const initialDisplayName = request.body.display_name;
    // Session credentials are rechecked after every await; Tailscale identities have
    // no session row, so for them the account itself is.
    let user: { id: string };
    let current: (client: DatabaseConnection) => Promise<void>;
    if (options.tailscaleAuth) {
      const u = await requireUser(request, reply, options.db, true);
      if (!u) return reply;
      user = u;
      current = (client) => currentAccount(client, u.id);
    } else {
      const context = await requireSessionContext(request, reply, options.db);
      if (!context) return reply;
      user = context.user;
      current = (client) => currentSession(client, context.sessionId, context.user.id);
    }
    const collection = request.body.collection_id.toLowerCase();
    if (collection === NIL) return reply.code(400).send(apiError("invalid_request", "Nil identifiers are not accepted."));
    try {
      const displayName = collectionDisplayName(initialDisplayName === undefined ? DEFAULT_COLLECTION_DISPLAY_NAME : initialDisplayName);
      return await createServiceCloudCopy(options, { collection, owner: user.id, runtime: "next", displayName, current });
    } catch (error) {
      if (error instanceof ServiceDeviceError || error instanceof CreateError && error.status !== 503) {
        return refuse(reply, error, "The cloud copy is not current for this account.");
      }
      return reply.code(503).send(apiError("not_ready", "The cloud copy outcome is not verified; retry."));
    }
  });

  // ---- Owner-device: a registered device of the owner creates it. ----
  app.post<{ Body: Proof & { collection_id: string; display_name?: string } }>("/v1/next/collections/cloud-copy", {
    ...limited,
    preValidation: validateInitialCollectionName,
    schema: { body: {
      type: "object", additionalProperties: false, required: ["collection_id", "device_id", "challenge", "sig"],
      properties: { collection_id: uuid, display_name: { type: "string" }, ...proof }
    } }
  }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const initialDisplayName = request.body.display_name;
    const connector = await requireInstallationDeviceConnector(request, reply, options.db);
    if (!connector) return reply;
    const body = { ...request.body, collection_id: request.body.collection_id.toLowerCase(), device_id: request.body.device_id.toLowerCase() };
    const collection = body.collection_id;
    if (collection === NIL || body.device_id === NIL) return reply.code(400).send(apiError("invalid_request", "Nil identifiers are not accepted."));
    const digest = (challenge: Uint8Array) => cloudCopyCreateDigest({ challenge, connector: connector.id, device: body.device_id, collection });
    let device: Device;
    try {
      const displayName = collectionDisplayName(initialDisplayName === undefined ? DEFAULT_COLLECTION_DISPLAY_NAME : initialDisplayName);
      fixtureName(collection, connector.user_id, displayName);
      // 1. Proof and ownership, consuming the challenge. No network call holds a lock.
      let exists: boolean;
      ({ device, exists } = await inTransaction(options.db, async (client) => {
        await lock(client, collection);
        const owner = await authenticate(client, body, connector, digest);
        requireDesktopSyncVersion(owner.kind, request.headers["user-agent"]);
        await currentIdentity(client,connector,body.device_id,owner);
        const exists = await existingFor(client, collection, connector.user_id);
        await requireInstallationScope(client,connector,exists?collection:undefined,exists?"locked":"create");
        return { device: owner, exists };
      }));
      if (!exists) {
        const generated = await generateFor(collection);
        // 2. Recheck the identity and the collection, then register genesis and store
        // the records together. The first committed record wins.
        await inTransaction(options.db, async (client) => {
          await lock(client, collection);
          await currentIdentity(client, connector, body.device_id, device);
          await requireInstallationScope(client,connector,undefined,"create");
          // Created concurrently: the retry path rechecks the enrolled device.
          if (await existingFor(client, collection, connector.user_id)) throw new CreateError(503, "not_ready");
          await registerNextCollection(client, {
            collectionId: collection, ownerUserId: connector.user_id, runtime: "next", sync: "cloud_copy", rootKeyId, displayName,
            ops: [
              { op: "genesis", owner: connector.user_id, root: rootKeyId, state: "cloud-copy" },
              { op: "member-set", account: connector.user_id, role: "owner" },
              enrolOp(body.device_id, connector.user_id, device),
              ...generated.map((record) => enrolOp(record.device_id, SERVICE_ACCOUNT, record))
            ]
          });
          for (const record of generated) await storeServiceDevice(client, collection, record);
          if (connector.installation_device_id) await client.query("INSERT INTO installation_collection_scopes(connector_id,collection_id) VALUES($1,$2)",[connector.id,collection]);
        });
      }
    } catch (error) {
      return refuse(reply, error, "The cloud copy was not created; retry with a fresh proof.");
    }
    try {
      // 3. Only an appended genesis whose exact bytes the log returns counts as created.
      const genesis = await appendedGenesis(collection);
      const head = await options.log.head(collection);
      // 4. After every await: the identity, the collection and the enrolment are
      // current, and stay locked until the token is minted.
      return await inTransaction(options.db, async (client) => {
        await currentIdentity(client, connector, body.device_id, device);
        await currentCloudCopy(client, collection, connector.user_id);
        await requireInstallationScope(client,connector,collection);
        if (connector.installation_device_id) await currentMember(client,collection,connector.user_id);
        await refuseRevoked(client, collection, body.device_id);
        // The requesting device must be the one the genesis enrolled, with the same keys.
        const enrolled = await client.query(
          `SELECT 1 FROM next_policy_outbox WHERE id = (SELECT min(id) FROM next_policy_outbox WHERE collection_id = $1)
             AND ops->'ops' @> $2::jsonb`,
          [collection, exactEnrolment(body.device_id, connector.user_id, device)]
        );
        if (!enrolled.rows.length) throw new CreateError(409, "collection_exists");
        const records = await loadRecords(client, collection);
        return {
          ...created(collection, connector.user_id, head, genesis.item, records),
          // Public identities enrolled by the genesis; advisory. Consumers compute the
          // legal recipient set from the verified log.
          rekey_recipients: [body.device_id, ...records.map((record) => record.device_id)],
          device: await mint(client, body.device_id, device.sign_pk, collection, body.capabilities)
        };
      });
    } catch (error) {
      if (error instanceof CreateError && error.status !== 503) return refuse(reply, error, "The cloud copy is not current for this device.");
      return reply.code(503).send(apiError("not_ready", "The cloud copy outcome is not verified; retry with a fresh proof."));
    }
  });

  // ---- Device join: a current member account's registered device. ----
  app.post<{ Params: { id: string }; Body: Proof }>("/v1/next/collections/:id/devices", {
    ...limited,
    schema: {
      params: { type: "object", required: ["id"], properties: { id: uuid } },
      body: { type: "object", additionalProperties: false, required: ["device_id", "challenge", "sig"], properties: proof }
    }
  }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const connector = await requireInstallationDeviceConnector(request, reply, options.db);
    if (!connector) return reply;
    const collection = request.params.id.toLowerCase();
    const body = { ...request.body, device_id: request.body.device_id.toLowerCase() };
    if (collection === NIL || body.device_id === NIL) return reply.code(400).send(apiError("invalid_request", "Nil identifiers are not accepted."));
    const digest = (challenge: Uint8Array) => cloudCopyJoinDigest({ challenge, connector: connector.id, device: body.device_id, collection });
    let device: Device;
    try {
      device = await inTransaction(options.db, async (client) => {
        await lock(client, collection);
        const joining = await authenticate(client, body, connector, digest);
        requireDesktopSyncVersion(joining.kind, request.headers["user-agent"]);
        // The connector, account and device are current and stay locked until the
        // enrolment commits: a revocation racing this request waits or wins.
        await currentIdentity(client, connector, body.device_id, joining);
        // Cloud copy only: a private collection, or one that has left sync, refuses
        // before any policy op exists.
        await currentJoiningCloudCopy(client, collection, connector);
        await refuseRevoked(client, collection, body.device_id);
        const prior = (await client.query<{ ops: { ops: Array<Record<string, unknown>> } }>(ENROLMENT, [collection, enrolmentKey(body.device_id)])).rows[0];
        if (prior) {
          const same = (await client.query(ENROLMENT, [collection, exactEnrolment(body.device_id, connector.user_id, joining)])).rows.length > 0;
          if (!same) throw new CreateError(409, "device_enrolled_differently");
        } else if (!(await queueNextPolicy(client, collection, [enrolOp(body.device_id, connector.user_id, joining)]))) {
          throw new CreateError(409, "not_current_cloud_copy");
        }
        return joining;
      });
    } catch (error) {
      return refuse(reply, error, "The device was not enrolled; retry with a fresh proof.");
    }
    try {
      await options.emitter.drainCollection(collection);
      const row = (await options.db.query<{ seq: string | null; item: Buffer | null; state: string | null }>(
        ENROLMENT, [collection, exactEnrolment(body.device_id, connector.user_id, device)]
      )).rows[0];
      const batch = await appendedBatch(collection, row);
      // The joining device pins the collection's genesis before it trusts the log:
      // the exact seq-1 bytes the log returns (candidate bytes; it verifies them).
      const genesis = await appendedGenesis(collection);
      return await inTransaction(options.db, async (client) => {
        await currentIdentity(client, connector, body.device_id, device);
        await currentJoiningCloudCopy(client, collection, connector);
        await refuseRevoked(client, collection, body.device_id);
        // Hosted (or escrow) wraps the current epoch key to this device next.
        return {
          collection_id: collection, enrolled_at: batch.seq, log_url: pitrLogUrl(options.next.logService.url, pitr, collection),
          display_name: await joinedDisplayName(client, collection),
          genesis: { seq: 1, item: genesis.item.toString("hex") },
          device: await mint(client, body.device_id, device.sign_pk, collection, body.capabilities)
        };
      });
    } catch (error) {
      if (error instanceof CreateError && error.status !== 503) return refuse(reply, error, "The cloud copy is not current for this device.");
      return reply.code(503).send(apiError("not_ready", "The enrolment is not verified; retry with a fresh proof."));
    }
  });
}
