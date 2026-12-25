import "fake-indexeddb/auto";
import {webcrypto} from "node:crypto";
import {afterEach, describe, expect, it, vi} from "vitest";
import type {AppLockPort} from "./owner.js";
import {AppProtectedInstallationSignIn, replaceRefusedAppInstallation} from "./installation-sign-in.js";
import {AppWebCloudCopyHost} from "./cloud-copy-host.js";
import type {AppBundledReleaseTrust} from "./cloud-copy-bootstrap.js";
import {AppScopedSignInSession} from "./scoped-sign-in-session.js";
import type {AppWasmRuntime} from "./wasm-runtime.js";

const cpOrigin = "https://cp.example.test", origin = "https://notes.example.test";
const invalidConnector = "invalid_connector";
const account = "11111111-1111-4111-8111-111111111111", collection = "22222222-2222-4222-8222-222222222222";
const release: AppBundledReleaseTrust = {
  schema: "mdbn-app-trust/release/1", environment: "production", cpOrigin,
  logOrigin: "https://log.example.test", assetSha256: "11".repeat(32),
  source: {repository: "mdbase-dev/mdbase-connect", commit: "22".repeat(20), version: "test"},
  trustedRoots: [new Uint8Array(32).fill(3)], policyPins: Uint8Array.of(1),
};

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function fixture() {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("location", {origin});
  const appId = crypto.randomUUID(), signal = new AbortController().signal;
  const held = new Set<string>();
  const locks: AppLockPort = {
    request: async (name, _options, callback) => {
      if (held.has(name)) return callback(null);
      held.add(name);
      try { return await callback({}); } finally { held.delete(name); }
    },
  };
  type Request = {request_id: string; installation_id: string; device_id: string; pairing_secret: string; reconsent?: boolean};
  const pairings = new Map<string, {request: Request; connector: string; selected: boolean; proof: Record<string, string> | null; token: string}>();
  const revoked = new Map<string, {status: number; code: string}>();
  const posts: {request: Request; auth: string | null}[] = [], refused: string[] = [];
  const respond = (value: unknown, status = 200) => Response.json(value, {status});
  const fetch = vi.fn(async (url: string | URL | globalThis.Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname, auth = new Headers(init?.headers).get("authorization");
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (path === "/v1/pairing-requests") posts.push({request: body.installation, auth});
    const rejection = auth ? revoked.get(auth) : undefined;
    if (rejection) {
      refused.push(path);
      return respond({error: {code: rejection.code}}, rejection.status);
    }
    const common = {app_id: appId, app_origin: origin, kind: "app-runtime"};
    if (path === "/v1/pairing-requests") {
      const request: Request = body.installation, id = request.request_id;
      expect(auth).toBeNull();
      expect(request.reconsent).toBeUndefined();
      expect([...pairings.values()].every(p => p.request.installation_id !== request.installation_id && p.request.device_id !== request.device_id)).toBe(true);
      pairings.set(id, {request, connector: crypto.randomUUID(), selected: false, proof: null, token: `idev_${String(pairings.size).repeat(43)}`});
      return respond({pairing_id: id, pairing_secret: request.pairing_secret, verification_uri: `${cpOrigin}/pair/${id}`, expires_in: 600, installation_device: true, app_id: appId, app_origin: origin, app_name: "Notes"}, 201);
    }
    if (path === "/v1/next/collections") return respond({collections: [{collection_id: collection, display_name: "Notes", role: "owner"}]});
    if (path === "/v1/next/installation" && init?.method === "DELETE") return respond({ok: true, revoked: true, collections: 1, fence: "closed"});
    const id = path.split("/")[3]!, pairing = pairings.get(id)!;
    expect(auth).toBe(`Bearer ${pairing.request.pairing_secret}`);
    if (path.endsWith("/attest")) { pairing.proof = body; return respond({ok: true}); }
    if (!pairing.selected) return respond({status: "pending"}, 202);
    const selection = {...common, request_id: id, account_id: account, connector_id: pairing.connector, installation_id: pairing.request.installation_id,
      device_id: pairing.request.device_id, challenge: "ab".repeat(32), approval_mode: "password-ak1", expires_at: Date.now() + 600_000, account_email: "person@example.test", account_selection_confirmed: true};
    if (!pairing.proof) return respond({status: "account_selected", ...selection}, 202);
    const {sig: _signature, ...keys} = pairing.proof;
    return respond({status: "paired", ...selection, token: pairing.token, connector: {id: pairing.connector, name: "Notes"},
      registration: {device_id: pairing.request.device_id, ...keys}, collection_ids: [collection],
      create_collections: false, selected_collection_id: collection, created_collection_ids: []});
  });
  const openPortal = vi.fn(() => ({
    navigate(uri: string) { pairings.get(new URL(uri).pathname.split("/")[2]!)!.selected = true; },
    close() {},
  }));
  vi.spyOn(AppWebCloudCopyHost, "openInstallationDevice").mockImplementation(async ({signIn, installation}) => {
    if (signIn.view().state !== "paired") await signIn.prepareOriginalDevice(installation);
    const keys = {signPublicKey: new Uint8Array(32).fill(3), kemPublicKey: new Uint8Array(32).fill(4), noisePublicKey: new Uint8Array(32).fill(5)};
    const runtime = {deviceCustodyCurrent: () => installation.isCurrent(), signCpEnrol: () => ({...keys, signature: new Uint8Array(64).fill(8)}), acknowledgeDeviceRegistration() {}} as unknown as AppWasmRuntime;
    const custody = {...keys, envelope: Uint8Array.of(1)}, persistence = {pending: async () => {}, registered: async () => {}};
    return {attestInstallation: () => signIn.attest({runtime, custody, persistence, installation}),
      completeInstallationSignIn: () => signIn.acknowledge({runtime, custody, persistence, installation}), close: async () => {}} as unknown as AppWebCloudCopyHost;
  });
  const options = {origin, cpOrigin, appId, appName: "Notes", environment: "production" as const, signal, locks, fetch};
  const session = () => new AppScopedSignInSession({
    ...options, release, openPortal, loadRuntime: async () => Uint8Array.of(1),
    openCollection: async ({scope, signal}) => ({state: "ready", connection: {scope, isCurrent: () => !signal.aborted}, close: async () => {}}),
  });
  return {options, session, posts, refused, openPortal, pairings,
    revoke: (status = 401, code = invalidConnector) => revoked.set(`Bearer ${[...pairings.values()][0]!.token}`, {status, code})};
}

