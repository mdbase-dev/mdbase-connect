import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { ApplicationPrivateCollections, withPrivateCollections, type ApplicationPrivateGrants } from "../src/application/private-collections.js";
import type { CollectionAvailability } from "../src/collection-availability.js";
import { MemoryReplica } from "../src/testing/memory-replica.js";
import type { FileAction } from "../src/files.js";
import { MdbaseClient } from "../src/client.js";
import type { AppWebSignInSnapshot } from "../src/app-host/web-sign-in-session.js";
import type { MdbaseApplicationDeclaration } from "../src/application/declaration.js";
import { pipeCloseError } from "../src/transport/relay-pipe.js";
import { mdbaseError } from "../src/errors.js";
import { describeError } from "../src/describe-error.js";
import { appRecordDraftsDatabase } from "../src/app-host/sign-out-erase.js";
import { browserDraftDatabase } from "../src/records/checkpoint.js";
import type { NativeCompletion } from "../src/app-grant/native-completion.js";
import type { RecordCheckpointStore } from "../src/index.js";
import { MDBASE_TIMER_FIRED_CONTRACT } from "@mdbase-dev/connect-protocol";

const P = "11111111-1111-4111-8111-111111111111";
const H = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = "44444444-4444-4444-8444-444444444444", INSTALLATION = "55555555-5555-4555-8555-555555555555";
const scope = { account: ACCOUNT, installation: INSTALLATION };
const declaration = { id: "app", origin: "https://app.example" } as unknown as MdbaseApplicationDeclaration;

function fakeGrants(initial: CollectionAvailability, fileActions?: readonly FileAction[]) {
  let availability = initial;
  const waiters: Array<(a: CollectionAvailability) => void> = [];
  const grants = {
    collections: vi.fn(async () => [{ collectionId: P, displayName: "Notes", operations: [], role: null, availability, ...(fileActions ? { fileActions } : {}) }]),
    availability: vi.fn(async () => availability),
    waitForAvailable: vi.fn((_id: string, o: { onAvailability?: (a: CollectionAvailability) => void; signal?: AbortSignal }) =>
      new Promise<CollectionAvailability>((resolve, reject) => {
        o.signal?.addEventListener("abort", () => reject(o.signal!.reason));
        waiters.push(a => { o.onAvailability?.(a); resolve(a); });
      })),
    connector: vi.fn(),
    people: vi.fn(() => ({})),
    setup: vi.fn(() => ({ assess: vi.fn(async () => "ready" as const), plan: vi.fn(), apply: vi.fn() })),
    forget: vi.fn(async (_id: string) => {}),
    forgetAllGrants: vi.fn(async () => {}),
    authorize: vi.fn(async () => ({ collectionId: P })),
  };
  return { grants: grants as unknown as ApplicationPrivateGrants & typeof grants, online: (a: CollectionAvailability) => { availability = a; waiters.splice(0).forEach(w => w(a)); } };
}
function client(collection = P) {
  type Listener = Parameters<MdbaseClient["onLink"]>[0];
  const listeners = new Set<Listener>();
  const fake = { collection, files: {}, close: vi.fn(),
    onLink: vi.fn((fn: Listener) => { listeners.add(fn); fn("open", null); return () => { listeners.delete(fn); }; }),
    link: (state: Parameters<Listener>[0], error: Parameters<Listener>[1] = null) => { for (const fn of listeners) fn(state, error); },
    listeners,
  };
  return fake as unknown as MdbaseClient & Pick<typeof fake, "close" | "link" | "listeners">;
}
const paired = (over: Partial<AppWebSignInSnapshot> = {}): AppWebSignInSnapshot => ({
  status: "unselected", signIn: { state: "paired", accountId: ACCOUNT, installationId: INSTALLATION } as AppWebSignInSnapshot["signIn"],
  collections: [{ collectionId: H, displayName: "Hosted", role: "owner" }], selectedCollectionId: null, problem: null, timing: null, ...over,
}) as AppWebSignInSnapshot;
const until = async (check: () => boolean) => { for (let i = 0; i < 50 && !check(); i++) await new Promise(r => setTimeout(r, 0)); expect(check()).toBe(true); };

