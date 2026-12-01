/** Application UI fixtures, NOT registration/runtime/readiness/physical-close evidence.
 * Supplies the public `Mdbase` entry and unchanged borrowed native clients.
 * Only test metadata and action outcomes are controlled here; no production IO.
 */
import {applicationDeclaration, type MdbaseApplicationDeclaration} from "../application/declaration.js";
import type {
  MdbaseApplicationConnection,
  MdbaseApplicationRequestOptions, MdbaseApplicationSnapshot, MdbaseCollectionDeleteOptions, MdbaseSignOutOptions, MdbaseUnlockSecret,
  MdbaseTransferOptions, MdbaseTransferPlanOptions,
} from "../application/entry.js";
import {planUnsyncedTransfer, runUnsyncedTransfer, unsyncedTransferComplete, type MdbaseTransferLedger, type MdbaseTransferPlan} from "../application/unsynced-transfer.js";
import {setupResult, type MdbaseSetupPlan} from "../application/setup.js";
import type {Mdbase, MdbaseSnapshot} from "../application/front-door.js";
import type {MdbaseAccessRequest, MdbaseAccessRequestOptions, MdbaseAccessResult} from "../application/file-access.js";
import type {FileAction} from "../files.js";
import {applicationPhase} from "../application/phase.js";
import type {DescribeErrorOptions} from "../describe-error.js";
import {summarizeSync} from "../status.js";

export type ApplicationFixtureAction = "start" | "authorize" | "cancelAuthorization" | "approve" | "reauthorize" | "refreshCollectionList" | "select" | "chooseAnother" | "forget" | "deleteCollection" | "requestAccess" | "assess" | "configure" | "planSetup" | "applySetup" | "signOut" | "openUnsynced" | "planUnsyncedTransfer" | "transferUnsynced" | "discardUnsynced" | "unlock" | "close";
/** The snapshot a fixture is given. `phase`, `sync` and `links` are derived
 * from it, as the SDK derives them, so tests leave them out. */
export type ApplicationFixtureSnapshot = MdbaseApplicationSnapshot;
export interface ApplicationFixtureCall {
  readonly action: ApplicationFixtureAction | "setForeground";
  readonly collectionId?: string;
  /** `deleteCollection`: the typed confirmation name. */
  readonly confirmName?: string;
  /** `requestAccess`: the requested file actions and reason. */
  readonly files?: readonly FileAction[];
  readonly reason?: string;
  /** `signOut`: the caller asked to discard unconfirmed writes. */
  readonly discard?: boolean;
  /** `unlock`: which secret was given. The secret itself is never recorded. */
  readonly secret?: "password" | "recoveryKey";
  /** Original caller signal, never a fixture-created replacement. */
  readonly signal?: AbortSignal;
  readonly active?: boolean;
}
export type ApplicationFixtureHandler = (call: ApplicationFixtureCall) =>
  void | ApplicationFixtureSnapshot | Promise<void | ApplicationFixtureSnapshot>;
export interface ApplicationFixtureOptions {
  readonly declaration: MdbaseApplicationDeclaration;
  readonly connections: readonly MdbaseApplicationConnection[];
  readonly initialSnapshot: ApplicationFixtureSnapshot;
  /** The app's unsynced collection (work before connecting), for apps created
   * with `{unsynced: true}`: `openUnsynced` shows it, and transfers read it.
   * Any client works, such as one over a `MemoryReplica`. Not in `collections`. */
  readonly unsynced?: MdbaseApplicationConnection;
  /** The app's wording for problems, as `createMdbase` takes it: `phase.problem` uses it. */
  readonly messages?: DescribeErrorOptions["messages"];
}
export interface ApplicationFixtureControls {
  readonly declaration: MdbaseApplicationDeclaration;
  /** Defensive frozen copies: fixture metadata is never production evidence. */
  publishSnapshot(snapshot: ApplicationFixtureSnapshot): void;
  /** Replace fixture lookup bindings without closing any supplied client. */
  setConnections(connections: readonly MdbaseApplicationConnection[]): void;
  /** Custom outcomes/delays/refusals, including blocked authorization/failed close.
   * assess handlers supply a full snapshot; assess returns its readiness only. */
  setHandler(action: ApplicationFixtureAction, handler: ApplicationFixtureHandler): () => void;
  /** What `requestAccess` resolves with. Default (null): granted with the requested actions. */
  setAccessResult(result: MdbaseAccessResult | null): void;
  /** The plan `mdbase.setup.plan` returns (a plain object); none refuses. */
  setSetupPlan(plan: MdbaseSetupPlan | null): void;
  observedActions(): readonly ApplicationFixtureCall[];
  /** Release fixture-owned notifications/currentness, not borrowed clients. */
  close(): void;
}
export interface ApplicationFixture {
  readonly mdbase: Mdbase;
  readonly controls: ApplicationFixtureControls;
}