describe("revoked web installation", () => {
  it.each(["uninterrupted", "after a cleanup retry"])("erases the previous installation's stores at sign-out (%s)", async scenario => {
    const f = fixture();
    let session = f.session();
    const replicas = new Set<string>();
    let failRemoval = scenario === "after a cleanup retry";
    vi.stubGlobal("navigator", {storage: {getDirectory: async () => ({
      async *keys() { yield* replicas; },
      async removeEntry(name: string) {
        if (failRemoval) throw new DOMException("Storage is busy", "InvalidStateError");
        replicas.delete(name);
      },
    })}});
    try {
      await session.start();
      await session.authorize();
      session.setForeground(false);
      session.setForeground(true);
      await vi.waitFor(() => expect(session.getSnapshot().collections).toHaveLength(1));
      const {request, connector} = [...f.pairings.values()][0]!;
      const {installation_id: installation, device_id: device} = request;
      const scope = [account, connector, device, installation].join(".");
      const keys = scope.replaceAll("-", "");
      const oldDatabases = [
        `mdbase.app.device-keys.v1.${keys}`, `mdbase.app.device-key-kek.v1.${keys}`,
        `mdbase.app.noise.v1.${installation}.${connector}.${device}`,
        `mdbase.app.cloud-copy-outcome.v1.${scope}.${collection}.join`,
        `mdbase.app.private-bootstrap.v1.${scope}.${collection}.enrol`,
        `mdbase.app.record-drafts.v1.${account}.${installation}.${collection}`,
      ];
      for (const name of oldDatabases) {
        await new Promise<void>((resolve, reject) => {
          const open = indexedDB.open(name);
          open.onsuccess = () => { open.result.close(); resolve(); };
          open.onerror = () => reject(open.error);
        });
      }
      const unrelatedReplica = `.mdbase-app-${account}-${crypto.randomUUID()}-${collection}`;
      replicas.add(unrelatedReplica);
      replicas.add(`.mdbase-app-${account}-${installation}-${collection}`);
      expect((await indexedDB.databases()).map(database => database.name)).toEqual(expect.arrayContaining(oldDatabases));

      f.revoke();
      await session.refreshCollectionList();
      if (failRemoval) {
        await expect(session.authorize()).rejects.toMatchObject({reason: "recovery_required"});
        expect(f.pairings.size).toBe(1);
        await session.close();
        session = f.session();
        expect(await session.start()).toMatchObject({problem: "installation_removed", signIn: {installationId: installation}});
        failRemoval = false;
      }
      await session.authorize();
      const replacement = [...f.pairings.values()][1]!.request.installation_id;
      expect(replacement).not.toBe(installation);
      session.setForeground(false);
      session.setForeground(true);
      await vi.waitFor(() => expect(session.getSnapshot().signIn).toMatchObject({state: "paired", installationId: replacement}));
      await session.close();
      session = f.session();
      await session.start();
      const signedOut = await session.signOut();
      expect(signedOut.signOutResult?.local).toBe("erased");
      expect([...replicas]).toEqual([unrelatedReplica]);
      expect((await indexedDB.databases()).map(database => database.name).filter(name => oldDatabases.includes(name ?? ""))).toEqual([]);
    } finally { await session.close(); }
  });

  it("requires a refusal of the stored bearer before replacing the protected identity", async () => {
    const f = fixture();
    const flow = await AppProtectedInstallationSignIn.open({...f.options, mode: "open"});
    try {
      const original = flow.view();
      await expect(replaceRefusedAppInstallation(flow, async () => {})).rejects.toMatchObject({reason: "recovery_required"});
      expect(flow.view()).toEqual(original);
      expect(f.posts).toHaveLength(0);
    } finally { await flow.close(); }
  });

  it.each([[403, invalidConnector], [401, "other_refusal"]] as const)("keeps the credential on %s %s", async (status, code) => {
    const f = fixture(), session = f.session();
    try {
      await session.start();
      await session.authorize();
      session.setForeground(false);
      session.setForeground(true);
      await vi.waitFor(() => expect(session.getSnapshot().collections).toHaveLength(1));
      const original = session.getSnapshot().signIn!.installationId;
      f.revoke(status, code);
      await expect(session.authorize()).rejects.toMatchObject({server: {status, code}});
      expect(session.getSnapshot().signIn?.installationId).toBe(original);
      expect(f.posts).toHaveLength(2);
      expect(f.posts[1]).toMatchObject({request: {reconsent: true}, auth: expect.stringMatching(/^Bearer idev_/)});
    } finally { await session.close(); }
  });

  it.each(["listing", "sign-in"] as const)("opens the collection after a reload and a revocation found by %s", async source => {
    const f = fixture();
    let session = f.session();
    try {
      await session.start();
      await session.authorize();
      session.setForeground(false);
      session.setForeground(true);
      await vi.waitFor(() => expect(session.getSnapshot().collections.map(row => row.collectionId)).toEqual([collection]));
      await session.openCollection(collection);
      const old = session.connection(collection)!;
      f.revoke();
      await session.close();
      expect(old.isCurrent()).toBe(false);

      session = f.session();
      await session.start();
      if (source === "listing") {
        await session.refreshCollectionList();
        expect(session.getSnapshot()).toMatchObject({problem: "installation_removed", problemDetail: {server: {status: 401, code: invalidConnector}}});
      }
      const click = await session.authorize(source === "sign-in" ? {collectionHint: collection} : {});
      expect(click).toMatchObject({status: "authorizing", problem: null});
      session.setForeground(false);
      session.setForeground(true);
      await vi.waitFor(() => expect(session.getSnapshot().collections.map(row => row.collectionId)).toEqual([collection]));
      await session.openCollection(collection);
      expect(session.connection(collection)?.isCurrent()).toBe(true);
      expect(f.refused).toEqual([source === "listing" ? "/v1/next/collections" : "/v1/pairing-requests"]);
      expect(f.openPortal).toHaveBeenCalledTimes(2);

      const original = f.posts[0]!.request;
      const fresh = f.posts.at(-1)!;
      expect(fresh.auth).toBeNull();
      for (const key of ["installation_id", "device_id", "request_id", "pairing_secret"] as const) expect(fresh.request[key]).not.toBe(original[key]);
      expect(session.getSnapshot().signOutResult).toBeNull();
    } finally { await session.close(); }
  });
});
