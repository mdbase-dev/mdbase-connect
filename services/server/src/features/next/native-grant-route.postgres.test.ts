import { ensureDevelopmentEntitlement } from "../account/entitlements.js";
import { generateKeyPairSync, sign, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { localGrantFixture } from "./next-fixtures.test-helper.js";
import { nativeReadApp } from "./test/native-grant.js";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { capabilityOperations } from "@mdbase-dev/connect-protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDatabase, type DatabasePool } from "../../db.js";
import { LocalRelayBroker, type RelayBrokerReply } from "../relay/relay-broker.js";
import formbody from "@fastify/formbody";
import { registerApplicationRoutes } from "../applications/routes.js";
import { createTestApplicationIdentity, testApplicationAuthorization } from "../../application-authorization.test-helper.js";
import { clientNoiseKeyMessage } from "./client-key.js";
import { pkceChallenge, tokenHash } from "../../security.js";
import { grantApprovalTerms, grantDeviceApproval } from "./grant-approval.js";
import { nativeAdmission } from "./native-grant-target.js";
import { queueNextPolicy, registerNextCollection } from "./policy-outbox.js";
import { registerNextRouteRoutes } from "./route-routes.js";
import { hostedRouteTarget } from "./hosted-route-target.js";
import { parseServiceDevice, storeServiceDevice } from "./service-devices.js";
import { SERVICE_ACCOUNT } from "./bootstrap-common.js";
import { buildPolicySnapshot, type LeasePolicySnapshot } from "../relay/relay-policy.js";
import { registerConnectorGrantRoutes } from "../grants/connector-routes.js";
import { registerPeopleRoutes } from "../account/people-routes.js";
import { legacyTimerGrantResolver } from "./timers/grants.js";
import { createHostedCollectionMembership } from "../collections/collection-policy.js";
import { revokeHostedCollectionMembership } from "../collections/collection-membership-lifecycle.js";
import { registerAuthorizationRoutes } from "../authorizations/routes.js";
import { registerErrorHandler } from "../../platform/error-handler.js";
import type { RelayHub } from "../relay/relay.js";
import { provisionNewAccountBackend } from "./account-backend-flip.js";
import { approveNativeAuthorization } from "../authorizations/native-approval-service.js";

const testUrl = process.env.MDBASE_CONNECT_TEST_DATABASE_URL;
const approved = process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL === "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS";
const describePostgres = testUrl && approved ? describe : describe.skip;
const ROOT = Buffer.alloc(16, 5);
const OPERATIONS: string[] = [...capabilityOperations("collection.read")];
const JOURNAL_SETUP = JSON.parse(readFileSync(new URL("./fixtures/journal-private-setup.json", import.meta.url), "utf8"));

describePostgres("Private native collection grants", () => {
  let admin: pg.Pool;
  let db: DatabasePool;
  let schema: string;
  const app = Fastify();
  /** Route discovery with a hosted replica origin configured. */
  const hostedApp = Fastify();
  const portal = Fastify();
  const broker = new LocalRelayBroker();
  const pushedPolicies: Array<{ connector: string; grants: string[] }> = [];
  let acknowledgePolicy = async () => {};
  /** What each of the account's computers offers at consent; throwing means offline. */
  let offers = async (_connector: string): Promise<{ paused: boolean; collections: Array<Record<string, unknown>> }> => ({ paused: false, collections: [] });

  beforeAll(async () => {
    const url = new URL(testUrl!);
    if (!["localhost", "127.0.0.1", "::1"].includes(url.hostname) || !/test/i.test(url.pathname)) throw new Error("Native grant tests require a dedicated local test database.");
    schema = `mdbase_native_grant_test_${randomUUID().replaceAll("-", "")}`;
    admin = new pg.Pool({ connectionString: url.toString(), max: 2 });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    url.searchParams.set("options", `-csearch_path=${schema}`);
    db = await createDatabase(url.toString());
    registerNextRouteRoutes(app, { db, publicUrl: "https://connect.example", broker });
    registerNextRouteRoutes(hostedApp, { db, publicUrl: "https://connect.example", broker, hostedClientUrl: "https://hosted.example" });
    registerConnectorGrantRoutes(app, { db, relay: { pushPolicy: async () => {} } as unknown as RelayHub });
    registerPeopleRoutes(app, { db, issuer: "https://connect.example", publicUrl: "https://connect.example" });
    await portal.register(cookie);
    await portal.register(formbody);
    registerApplicationRoutes(portal, { db });
    registerErrorHandler(portal);
    const relay = {
      registerAuthorizationHandler: () => {}, authorizationOffers: async (connector: string) => offers(connector),
      pushPolicy: async (connector: string) => {
        const snapshot = await buildPolicySnapshot(db, connector, 55_000, undefined, () => true, "lease_v1", true, true, true) as LeasePolicySnapshot;
        pushedPolicies.push({ connector, grants: snapshot.grants.map(g => String(g.id)) });
        await acknowledgePolicy();
      }
    };
    registerAuthorizationRoutes(portal, { db, relay: relay as unknown as RelayHub, publicUrl: "https://connect.example", nextClientKeys: true, drainProviderRevocations: async () => {} });
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await hostedApp.close();
    await portal.close();
    await broker.close();
    await db?.end();
    if (admin && schema) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.end();
  }, 60_000);

  async function user() {
    const id = randomUUID();
    await db.query("INSERT INTO users(id,email,name) VALUES($1,$2,'Fixture')", [id, `${id}@example.test`]);
    await ensureDevelopmentEntitlement(db, id);
    return id;
  }

  /** A desktop device of `account` on its own connector. */
  async function device(account: string) {
    const connector = randomUUID();
    const id = randomUUID();
    const keys = { sign_pk: randomBytes(32), kem_pk: randomBytes(32), noise_pk: randomBytes(32) };
    await db.query("INSERT INTO connectors(id,user_id,name,token_hash,relay_generation) VALUES($1,$2,'Desktop',$3,1)", [connector, account, randomUUID()]);
    await db.query("INSERT INTO next_devices(id,connector_id,user_id,kind,sign_pk,kem_pk,noise_pk) VALUES($1,$2,$3,'desktop',$4,$5,$6)",
      [id, connector, account, keys.sign_pk, keys.kem_pk, keys.noise_pk]);
    return { id, connector, account, ...keys };
  }
  type Device = Awaited<ReturnType<typeof device>>;
  const enrol = (d: Device) => ({ op: "device-enrol" as const, device: d.id, account: d.account, kind: "desktop" as const,
    signPublicKey: d.sign_pk, kemPublicKey: d.kem_pk, noisePublicKey: d.noise_pk });

  async function appendPending(collection: string) {
    const seq = Number((await db.query<{ n: string }>("SELECT count(*) AS n FROM next_policy_batches WHERE collection_id = $1", [collection])).rows[0]!.n) + 1;
    const batch = await db.query<{ id: string }>(
      "INSERT INTO next_policy_batches(collection_id,seq,prev,item,issued_at,state,appended_at) VALUES($1,$2,$3,$4,$5,'appended',now()) RETURNING id",
      [collection, seq, Buffer.alloc(32), Buffer.from([seq]), seq]
    );
    await db.query("UPDATE next_policy_outbox SET batch_id = $1 WHERE collection_id = $2 AND batch_id IS NULL", [batch.rows[0]!.id, collection]);
  }

  /** A Private collection owned by `owner`, enrolling `devices`, appended to the log. */
  async function privateCollection(owner: string, devices: Device[]) {
    const collection = randomUUID();
    await registerNextCollection(db, { collectionId: collection, ownerUserId: owner, runtime: "next", sync: "private", rootKeyId: ROOT, displayName: "Journal",
      ops: [{ op: "genesis", owner, root: ROOT, state: "e2e" }, { op: "member-set", account: owner, role: "owner" }, ...devices.map(enrol)] });
    await appendPending(collection);
    return collection;
  }

  /** An activated, keyed native grant with a published binding and an access token. */
  async function nativeGrant(account: string, collection: string, sync: "private" | "cloud_copy" = "private") {
    const grant = randomUUID();
    const clientPk = randomBytes(32);
    await db.query("INSERT INTO applications(id,canonical_identity,name,homepage,redirect_uris) VALUES($1::uuid,$1::text,'Journal','https://journal.example','[]')", [grant]);
    await db.query(`INSERT INTO grants(id,user_id,application_id,next_collection_id,next_collection_sync,operations,scope,file_capability,application_installation_id,application_authorization,activated_at)
      VALUES($1,$2,$1,$3,$5,$4::jsonb,'{"access":"full_collection","contracts":[]}',
      '{"kind":"files","protocol_version":1,"actions":["list","read"],"scope":{"kind":"collection"}}','installation-1',
      '{"binding":{"protocol_version":4,"application_declaration_id":"dev.mdbase.journal","contracts":{"semantic_capabilities":2}}}',now())`,
    [grant, account, collection, JSON.stringify(OPERATIONS), sync]);
    await db.query("INSERT INTO next_grant_client_keys(grant_id, client_pk) VALUES($1,$2)", [grant, clientPk]);
    const logGrant = randomUUID();
    await db.query("INSERT INTO next_grant_bindings(grant_id,collection_id,log_grant_id,terms_digest) VALUES($1,$2,$3,$4)", [grant, collection, logGrant, Buffer.alloc(32)]);
    const token = `at_${randomUUID()}`;
    await db.query("INSERT INTO access_tokens(id,token_hash,grant_id,expires_at) VALUES($1,$2,$3,now() + interval '1 hour')", [randomUUID(), tokenHash(token), grant]);
    const route = async () => (await app.inject({ method: "GET", url: `/v1/next/collections/${collection}/route`, headers: { authorization: `Bearer ${token}` } }));
    const list = async () => (await app.inject({ method: "GET", url: "/v1/next/apps/collections", headers: { authorization: `Bearer ${token}` } })).json().collections as Array<Record<string, unknown>>;
    return { grant, logGrant, token, route, list };
  }

  /** The relay owner for `d` answers presence (online, optionally with a legacy connector still running). */
  async function online(d: Device, detail?: Record<string, unknown>) {
    return broker.bind({ connectorId: d.connector, generation: "1",
      handle: async (command): Promise<RelayBrokerReply> => ({ version: 1, ok: true,
        value: command.kind === "device_presence" && (command.message as { device_id: string }).device_id === d.id, ...(detail ? { detail } : {}) }),
      handleBinary: async () => ({ version: 1, ok: true, value: new Uint8Array() }), replaced: () => {} });
  }

  it("serves people metadata after account consent without a device report", async () => {
    const owner = await user(), desk = await device(owner), collection = await privateCollection(owner, [desk]);
    const g = await nativeGrant(owner, collection);
    await db.query("UPDATE applications SET manifest_digest = 'digest' WHERE id = $1", [g.grant]);
    await db.query(`UPDATE grants SET people_permissions = '["identity","members"]',
      application_authorization = jsonb_set(application_authorization, '{binding,application_manifest_digest}', '"digest"') WHERE id = $1`, [g.grant]);
    const people = (resource: string) => app.inject({ method: "GET", url: `/v1/authorities/${collection}/${resource}`, headers: { authorization: `Bearer ${g.token}` } });

    expect((await db.query("SELECT 1 FROM next_grant_approvals WHERE grant_id = $1", [g.grant])).rows).toHaveLength(0);
    const identity = await people("identity");
    expect(identity.statusCode, identity.body).toBe(200);
    expect(identity.json()).toMatchObject({ issuer: "https://connect.example", name: "Fixture" });
    const members = await people("members");
    expect(members.statusCode, members.body).toBe(200);
    expect(members.json().members).toEqual([expect.objectContaining({ account_id: owner, role: "owner" })]);
    await db.query("UPDATE grants SET people_permissions = '[]' WHERE id = $1", [g.grant]);
    expect((await people("identity")).statusCode).toBe(403);
    await db.query("UPDATE grants SET revoked_at = now() WHERE id = $1", [g.grant]);
    for (const resource of ["identity", "members"]) {
      expect((await people(resource)).statusCode).toBe(401);
    }
  });

  it("gives every grant exactly one target", async () => {
    const owner = await user();
    const collection = await privateCollection(owner, []);
    await db.query("INSERT INTO applications(id,canonical_identity,name,homepage,redirect_uris) VALUES($1::uuid,$1::text,'App','https://app.example','[]')", [owner]);
    const insert = (target: string) => db.query(`INSERT INTO grants(id,user_id,application_id,${target},operations,application_installation_id,application_authorization)
      VALUES($1,$2,$2,$3,'["read"]','i','{"binding":{"protocol_version":4}}')`, [randomUUID(), owner, collection]);
    // A native grant records the mode it was approved for, and only a native grant has one.
    await expect(insert("next_collection_id")).rejects.toThrow(/grants_next_collection_sync_target/);
    await expect(db.query(`INSERT INTO grants(id,user_id,application_id,next_collection_id,next_collection_sync,operations,application_installation_id,application_authorization)
      VALUES($1,$2,$2,$3,'private','["read"]','i','{"binding":{"protocol_version":4}}')`, [randomUUID(), owner, collection])).resolves.toBeDefined();
    await expect(db.query(`INSERT INTO grants(id,user_id,application_id,next_collection_id,next_collection_sync,operations,application_installation_id,application_authorization)
      VALUES($1,$2,$2,$3,'shared','["read"]','i','{"binding":{"protocol_version":4}}')`, [randomUUID(), owner, collection])).rejects.toThrow(/grants_next_collection_sync_target/);
    await expect(db.query(`INSERT INTO grants(id,user_id,application_id,operations) VALUES($1,$2,$2,'["read"]')`, [randomUUID(), owner])).rejects.toThrow(/grants_collection_target_check/);
    // A native grant always carries a signed application authorization.
    await expect(db.query(`INSERT INTO grants(id,user_id,application_id,next_collection_id,operations) VALUES($1,$2,$2,$3,'["read"]')`,
      [randomUUID(), owner, collection])).rejects.toThrow(/grants_next_application_authorization_required/);
  });

  it("lists and routes a Private collection to the account's enrolled desktop through the relay", async () => {
    const owner = await user();
    const desktop = await device(owner);
    const collection = await privateCollection(owner, [desktop]);
    const g = await nativeGrant(owner, collection);
    const binding = await online(desktop);
    try {
      // Account consent is enough: no computer approval report is required.
      expect((await g.route()).json()).toEqual({
        collection, grant: g.logGrant, authorization_grant: g.grant,
        targets: [{ kind: "desktop", device: desktop.id, noise_pk: desktop.noise_pk.toString("hex"), url: "wss://connect.example/v1/next/relay/client", online: true, relay_collection: collection }],
        availability: { state: "available" }
      });
      expect(await g.list()).toEqual([expect.objectContaining({ collection, name: "Journal", state: "synced_e2e", routable: true, availability: { state: "available" } })]);
      // Relay admission opens the pipe on that device's connector only.
      expect(await nativeAdmission(db, tokenHash(g.token), collection, g.logGrant, desktop.id)).toMatchObject({ status: "admitted", connectorId: desktop.connector });
    } finally {
      await binding.close();
    }
  });

  it("lists an installation's collections with a fixed number of reads, however many it holds", async () => {
    const counts: number[] = [];
    for (const size of [1, 3]) {
      const owner = await user(), desktop = await device(owner), application = randomUUID();
      await db.query("INSERT INTO applications(id,canonical_identity,name,homepage,redirect_uris) VALUES($1::uuid,$1::text,'Journal','https://journal.example','[]')", [application]);
      const token = `at_${randomUUID()}`;
      for (let index = 0; index < size; index++) {
        const collection = await privateCollection(owner, [desktop]), grant = randomUUID();
        await db.query(`INSERT INTO grants(id,user_id,application_id,next_collection_id,next_collection_sync,operations,scope,application_installation_id,application_authorization,activated_at)
          VALUES($1,$2,$3,$4,'private',$5::jsonb,'{"access":"full_collection","contracts":[]}','installation-1',
          '{"binding":{"protocol_version":4,"application_declaration_id":"dev.mdbase.journal","contracts":{"semantic_capabilities":2}}}',now())`,
        [grant, owner, application, collection, JSON.stringify(OPERATIONS)]);
        await db.query("INSERT INTO next_grant_client_keys(grant_id, client_pk) VALUES($1,$2)", [grant, randomBytes(32)]);
        await db.query("INSERT INTO next_grant_bindings(grant_id,collection_id,log_grant_id,terms_digest) VALUES($1,$2,$3,$4)", [grant, collection, randomUUID(), Buffer.alloc(32)]);
        if (index === 0) await db.query("INSERT INTO access_tokens(id,token_hash,grant_id,expires_at) VALUES($1,$2,$3,now() + interval '1 hour')", [randomUUID(), tokenHash(token), grant]);
      }
      const binding = await online(desktop);
      const reads = vi.spyOn(db, "query");
      try {
        const response = await app.inject({ method: "GET", url: "/v1/next/apps/collections", headers: { authorization: `Bearer ${token}` } });
        expect(response.statusCode, response.body).toBe(200);
        counts.push(reads.mock.calls.length);
        expect(response.json().collections).toEqual(Array.from({ length: size }, () => expect.objectContaining({
          state: "synced_e2e", routable: true, role: "owner", availability: { state: "available" }
        })));
      } finally {
        reads.mockRestore();
        await binding.close();
      }
    }
    // The caller, its grants, their native standings and the serving devices.
    expect(counts).toEqual([4, 4]);
  });

  it("feeds the native grant to next-device daemons of the account only, and revokes it by log id", async () => {
    const owner = await user();
    const desktop = await device(owner);
    const collection = await privateCollection(owner, [desktop]);
    const g = await nativeGrant(owner, collection);
    await db.query("UPDATE applications SET application_declaration = '{\"id\":\"dev.mdbase.journal\"}'::jsonb WHERE id = $1", [g.grant]);
    const stranger = await device(await user());
    const snapshot = async (connector: string, nextDevice: boolean) =>
      await buildPolicySnapshot(db, connector, 55_000, undefined, () => true, "lease_v1", true, nextDevice, nextDevice) as LeasePolicySnapshot;
    // Old connectors never receive native grants.
    expect((await snapshot(desktop.connector, false)).grants.map((row) => row.id)).not.toContain(g.logGrant);
    const fed = (await snapshot(desktop.connector, true)).grants.find((row) => row.id === g.logGrant);
    const clientPk = (await db.query<{ client_pk: Buffer }>("SELECT client_pk FROM next_grant_client_keys WHERE grant_id = $1", [g.grant])).rows[0]!.client_pk;
    expect(fed).toMatchObject({
      collection_id: collection, application_id: g.grant, collection_name: "Journal",
      capabilities: ["collection.read"], client_pk: clientPk.toString("hex"), account_id: owner
    });
    // Another account's daemon is never offered the grant.
    expect((await snapshot(stranger.connector, true)).grants.map((row) => row.id)).not.toContain(g.logGrant);
    // The daemon revokes the grant it refused, naming it by its log UUID.
    await db.query("UPDATE connectors SET token_hash = $2 WHERE id = $1", [desktop.connector, tokenHash("desktop-token")]);
    const refused = await app.inject({ method: "DELETE", url: `/v1/connectors/grants/${g.logGrant}`, headers: { authorization: "Bearer desktop-token" } });
    expect(refused.statusCode, refused.body).toBe(200);
    expect(refused.json()).toEqual({ ok: true, revocation_status: "revoking" });
    expect((await db.query("SELECT revoked_at FROM grants WHERE id = $1", [g.grant])).rows[0].revoked_at).not.toBeNull();
    expect((await snapshot(desktop.connector, true)).grants.map((row) => row.id)).not.toContain(g.logGrant);
  });

  it("reports an offline desktop, an outdated desktop and a legacy connector still running", async () => {
    const owner = await user();
    const desktop = await device(owner);
    const collection = await privateCollection(owner, [desktop]);
    const g = await nativeGrant(owner, collection);
    // Account-approved access still needs a running computer.
    const offline = (await g.route()).json();
    expect(offline.availability).toEqual({ state: "unavailable", reason: "device_offline" });
    expect(offline.targets[0]).toMatchObject({ device: desktop.id, online: false });
    // The relay refused its last connection as an incompatible version.
    await db.query(`UPDATE connectors SET incompatibility_code = 'connector_upgrade_required', last_incompatible_at = now(),
      minimum_connector_version = '9.0.0', connector_update_url = 'https://mdbase.example/download' WHERE id = $1`, [desktop.connector]);
    expect((await g.route()).json().availability).toEqual({ state: "unavailable", reason: "desktop_update_required" });
    await db.query("UPDATE connectors SET incompatibility_code = NULL, last_incompatible_at = NULL WHERE id = $1", [desktop.connector]);
    const binding = await online(desktop, { old_connector_running: true });
    try {
      expect((await g.route()).json().availability).toEqual({ state: "unavailable", reason: "old_connector_running" });
    } finally {
      await binding.close();
    }
    const notServing = await online(desktop, { not_serving: true });
    try {
      expect((await g.route()).json().availability).toEqual({ state: "unavailable", reason: "device_not_serving" });
    } finally {
      await notServing.close();
    }
  });

  it("refuses other accounts' devices, unenrolled devices, revoked devices and non-members", async () => {
    const owner = await user();
    const desktop = await device(owner);
    const unenrolled = await device(owner);
    const stranger = await user();
    const strangerDesktop = await device(stranger);
    const collection = await privateCollection(owner, [desktop, strangerDesktop]);
    const g = await nativeGrant(owner, collection);
    const devices = (await g.route()).json().targets.map((target: { device: string }) => target.device);
    expect(devices).toEqual([desktop.id]);
    for (const other of [unenrolled, strangerDesktop]) {
      expect(await nativeAdmission(db, tokenHash(g.token), collection, g.logGrant, other.id)).toEqual({ status: "grant_inactive" });
    }
    // A token for this grant opens nothing on another collection.
    const other = await privateCollection(owner, [desktop]);
    expect((await app.inject({ method: "GET", url: `/v1/next/collections/${other}/route`, headers: { authorization: `Bearer ${g.token}` } })).statusCode).toBe(401);
    expect(await nativeAdmission(db, tokenHash(g.token), other, g.logGrant, desktop.id)).toEqual({ status: "grant_inactive" });
    // An expired token on an otherwise active grant/device reports token_expired, not grant_inactive.
    await db.query("UPDATE access_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [tokenHash(g.token)]);
    expect(await nativeAdmission(db, tokenHash(g.token), collection, g.logGrant, desktop.id)).toEqual({ status: "token_expired" });
    // A revoked device is never a target again, even when the token also expired.
    await queueNextPolicy(db, collection, [{ op: "device-revoke", device: desktop.id }]);
    await db.query("UPDATE access_tokens SET expires_at = now() + interval '1 hour' WHERE token_hash = $1", [tokenHash(g.token)]);
    expect((await g.route()).json()).toMatchObject({ targets: [], availability: { state: "unavailable", reason: "no_device_registered" } });
    expect(await nativeAdmission(db, tokenHash(g.token), collection, g.logGrant, desktop.id)).toEqual({ status: "grant_inactive" });
    await db.query("UPDATE access_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [tokenHash(g.token)]);
    expect(await nativeAdmission(db, tokenHash(g.token), collection, g.logGrant, desktop.id)).toEqual({ status: "grant_inactive" });
    // A grant of an account that is no longer a member must be set up again.
    const member = await user();
    const memberDesktop = await device(member);
    const shared = await privateCollection(owner, [memberDesktop]);
    await queueNextPolicy(db, shared, [{ op: "member-set", account: member, role: "editor" }]);
    await appendPending(shared);
    const memberGrant = await nativeGrant(member, shared);
    expect((await memberGrant.route()).json().targets).toHaveLength(1);
    await queueNextPolicy(db, shared, [{ op: "member-remove", account: member }]);
    expect((await memberGrant.route()).json()).toMatchObject({ targets: [], availability: { state: "unavailable", reason: "access_removed" } });
    expect(await nativeAdmission(db, tokenHash(memberGrant.token), shared, memberGrant.logGrant, memberDesktop.id)).toEqual({ status: "grant_inactive" });
  });

  it("lists the account's current role on a Private collection, and none once access is removed", async () => {
    const owner = await user();
    const collection = await privateCollection(owner, []);
    expect((await (await nativeGrant(owner, collection)).list())[0]).toMatchObject({ collection, role: "owner" });
    for (const role of ["editor", "viewer"] as const) {
      const member = await user();
      await queueNextPolicy(db, collection, [{ op: "member-set", account: member, role }]);
      await appendPending(collection);
      const g = await nativeGrant(member, collection);
      expect((await g.list())[0]).toMatchObject({ collection, role });
      if (role === "viewer") {
        await queueNextPolicy(db, collection, [{ op: "member-remove", account: member }]);
        const [removed] = await g.list();
        expect(removed).toMatchObject({ collection, availability: { state: "unavailable", reason: "access_removed" } });
        expect(removed).not.toHaveProperty("role");
      }
    }
  });

  it("asks to set up again a grant whose legacy collection was taken over", async () => {
    const owner = await user();
    const legacy = randomUUID();
    await db.query("INSERT INTO connectors(id,user_id,name,token_hash,relay_generation,revoked_at) VALUES($1,$2,'Old',$3,1,now())", [legacy, owner, randomUUID()]);
    const collection = await privateCollection(owner, []);
    const row = randomUUID();
    await db.query(`INSERT INTO collections(id,user_id,connector_id,local_id,display_name,spec_version,enabled,present,authority_state)
      VALUES($1,$2,$3,$4,'Journal','0.3.0',false,true,'retired')`, [row, owner, legacy, collection]);
    await db.query("INSERT INTO applications(id,canonical_identity,name,homepage,redirect_uris) VALUES($1::uuid,$1::text,'Journal','https://journal.example','[]')", [row]);
    await db.query(`INSERT INTO grants(id,user_id,application_id,collection_id,operations,application_installation_id,application_authorization,activated_at)
      VALUES($1,$2,$1,$1,'["read"]','installation-1','{"binding":{"protocol_version":4}}',now())`, [row, owner]);
    const token = `at_${randomUUID()}`;
    await db.query("INSERT INTO access_tokens(id,token_hash,grant_id,expires_at) VALUES($1,$2,$3,now() + interval '1 hour')", [randomUUID(), tokenHash(token), row]);
    const response = await app.inject({ method: "GET", url: `/v1/next/collections/${collection}/route`, headers: { authorization: `Bearer ${token}` } });
    expect([response.statusCode, response.json()]).toEqual([200, { collection, grant: row, targets: [], availability: { state: "unavailable", reason: "sync_required" } }]);
    const listed = (await app.inject({ method: "GET", url: "/v1/next/apps/collections", headers: { authorization: `Bearer ${token}` } })).json().collections;
    expect(listed).toEqual([expect.objectContaining({ collection, routable: false, availability: { state: "unavailable", reason: "sync_required" } })]);
  });

  it("gives a device of the granting account the approval terms, and nobody else", async () => {
    const owner = await user();
    const desktop = await device(owner);
    const collection = await privateCollection(owner, [desktop]);
    const g = await nativeGrant(owner, collection);
    const terms = await grantApprovalTerms(db, { id: desktop.connector, user_id: owner }, g.logGrant);
    expect(terms).toMatchObject({ grant: g.logGrant, authorization_grant: g.grant, collection, app: { name: "Journal", declaration_id: "dev.mdbase.journal" }, folders: null, capabilities: ["collection.read"] });
    expect(terms!.client_fp).toMatch(/^[0-9a-f]{64}$/);
    const stranger = await user();
    const strangerDesktop = await device(stranger);
    expect(await grantApprovalTerms(db, { id: strangerDesktop.connector, user_id: stranger }, g.logGrant)).toBeNull();
  });

  it.each(["private", "cloud_copy"] as const)("exchanges a downloaded file device code for a keyed %s grant", async sync => {
    const owner = await user(), desktop = await device(owner);
    const collection = sync === "private" ? await privateCollection(owner, [desktop]) : await cloudCopyCollection(owner, [desktop], true);
    const files = { required: ["list", "read"] as const, scope: { kind: "collection" as const } };
    const manifest = { manifest_version: 1, distribution: "portable", id: "dev.example.download", name: "Downloaded view",
      requirements: { access: "full_collection", contracts: [], files, capabilities: { contract_version: 2, required: ["collection.read"] } } };
    const registered = await portal.inject({ method: "POST", url: "/v1/apps/register", payload: { manifest } });
    expect(registered.statusCode, registered.body).toBe(200);
    const { id, manifest_digest } = registered.json().application;
    const signing = createTestApplicationIdentity(), verifier = randomBytes(32).toString("base64url");
    const proof = await testApplicationAuthorization({ applicationId: id, applicationDeclarationId: manifest.id,
      applicationManifestDigest: manifest_digest, flow: "device_code", codeChallenge: pkceChallenge(verifier),
      requestedOperations: [...capabilityOperations("collection.read")], semanticCapabilityContractVersion: 2,
      grantSigningPublicKey: signing.publicKey, requestedFiles: { actions: [...files.required], scope: files.scope } });
    const key = generateKeyPairSync("x25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    const signature = sign("sha256", clientNoiseKeyMessage(proof.binding.authorization_id, key), { key: signing.privateKey, dsaEncoding: "ieee-p1363" });
    const post = (url: string, body: Record<string, string>) => portal.inject({ method: "POST", url,
      headers: { origin: "null", "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(body).toString() });
    const deviceResponse = await post("/oauth/device_authorization", {
      client_id: id, operations: OPERATIONS.join(","), code_challenge: pkceChallenge(verifier), code_challenge_method: "S256",
      application_authorization: JSON.stringify(proof),
      client_noise_key: JSON.stringify({ public_key: key.toString("base64url"), signature: signature.toString("base64url") })
    });
    expect(deviceResponse.statusCode, deviceResponse.body).toBe(200);
    const { user_code, device_code } = deviceResponse.json();
    const session = randomUUID();
    await db.query("INSERT INTO sessions (id,user_id,token_hash,provider,account_session_epoch,expires_at) SELECT $1,id,$2,'password',session_epoch,now()+interval '1 day' FROM users WHERE id=$3", [randomUUID(), tokenHash(session), owner]);
    const headers = { cookie: `mdbase_session=${session}` };
    const lookup = await portal.inject({ method: "POST", url: "/v1/device-authorization-requests/lookup", headers, payload: { user_code } });
    expect(lookup.statusCode, lookup.body).toBe(200);
    const url = `/v1/authorization-requests/${lookup.json().request_id}/approve`;
    const approval = await portal.inject({ method: "POST", url, headers, payload: { collection_id: collection, operations: OPERATIONS, file_actions: files.required } });
    expect(approval.statusCode, approval.body).toBe(200);
    const exchange = () => post("/oauth/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: id, device_code, code_verifier: verifier });
    // A changed request origin must never issue tokens or consume the original code.
    const changeOrigin = (origin: string) => db.query("UPDATE authorization_requests SET device_origin=$1, last_polled_at=NULL WHERE id=$2", [origin, lookup.json().request_id]);
    await changeOrigin("https://other.example");
    const refused = await exchange();
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.message).toContain("original approved authorization");
    await changeOrigin("null");
    const token = await exchange();
    expect(token.statusCode, token.body).toBe(200);
    expect(token.json()).toMatchObject({ collection_id: collection, application_origin: "null" });
    expect((await exchange()).statusCode).toBe(400);
    const grants = await db.query("SELECT next_collection_sync,client_pk FROM grants JOIN next_grant_client_keys ON grant_id=grants.id WHERE next_collection_id=$1", [collection]);
    expect(grants.rows).toEqual([{ next_collection_sync: sync, client_pk: key }]);
    const route = await hostedApp.inject({ method: "GET", url: `/v1/next/collections/${collection}/route`,
      headers: { origin: "null", authorization: `Bearer ${token.json().access_token}` } });
    expect(route.statusCode, route.body).toBe(200);
    if (sync === "cloud_copy") {
      expect(route.json().availability.state).toBe("available");
      expect(route.json().targets[0].kind).toBe("hosted");
    } else {
      expect(route.json().availability.state).toBe("unavailable");
      expect((await grantDeviceApproval(db, token.json().grant_id)).required).toBe(true);
    }
  });

  const webApp = (legacy = false, setup = false) => nativeReadApp(db, portal, legacy, setup ? JOURNAL_SETUP : undefined);

  it("explains an owned legacy local target during signed next approval, without minting authority",async()=>{
    const collection=await localGrantFixture(db),request=await webApp();
    await db.query("UPDATE collections SET enabled=true,present=true,authority_state='active' WHERE id=$1",[collection]);
    const own=await request(collection,collection),response=await own.approve();
    expect(response.statusCode,response.body).toBe(409);
    expect(response.json().error).toMatchObject({code:"collection_not_yet_migrated",
      message:"This collection will appear here once you update the mdbase desktop app on the computer that holds it."});
    expect((await db.query("SELECT grant_id,completed_at FROM authorization_requests WHERE id=$1",[own.id])).rows[0]).toEqual({grant_id:null,completed_at:null});
    expect((await db.query("SELECT id FROM grants WHERE next_collection_id=$1",[collection])).rows).toEqual([]);
    const stranger=await user(),foreign=await request(stranger,collection),missing=await request(stranger,randomUUID());
    const refused=await foreign.approve(),absent=await missing.approve();
    expect(refused.statusCode).toBe(absent.statusCode);
    expect(refused.json().error).toEqual(absent.json().error);
    expect(refused.json().error.code).not.toBe("collection_not_yet_migrated");
  });

  it("approves Journal-shaped declaration-bound Private setup without arbitrary definition management", async () => {
    const owner = await user(), desktop = await device(owner), collection = await privateCollection(owner, [desktop]);
    const consent = await (await webApp(false, true))(owner, collection);
    const response = await consent.approve();
    expect(response.statusCode, response.body).toBe(200);
    const grant = (await db.query("SELECT operations, application_authorization FROM grants WHERE next_collection_id=$1", [collection])).rows[0];
    expect(grant.operations).toEqual(expect.arrayContaining(["assess_collection_setup", "apply_collection_setup"]));
    for (const operation of ["create_type", "update_type", "assess_type_pack", "apply_type_pack"]) expect(grant.operations).not.toContain(operation);
    expect(grant.application_authorization.binding.requested_operations).toEqual(grant.operations);
  });

  it("refuses an operation outside the signed Journal declaration before creating a Private grant", async () => {
    const owner = await user(), desktop = await device(owner), collection = await privateCollection(owner, [desktop]);
    const consent = await (await webApp(false, true))(owner, collection);
    const requested = (await db.query("SELECT requested_operations FROM authorization_requests WHERE id=$1", [consent.id])).rows[0].requested_operations;
    const response = await consent.approve([...requested, "create_type"]);
    expect(response.statusCode, response.body).toBe(400);
    expect((await db.query("SELECT id FROM grants WHERE next_collection_id=$1", [collection])).rows).toEqual([]);
  });

  it("pushes a fresh Private approval to the same account's enrolled Native before first open, without a renewal tick",async()=>{
    const owner=await user(),desktop=await device(owner),otherAccount=await user(),stranger=await device(otherAccount);
    await device(owner); // same account, but not enrolled in this collection
    const client=await db.connect();
    try {await client.query("BEGIN");await provisionNewAccountBackend(client,owner,"next");await client.query("COMMIT");}finally{client.release();}
    const collection=await privateCollection(owner,[desktop,stranger]);
    await createHostedCollectionMembership(db,{collectionId:collection,ownerUserId:owner,userId:otherAccount,role:"viewer"});await appendPending(collection);
    const consent=await (await webApp())(owner,collection),before=pushedPolicies.length;
    const approved=await consent.approve();expect(approved.statusCode,approved.body).toBe(200);
    const original=(await db.query("SELECT b.log_grant_id FROM authorization_requests ar JOIN next_grant_bindings b ON b.grant_id=ar.grant_id WHERE ar.id=$1",[consent.id])).rows[0];
    // No policy renewal clock advances or second approval/open/reload. The push
    // must see the COMMITTED original grant, and never target another account.
    expect(pushedPolicies.slice(before)).toEqual([{connector:desktop.connector,grants:[original.log_grant_id]}]);
  });
  it.each([false,true])("keeps original token completion behind Native delivery even if status beats the approval push (unavailable=%s)",async unavailable=>{
    const owner=await user(),desktop=await device(owner),collection=await privateCollection(owner,[desktop]);
    const consent=await (await webApp())(owner,collection);
    // Interleaving: canonical consent has COMMITTED on another request, but its
    // courtesy push has not run. The original status poll can already redirect.
    expect(await approveNativeAuthorization(db,{requestId:consent.id,userId:owner,collectionId:collection,sync:"private",operations:OPERATIONS as never,fileActions:["list","read"]})).toBe(true);
    const status=await consent.status();expect(status.statusCode,status.body).toBe(200);
    const code=new URL(status.json().redirect_uri).searchParams.get("code")!;
    const grant=(await db.query("SELECT grant_id FROM authorization_requests WHERE id=$1",[consent.id])).rows[0].grant_id;
    const original=(await db.query("SELECT client_pk,signature FROM next_grant_client_keys WHERE grant_id=$1",[grant])).rows[0];
    let release!:()=>void,completed=false;
    const ack=new Promise<void>(resolve=>{release=resolve;});
    acknowledgePolicy=async()=>{await ack;if(unavailable)throw new Error("synthetic Native offline");};
    const before=pushedPolicies.length,pending=consent.exchange(code).then(response=>{completed=true;return response;});
    try {
      await expect.poll(()=>completed||pushedPolicies.length>before).toBe(true);
      expect(completed).toBe(false);
      const originalLog=(await db.query("SELECT log_grant_id FROM next_grant_bindings WHERE grant_id=$1",[grant])).rows[0].log_grant_id;
      expect(pushedPolicies.slice(before)).toEqual([{connector:desktop.connector,grants:[originalLog]}]);
      // Issuance already committed and released its authority lock, even while
      // its response waits. Never roll it back or reissue it on push failure.
      const observer=await db.connect();
      try {await observer.query("BEGIN");await observer.query("SELECT id FROM grants WHERE id=$1 FOR UPDATE NOWAIT",[grant]);await observer.query("ROLLBACK");}finally{observer.release();}
      expect((await db.query("SELECT count(*)::int AS n FROM access_tokens WHERE grant_id=$1",[grant])).rows[0].n).toBe(1);
      release();const result=await pending;expect(result.statusCode,result.body).toBe(200);
      expect((await db.query("SELECT token_hash FROM access_tokens WHERE grant_id=$1",[grant])).rows).toEqual([{token_hash:tokenHash(result.json().access_token)}]);
      expect((await db.query("SELECT client_pk,signature FROM next_grant_client_keys WHERE grant_id=$1",[grant])).rows[0]).toEqual(original);
      expect((await db.query("SELECT count(*)::int AS n FROM grants WHERE next_collection_id=$1",[collection])).rows[0].n).toBe(1);
    }finally{release();acknowledgePolicy=async()=>{};await pending;}
  });
  it("approves a signed v1 exact subset and feeds the same original binding to the Private daemon", async () => {
    const owner = await user(), desktop = await device(owner);
    const collection = await privateCollection(owner, [desktop]);
    const consent = await (await webApp(true))(owner, collection);
    const proof = (await db.query("SELECT application_authorization FROM authorization_requests WHERE id=$1", [consent.id])).rows[0].application_authorization;
    expect(proof.binding.contracts.semantic_capabilities).toBe(1);
    expect(proof.binding.requested_operations).toEqual([...OPERATIONS, "update", "rename"]);
    const approved = await consent.approve();
    expect(approved.statusCode, approved.body).toBe(200);
    const grant = (await db.query("SELECT g.*, b.log_grant_id FROM grants g JOIN next_grant_bindings b ON b.grant_id=g.id WHERE g.next_collection_id=$1", [collection])).rows[0];
    expect(grant.operations).toEqual(OPERATIONS);
    expect(grant.application_authorization).toEqual(proof);
    expect(grant.file_capability.actions).toEqual(["list", "read"]);
    expect(await grantApprovalTerms(db, { id: desktop.connector, user_id: owner }, grant.log_grant_id)).toMatchObject({ capabilities: ["collection.read"] });
    const snapshot = await buildPolicySnapshot(db, desktop.connector, 55_000, undefined, () => true, "lease_v1", true, true, true) as LeasePolicySnapshot;
    expect(snapshot.grants.find(row => row.id === grant.log_grant_id)).toMatchObject({ capabilities: ["collection.read"], application_authorization: proof });
  });

  it("approves a web app on a Private collection as an offer, for members only", async () => {
    const owner = await user();
    const desktop = await device(owner);
    const collection = await privateCollection(owner, [desktop]);
    const request = await webApp();

    // Someone who is not a member neither sees nor can approve the collection.
    const stranger = await request(await user(), collection);
    const strangerView = await stranger.view();
    expect(strangerView.json().collections, strangerView.body).toEqual([]);
    expect((await stranger.approve()).statusCode).toBe(404);
    expect((await db.query("SELECT 1 FROM grants WHERE next_collection_id = $1", [collection])).rows).toHaveLength(0);

    const consent = await request(owner, collection);
    const view = await consent.view();
    expect(view.statusCode, view.body).toBe(200);
    expect(view.json().collections).toEqual([expect.objectContaining({ id: collection, kind: "private", display_name: "Journal",
      authorization: expect.objectContaining({ available: true }) })]);
    const approved = await consent.approve();
    expect(approved.statusCode, approved.body).toBe(200);
    const grant = (await db.query("SELECT g.id, b.log_grant_id, b.active FROM grants g JOIN next_grant_bindings b ON b.grant_id = g.id WHERE g.next_collection_id = $1", [collection])).rows;
    expect(grant).toEqual([expect.objectContaining({ active: true })]);
    // The policy log carries the grant offer; folders never travel in clear.
    const ops = (await db.query("SELECT ops FROM next_policy_outbox WHERE collection_id = $1 AND ops->'ops' @> $2::jsonb", [collection,
      JSON.stringify([{ op: "grant", grant: grant[0].log_grant_id }])])).rows;
    expect(ops).toHaveLength(1);
    expect(JSON.stringify(ops[0].ops)).not.toContain("fileFolders");
    // Approving again replaces the grant: one live grant per installation and collection.
    expect((await (await request(owner, collection)).approve()).statusCode).toBe(200);
    expect((await db.query("SELECT id FROM grants WHERE next_collection_id = $1 AND revoked_at IS NULL", [collection])).rows).toHaveLength(1);
    const live = (await db.query("SELECT * FROM grants WHERE next_collection_id = $1 AND revoked_at IS NULL", [collection])).rows[0];
    await expect(db.query(`INSERT INTO grants(id,user_id,application_id,next_collection_id,next_collection_sync,operations,application_installation_id,application_authorization)
      VALUES($1,$2,$3,$4,'private','["read"]',$5,$6::jsonb)`, [randomUUID(), owner, live.application_id, collection, live.application_installation_id, live.application_authorization]))
      .rejects.toThrow(/grants_active_next_application_installation_idx/);
  });

  it("revokes a member's grant with the membership; re-adding the member needs new consent", async () => {
    const owner = await user();
    const member = await user();
    const memberDesktop = await device(member);
    const collection = await privateCollection(owner, [memberDesktop]);
    const membership = await createHostedCollectionMembership(db, { collectionId: collection, ownerUserId: owner, userId: member, role: "editor" });
    await appendPending(collection);
    const request = await webApp();
    expect((await (await request(member, collection)).approve()).statusCode).toBe(200);
    const [first] = (await db.query("SELECT id, membership_id FROM grants WHERE next_collection_id = $1", [collection])).rows;
    expect(first.membership_id).toBe(membership.membershipId);

    await revokeHostedCollectionMembership(db, { collectionId: collection, actorUserId: owner, membershipId: membership.membershipId });
    const revoked = (await db.query("SELECT revoked_at FROM grants WHERE id = $1", [first.id])).rows[0];
    expect(revoked.revoked_at).not.toBeNull();
    // The grant-revoke reaches the collection's log.
    const binding = (await db.query("SELECT log_grant_id FROM next_grant_bindings WHERE grant_id = $1", [first.id])).rows[0];
    expect((await db.query("SELECT 1 FROM next_policy_outbox WHERE collection_id = $1 AND ops->'ops' @> $2::jsonb", [collection,
      JSON.stringify([{ op: "grant-revoke", grant: binding.log_grant_id }])])).rows).toHaveLength(1);

    // Re-adding the member does not revive the old grant.
    await createHostedCollectionMembership(db, { collectionId: collection, ownerUserId: owner, userId: member, role: "editor" });
    await appendPending(collection);
    expect((await db.query("SELECT revoked_at FROM grants WHERE id = $1", [first.id])).rows[0].revoked_at).not.toBeNull();
    expect((await db.query("SELECT 1 FROM grants WHERE next_collection_id = $1 AND revoked_at IS NULL", [collection])).rows).toHaveLength(0);
    expect((await (await request(member, collection)).approve()).statusCode).toBe(200);
    expect((await db.query("SELECT id FROM grants WHERE next_collection_id = $1 AND revoked_at IS NULL", [collection])).rows)
      .toEqual([expect.not.objectContaining({ id: first.id })]);
  });

  it("keeps the legacy timer resolver unusable for native Private grants until a device reports its approval", async () => {
    const owner = await user();
    const desktop = await device(owner);
    const collection = await privateCollection(owner, [desktop]);
    const g = await nativeGrant(owner, collection);
    for (const id of [g.grant, g.logGrant]) {
      expect(await legacyTimerGrantResolver.resolve(db, id)).toMatchObject({ grantId: g.grant, state: "e2e", usable: false, collectionIds: [collection] });
    }
  });

  /** A cloud-copy collection owned by `owner`, enrolling `devices` (and, with
   * `hosted`, its hosted replica's service device), appended to the log. */
  async function cloudCopyCollection(owner: string, devices: Device[], hosted = false) {
    const collection = randomUUID();
    const service = hosted ? parseServiceDevice({ kind: "hosted", device_id: randomUUID(), sign_pk: randomBytes(32).toString("hex"),
      kem_pk: randomBytes(32).toString("hex"), noise_pk: randomBytes(32).toString("hex"), wrapped_keys: Buffer.from("synthetic-hosted").toString("base64"),
      kms_key_arn: "arn:aws:kms:eu-west-1:000000000000:key/hosted" }) : null;
    await registerNextCollection(db, { collectionId: collection, ownerUserId: owner, runtime: "next", sync: "cloud_copy", rootKeyId: ROOT, displayName: "Notes",
      ops: [{ op: "genesis", owner, root: ROOT, state: "cloud-copy" }, { op: "member-set", account: owner, role: "owner" }, ...devices.map(enrol),
        ...(service ? [{ op: "device-enrol" as const, device: service.device_id, account: SERVICE_ACCOUNT, kind: "hosted" as const,
          signPublicKey: service.sign_pk, kemPublicKey: service.kem_pk, noisePublicKey: service.noise_pk }] : [])] });
    if (service) await storeServiceDevice(db, collection, service);
    await appendPending(collection);
    return collection;
  }
  const noOffers = offers;
  const hostedOrigin = "wss://hosted.example";
  async function exchange(consent: Awaited<ReturnType<Awaited<ReturnType<typeof webApp>>>>) {
    const status = await consent.status();
    expect(status.statusCode, status.body).toBe(200);
    const tokens = await consent.exchange(new URL(status.json().redirect_uri).searchParams.get("code")!);
    expect(tokens.statusCode, tokens.body).toBe(200);
    return tokens.json().access_token as string;
  }

  it("offers a cloud copy at consent while the owner's computer is offline, and grants it to the hosted replica and the owner's computers", async () => {
    const owner = await user(), desktop = await device(owner), collection = await cloudCopyCollection(owner, [desktop], true);
    offers = async () => { throw new Error("offline"); };
    try {
      const consent = await (await webApp())(owner, collection);
      const view = await consent.view();
      expect(view.statusCode, view.body).toBe(200);
      expect(view.json().unavailable_connectors).toEqual([expect.objectContaining({ connector_id: desktop.connector, reason: "offline" })]);
      expect(view.json().collections).toEqual([expect.objectContaining({ id: collection, kind: "cloud_copy", connector_name: "Cloud copy",
        display_name: "Notes", contracts: [], authorization: expect.objectContaining({ available: true }) })]);

      const before = pushedPolicies.length;
      const approved = await consent.approve();
      expect(approved.statusCode, approved.body).toBe(200);
      const [grant] = (await db.query("SELECT g.id, g.next_collection_sync, b.log_grant_id, b.active FROM grants g JOIN next_grant_bindings b ON b.grant_id = g.id WHERE g.next_collection_id = $1", [collection])).rows;
      expect(grant).toMatchObject({ next_collection_sync: "cloud_copy", active: true });
      // The grant is published to the collection's log for the hosted replica.
      expect((await db.query("SELECT 1 FROM next_policy_outbox WHERE collection_id = $1 AND ops->'ops' @> $2::jsonb", [collection,
        JSON.stringify([{ op: "grant", grant: grant.log_grant_id }])])).rows).toHaveLength(1);
      // No device approval is needed. The owner's computer also serves the grant
      // under the log's grant, so it gets the grant in its policy feed.
      expect(await grantDeviceApproval(db, grant.id)).toEqual({ required: false, approved: false, capabilities: null });
      const snapshot = await buildPolicySnapshot(db, desktop.connector, 55_000, undefined, () => true, "lease_v1", true, true, true) as LeasePolicySnapshot;
      expect(snapshot.grants.map(row => String(row.id))).toContain(grant.log_grant_id);
      expect(pushedPolicies.slice(before)).toEqual([{ connector: desktop.connector, grants: [grant.log_grant_id] }]);

      const token = await exchange(consent);
      const hosted = await hostedRouteTarget(db, tokenHash(token), collection, hostedOrigin);
      expect(hosted?.grant).toMatchObject({ grant_id: grant.log_grant_id, authorization_grant: grant.id, policy_active: true, has_client_key: true });
      // The hosted replica comes first and works with the computer offline; the
      // computer is a relay target behind it.
      const route = await hostedApp.inject({ method: "GET", url: `/v1/next/collections/${collection}/route`, headers: { authorization: `Bearer ${token}` } });
      expect(route.statusCode, route.body).toBe(200);
      expect(route.json()).toMatchObject({ grant: grant.log_grant_id, availability: { state: "available" } });
      expect(route.json().targets.map((t: { kind: string; device: string; online: boolean }) => [t.kind, t.device, t.online]))
        .toEqual([["hosted", expect.any(String), false], ["desktop", desktop.id, false]]);
      expect(await nativeAdmission(db, tokenHash(token), collection, grant.log_grant_id, desktop.id)).toMatchObject({ status: "admitted", connectorId: desktop.connector });
      expect(await legacyTimerGrantResolver.resolve(db, grant.id)).toMatchObject({ state: "cloud_copy", usable: true });
    } finally { offers = noOffers; }
  });

  it("offers a cloud copy once while its owner's computer is online", async () => {
    const owner = await user(), desktop = await device(owner), collection = await cloudCopyCollection(owner, [desktop]);
    // The computer also holds the collection and would offer it as a local one.
    await db.query(`INSERT INTO collections(id,user_id,connector_id,local_id,display_name,spec_version,present,enabled,authority_state)
      VALUES($1,$2,$3,$4,'Notes','0.3.0',true,true,'active')`, [randomUUID(), owner, desktop.connector, collection]);
    offers = async () => ({ paused: false, collections: [{ collection_id: collection, display_name: "Notes", spec_version: "0.3.0", contracts: [], types: [] }] });
    try {
      const view = await (await (await webApp())(owner, collection)).view();
      expect(view.statusCode, view.body).toBe(200);
      expect(view.json().unavailable_connectors).toEqual([]);
      expect(view.json().collections).toEqual([expect.objectContaining({ id: collection, kind: "cloud_copy" })]);
    } finally { offers = noOffers; }
  });

  it("keeps Private consent served by the account's computer beside a cloud copy", async () => {
    const owner = await user(), desktop = await device(owner);
    const journal = await privateCollection(owner, [desktop]), notes = await cloudCopyCollection(owner, [desktop]);
    const request = await webApp();
    const view = await (await request(owner, journal)).view();
    expect(view.json().collections).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: journal, kind: "private", connector_name: "Private collection" }),
      expect.objectContaining({ id: notes, kind: "cloud_copy", connector_name: "Cloud copy" })]));
    expect(view.json().collections).toHaveLength(2);

    const consent = await request(owner, journal), before = pushedPolicies.length;
    expect((await consent.approve()).statusCode).toBe(200);
    const [grant] = (await db.query("SELECT g.id, g.next_collection_sync, b.log_grant_id FROM grants g JOIN next_grant_bindings b ON b.grant_id = g.id WHERE g.next_collection_id = $1", [journal])).rows;
    expect(grant.next_collection_sync).toBe("private");
    expect(await grantDeviceApproval(db, grant.id)).toMatchObject({ required: true });
    expect(pushedPolicies.slice(before)).toEqual([{ connector: desktop.connector, grants: [grant.log_grant_id] }]);
    // A Private grant is never routed to a hosted replica.
    const token = await exchange(consent);
    expect(await hostedRouteTarget(db, tokenHash(token), journal, hostedOrigin)).toBeNull();
  });

  it("offers a cloud copy only to accounts that may authorize applications on it", async () => {
    const owner = await user(), member = await user(), collection = await cloudCopyCollection(owner, []);
    const membership = await createHostedCollectionMembership(db, { collectionId: collection, ownerUserId: owner, userId: member, role: "viewer" });
    await appendPending(collection);
    const request = await webApp();
    const allowed = await (await request(member, collection)).view();
    expect(allowed.json().collections, allowed.body).toEqual([expect.objectContaining({ id: collection, kind: "cloud_copy" })]);

    await db.query("UPDATE collection_membership_policies SET actions = actions - 'application.authorize' WHERE membership_id = $1", [membership.membershipId]);
    const consent = await request(member, collection);
    const view = await consent.view();
    expect(view.statusCode, view.body).toBe(200);
    expect(view.json().collections).toEqual([]);
    expect((await consent.approve()).statusCode).toBe(403);
    expect((await db.query("SELECT 1 FROM grants WHERE next_collection_id = $1", [collection])).rows).toHaveLength(0);
    // Nor to someone who is not a member at all.
    expect((await (await request(await user(), collection)).view()).json().collections).toEqual([]);
  });

  /** The grant-revoke ops queued for `logGrant`, with whether each has been batched. */
  const revocations = async (collection: string, logGrant: string) => (await db.query<{ id: string; batched: boolean }>(
    "SELECT id, batch_id IS NOT NULL AS batched FROM next_policy_outbox WHERE collection_id = $1 AND ops->'ops' @> $2::jsonb ORDER BY id",
    [collection, JSON.stringify([{ op: "grant-revoke", grant: logGrant }])])).rows;
  const grantState = async (grant: string) => (await db.query(
    `SELECT g.revoked_at IS NOT NULL AS revoked, g.reauthorization_reason, b.active AS binding_active,
            (SELECT bool_and(t.revoked_at IS NOT NULL) FROM access_tokens t WHERE t.grant_id = g.id) AS tokens_revoked
     FROM grants g JOIN next_grant_bindings b ON b.grant_id = g.id WHERE g.id = $1`, [grant])).rows[0];
  const setMode = (collection: string, sync: "private" | "cloud_copy", client: { query: DatabasePool["query"] } = db) =>
    client.query("UPDATE next_collections SET sync = $2 WHERE collection_id = $1", [collection, sync]);

  it("revokes, in the collection's log, the grants approved for a mode the collection left", async () => {
    const owner = await user(), desktop = await device(owner), collection = await cloudCopyCollection(owner, [desktop]);
    const copy = await nativeGrant(owner, collection, "cloud_copy");
    await setMode(collection, "private");
    expect(await grantState(copy.grant)).toEqual({ revoked: true, reauthorization_reason: "collection_mode_changed", binding_active: false, tokens_revoked: true });
    // The revocation goes to the log through the policy outbox, so the hosted
    // replica and the computers stop admitting the grant, not only this server.
    expect(await revocations(collection, copy.logGrant)).toEqual([{ id: expect.any(String), batched: false }]);
    expect(await hostedRouteTarget(db, tokenHash(copy.token), collection, hostedOrigin)).toBeNull();
    expect((await copy.route()).statusCode).toBe(401);

    // Back to a cloud copy: the Private grants approved meanwhile go the same way,
    // and the earlier revocation is not queued again.
    const journal = await nativeGrant(owner, collection, "private");
    await setMode(collection, "cloud_copy");
    expect(await grantState(journal.grant)).toMatchObject({ revoked: true, binding_active: false });
    expect(await revocations(collection, journal.logGrant)).toHaveLength(1);
    expect(await revocations(collection, copy.logGrant)).toHaveLength(1);
    // A grant approved for the collection's current mode is kept.
    const current = await nativeGrant(owner, collection, "cloud_copy");
    await db.query("UPDATE next_collections SET sync = sync, display_name = 'Renamed' WHERE collection_id = $1", [collection]);
    expect(await grantState(current.grant)).toMatchObject({ revoked: false, binding_active: true });
    expect(await revocations(collection, current.logGrant)).toEqual([]);
  });

  it("revokes on a mode change exactly once across a crash and a retry", async () => {
    const owner = await user(), collection = await cloudCopyCollection(owner, []);
    const copy = await nativeGrant(owner, collection, "cloud_copy");
    // A crash before the mode change commits leaves the grant and the log as they were.
    const crashed = await db.connect();
    try {
      await crashed.query("BEGIN");
      await setMode(collection, "private", crashed);
      expect((await crashed.query("SELECT revoked_at IS NOT NULL AS revoked FROM grants WHERE id = $1", [copy.grant])).rows[0].revoked).toBe(true);
      await crashed.query("ROLLBACK");
    } finally { crashed.release(); }
    expect(await grantState(copy.grant)).toMatchObject({ revoked: false, binding_active: true });
    expect(await revocations(collection, copy.logGrant)).toEqual([]);
    expect(await hostedRouteTarget(db, tokenHash(copy.token), collection, hostedOrigin)).not.toBeNull();

    // The retried change revokes once; replaying it, or the emitter publishing
    // after a crash that followed the commit, queues nothing more.
    await setMode(collection, "private");
    await setMode(collection, "private");
    const [queued] = await revocations(collection, copy.logGrant);
    expect(await revocations(collection, copy.logGrant)).toEqual([{ id: queued!.id, batched: false }]);
    await appendPending(collection);
    expect(await revocations(collection, copy.logGrant)).toEqual([{ id: queued!.id, batched: true }]);
    await setMode(collection, "cloud_copy");
    await setMode(collection, "private");
    expect(await revocations(collection, copy.logGrant)).toHaveLength(1);
  });

  it("never serves a grant in a mode other than the one it was approved for, even if it outlived the change", async () => {
    const owner = await user(), desktop = await device(owner), collection = await cloudCopyCollection(owner, [desktop]);
    const g = await nativeGrant(owner, collection, "cloud_copy");
    expect(await hostedRouteTarget(db, tokenHash(g.token), collection, hostedOrigin)).not.toBeNull();
    expect(await nativeAdmission(db, tokenHash(g.token), collection, g.logGrant, desktop.id)).toMatchObject({ status: "admitted", connectorId: desktop.connector });
    expect(await g.list()).toEqual([expect.not.objectContaining({ availability: expect.anything() })]);
    // Defence in depth behind the revocation: every serving path checks the mode.
    await db.query("ALTER TABLE next_collections DISABLE TRIGGER next_collection_mode_revokes_grants");
    try { await setMode(collection, "private"); }
    finally { await db.query("ALTER TABLE next_collections ENABLE TRIGGER next_collection_mode_revokes_grants"); }
    expect(await grantState(g.grant)).toMatchObject({ revoked: false });
    expect(await hostedRouteTarget(db, tokenHash(g.token), collection, hostedOrigin)).toBeNull();
    expect(await nativeAdmission(db, tokenHash(g.token), collection, g.logGrant, desktop.id)).toEqual({ status: "grant_inactive" });
    const snapshot = await buildPolicySnapshot(db, desktop.connector, 55_000, undefined, () => true, "lease_v1", true, true, true) as LeasePolicySnapshot;
    expect(snapshot.grants.map(row => String(row.id))).not.toContain(g.logGrant);
    expect((await g.route()).json()).toMatchObject({ targets: [], availability: { state: "unavailable", reason: "sync_required" } });
    expect(await g.list()).toEqual([expect.objectContaining({ collection, availability: { state: "unavailable", reason: "sync_required" } })]);
    expect(await grantDeviceApproval(db, g.grant)).toMatchObject({ required: true, approved: false });
    expect(await legacyTimerGrantResolver.resolve(db, g.grant)).toMatchObject({ state: "e2e", usable: false });

    // Likewise a Private grant on a collection that became a cloud copy is neither
    // hosted-routed, fed to the computer nor admitted through the relay.
    const journal = await privateCollection(owner, [desktop]);
    const p = await nativeGrant(owner, journal, "private");
    expect(await nativeAdmission(db, tokenHash(p.token), journal, p.logGrant, desktop.id)).toMatchObject({ status: "admitted", connectorId: desktop.connector });
    await db.query("ALTER TABLE next_collections DISABLE TRIGGER next_collection_mode_revokes_grants");
    try { await setMode(journal, "cloud_copy"); }
    finally { await db.query("ALTER TABLE next_collections ENABLE TRIGGER next_collection_mode_revokes_grants"); }
    expect(await nativeAdmission(db, tokenHash(p.token), journal, p.logGrant, desktop.id)).toEqual({ status: "grant_inactive" });
    expect(await hostedRouteTarget(db, tokenHash(p.token), journal, hostedOrigin)).toBeNull();
    const fed = await buildPolicySnapshot(db, desktop.connector, 55_000, undefined, () => true, "lease_v1", true, true, true) as LeasePolicySnapshot;
    expect(fed.grants.map(row => String(row.id))).not.toContain(p.logGrant);
  });

  it("routes a cloud copy to the owner's online computer through the relay, behind the hosted replica", async () => {
    const owner = await user(), desktop = await device(owner), other = await device(await user());
    const collection = await cloudCopyCollection(owner, [desktop], true);
    const g = await nativeGrant(owner, collection, "cloud_copy");
    const binding = await online(desktop);
    try {
      // Without a hosted replica configured, the computer alone serves it.
      const direct = await g.route();
      expect(direct.statusCode, direct.body).toBe(200);
      expect(direct.json()).toMatchObject({ grant: g.logGrant, availability: { state: "available" },
        targets: [expect.objectContaining({ kind: "desktop", device: desktop.id, online: true, relay_collection: collection })] });
      const route = await hostedApp.inject({ method: "GET", url: `/v1/next/collections/${collection}/route`, headers: { authorization: `Bearer ${g.token}` } });
      expect(route.json().targets.map((t: { kind: string; online: boolean }) => [t.kind, t.online])).toEqual([["hosted", false], ["desktop", true]]);
    } finally { await binding.close(); }
    // Only the granting account's enrolled devices are admitted.
    expect(await nativeAdmission(db, tokenHash(g.token), collection, g.logGrant, desktop.id)).toMatchObject({ status: "admitted", connectorId: desktop.connector });
    expect(await nativeAdmission(db, tokenHash(g.token), collection, g.logGrant, other.id)).toEqual({ status: "grant_inactive" });
    await db.query("UPDATE grants SET revoked_at = now() WHERE id = $1", [g.grant]);
    expect(await nativeAdmission(db, tokenHash(g.token), collection, g.logGrant, desktop.id)).toEqual({ status: "grant_inactive" });
  });

  it("offers cloud copies, and only cloud copies, to an app that requires an mdbase cloud collection", async () => {
    const owner = await user(), desktop = await device(owner);
    const journal = await privateCollection(owner, [desktop]), notes = await cloudCopyCollection(owner, [desktop]);
    const request = await webApp();
    const hostedOnly = async (collection: string) => {
      const consent = await request(owner, collection);
      await db.query(`UPDATE applications SET requirements = requirements || '{"collection_kind":"hosted"}'::jsonb
        WHERE id = (SELECT application_id FROM authorization_requests WHERE id = $1)`, [consent.id]);
      return consent;
    };
    const consent = await hostedOnly(notes);
    const view = await consent.view();
    expect(view.statusCode, view.body).toBe(200);
    expect(view.json().collections).toEqual([expect.objectContaining({ id: notes, kind: "cloud_copy" })]);
    const approved = await consent.approve();
    expect(approved.statusCode, approved.body).toBe(200);
    expect((await db.query("SELECT next_collection_sync FROM grants WHERE next_collection_id = $1 AND revoked_at IS NULL", [notes])).rows)
      .toEqual([{ next_collection_sync: "cloud_copy" }]);

    // A Private collection never satisfies the requirement, even if named directly.
    const refused = await (await hostedOnly(journal)).approve();
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.message).toMatch(/requires an mdbase cloud collection/);
    expect((await db.query("SELECT 1 FROM grants WHERE next_collection_id = $1", [journal])).rows).toHaveLength(0);
  });
});