/** What a completed sign-out publishes. */
export function signedOut(snapshot: MdbaseApplicationSnapshot): MdbaseApplicationSnapshot {
  const {signOutResult: _result, approval: _approval, fileAccess: _access, problemDetail: _detail, ...rest} = snapshot;
  return {...rest, status: "signed_out", signIn: null, collections: [], selectedCollectionId: null, problem: null, timing: null,
    selection: {state: "none", problem: null, usable: null, requested: {collectionId: null, source: "none", displayName: null, approved: false}}};
}
function frozenSnapshot(snapshot: MdbaseApplicationSnapshot): MdbaseApplicationSnapshot {
  // `phase` and `sync` are derived on read (the ready phase holds a live connection).
  const {phase: _phase, sync: _sync, ...data} = snapshot;
  const copy = structuredClone(data);
  const seen = new WeakSet<object>();
  const freeze = (value: unknown): void => {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  };
  freeze(copy);
  return copy;
}

/** Frozen public test seam. No constructor override, alternate engine or alias.
 * Fixture lifetime fences are combined with supplied connection.isCurrent().
 * Original scope/generation and clients stay exact; no production scope is minted.
 * Selection/configuration never infer readiness or modify supplied native data.
 */
export function createApplicationFixture(options: ApplicationFixtureOptions): ApplicationFixture {
  const declaration = applicationDeclaration(options.declaration);
  let snapshot = frozenSnapshot(options.initialSnapshot);
  const unsynced = options.unsynced ?? null;
  // The transfer ledger, kept in memory as the SDK keeps it per browser.
  const moved = new Map<string, Map<string, string>>();
  const ledger: MdbaseTransferLedger = Object.freeze({
    read: async (source: string) => new Map(moved.get(source) ?? []),
    record: async (source: string, revisions: ReadonlyMap<string, string>) => { const row = moved.get(source) ?? new Map<string, string>(); for (const [id, revision] of revisions) row.set(id, revision); moved.set(source, row); },
  });
  let connections = bindings([...options.connections, ...(unsynced ? [unsynced] : [])]);
  const listeners = new Set<() => void>();
  const handlers = new Map<ApplicationFixtureAction, ApplicationFixtureHandler>();
  const calls: ApplicationFixtureCall[] = [];
  let closed = false;
  let closeJob: Promise<void> | undefined;
  let actionGeneration = 0;
  let setupPlan: MdbaseSetupPlan | null = null;
  let accessResult: MdbaseAccessResult | null = null;
  let active: {source: MdbaseApplicationConnection; view: MdbaseApplicationConnection} | undefined;

  function bindings(values: readonly MdbaseApplicationConnection[]): Map<string, MdbaseApplicationConnection> {
    const result = new Map<string, MdbaseApplicationConnection>();
    for (const connection of values) {
      if (result.has(connection.id)) throw new Error("Duplicate fixture connection");
      if (connection.records.collection !== connection.id || connection.files !== connection.records.files) {
        throw new Error("Fixture connection must supply its original native collection and files client");
      }
      result.set(connection.id, connection);
    }
    return result;
  }
  function publish(next: MdbaseApplicationSnapshot): void {
    const copy = frozenSnapshot(next);
    if (copy.selectedCollectionId !== snapshot.selectedCollectionId) active = undefined;
    snapshot = copy;
    for (const listener of [...listeners]) if (listeners.has(listener)) listener();
  }
  function closeFixture(): void {
    if (closed) return;
    closed = true;
    ++actionGeneration;
    active = undefined;
    connections.clear();
    listeners.clear();
    handlers.clear();
  }
  async function run(action: ApplicationFixtureAction, request: MdbaseApplicationRequestOptions = {}, collectionId?: string, confirmName?: string, discard?: boolean, secret?: "password" | "recoveryKey"): Promise<MdbaseSnapshot> {
    request.signal?.throwIfAborted();
    if (closed || closeJob) throw new Error("Application fixture is closed or closing");
    const generation = ++actionGeneration;
    const call: ApplicationFixtureCall = Object.freeze({action,
      ...(collectionId !== undefined ? {collectionId} : {}),
      ...(confirmName !== undefined ? {confirmName} : {}),
      ...(discard !== undefined ? {discard} : {}),
      ...(secret !== undefined ? {secret} : {}),
      ...(request.signal ? {signal: request.signal} : {})});
    calls.push(call);
    const outcome = await handlers.get(action)?.(call);
    request.signal?.throwIfAborted();
    // A retired action cannot restore old fixture selection/metadata.
    if (closed || generation !== actionGeneration) return view();
    if (action === "close") {closeFixture(); return view();}
    if (outcome) publish(outcome);
    else if (action === "select") publish({...snapshot, selectedCollectionId: collectionId ?? null});
    else if (action === "chooseAnother") publish({...snapshot, selectedCollectionId: null});
    else if (action === "signOut") publish(signedOut(snapshot));
    // Default: the wait ends as a closed window does; a tab showing its unsynced collection shows it again.
    else if (action === "cancelAuthorization" && snapshot.status === "authorizing") publish({...snapshot, problem: null, approval: Object.freeze({outcome: "closed" as const}),
      status: snapshot.unsynced && snapshot.unsynced.collectionId === snapshot.selectedCollectionId ? "ready" : snapshot.signIn?.state === "paired" ? "unselected" : "signed_out"});
    // Default: the unlock succeeds and the collection opens.
    else if (action === "unlock" && snapshot.status === "needs_unlock" && snapshot.selectedCollectionId === collectionId) {
      const {unlock: _lock, ...rest} = snapshot; publish({...rest, status: "ready", problem: null});
    }
    else if (action === "openUnsynced" && unsynced) publish({...snapshot, status: "ready", problem: null, selectedCollectionId: unsynced.id,
      unsynced: {collectionId: unsynced.id, sessionStatus: snapshot.unsynced?.sessionStatus ?? snapshot.status}});
    else if (action === "forget" || action === "deleteCollection") publish({...snapshot,
      collections: snapshot.collections.filter(collection => collection.collectionId !== collectionId),
      selectedCollectionId: snapshot.selectedCollectionId === collectionId ? null : snapshot.selectedCollectionId});
    return view();
  }
  // Derived like the SDK entry: phase (held through re-checks), sync and links.
  let derived: {source: MdbaseApplicationSnapshot; connection: MdbaseApplicationConnection | null; value: MdbaseSnapshot} | undefined;
  function view(): MdbaseSnapshot {
    const id = snapshot.selectedCollectionId, connection = id ? mdbase.connection(id) : null;
    if (derived && derived.source === snapshot && derived.connection === connection) return derived.value;
    const phase = applicationPhase(snapshot, {connection, previous: derived?.value.phase ?? null, ...(options.messages ? {messages: options.messages} : {})});
    let sync = null;
    if (phase.kind === "ready") try {{const records = phase.connection.records;
      sync = summarizeSync({status: records.status, writes: records.ledger.getSnapshot(), link: records.link, problem: snapshot.problem,
        transport: snapshot.transport ?? null, live: snapshot.live ?? null});}} catch {/* status not known yet */}
    const value = Object.freeze({...snapshot, phase, sync, links: snapshot.links ?? null});
    derived = {source: snapshot, connection, value};
    return value;
  }
  const mdbase: Mdbase = Object.freeze({
    getSnapshot: view,
    subscribe(listener: () => void) {
      if (closed) return () => {};
      const subscription = () => listener();
      listeners.add(subscription);
      return () => {listeners.delete(subscription);};
    },
    start: (request?: MdbaseApplicationRequestOptions) => run("start", request),
    signIn: (request?: MdbaseApplicationRequestOptions) => run("authorize", request),
    addCollection: (request?: MdbaseApplicationRequestOptions) => run("approve", request),
    cancelAuthorization: (request?: MdbaseApplicationRequestOptions) => run("cancelAuthorization", request),
    select: (id: string, request?: MdbaseApplicationRequestOptions) => run("select", request, id),
    approve: (id?: string | null, request?: MdbaseApplicationRequestOptions) => run("approve", request, id ?? undefined),
    reauthorize: (request?: MdbaseApplicationRequestOptions) => run("reauthorize", request),
    refreshCollectionList: (request?: MdbaseApplicationRequestOptions) => run("refreshCollectionList", request),
    chooseAnother: (request?: MdbaseApplicationRequestOptions) => run("chooseAnother", request),
    forget: (id: string, request?: MdbaseApplicationRequestOptions) => run("forget", request, id),
    deleteCollection: (id: string, {confirmName, ...request}: MdbaseCollectionDeleteOptions) => run("deleteCollection", request, id, confirmName),
    async requestAccess(access: MdbaseAccessRequest, {reason, signal}: MdbaseAccessRequestOptions) {
      if (closed || closeJob) throw new Error("Application fixture is closed or closing");
      calls.push(Object.freeze({action: "requestAccess" as const, files: Object.freeze([...access.files]), reason, ...(signal ? {signal} : {})}));
      if (signal?.aborted) return Object.freeze({status: "cancelled" as const, reason: "aborted" as const});
      return accessResult ?? Object.freeze({status: "granted" as const, actions: Object.freeze([...access.files])});
    },
    assess: async (request?: MdbaseApplicationRequestOptions) => (await run("assess", request)).readiness,
    configure: (request?: MdbaseApplicationRequestOptions) => run("configure", request),
    setup: Object.freeze({
      async plan(request?: MdbaseApplicationRequestOptions) {
        await run("planSetup", request);
        if (!setupPlan) throw new Error("No fixture setup plan; call controls.setSetupPlan");
        return setupPlan;
      },
      apply: (_plan: MdbaseSetupPlan, request?: MdbaseApplicationRequestOptions) => setupResult(run("applySetup", request), view),
    }),
    signOut: ({discard, ...request}: MdbaseSignOutOptions = {}) => run("signOut", request, undefined, undefined, discard),
    unlock: (id: string, secret: MdbaseUnlockSecret, request?: MdbaseApplicationRequestOptions) => run("unlock", request, id, undefined, undefined, "recoveryKey" in secret ? "recoveryKey" : "password"),
    unsynced: Object.freeze({
      open: (request?: MdbaseApplicationRequestOptions) => run("openUnsynced", request),
      async planTransfer({map, addTypes, ...request}: MdbaseTransferPlanOptions = {}) {
        await run("planUnsyncedTransfer", request);
        return planUnsyncedTransfer(transferSource().records, transferDestination().records, {...(map ? {map} : {}), ...(addTypes ? {addTypes} : {}), ledger, ...(request.signal ? {signal: request.signal} : {})});
      },
      async transfer(plan: MdbaseTransferPlan, {onProgress, ...request}: MdbaseTransferOptions = {}) {
        await run("transferUnsynced", request);
        const destination = transferDestination().records, signal = request.signal ? {signal: request.signal} : {};
        const result = await runUnsyncedTransfer(plan, destination, {...(onProgress ? {onProgress} : {}), ...signal});
        if (result.failed.length || result.failedTypes.length || !await unsyncedTransferComplete(plan, transferSource().records, destination, request.signal)) return result;
        // As the SDK does: the work is kept aside and the marker clears.
        publish({...snapshot, unsyncedWork: null});
        return Object.freeze({...result, retired: true});
      },
      discard: async (request?: MdbaseApplicationRequestOptions) => {
        await run("discardUnsynced", request);
        if (!closed) publish({...snapshot, unsyncedWork: null});
        return view();
      },
    }),
    setForeground(active: boolean) {calls.push(Object.freeze({action: "setForeground", active}));},
    close() {
      if (closed) return Promise.resolve();
      if (closeJob) return closeJob;
      const job = run("close").then(() => {});
      closeJob = job;
      void job.then(() => {closeJob = undefined;}, () => {closeJob = undefined;});
      return job;
    },
    connection(id: string) {
      if (closed || snapshot.selectedCollectionId !== id) return null;
      const source = connections.get(id);
      if (!source) return null;
      if (active?.source === source) return active.view;
      const view: MdbaseApplicationConnection = Object.freeze({
        id: source.id, displayName: source.displayName,
        scope: source.scope, generation: source.generation,
        records: source.records, files: source.files, people: source.people,
        ...(source.timers ? {timers: source.timers} : {}),
        isCurrent: () => !closed && active?.view === view && snapshot.selectedCollectionId === id && connections.get(id) === source && source.isCurrent()});
      active = {source, view};
      return view;
    },
  });
  function transferSource(): MdbaseApplicationConnection {
    if (!unsynced) throw new Error("No fixture unsynced collection; pass options.unsynced");
    return unsynced;
  }
  function transferDestination(): MdbaseApplicationConnection {
    const phase = view().phase;
    if (phase.kind !== "ready") throw new Error("Open the collection to transfer into first");
    return phase.connection;
  }
  const controls: ApplicationFixtureControls = Object.freeze({
    declaration,
    publishSnapshot(next: MdbaseApplicationSnapshot) {
      if (closed || closeJob) throw new Error("Application fixture is closed or closing");
      ++actionGeneration;
      publish(next);
    },
    setConnections(next: readonly MdbaseApplicationConnection[]) {
      if (closed || closeJob) throw new Error("Application fixture is closed or closing");
      connections = bindings(next);
      active = undefined;
      ++actionGeneration;
      publish(snapshot);
    },
    setHandler(action: ApplicationFixtureAction, handler: ApplicationFixtureHandler) {
      handlers.set(action, handler);
      return () => {if (handlers.get(action) === handler) handlers.delete(action);};
    },
    setSetupPlan(plan: MdbaseSetupPlan | null) {setupPlan = plan;},
    setAccessResult(result: MdbaseAccessResult | null) {accessResult = result ? Object.freeze({...result}) : null;},
    observedActions: () => Object.freeze([...calls]),
    close: closeFixture,
  });
  return Object.freeze({mdbase, controls});
}
