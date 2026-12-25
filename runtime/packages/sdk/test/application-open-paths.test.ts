// Application matrix for #2226. The public entry owns selection, readiness,
// consent and connections. The Worker runs in process with a fixture installation
// service, setup authority and replica. transports.test.ts runs the same data
// assertions over a local IPC socket.
import {IDBFactory} from "fake-indexeddb";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {AppProtectedInstallationSignIn, type AppInstallationSignInView} from "../src/app-host/installation-sign-in.js";
import {AppWebCloudCopyHost} from "../src/app-host/cloud-copy-host.js";
import {attachAppLocalFacade} from "../src/app-host/local-facade.js";
import {AppWasmRuntime} from "../src/app-host/wasm-runtime.js";
import * as Erasure from "../src/app-host/sign-out-erase.js";
import * as Sql from "../src/app-storage/collection-sql.js";
import * as Asset from "../src/application/asset-loader.js";
import {ApplicationPrivateCollections} from "../src/application/private-collections.js";
import {ApplicationWorkerHost} from "../src/application/worker-host.js";
import type {ApplicationDeclarationSnapshot} from "../src/application/declaration.js";
import type {PackagedApplicationNativeAssets} from "../src/application/native-assets.js";
import {portPair, type Connector, type FramePort} from "../src/transport/port.js";
import {apiMinors, type ApiMinor, expectOpenData, openPathReplica, wireProducer} from "./support/open-path.js";
import {approvedRelay} from "./support/relay.js";
import {webLocks} from "./support/web-locks.js";

const origin = "https://app.test", cpOrigin = "https://cp.test";
const account = "11111111-1111-4111-8111-111111111111", installation = "22222222-2222-4222-8222-222222222222";
const collection = "33333333-3333-4333-8333-333333333333", grant = "44444444-4444-4444-8444-444444444444";
const scope = {account, installation, collection};
const declaration = {id: "org.example.app", name: "Matrix", origin, environment: "lab" as const,
  manifest: {manifest_version: 1, id: "org.example.app", name: "Matrix", homepage: origin, redirect_uris: [origin + "/callback"],
    requirements: {access: "full_collection", contracts: [], capabilities: {contract_version: 2, required: ["collection.read", "records.create", "records.edit"]},
      files: {required: ["list", "read", "add"], optional: ["replace"], scope: {kind: "collection"}}}}};
const approved = ["list", "read", "add", "replace"] as const;
const binding = {version: 1 as const, application_id: grant, application_declaration_id: declaration.id,
  application_manifest_digest: "00".repeat(32), application_installation_id: installation, application_origin: origin, grant_signing_public_key: "fixture", account_id: account, collection_id: collection, authorization_request_id: "n1", grant_id: grant, client_noise_public_key: "fixture"};
const signIn: AppInstallationSignInView = {state: "paired" as const, accountId: account, installationId: installation, nativeGrants: [binding],
  collectionIds: [collection], requestId: "r1", deviceId: account, appId: grant, kind: "app-runtime", verificationUri: cpOrigin + "/pair",
  createCollections: false, requestedCreateCollections: false};
let relay: Connector;
vi.mock("../src/app-grant/client.js", () => ({MdbaseAppGrants: class {
  verifiedStoredNativeGrant = async () => true;
  collections = async () => [{collectionId: collection, displayName: "Relay", role: "owner", operations: [],
    availability: {state: "available"}, fileActions: approved}];
  availability = async () => ({state: "available"});
  connector = () => relay;
  setup = () => ({assess: async () => "ready"});
  people = () => ({});
  forgetAllGrants = async () => {};
}}));
vi.mock("../src/application/registration.js", () => ({resolveApplicationRegistration: async () => ({id: grant, name: "Matrix"})}));
vi.mock("../src/application/packaged-assets.js", () => ({packagedApplicationAssets: () => ({})}));
vi.mock("../src/application/packaged-trust.js", () => ({appReleaseTrust: () => release}));
const asset = {url: origin + "/runtime.wasm", sha256: "01".repeat(32), bytes: 1, maxBytes: 1};
const release: ReturnType<PackagedApplicationNativeAssets["release"]> = {schema: "mdbn-app-trust/release/1", environment: "lab", cpOrigin,
  logOrigin: "https://log.test", assetSha256: asset.sha256, source: {repository: "mdbase-dev/mdbase-connect", commit: "01".repeat(20), version: "test"},
  trustedRoots: [new Uint8Array(32).fill(1)], policyPins: Uint8Array.of(1)};