describe("SDK-10 Private collections", () => {
  async function openFilePolicy(granted: boolean, reviewed: boolean) {
    const { grants } = fakeGrants({ state: "available" }, reviewed ? ["delete"] : []);
    const replica = new MemoryReplica({ collection: P, capabilities: granted ? ["collection.read", "records.delete"] : ["collection.read"] });
    const records = await MdbaseClient.connect({ app: { name: "Example", version: "1" }, connector: replica.connector() });
    const privates = new ApplicationPrivateCollections({
      declaration, fileAccess: { required: ["list", "read"], optional: ["delete"] },
      grants: async () => grants, connect: async () => records, onChange() {},
    });
    try {
      await privates.refresh(scope.account);
      await privates.openCollection(P, scope);
      return { privates, connection: privates.connection(P)! };
    } catch (error) { privates.close(); records.close(); throw error; }
  }

  describe.each([false, true])("with optional delete granted=%s", granted => {
    it.each([false, true])("offers delete only when granted and reviewed (reviewed=%s)", async reviewed => {
      const { privates, connection } = await openFilePolicy(granted, reviewed);
      try {
        expect(connection.files.grant?.actions).toEqual(granted && reviewed ? ["list", "read", "delete"] : ["list", "read"]);
      } finally { privates.close(); }
    });
  });

  it("requires review before submitting an optional file action", async () => {
    const { privates, connection } = await openFilePolicy(true, false);
    try {
      const submit = vi.spyOn(connection.records, "submit").mockImplementation(() => { throw new Error("unexpected submission"); });
      await expect(connection.files.delete("fixture-file")).rejects.toMatchObject({ code: "forbidden", reason: "access_required" });
      expect(submit).not.toHaveBeenCalled();
    } finally { privates.close(); }
  });

  it("lists Private collections beside hosted ones and shows the open one as selected", async () => {
    const { grants } = fakeGrants({ state: "available" });
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => grants, connect: async () => client(), onChange: () => {} });
    await privates.refresh(ACCOUNT);
    expect(privates.entries()).toEqual([expect.objectContaining({ collectionId: P, kind: "private", role: "editor" })]);

    const listed = withPrivateCollections(paired(), privates.entries(), privates.state());
    expect(listed.collections.map(c => [c.collectionId, c.kind ?? "cloud_copy"])).toEqual([[H, "cloud_copy"], [P, "private"]]);
    expect(listed.selectedCollectionId).toBeNull();

    await privates.openCollection(P, scope);
    expect(privates.state()).toMatchObject({ status: "ready", problem: null });
    const open = withPrivateCollections(paired(), privates.entries(), privates.state());
    expect(open).toMatchObject({ status: "ready", selectedCollectionId: P });
    expect(privates.connection(P)).toMatchObject({ id: P, displayName: "Notes", scope: { collection: P } });
    // A hosted collection open in the session wins over the overlay.
    expect(withPrivateCollections(paired({ status: "ready", selectedCollectionId: H }), privates.entries(), privates.state()).selectedCollectionId).toBe(H);
    // Signed out: nothing added.
    const out = paired({ status: "signed_out", signIn: null });
    expect(withPrivateCollections(out, privates.entries(), privates.state())).toBe(out);
  });

  it("gives the open connection the grant's timers for the app's declared reminder criteria, and none without them", async () => {
    const event = { id: MDBASE_TIMER_FIRED_CONTRACT.id, version: MDBASE_TIMER_FIRED_CONTRACT.version, digest: MDBASE_TIMER_FIRED_CONTRACT.digest };
    const notifying = { ...declaration, manifest: { notifications: { criteria: [{ id: "reminder", event }, { id: "other", event: { ...event, id: "dev.example.other" } }] } } } as unknown as MdbaseApplicationDeclaration;
    const { grants } = fakeGrants({ state: "available" });
    const timers = { list: vi.fn() };
    const timersOf = vi.fn(async () => timers);
    const opened = client();
    const privates = new ApplicationPrivateCollections({ declaration: notifying, fileAccess: null, grants: async () => ({ ...grants, timers: timersOf } as unknown as ApplicationPrivateGrants), connect: async () => opened, onChange: () => {} });
    await privates.refresh(ACCOUNT);
    await privates.openCollection(P, scope);
    const connection = privates.connection(P)!;
    expect(connection.timers).toBe(timers);
    expect(timersOf).toHaveBeenCalledWith(opened, expect.objectContaining({ scope: connection.scope, generation: connection.generation, criteria: ["reminder"] }));
    expect((timersOf.mock.calls[0] as unknown as [unknown, { isCurrent(): boolean }])[1].isCurrent()).toBe(true);

    const plain = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => ({ ...grants, timers: timersOf } as unknown as ApplicationPrivateGrants), connect: async () => client(), onChange: () => {} });
    await plain.refresh(ACCOUNT);
    await plain.openCollection(P, scope);
    expect(plain.connection(P)!.timers).toBeUndefined();
    expect(timersOf).toHaveBeenCalledOnce();
  });

  it("shows why while waiting for the computer, then connects when it comes online", async () => {
    const { grants, online } = fakeGrants({ state: "unavailable", reason: "approval_required" } as CollectionAvailability);
    const opened = client();
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => grants, connect: async () => opened, onChange: () => {} });
    await privates.refresh(ACCOUNT);
    const pending = privates.openCollection(P, scope);
    await until(() => privates.state()?.status === "blocked");
    expect(privates.state()?.problem).toBe("device_approval_required");
    online({ state: "available" });
    await pending;
    expect(privates.state()?.status).toBe("ready");
    expect(privates.entries()[0]?.availability).toEqual({ state: "available" });
  });

  it("says the computer is not serving the collection, then carries on opening once it does", async () => {
    const { grants } = fakeGrants({ state: "available" });
    const opened = client();
    let serve!: () => void;
    const connect = vi.fn(async (_g: ApplicationPrivateGrants, _id: string, _signal: AbortSignal, onWaiting?: (why: ReturnType<typeof pipeCloseError>) => void) => {
      onWaiting?.(pipeCloseError(4000, "not_served"));
      await new Promise<void>(resolve => { serve = resolve; });
      return opened;
    });
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => grants, connect, onChange: () => {} });
    await privates.refresh(ACCOUNT);
    const pending = privates.openCollection(P, scope);
    await until(() => privates.state()?.status === "blocked");
    expect(privates.state()?.problem).toBe("not_served");
    expect(describeError(privates.state()?.problem)).toMatchObject({ key: "device_not_serving", action: "wait", transient: true });
    serve();
    await pending;
    expect(privates.state()).toMatchObject({ status: "ready", problem: null });
    expect(connect).toHaveBeenCalledOnce();
    expect(grants.authorize).not.toHaveBeenCalled();
  });

  it("closing (another selection, sign-out) stops the wait and closes the client", async () => {
    const { grants } = fakeGrants({ state: "unavailable", reason: "device_offline" } as CollectionAvailability);
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => grants, connect: async () => client(), onChange: () => {} });
    await privates.refresh(ACCOUNT);
    const pending = privates.openCollection(P, scope).catch(e => e);
    await until(() => privates.state()?.problem === "device_offline");
    await privates.forgetAll();
    await pending;
    expect(privates.state()).toBeNull();
    expect(privates.entries()).toEqual([]);
    expect(grants.forgetAllGrants).toHaveBeenCalledOnce();

    const { grants: g2 } = fakeGrants({ state: "available" });
    const c = client();
    const p2 = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => g2, connect: async () => c, onChange: () => {} });
    await p2.openCollection(P, scope);
    p2.close();
    expect(c.close).toHaveBeenCalled();
    expect(p2.connection(P)).toBeNull();
  });

  it("waits while the collection is still getting ready instead of connecting early", async () => {
    const { grants, online } = fakeGrants({ state: "opening" });
    const connect = vi.fn(async () => client());
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => grants, connect, onChange: () => {} });
    const pending = privates.openCollection(P, scope);
    await until(() => grants.waitForAvailable.mock.calls.length === 1);
    expect(privates.state()?.status).toBe("opening");
    expect(connect).not.toHaveBeenCalled();
    online({ state: "available" });
    await pending;
    expect(privates.state()?.status).toBe("ready");
  });

  it("recovers assessment backpressure automatically on the original connection without approval or apply", async () => {
    vi.useFakeTimers();
    const { grants } = fakeGrants({ state: "available" }), opened = client(), connect = vi.fn(async () => opened);
    const setup = grants.setup(); grants.setup.mockReturnValue(setup);
    setup.assess.mockRejectedValueOnce(mdbaseError("rate_limited", "another setup review is active"));
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => grants, connect, onChange: () => {} });
    const pending = privates.openCollection(P, scope); void pending.catch(() => {});
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(privates.state()).toMatchObject({ status: "opening", problem: null });
      expect(setup.assess).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000); await pending;
      expect(privates.state()).toMatchObject({ status: "ready", problem: null });
      expect(connect).toHaveBeenCalledTimes(1); expect(setup.assess).toHaveBeenCalledTimes(2);
      expect(grants.authorize).not.toHaveBeenCalled(); expect(setup.plan).not.toHaveBeenCalled(); expect(setup.apply).not.toHaveBeenCalled();
    } finally {privates.close(); vi.useRealTimers();}
  });
  it("retires a delayed assessment retry when its original collection closes", async () => {
    vi.useFakeTimers();
    const { grants } = fakeGrants({ state: "available" }), setup = grants.setup(); grants.setup.mockReturnValue(setup);
    setup.assess.mockRejectedValueOnce(mdbaseError("rate_limited", "another setup review is active"));
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => grants, connect: async () => client(), onChange: () => {} });
    const pending = privates.openCollection(P, scope).catch(() => {});
    try {
      await vi.advanceTimersByTimeAsync(0); privates.close(); await pending;
      await vi.advanceTimersByTimeAsync(120000);
      expect(setup.assess).toHaveBeenCalledTimes(1); expect(privates.state()).toBeNull();
      expect(grants.authorize).not.toHaveBeenCalled(); expect(setup.apply).not.toHaveBeenCalled();
    } finally {privates.close(); vi.useRealTimers();}
  });
  it("a failed read stays unavailable without an automatic retry loop", async () => {
    const onChange = vi.fn();
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => { throw new Error("storage unavailable"); }, onChange });
    expect(privates.listing(ACCOUNT)).toBe(true);
    await expect(privates.refresh(ACCOUNT)).rejects.toThrow("storage unavailable");
    expect(privates.listing(ACCOUNT)).toBe("unavailable");
    expect(onChange).toHaveBeenCalled();
    privates.ensure(ACCOUNT); // no retry loop for a failed read
    expect(privates.listing("other")).toBe(true);
  });

  it("refreshes availability on link changes without reopening, approval or losing the ready connection", async () => {
    const { grants, online } = fakeGrants({ state: "available" });
    const c = client();
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => grants, connect: async () => c, onChange: vi.fn() });
    await privates.refresh(ACCOUNT);
    await privates.openCollection(P, scope);
    const connection = privates.connection(P);
    online({ state: "unavailable", reason: "device_offline" });
    c.link("closed");
    await until(() => privates.entries()[0]?.availability?.state === "unavailable");
    expect(privates.state()?.status).toBe("ready");
    expect(privates.connection(P)).toBe(connection);
    online({ state: "available" });
    c.link("open");
    await until(() => privates.entries()[0]?.availability?.state === "available");
    expect(grants.authorize).not.toHaveBeenCalled();
    expect(c.close).not.toHaveBeenCalled();
    privates.close();
    expect(c.listeners.size).toBe(0);
  });

  it("fences a delayed availability response after the collection closes", async () => {
    const { grants } = fakeGrants({ state: "available" });
    const c = client();
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => grants, connect: async () => c, onChange: vi.fn() });
    await privates.refresh(ACCOUNT);
    await privates.openCollection(P, scope);
    let resolve!: (a: CollectionAvailability) => void;
    grants.availability.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    c.link("closed");
    await until(() => !!resolve);
    privates.close();
    resolve({ state: "unavailable", reason: "access_removed" });
    await new Promise(r => setTimeout(r, 0));
    expect(privates.state()).toBeNull();
    expect(privates.entries()[0]?.availability).toEqual({ state: "available" });
  });

  it("keeps bounded first-open relay diagnostics in the Private snapshot, not hosted details or close text", async () => {
    const { grants } = fakeGrants({ state: "available" });
    const error = pipeCloseError(1006, "private-close-text");
    const connect = vi.fn(async () => { throw error; });
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => grants, connect, onChange: vi.fn() });
    await privates.refresh(ACCOUNT);
    await expect(privates.openCollection(P, scope)).rejects.toBe(error);
    const snapshot = withPrivateCollections(paired({ problemDetail: { name: "HostedError", code: "stale" } }), privates.entries(), privates.state());
    expect(snapshot).toMatchObject({ status: "blocked", selectedCollectionId: P, problem: "relay_closed",
      problemDetail: { name: "MdbaseError", code: "unavailable", relay: { closeCode: 1006, closeClass: "abnormal" } } });
    expect(JSON.stringify(snapshot)).not.toContain("private-close-text");
    expect(JSON.stringify(snapshot)).not.toContain("HostedError");
    // A close without a reason names no cause, but is never the generic error.
    expect(describeError(snapshot)).toMatchObject({ key: "unavailable", action: "retry", developerMessage: null });
    expect(grants.setup).not.toHaveBeenCalled();
    expect(privates.connection(P)).toBeNull();
    privates.close();
  });

  it("reports a live relay close without demoting READY or replaying work, then clears details on reconnect", async () => {
    const { grants } = fakeGrants({ state: "available" });
    const c = client();
    const connect = vi.fn(async () => c);
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => grants, connect, onChange: vi.fn() });
    await privates.refresh(ACCOUNT);
    await privates.openCollection(P, scope);
    const connection = privates.connection(P);
    c.link("reconnecting", pipeCloseError(1011, "private-close-text"));
    expect(withPrivateCollections(paired(), privates.entries(), privates.state())).toMatchObject({ status: "ready", problem: "relay_closed",
      problemDetail: { name: "MdbaseError", code: "unavailable", relay: { closeCode: 1011, closeClass: "internal_error" } } });
    expect(describeError(withPrivateCollections(paired(), privates.entries(), privates.state()))).toMatchObject({ key: "unavailable", action: "retry" });
    expect(privates.connection(P)).toBe(connection);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(grants.authorize).not.toHaveBeenCalled();
    expect(c.close).not.toHaveBeenCalled();
    c.link("open");
    const recovered = withPrivateCollections(paired(), privates.entries(), privates.state());
    expect(recovered.problem).toBeNull();
    expect(recovered).not.toHaveProperty("problemDetail");
    privates.close();
  });

  it("sign-out wipes grants the list never knew about (persisted before its completion was recorded)", async () => {
    const Y = "33333333-3333-4333-8333-333333333333";
    const { grants } = fakeGrants({ state: "available" });
    // The backing store holds X (=P, listed) and Y (in the store only).
    const backing = new Set([P, Y]);
    grants.forget.mockImplementation(async (id: string) => { backing.delete(id); });
    grants.forgetAllGrants.mockImplementation(async () => { backing.clear(); });
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => grants, connect: async () => client(), onChange: () => {} });
    await privates.refresh(ACCOUNT);
    expect(privates.entries().map(c => c.collectionId)).toEqual([P]);
    await privates.forgetAll();
    expect(grants.forgetAllGrants).toHaveBeenCalledOnce();
    expect(backing.size).toBe(0);
    expect(privates.entries()).toEqual([]);
  });

  it("sign-out wipe failure is not swallowed: forgetAll rejects and the list still clears", async () => {
    const { grants } = fakeGrants({ state: "available" });
    grants.forgetAllGrants.mockRejectedValue(new Error("grant storage could not be cleared"));
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => grants, connect: async () => client(), onChange: () => {} });
    await privates.refresh(ACCOUNT);
    await expect(privates.forgetAll()).rejects.toThrow("grant storage could not be cleared");
    expect(privates.entries()).toEqual([]);
    expect(privates.state()).toBeNull();
  });

  describe("record drafts", () => {
    afterEach(() => vi.unstubAllGlobals());
    // The page keeps its connections by name: each test has an installation of its own.
    let installation = "", scope = { account: ACCOUNT, installation };
    beforeEach(() => { installation = crypto.randomUUID(); scope = { account: ACCOUNT, installation }; });
    const drafts = (collection: string, account = ACCOUNT) => appRecordDraftsDatabase({ account, installation, collection });
    const names = async () => (await indexedDB.databases()).map(d => d.name).sort();
    const draft = (value: string) => ({ revision: crypto.randomUUID(), value });
    const GRANT = { account_id: ACCOUNT, collection_id: P, grant_id: "grant", client_noise_public_key: "key" } as unknown as NativeCompletion;
    function setup() {
      const { grants } = fakeGrants({ state: "available" });
      const stores: RecordCheckpointStore[] = [];
      const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null,
        grants: async () => ({ ...grants, verifiedStoredNativeGrant: async () => true }) as unknown as ApplicationPrivateGrants,
        connect: async (_grants, collection, _signal, _waiting, store) => { stores.push(store); return client(collection); }, onChange: () => {} });
      return { grants, privates, stores };
    }

    it("keeps each account's and collection's drafts in a store of their own", async () => {
      vi.stubGlobal("indexedDB", new IDBFactory());
      const { privates, stores } = setup();
      const other = "66666666-6666-4666-8666-666666666666";
      for (const [collection, account] of [[P, ACCOUNT], [H, ACCOUNT], [P, other]] as const) {
        await privates.openCollection(collection, { account, installation });
        expect(await stores.at(-1)!.read("note")).toBeNull();
        await stores.at(-1)!.replace("note", null, draft("typed"));
      }
      expect(await names()).toEqual([drafts(P), drafts(H), drafts(P, other)].sort());
      privates.close();
    });

    it("forgets a grant's drafts with it, for good, and starts empty when access is given again", async () => {
      vi.stubGlobal("indexedDB", new IDBFactory());
      const { grants, privates, stores } = setup();
      privates.bind(ACCOUNT, [GRANT], installation);
      await privates.openCollection(P, scope);
      const first = draft("typed");
      await stores[0]!.replace("note", null, first);
      const kept = browserDraftDatabase(drafts(H));
      await kept.replace("note", null, draft("another collection"));

      await privates.forget(P);
      expect(grants.forget).toHaveBeenCalledOnce();
      await expect(stores[0]!.replace("note", first.revision, draft("typed late"))).rejects.toMatchObject({ code: "unavailable" });
      expect(await names()).toEqual([drafts(H)]);
      expect(await kept.read("note")).toMatchObject({ value: "another collection" });

      await privates.openCollection(P, scope);
      expect(await stores[1]!.read("note")).toBeNull();
      await stores[1]!.replace("note", null, draft("typed again"));
      expect(await stores[1]!.read("note")).toMatchObject({ value: "typed again" });
      privates.close();
    });

    it("keeps the drafts when the collection is only closed", async () => {
      vi.stubGlobal("indexedDB", new IDBFactory());
      const { privates, stores } = setup();
      await privates.openCollection(P, scope);
      await stores[0]!.replace("note", null, draft("typed"));
      privates.close();
      await privates.openCollection(P, scope);
      expect(await stores[1]!.read("note")).toMatchObject({ value: "typed" });
      privates.close();
    });

    it("keeps the grant when its drafts could not be removed", async () => {
      const { grants, privates } = setup();
      privates.bind(ACCOUNT, [GRANT], installation);
      await privates.refresh(ACCOUNT);
      vi.stubGlobal("indexedDB", { deleteDatabase: () => { throw new DOMException("Storage blocked", "SecurityError"); } });
      await expect(privates.forget(P)).rejects.toMatchObject({ code: "unavailable", reason: "grant_storage" });
      expect(grants.forget).not.toHaveBeenCalled();
      expect(privates.entries().map(c => c.collectionId)).toEqual([P]);
    });
  });

  it("access removed blocks without waiting", async () => {
    const { grants } = fakeGrants({ state: "unavailable", reason: "access_removed" } as CollectionAvailability);
    const privates = new ApplicationPrivateCollections({ declaration, fileAccess: null, grants: async () => grants, connect: async () => client(), onChange: () => {} });
    await privates.openCollection(P, scope);
    expect(privates.state()).toMatchObject({ status: "blocked", problem: "access_removed" });
    expect(grants.waitForAvailable).not.toHaveBeenCalled();
  });
});