const packaged: PackagedApplicationNativeAssets = {release: () => release, runtime: asset, sqlite: asset, initializeSqlite: async () => ({})};
vi.mock("../src/app-host/app-origin.js", async original => {
  const actual = await original<typeof import("../src/app-host/app-origin.js")>();
  return {...actual, urlOrigin: (url: URL) => url.protocol === "file:" ? origin : actual.urlOrigin(url)};
});
const {createMdbase} = await import("../src/application/front-door.js");

function setupResources(port: FramePort, operation: "assess"): {status: "current"; assessmentDigest: string};
function setupResources(port: FramePort, operation: "apply"): never;
function setupResources(_port: FramePort, operation: "assess" | "apply") {
  if (operation === "apply") throw new Error("fixture has no setup changes");
  return {status: "current" as const, assessmentDigest: "sha256:" + "01".repeat(32)};
}

/** The native side of the app-local facade accepts hello as its first frame. */
function memoryRuntime(connector: Connector) {
  return {
    connect() {
      const [ui, host] = portPair();
      host.onframe = async hello => {
        const {port, helloResponse} = await connector.open(hello);
        host.onframe = frame => port.send(frame);
        port.onframe = frame => host.send(frame);
        host.onclose = () => port.close();
        port.onclose = () => host.close();
        host.send(helloResponse);
      };
      return ui;
    },
    setupResources,
  };
}

const paths = [
  {name: "Private relay", path: "Private relay", follower: false},
  {name: "hosted", path: "hosted", follower: false},
  {name: "Private device", path: "Private device", follower: false},
  {name: "hosted follower tab", path: "hosted", follower: true},
  {name: "Private relay follower tab", path: "Private relay", follower: true},
  {name: "unsynced", path: "unsynced", follower: false},
] as const;
type Path = typeof paths[number]["path"];
const cleanups: (() => void | Promise<void>)[] = [];
function workerFor(path: Path, minor: ApiMinor) {
  const life = new AbortController(), isCurrent = () => !life.signal.aborted;
  let replica = openPathReplica({collection, grant: path === "Private relay" ? grant : undefined});
  const producer = wireProducer(replica.connector(), minor);
  const local = memoryRuntime(producer);
  if (path === "Private relay") relay = approvedRelay(collection, grant, producer);
  const facades = new Map<MessagePort, ReturnType<typeof attachAppLocalFacade>>();
  const host = {
    completeInstallationSignIn: async () => {}, bootstrapCloudCopy: async () => {}, bootstrapPrivateDevice: async () => {}, settlePrivateKey: async () => "keyed",
    registeredReceipt: () => ({installationId: installation, deviceId: account}), openCollectionSql: async () => {},
    startCollectionLog: async () => {}, waitForVerifiedRead: async () => {}, openTimersPort: () => null,
    driveCollection: async () => {}, wakeCollectionLog: async () => {}, pendingWrites: () => 0, initialSync: () => null,
    transportHealth: () => null, serverProblem: () => null, timerConsentKey: () => null, close: async () => {},
    peopleAuthority: () => ({collection, isCurrent, request: async (resource: string) => resource === "identity" ?
      {issuer: cpOrigin, subject: account, name: "Owner"} : {members: []}}),
    attachDataFacade(port: MessagePort) {
      const facade = attachAppLocalFacade(local, port, {...scope, isCurrent});
      facades.set(port, facade); return facade.resourceSetup;
    },
    detachDataFacade(port: MessagePort) { facades.get(port)?.close(); facades.delete(port); },
  };
  cleanups.push(() => {life.abort(); for (const facade of facades.values()) facade.close();});
  const row = {collectionId: collection, displayName: "Notes", role: "owner" as const,
    ...(path === "Private device" ? {mode: "private" as const} : {})};
  const flow = {
    view: () => path === "unsynced" ? {...signIn, state: "pending", accountId: null, nativeGrants: []} :
      {...signIn, nativeGrants: path === "Private relay" ? [binding] : []},
    signOutInstallation: async () => "revoked", hasWebPushChannel: () => false, requestSent: () => false, isCurrent, collectionConsentView: () => null, replacementPending: () => false,
    collectionRecoveries: () => ({}), scopedInstallationReferences: () => [], confirmedSelection: () => ({accountId: account, installationId: installation}),
    listApprovedCollections: async () => path === "Private relay" ? [] : [row], close: async () => {},
    startFileAccess: vi.fn(async (_installation, collectionId, actions) => ({
      collectionId, actions, requestId: grant, verificationUri: cpOrigin + "/pair/" + grant, expiresAt: Date.now() + 60_000,
    })),
    exchangeFileAccess: async () => ({state: "granted", actions: ["replace"]}),
  };
  vi.spyOn(AppProtectedInstallationSignIn, "open").mockResolvedValue(flow as unknown as AppProtectedInstallationSignIn);
  vi.spyOn(AppWebCloudCopyHost, "openInstallationDevice").mockResolvedValue(host as unknown as AppWebCloudCopyHost);
  vi.spyOn(Erasure, "eraseAppInstallationData").mockResolvedValue({ledger: true, complete: true});
  vi.spyOn(Asset, "applicationAssetLoader").mockReturnValue(async () => Uint8Array.of(0));
  if (path === "unsynced") {
    let runtime: ReturnType<typeof memoryRuntime>;
    vi.spyOn(Sql, "createAppCollectionSql").mockReturnValue(async () => ({
      opened: "fresh", sql: {fence() {}}, sqliteVersion: 1, close: async () => {},
    } as unknown as Sql.AppOpenedCollectionSql));
    vi.spyOn(AppWasmRuntime, "create").mockResolvedValue({
      openUnsyncedConsuming: ({collection}: {collection: string}) => {
        replica = openPathReplica({collection});
        runtime = memoryRuntime(wireProducer(replica.connector(), minor));
      },
      connect: () => runtime.connect(), setupResources,
      tick() {}, close: async () => true,
    } as unknown as AppWasmRuntime);
  }
  const followerCloseRequested = vi.fn();
  class Worker {
    private host?: ApplicationWorkerHost;
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
    postMessage(message: unknown[], ports: MessagePort[] = []) {
      if (message[2] === "attach") {
        const port = ports[0]!;
        port.addEventListener("message", event => {
          if (Array.isArray(event.data) && event.data[3] === "close") followerCloseRequested();
        });
        this.host!.attach(port, String(message[3]));
      }
      else if (message[2] === "detach") this.host!.detachClient(String(message[3]));
      else {
        this.host = new ApplicationWorkerHost(ports[0]!, String(message[1]), message[2] as ApplicationDeclarationSnapshot,
          packaged, navigator.locks, null);
        cleanups.push(() => this.host!.stop());
      }
    }
  }
  return {Worker, flow, followerCloseRequested, stallConfirmations: (stalled?: boolean) => replica.stallConfirmations(stalled)};
}

beforeEach(() => {
  const location = {origin, href: origin + "/"};
  vi.stubGlobal("location", location);
  vi.stubGlobal("window", Object.assign(new EventTarget(), {location, history: {state: null, pushState() {}, replaceState() {}},
    open: () => ({location: {href: "about:blank"}, get closed() {return this.location.href !== "about:blank";}, close() {}})}));
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("navigator", {locks: webLocks(), storage: {getDirectory: async () => ({}), persisted: async () => false, persist: async () => false}});
});
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

describe.each(apiMinors)("application open paths (API 1.%i)", minor => {
  it.each(paths)("$name", async ({path, follower}) => {
    const mark = vi.spyOn(performance, "mark");
    const {Worker, flow, stallConfirmations} = workerFor(path, minor);
    vi.stubGlobal("Worker", Worker);
    const terminated = vi.spyOn(Worker.prototype, "terminate");
    const leader = follower ? createMdbase(declaration, {session: {build: "matrix"}, privateCollections: false, urlSelection: false}) : null;
    const app = createMdbase(declaration, {...(leader ? {session: {build: "matrix", host: false}} : {}), privateCollections: path === "Private relay", unsynced: path === "unsynced", urlSelection: false});
    let finishGrantWipe: (() => void) | undefined;
    try {
      if (leader) {
        await leader.start();
        if (path === "hosted") {
          await leader.select(collection);
          await vi.waitFor(() => expect(leader.getSnapshot().phase.kind).toBe("ready"));
        }
        mark.mockClear();
      }
      await app.start();
      if (path !== "unsynced") {
        await vi.waitFor(() => expect(app.getSnapshot().collections.some(c => c.collectionId === collection)).toBe(true));
        await app.select(collection);
      }
      await vi.waitFor(() => expect(app.getSnapshot().phase.kind).toBe(path === "unsynced" ? "unsynced" : "ready"));
      const snapshot = app.getSnapshot(), connection = app.connection(snapshot.selectedCollectionId!)!;
      expect(connection.isCurrent()).toBe(true);
      expect(snapshot.readiness.assessment?.status).toBe("ready");
      // #2408: page-side setup currently publishes only the configuration facet.
      expect(snapshot.readiness.facets.files.assessment).toEqual(path === "Private relay" ? null : {status: "ready", problem: null});
      if (leader && path === "hosted") {
        const original = leader.connection(collection)!;
        expect(connection.generation).toBe(original.generation);
        expect(connection.records).not.toBe(original.records);
      }
      const marks = mark.mock.calls.map(([name]) => name);
      const prefix = "mdbase:open:stage:";
      const stages = marks.filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length));
      // A cold device joins and syncs its store before setup. Attaching to
      // a held replica, opening unsynced, and relay skip those device stages.
      const coldDevice = (path === "hosted" && !leader) || path === "Private device";
      expect(stages.filter((stage, i) => stage !== stages[i - 1])).toEqual(coldDevice ?
        ["joining", "opening_store", "connecting_log", "syncing", "checking_setup"] : ["checking_setup"]);
      if (path !== "unsynced") expect(marks).toContain("mdbase:open:ready");

      // Required actions never start consent. A pre-1.2 relay grant cannot
      // report file scope, even for an action included at installation.
      const unknownRelayGrant = path === "Private relay" && minor < 2;
      const required = await app.requestAccess({files: ["read"]}, {reason: "Read an image"});
      expect(required).toEqual(unknownRelayGrant ? {status: "unavailable", reason: "private_relay"} :
        {status: "granted", actions: path === "Private relay" ? approved : ["list", "read", "add"]});
      expect(flow.startFileAccess).not.toHaveBeenCalled();
      const access = await app.requestAccess({files: ["replace"]}, {reason: "Update an image"});
      expect(access).toEqual(path === "unsynced" ? {status: "unavailable", reason: "until_connected"} :
        unknownRelayGrant ? {status: "unavailable", reason: "private_relay"} : {status: "granted", actions: approved});
      expect(flow.startFileAccess).toHaveBeenCalledTimes(path === "unsynced" || path === "Private relay" ? 0 : 1);
      if (path === "hosted" || path === "Private device") expect(flow.startFileAccess).toHaveBeenCalledWith(
        expect.anything(), collection, ["replace"], "Update an image",
      );
      // The fixture's required add action was approved at installation.
      await expectOpenData(connection.records, connection.files, minor);
      stallConfirmations();
      const draft = await connection.records.create({path: "pending.md"});
      expect(draft.state).toBe("pending");
      // Every path refuses while the write is unconfirmed, and keeps the
      // connection and the write's receipt (#2410: the Private relay is open in the page).
      await expect(app.signOut()).rejects.toMatchObject({code: "conflict", reason: "sign_out_pending_writes", details: 1});
      expect(connection.isCurrent()).toBe(true);
      expect(app.getSnapshot().status).not.toBe("signed_out");
      expect(app.connection(connection.id)).toBe(connection);
      expect(await connection.records.receipt(draft.mutationId!)).toMatchObject({state: "pending", mutation: draft.mutationId});
      // Match the two-tab cases in #2762. Also keep the single-tab controls
      // for both confirmed writes and explicit discard.
      const ending = leader ? (path === "Private relay" ? "discard" : "confirmed") : minor === apiMinors[0] ? "discard" : "confirmed";
      if (ending === "confirmed") {
        stallConfirmations(false);
        expect(await connection.records.awaitReceipt(draft.mutationId!, {timeoutMs: 10_000})).toMatchObject({state: "confirmed"});
        await vi.waitFor(() => expect(connection.records.status.pending).toBe(0));
      }
      const settled = vi.fn();
      if (follower && path === "Private relay") {
        const wipe = ApplicationPrivateCollections.prototype.forgetAll;
        const wait = new Promise<void>(resolve => { finishGrantWipe = resolve; });
        vi.spyOn(ApplicationPrivateCollections.prototype, "forgetAll").mockImplementation(async function (this: ApplicationPrivateCollections) {
          await wait;
          return wipe.call(this);
        });
      }
      void app.signOut(ending === "discard" ? {discard: true} : {}).then(
        snapshot => settled({snapshot}), error => settled({error}),
      );
      if (finishGrantWipe) {
        // Local grant cleanup still owns the caller's result. It need not
        // hold the already signed-out shared Worker open.
        await vi.waitFor(() => expect(terminated).toHaveBeenCalledOnce());
        expect(settled).not.toHaveBeenCalled();
        finishGrantWipe();
      }
      await vi.waitFor(() => {
        expect(app.getSnapshot().status).toBe("signed_out");
        if (leader) expect(leader.getSnapshot().status).toBe("signed_out");
      });
      expect(connection.isCurrent()).toBe(false);
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith({snapshot: expect.objectContaining({
        status: "signed_out",
        signOutResult: {
          server: path === "unsynced" ? "not_paired" : "revoked", local: "erased", webPush: false,
          ...(path === "Private relay" ? {grants: "erased"} : {}),
        },
      })}));
      await vi.waitFor(() => expect(terminated).toHaveBeenCalledOnce());
    } finally {
      finishGrantWipe?.();
      try { await app.close(); } finally { await leader?.close(); }
    }
  });
});

it.each(["abort", "close"])("retires the shared session after follower %s during an accepted sign-out", async interruption => {
  const {Worker, flow, followerCloseRequested} = workerFor("hosted", apiMinors[0]);
  vi.stubGlobal("Worker", Worker);
  const terminated = vi.spyOn(Worker.prototype, "terminate");
  let finishRevocation!: (result: string) => void;
  const revocation = new Promise<string>(resolve => { finishRevocation = resolve; });
  flow.signOutInstallation = vi.fn(() => revocation);
  const leader = createMdbase(declaration, {session: {build: "matrix"}, privateCollections: false, urlSelection: false});
  const follower = createMdbase(declaration, {session: {build: "matrix", host: false}, privateCollections: false, urlSelection: false});
  try {
    await leader.start();
    await follower.start();
    const caller = new AbortController(), settled = vi.fn();
    void follower.signOut({signal: caller.signal}).then(
      snapshot => settled({snapshot}), error => settled({error}),
    );
    await vi.waitFor(() => expect(flow.signOutInstallation).toHaveBeenCalledOnce());
    const closing = interruption === "close" ? follower.close() : null;
    if (closing) await vi.waitFor(() => expect(followerCloseRequested).toHaveBeenCalledOnce());
    else {
      caller.abort();
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith({error: expect.objectContaining({code: "cancelled"})}));
    }
    finishRevocation("revoked");
    await vi.waitFor(() => {
      expect(settled).toHaveBeenCalledWith({error: expect.objectContaining({
        code: closing ? "application_worker_fenced" : "cancelled",
      })});
      if (!closing) expect(follower.getSnapshot()).toMatchObject({status: "signed_out", signOutResult: {server: "revoked"}});
      expect(leader.getSnapshot()).toMatchObject({status: "signed_out", signOutResult: {server: "revoked"}});
      expect(terminated).toHaveBeenCalledOnce();
    });
    if (closing) {
      await closing;
      expect(follower.getSnapshot().status).toBe("closed");
    }
  } finally {
    finishRevocation("revoked");
    try { await follower.close(); } finally { await leader.close(); }
  }
});
