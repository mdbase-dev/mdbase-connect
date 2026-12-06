/** Concrete protected native collection composition. Runs in the original owned
 * Worker. One UI data client, SDK-owned journal/control, no duplicate leases or
 * app-private installation controller. Native host retains SQL close LAST. */
import { appServerOutcome, isAppServerProblem, type AppServerProblem } from "./cp-problem.js";
import { AppCpAuthorityError } from "./cp-authority.js";
import { AppCloudCopyHostError } from "./cloud-copy-host.js";
import { waitForOpenRetry } from "./open-wait.js";
import { appLogHealth, type AppLogHealth } from "./log-pump.js";
import type { AppLogPushChannel, AppLogPushEnd } from "./log-push.js";
import type { AppInitialSyncWait } from "./initial-sync.js";
import { MdbaseClient, type ClientOptions } from "../client.js";
import { TimersApi } from "../timers.js";
import { appTimerPortClient } from "./timer-port.js";
import { createReplicaSql, type AppCollectionSqlOptions } from "../app-storage/collection-sql.js";
import { AppCollectionJoinLedger } from "./collection-join-ledger.js";
import { AppCollectionSetupJournal, type AppCollectionSetupJournalOptions } from "./collection-setup-journal.js";
import { attachAppCollectionControl, appCollectionControlClient, type AppCollectionControlClient, type AppResourceSetupPort } from "./collection-control.js";
import { appLocalConnector, type AppLocalConnector } from "./local-facade.js";
import type { AppReplicaScope } from "./owner.js";
import type { AppWebSignInSessionOptions, AppWebCollectionConnection, AppWebCollectionLock } from "./web-sign-in-session.js";
import { AppAccountKeyUnlockError, type AppAccountKeySecret } from "./account-key-host.js";
import type { ModelResourceSetupJournal } from "./collection-setup-types.js";
import { createAppCollectionPeople } from "./collection-people.js";
import type { MdbasePeopleClient } from "../people.js";
import { browserDraftDatabase } from "../records/checkpoint.js";
import { appRecordDraftsDatabase } from "./sign-out-erase.js";

/** A push socket down this long shows as "live updates paused". */
const PAUSED_AFTER_MS = 10_000;
/** How long a hidden session keeps sending pending writes. */
const BACKGROUND_FLUSH_MS = 120_000;
/** A replica that caught up before waits at most this long for a fresh catch-up. */
const WARM_SYNC_MS = 2_000;
/** A read the replica answers by itself takes milliseconds. One that has not
 * answered by now is abandoned for the ordinary open, which waits for the log. */
const LOCAL_READ_MS = 5_000;
/** Only initial log-token busy refusals may schedule these SAME-host retries.
 * Individual challenge/mint calls retain their existing 15 s HTTP deadlines. */
const INITIAL_LOG_RETRY_MS = 15_000;
const INITIAL_LOG_ATTEMPTS = 3;

export interface AppWebCollectionHandoff {
  readonly schema: "mdbn-app-collection/1";
  readonly scope: Readonly<AppReplicaScope>;
  readonly generation: string;
  readonly displayName: string;
  /** Never authorizes submit by itself; UI semantic engine verifies exact plans,
   * receipts/resources/sources. Absent/PREPARED on restore is inspect ONLY. */
  readonly setupMode: "inspect" | "approved-new" | "reconcile-original";
  readonly dataPort: MessagePort;
  readonly controlPort: MessagePort;
  /** SDK-configured metadata authority on SAME control channel; not consent. */
  readonly people?: true;
  /** A Private device scope. People metadata is not admitted for it, so
   * `people` is never present with this; the collection's records, files and
   * setup are served as for any other collection. */
  readonly privateDevice?: true;
  /** Present only for the original chosen native reminder consent. */
  readonly timerPort?: MessagePort;
}
export interface AppWebNativeCollection {
  readonly scope: Readonly<AppReplicaScope>;
  readonly generation: string;
  isCurrent(): boolean;
  setForeground(active: boolean): void;
  /** Another tab of this app joined: its own data, control and timer ports onto
   * the SAME replica. Null once closed or at the attach limit. */
  attach?(): AppWebCollectionHandoff | null;
  /** That tab left: close its ports. The replica and other tabs stay open. */
  detach?(handoff: AppWebCollectionHandoff): void;
  /** The reminder consent changed since this tab's ports were made (granted
   * after the collection opened, or withdrawn or replaced, which fences its
   * timer port): its new ports onto the SAME replica, with the timer port the
   * consent now gives, and its old ones detached. Null when nothing changed
   * or the ports are not this collection's. */
  renewTimers?(handoff: AppWebCollectionHandoff): AppWebCollectionHandoff | null;
}
export interface AppWebCollectionAdapterOptions {
  readonly joinDatabaseName: string;
  readonly setupJournal: Omit<AppCollectionSetupJournalOptions, "scope" | "isCurrent">;
  readonly sql: AppCollectionSqlOptions;
  /** SDK declaration/authority projection. Never authorizes optional access. */
  readonly people?: boolean;
  /** Deliver required data/control and any optional timer port once, transferring
   * ALL present ports to UI. Host, native runtime, SQL, ciphertext, keys and
   * credentials never leave Worker. */
  handoff(value: AppWebCollectionHandoff): void;
  readonly fetch?: typeof fetch;
  readonly allowLoopbackHttp?: boolean;
}
export class AppWebCollectionError extends Error {
  constructor(readonly reason: "binding" | "fenced" | "unavailable") {
    super(`app web collection: ${reason}`); this.name = "AppWebCollectionError";
  }
}
const fail = (reason: AppWebCollectionError["reason"]) => new AppWebCollectionError(reason);

/** Suitable directly for AppWebSignInSession.openCollection. Required frozen
 * result remains state/connection/close; subscribe is optional assessment push. */
export function createAppWebCollectionAdapter(source: AppWebCollectionAdapterOptions): AppWebSignInSessionOptions<AppWebNativeCollection>["openCollection"] {
  const options = Object.freeze({...source, setupJournal: Object.freeze({...source.setupJournal})});
  const openSql = createReplicaSql(options.sql);
  if (typeof options.handoff !== "function") throw fail("binding");
  // One open adapter per collection; several collections may be open at once
  // (each page of the app shows its own).
  const occupied = new Set<string>();
  return async context => {
    const slot = JSON.stringify([context.scope.account, context.scope.installation, context.scope.collection]);
    if (occupied.has(slot)) throw fail("fenced"); occupied.add(slot);
    const {host, installation: custody, signal: parentSignal, collection, setupPolicy} = context;
    const ownership = custody.isCurrent, displayName = collection.displayName;
    /** A Private (e2e) collection this installation device is enrolled in. */
    const isPrivate = collection.mode === "private";
    const report = (stage: import("./opening-progress.js").AppOpeningProgress) => {
      if (!current()) return;
      try { context.onProgress?.(stage); } catch { /* display observers do not own opening */ }
    };
    const scope = Object.freeze({account: context.scope.account, installation: context.scope.installation, collection: context.scope.collection});
    const original = JSON.stringify([scope.account, scope.installation, scope.collection]), life = new AbortController();
    let closed = false, foreground = true, timer: ReturnType<typeof setTimeout> | null = null;
    let driving: Promise<void> | null = null, closing: Promise<void> | null = null;
    let control: ReturnType<typeof attachAppCollectionControl> | null = null;
    let timers: ReturnType<typeof host.openTimersPort> = null;
    let journal: AppCollectionSetupJournal | null = null, data: MessageChannel | null = null, command: MessageChannel | null = null;
    let assessment: "ready" | "setup_required" = "setup_required";
    /** Private only: enrolled and adopted, but this device holds no collection
     * key. No data facade, handoff, log drive or push socket exists while set. */
    let locked: AppWebCollectionLock | null = null;
    /** The log drive loop runs only once the open has a verified read. */
    let started = false;
    /** The log token is held and the transport bound. A replica that synced
     * before opens without waiting for it; the drive loop then binds it. */
    let logBound = false;
    /** The token request started alongside such an open, for the first turn. */
    let early: Promise<void> | null = null;
    /** That later bind was refused for good (not a network or busy failure).
     * The session blocks the collection as it does for a failed open. */
    let failure: unknown = null;
    /** Whether a replica opened before its log has its keys back from it. */
    let keys: "settled" | "pending" | "failed" = "settled";
    let push: AppLogPushChannel | null = null, paused = false, pausing: ReturnType<typeof setTimeout> | null = null, kicked = false;
    /** Access ended on the log (removed, device revoked, collection gone). Terminal. */
    let ended: AppLogPushEnd | null = null;
    /** Terminal push end observed while waitForVerifiedRead is still running;
     * applied once started so it neither fails/slows the open nor gets dropped. */
    let pendingEnd: AppLogPushEnd | null = null;
    /** Tabs attached after the first: their ports, closed with the connection. */
    const attached = new Map<MessagePort, {data: MessageChannel; command: MessageChannel; control: ReturnType<typeof attachAppCollectionControl>; timers: ReturnType<typeof host.openTimersPort>}>();
    /** Each tab's ports, by data port: the reminder consent its timer port was made under. */
    const timerKeys = new Map<MessagePort, string | null>();
    /** Undefined when the consent cannot be read now (closing). */
    const timerKey = (): string | null | undefined => { try { return host.timerConsentKey(scope.collection); } catch { return undefined; } };
    let problem: AppServerProblem | null = null;
    const listeners = new Set<() => void>();
    const current = () => {
      try {return !closed && !life.signal.aborted && !parentSignal.aborted && context.signal === parentSignal && context.host === host &&
        context.installation === custody && custody.isCurrent === ownership && ownership.call(custody) === true && context.collection === collection && context.setupPolicy === setupPolicy &&
        custody.scope.account === scope.account && custody.scope.installation === scope.installation &&
        JSON.stringify([context.scope.account, context.scope.installation, context.scope.collection]) === original && collection.collectionId === scope.collection;}
      catch {return false;}
    };
    const check = () => {if (!current()) throw fail("fenced");};
    const changed = () => { for (const listener of [...listeners]) {try {listener();} catch { /* display observer cannot interrupt ownership */ }} };
    const close = () => {
      if (closing) return closing;
      closed = true; assessment = "setup_required";
      if (timer !== null) clearTimeout(timer); timer = null;
      if (pausing !== null) clearTimeout(pausing); pausing = null;
      pendingEnd = null;
      try {push?.close();} catch { /* socket close is best effort */ } push = null;
      try {host.onLogWork?.(null);} catch { /* closed with the host */ }
      parentSignal.removeEventListener("abort", abort);
      const others = [...attached.values()]; attached.clear();
      closing = Promise.resolve().then(async () => {
        let failed = false;
        try {await timers?.close();} catch {failed = true;}
        try {await control?.close();} catch {failed = true;}
        for (const other of others) {
          try {await other.timers?.close();} catch {failed = true;}
          try {await other.control.close();} catch {failed = true;}
          try {other.data.port1.postMessage([1, JSON.stringify([scope.account, scope.installation, scope.collection]), "close"]);} catch {failed = true;}
          for (const port of [other.data.port1, other.data.port2, other.command.port1, other.command.port2]) {
            try {port.close();} catch {failed = true;}
          }
        }
        // Notify UI data client before fencing native/SQL; appLocalConnector
        // rejects its hello/RPC/read waiters on this exact original scope.
        try {data?.port1.postMessage([1, JSON.stringify([scope.account, scope.installation, scope.collection]), "close"]);} catch {failed = true;}
        for (const port of [data?.port1, data?.port2, command?.port1, command?.port2]) {
          try {port?.close();} catch {failed = true;}
        }
        await driving?.catch(() => {});
        try {journal?.close();} catch {failed = true;}
        if (failed) throw fail("unavailable");
        listeners.clear(); occupied.delete(slot);
      });
      life.abort(); changed(); return closing;
    };
    const abort = () => {void close().catch(() => {});};
    let health: AppLogHealth | null = null;
    // A live server refusal slows the drive: the server's retry delay while
    // migrating (5 s..10 min), else 5 min. It clears on the next accepted reply.
    // A busy or rate-limiting log is retried after its Retry-After, else with
    // backoff; offline waits for an online, focus or visibility event.
    let unhealthy = 0;
    const delay = (): number | null => {
      const outcome = appServerOutcome(problem);
      if (outcome !== null) return outcome === "collection_migrating" ? Math.min(600_000, Math.max(5_000, problem?.retryAfterMs ?? 30_000)) : 300_000;
      const backoff = Math.min(60_000, 1_000 * 2 ** Math.min(Math.max(unhealthy, failures), 6));
      // Before the first catch-up no tab can deliver an online event yet.
      if (health?.kind === "offline") return settleInitial ? backoff : null;
      if (health?.kind === "server_busy" || health?.kind === "rate_limited") return health.retryAfterMs ?? backoff;
      return failures || health ? backoff : 250;
    };
    const observe = () => {
      let next: AppServerProblem | null = null; try { next = host.serverProblem(); } catch { next = null; }
      let nextHealth: AppLogHealth | null = null; try { nextHealth = host.transportHealth(); } catch { nextHealth = null; }
      unhealthy = nextHealth ? unhealthy + 1 : 0;
      const same = JSON.stringify(nextHealth) === JSON.stringify(health);
      if (next !== problem || !same) { problem = next; health = nextHealth; changed(); }
    };
    // Other devices' entries arrive on the log's push socket, which drives at once.
    // Nothing polls the log: without a live socket (older runtime, socket down),
    // a head wake runs only on events (visible, focus, online) and never on a timer.
    // Once hidden, only drives run, and only while local writes are pending, for
    // at most two minutes after the session was hidden.
    let wakeAt = Number.POSITIVE_INFINITY, failures = 0, hiddenAt = 0;
    /** A log turn succeeded since this open; set before the first catch-up check. */
    let turned = false;
    /** Re-checks the first catch-up while the open waits for it. */
    let settleInitial: (() => void) | null = null;
    // Typed reasons for failed turns, so a slow first sync can be diagnosed
    // from the console (debug level) without reading the replica.
    const turnFailed = (error: unknown) => {
      const code = error && typeof error === "object" && typeof (error as {code?: unknown}).code === "string" ? (error as {code: string}).code : null;
      try { console.debug("mdbase: sync turn failed", {reason: health?.kind ?? appServerOutcome(problem) ?? code ?? "unknown", failures}); } catch { /* console is optional */ }
    };
    const flushing = () => {
      if (foreground) return false;
      if (Date.now() - hiddenAt >= BACKGROUND_FLUSH_MS) return false;
      try { return host.pendingWrites() > 0; } catch { return false; }
    };
    const startLog = () => host.startCollectionLog({signal: life.signal, fetch: options.fetch, allowLoopbackHttp: options.allowLoopbackHttp});
    const applyEnd = (reason: AppLogPushEnd) => {
      ended = reason; kick(); onLive(false); settleInitial?.(); changed();
    };
    const openPush = () => {
      if (push || !current()) return;
      try {
        push = typeof host.openLogPush === "function" ? host.openLogPush({
          push: frame => { if (!current()) return; host.pushLog(frame); kick(); },
          live: onLive,
          // Access ended: the replica has the `closed` push; drive so it
          // settles, then the session stops this collection in every tab.
          // While waitForVerifiedRead is still running, record the reason
          // without failing or slowing the open and surface it once started.
          ended: reason => {
            if (!started) { pendingEnd ??= reason; onLive(false); return; }
            applyEnd(reason);
          },
        }) : null;
      } catch { push = null; }
      // Not live within PAUSED_AFTER_MS of starting (a blocked or hung socket)
      // reads as paused, as a lost one does.
      if (push) {
        try { push.start(); } catch { try { push.close(); } catch { /* socket close is best effort */ } push = null; setPaused(true); return; }
        onLive(false);
      } else setPaused(true);
    };
    /** First drive turn of a replica opened before its log: obtain the token
     * (or take the request already under way) and bind the transport. */
    const bindLog = async () => {
      const first = early; early = null;
      await (first ?? startLog()); check();
      logBound = true; openPush();
    };
    /** A replica opened before its log re-derives its keys in the first turns
     * and checks its stored policy against the log's. A waited open refuses a
     * replica that fails that (`recovery_required`); so does this one, late. */
    const settleKeys = () => {
      if (keys !== "pending" || !logBound) return;
      try { keys = host.keyringSettled?.() ?? "settled"; } catch { return; }
      if (keys === "failed") refuse(new AppCloudCopyHostError("recovery_required"));
    };
    /** Offline, unreachable or busy: the collection stays open on its local
     * replica and the drive loop tries again, as it does for a failed turn. A
     * server outcome with its own copy (being upgraded, suspended, update
     * required) shows as the live problem. Anything else is a refusal. */
    const refuse = (error: unknown) => {
      failure = error; started = false;
      if (timer !== null) clearTimeout(timer); timer = null;
      changed();
    };
    const bindFailed = (error: unknown) => {
      let server: unknown = null; try { server = (error as {server?: unknown}).server; } catch { server = null; }
      const outcome = isAppServerProblem(server) && appServerOutcome(server) !== null ? server : null;
      // A reply that is not Connect's (a sign-in page from the network the
      // device has just joined) says nothing about access: unreachable.
      const foreign = !isAppServerProblem(server) && error instanceof AppCpAuthorityError && error.reason === "response";
      const next = outcome ? null : foreign ? {kind: "unreachable" as const} : appLogHealth(error);
      if (!outcome && (next === null || next.kind === "auth")) { refuse(error); return; }
      unhealthy = next ? unhealthy + 1 : 0;
      if (outcome !== problem || JSON.stringify(next) !== JSON.stringify(health)) { problem = outcome; health = next; changed(); }
    };
    const schedule = () => {
      if (!started || !current()) return;
      // Hidden with nothing left to send: close the socket; showing reconnects.
      if (!foreground && !flushing() && !kicked) { if (!driving) push?.suspend(); return; }
      if (timer !== null || driving) return;
      const wait = kicked ? 0 : delay();
      kicked = false;
      if (wait === null) return;
      timer = setTimeout(() => {
        timer = null; if (!current()) return;
        const wake = foreground && Date.now() >= wakeAt;
        if (wake) wakeAt = Number.POSITIVE_INFINITY;
        const work = driving = !logBound ? bindLog().then(() => host.driveCollection({signal: life.signal})) :
          wake ? host.wakeCollectionLog({signal: life.signal}) : host.driveCollection({signal: life.signal});
        void work.then(() => {if (driving === work) driving = null; failures = 0; turned = true; if (current()) { observe(); settleKeys(); } settleInitial?.(); schedule();},
          // A failed turn (offline token mint, transient fence) backs off and
          // retries; it never silently ends remote-change delivery for the session.
          error => {if (driving === work) driving = null; failures++; if (current()) { if (logBound) { observe(); settleKeys(); } else bindFailed(error); } turnFailed(error); settleInitial?.(); schedule();});
      }, wait);
    };
    // Visible (or an online/focus event while visible): wake at once and forget
    // backoff. Hidden: start the bounded background flush.
    // A push: the replica took the frame; drive now (reads for a `head`, acks).
    const kick = () => {
      if (!current()) return;
      kicked = true; if (timer !== null) clearTimeout(timer); timer = null; schedule();
    };
    const setPaused = (next: boolean) => { if (paused !== next) { paused = next; changed(); } };
    const onLive = (live: boolean) => {
      if (pausing !== null) clearTimeout(pausing); pausing = null;
      if (live) { setPaused(false); return; }
      if (!push?.available) { setPaused(ended === null); return; }
      // Closed on purpose while hidden: not paused, nobody is looking.
      if (push.suspended) return;
      pausing = setTimeout(() => { pausing = null; if (current() && !push?.live) setPaused(true); }, PAUSED_AFTER_MS);
    };
    const setForeground = (active: boolean) => {
      check();
      if (active) {
        if (!push?.live || health?.kind === "offline") wakeAt = 0;
        failures = 0; unhealthy = 0;
        // Online is a wake, not evidence that the original transport recovered.
        // Keep its known failure until observe() sees an accepted reply, so
        // subscribers hear the health transition as well as getter readers.
        if (health?.kind === "offline") kicked = true;
        try {push?.resume(); if (push && !push.live) onLive(false);} catch { /* reconnect is best effort */ }
      }
      else if (foreground) hiddenAt = Date.now();
      foreground = active; if (timer !== null) clearTimeout(timer); timer = null; schedule();
    };
    // Cold catch-up is driven/guarded inside waitForVerifiedRead. A previously
    // synced local replica keeps the existing brief, offline-capable warm wait.
    const waitForWarmSync = () => new Promise<void>((resolve, reject) => {
      let last: string | undefined, bound: ReturnType<typeof setTimeout> | null = null;
      const finish = (error?: unknown) => {
        settleInitial = null; if (bound !== null) clearTimeout(bound);
        life.signal.removeEventListener("abort", stop);
        if (error) reject(error); else resolve();
      };
      const stop = () => finish(fail("fenced"));
      life.signal.addEventListener("abort", stop, {once: true});
      settleInitial = () => {
        if (!current()) { finish(fail("fenced")); return; }
        if (ended !== null) { finish(); return; }
        let wait: AppInitialSyncWait | null = "first_turn";
        if (turned) { try { wait = typeof host.initialSync === "function" ? host.initialSync() : null; } catch { wait = "unavailable"; } }
        if (wait === null || wait === "offline" || health?.kind === "offline") { finish(); return; }
        let detail: Record<string, string | number> | null = null;
        if (wait === "waiting_for_key" && typeof host.keyWaitDetail === "function") { try { detail = host.keyWaitDetail(); } catch { detail = null; } }
        const shown = wait + (detail ? JSON.stringify(detail) : "");
        if (shown !== last) {
          last = shown;
          try { console.debug("mdbase: waiting for the first sync", {...detail, reason: wait}); } catch { /* console is optional */ }
        }
      };
      bound = setTimeout(() => finish(), WARM_SYNC_MS);
      settleInitial();
    });
    parentSignal.addEventListener("abort", abort, {once: true});
    try {
      check();
      journal = new AppCollectionSetupJournal({...options.setupJournal, scope, isCurrent: current}); // validate BUILD config before bootstrap IO
      const ledger = new AppCollectionJoinLedger({databaseName: options.joinDatabaseName, scope, isCurrent: current});
      if (isPrivate) {
        // The protected enrol marker and its operation record decide fresh or
        // existing; the cloud-copy join marker is neither written nor read.
        report("joining");
        await host.bootstrapPrivateDevice({scope, collectionCurrent: current, signal: life.signal,
          fetch: options.fetch, allowLoopbackHttp: options.allowLoopbackHttp}); check();
      } else {
        const attempt = await ledger.prepare({signal: life.signal}); check();
        report("joining");
        await host.bootstrapCloudCopy({scope, collectionCurrent: current, purpose: "join", outcomeMode: attempt.outcomeMode,
          signal: life.signal, ...(attempt.outcomeMode === "existing" ? {reconcile: "explicit-unknown-outcome" as const} : {}),
          fetch: options.fetch, allowLoopbackHttp: options.allowLoopbackHttp}); check();
        await ledger.complete({signal: life.signal}); check();
      }
      const receipt = host.registeredReceipt();
      if (receipt.installationId !== scope.installation) throw fail("binding");
      let storage: Awaited<ReturnType<typeof openSql>> | undefined;
      const openReplicaSql: typeof openSql = async input => {
        storage = await openSql(input);
        return storage;
      };
      report("opening_store");
      await host.openCollectionSql({signal: life.signal, replicaId: receipt.deviceId, endpoint: 0, openSql: openReplicaSql}); check();
      // A replica that completed a sync before answers from this device: its
      // token request starts now and the open does not wait for it. A Private
      // device settles its key over the log first, so it keeps the wait. A
      // replica whose storage was lost since that sync holds nothing: it
      // catches up from the log like a first open, however long that takes.
      let holdsLog = true; try { holdsLog = host.holdsLog?.() ?? true; } catch { holdsLog = false; }
      const localFirst = !isPrivate && holdsLog && await ledger.syncedBefore({signal: life.signal}); check();
      const connectLog = async () => {
      report("connecting_log");
      const retryUntil = Date.now() + INITIAL_LOG_RETRY_MS;
      for (let attempt = 0; ; attempt++) {
        try {
          await startLog();
          check(); break;
        } catch (error) {
          check();
          const server = error instanceof AppCpAuthorityError && error.reason === "unavailable" ? error.server : null;
          // The public unavailable key alone proves nothing: auth, identity,
          // unknown 409s, storage and malformed responses must not loop.
          if (!isAppServerProblem(server) || server.status !== 503 || server.code !== "busy" || appServerOutcome(server) !== null || attempt + 1 >= INITIAL_LOG_ATTEMPTS) throw error;
          const wait = server.retryAfterMs ?? 1_000 * 2 ** attempt;
          // Never shorten a server-directed wait to fit the retry window.
          if (Date.now() + wait >= retryUntil) throw error;
          await waitForOpenRetry(wait, life.signal); check();
          if (Date.now() >= retryUntil) throw error;
          // startCollectionLog retains this host/authority/SQL. A failed mint
          // kept no token; accessToken obtains a NEW challenge and proof.
        }
      }
      logBound = true;
      };
      if (localFirst) { early = startLog(); void early.catch(() => {}); }
      else await connectLog();
      const generation = crypto.randomUUID();
      // Set by the shared tail below; a locked collection has neither.
      let attachOpened: (() => AppWebCollectionHandoff | null) | null = null;
      let detachOpened: ((handoff: AppWebCollectionHandoff) => void) | null = null;
      let renewOpened: ((handoff: AppWebCollectionHandoff) => AppWebCollectionHandoff | null) | null = null;
      if (isPrivate) {
        // An enrolled device is not a keyed one. Decide from the native applied
        // policy BEFORE any verified read, which an unkeyed device cannot reach.
        report("syncing");
        const key = await host.settlePrivateKey({signal: life.signal}); check();
        if (key === "locked") {
          // The mode comes from the status route only; a failed read fails the
          // open. No mode is assumed.
          const mode = await host.accountKeyMode({signal: life.signal}); check();
          locked = {mode, unlocking: false, problem: null};
        }
      }
      /** Verified read, log drive, setup and the one handoff: the same tail for
       * a cloud copy, a keyed Private device and one just unlocked. */
      const finishOpen = async () => {
      const warm = isPrivate ? await ledger.syncedBefore({signal: life.signal}) : localFirst; check();
      // Shown from the replica on this device; the log follows in the drive loop.
      let local = false;
      if (localFirst && !logBound) {
        try { await host.waitForVerifiedRead({signal: life.signal, local: true, timeoutMs: LOCAL_READ_MS, onProgress: report}); check(); local = true; }
        catch {
          // The replica cannot answer by itself: take the ordinary path.
          check();
          const first = early; early = null;
          const bound = first ? await first.then(() => true, () => false) : false; check();
          if (bound) logBound = true; else await connectLog();
        }
      }
      if (!local) {
        // Open the push socket before the verified read so a pushed head
        // during a cold key wait wakes the replica's stall probe promptly.
        openPush();
        report("syncing");
        await host.waitForVerifiedRead({signal: life.signal, cold: !warm, onProgress: report});
        check();
        // The initial replay has committed. Release its large WAL before the
        // drive loop starts or a tab receives a data port.
        if (!isPrivate && !warm) storage?.checkpoint();
      }
      // Drive the log now: the first catch-up below needs it, and a write or
      // file transfer drives the log at once rather than on the next turn.
      started = true;
      host.onLogWork?.(kick);
      if (pendingEnd !== null) {
        const reason = pendingEnd; pendingEnd = null;
        applyEnd(reason);
      }
      if (local) {
        // The first turn binds the log; no socket is live until then.
        keys = "pending"; kicked = true; schedule();
        pausing = setTimeout(() => { pausing = null; if (current() && !push?.live) setPaused(true); }, PAUSED_AFTER_MS);
      } else {
        schedule();
        if (warm) { report("syncing"); await waitForWarmSync(); } check();
      }
      report("checking_setup");
      void ledger.markSynced({signal: life.signal}).catch(() => {});
      const intent = await journal!.load(life.signal); check();
      const setupMode = intent && intent.version !== 1 && (intent.phase === "attempted" || intent.phase === "confirmed") ? "reconcile-original" :
        intent === null && setupPolicy === "approved-new-collection" ? "approved-new" : "inspect";
      // People metadata is not admitted for a Private device scope.
      const withPeople = options.people === true && !isPrivate;
      const people = withPeople ? {people: true as const} : isPrivate ? {privateDevice: true as const} : {};
      // Each tab: a data facade on its data port, and a control on its control port.
      // One setup turn across the tabs: a tab never races another tab's setup steps.
      const setupTurn = {owner: null};
      const controlFor = (dataPort: MessagePort, port: MessagePort, foreground: (active: boolean) => void, failed: () => void) =>
        attachAppCollectionControl(port, {scope, generation}, {journal: journal!, resourceSetup: host.attachDataFacade(dataPort), signal: life.signal, isCurrent: current, ledger: () => current() ? storage?.ledger ?? null : null, setupTurn,
          assess(state) {check(); assessment = state; changed();}, foreground, onProtocolFailure: failed,
          ...(withPeople ? {peopleAuthority: host.peopleAuthority()} : {})});
      timers = host.openTimersPort({scope,generation,signal:life.signal}); check();
      const openedKey = timerKey() ?? null;
      data = new MessageChannel(); command = new MessageChannel();
      control = controlFor(data.port1, command.port1, setForeground, abort); check();
      const detach = (handoff: AppWebCollectionHandoff) => {
        timerKeys.delete(handoff.dataPort);
        if (data && command && handoff.dataPort === data.port2) {
          // The tab that opened it left while another tab still shows it: its
          // data facade (subscriptions and pushes), control and timer port go
          // now, not when the collection closes.
          const own = {data, command, control, timers};
          data = null; command = null; control = null; timers = null;
          try {host.detachDataFacade(own.data.port1);} catch { /* closed with the host */ }
          void own.timers?.close().catch(() => {});
          void own.control?.close().catch(() => {});
          for (const port of [own.data.port1, own.command.port1]) {try {port.close();} catch { /* already closed */ }}
          return;
        }
        const other = attached.get(handoff.dataPort);
        if (!other) return;
        attached.delete(handoff.dataPort);
        try {host.detachDataFacade(other.data.port1);} catch { /* closed with the host */ }
        void other.timers?.close().catch(() => {});
        void other.control.close().catch(() => {});
        for (const port of [other.data.port1, other.command.port1]) {try {port.close();} catch { /* already closed */ }}
      };
      // A follower never auto-applies setup; it may still apply explicitly.
      const attach = (mode: AppWebCollectionHandoff["setupMode"] = setupMode === "reconcile-original" ? setupMode : "inspect"): AppWebCollectionHandoff | null => {
        if (!current() || ended !== null) return null;
        const d = new MessageChannel(), c = new MessageChannel();
        let t: ReturnType<typeof host.openTimersPort> = null, ctl: ReturnType<typeof attachAppCollectionControl> | null = null;
        try {
          t = host.openTimersPort({scope, generation, signal: life.signal});
          let value: AppWebCollectionHandoff | null = null;
          // A follower's protocol failure detaches that tab only. Visibility is
          // the Worker host's, across tabs; a tab's control cannot set it.
          const key = timerKey() ?? null;
          ctl = controlFor(d.port1, c.port1, () => {}, () => { if (value) detach(value); });
          value = Object.freeze({schema: "mdbn-app-collection/1" as const, scope, generation, displayName,
            setupMode: mode, dataPort: d.port2, controlPort: c.port2,
            ...people, ...(t ? {timerPort: t.port} : {})});
          attached.set(d.port2, {data: d, command: c, control: ctl, timers: t}); timerKeys.set(d.port2, key);
          return value;
        } catch {
          try {host.detachDataFacade(d.port1);} catch { /* not attached */ }
          void t?.close().catch(() => {}); void ctl?.close().catch(() => {});
          for (const port of [d.port1, d.port2, c.port1, c.port2]) port.close();
          return null;
        }
      };
      // The same tab's ports again (its setup mode kept), made under the current
      // consent. The replica, its pending writes and the other tabs stay as they are.
      const renew = (handoff: AppWebCollectionHandoff): AppWebCollectionHandoff | null => {
        if (!current() || !timerKeys.has(handoff.dataPort)) return null;
        const key = timerKey();
        if (key === undefined || key === timerKeys.get(handoff.dataPort)) return null;
        const value = attach(handoff.setupMode);
        if (value) detach(handoff);
        return value;
      };
      attachOpened = attach; detachOpened = detach; renewOpened = renew;
      timerKeys.set(data.port2, openedKey);
      options.handoff(Object.freeze({schema: "mdbn-app-collection/1", scope, generation, displayName, setupMode, dataPort: data.port2, controlPort: command.port2,
        ...people, ...(timers ? {timerPort:timers.port} : {})}));
      check(); schedule();
      };
      const connection: AppWebNativeCollection = Object.freeze({scope, generation, isCurrent: current, setForeground,
        attach: () => attachOpened ? attachOpened() : null,
        detach: (handoff: AppWebCollectionHandoff) => { detachOpened?.(handoff); },
        renewTimers: (handoff: AppWebCollectionHandoff) => renewOpened ? renewOpened(handoff) : null});
      /** Account-key unlock of the locked collection. A typed unlock refusal
       * (wrong password, strict account, unreachable service) leaves it locked
       * with `problem` set and resolves. Any other failure closed this adapter.
       * On success the open continues: the handoff is delivered before this
       * resolves, and the state stays `needs_unlock` (unlocking) until then. */
      const unlock = async (secret: AppAccountKeySecret): Promise<void> => {
        check();
        if (!locked || locked.unlocking) throw fail("binding");
        locked = {mode: locked.mode, unlocking: true, problem: null}; changed();
        try {
          await host.unlockAccountKey(secret, {signal: life.signal,
            onMode: mode => { if (locked && current()) locked = {...locked, mode}; }});
          check();
        } catch (error) {
          if (error instanceof AppAccountKeyUnlockError && current() && locked) {
            locked = {mode: locked.mode, unlocking: false, problem: error.reason}; changed();
            return;
          }
          await close(); throw error;
        }
        try { await finishOpen(); check(); } catch (error) { await close(); throw error; }
        locked = null; changed();
      };
      const result: AppWebCollectionConnection<AppWebNativeCollection> = {
        get state() {return !current() ? "setup_required" as const : locked ? "needs_unlock" as const : assessment;},
        get locked() {return current() && locked ? Object.freeze({...locked}) : null;},
        get problem() {return current() ? problem : null;},
        get health() {return current() ? health : null;},
        get live() {return current() ? !paused : null;},
        get ended() {return current() ? ended : null;},
        get failure() {return current() ? failure : null;}, connection, close,
        subscribe(listener) {check(); listeners.add(listener); return () => {listeners.delete(listener);};},
        ...(isPrivate ? {unlock} : {}),
      };
      if (!locked) await finishOpen();
      check();
      return Object.freeze(result);
    } catch (error) {await close(); throw error;}
  };
}

const used = new WeakSet<MessagePort>();
export interface AppWebCollectionClient {
  /** SDK-private scoped Core resource planner; not an app constructor hook. */
  readonly resourceSetup: AppResourceSetupPort;
  readonly client: MdbaseClient;
  readonly people?: MdbasePeopleClient;
  readonly journal: ModelResourceSetupJournal;
  readonly timers?: TimersApi;
  readonly scope: Readonly<AppReplicaScope>;
  readonly setupMode: AppWebCollectionHandoff["setupMode"];
  assess(state: "ready" | "setup_required", signal: AbortSignal): Promise<void>;
  setForeground(active: boolean, signal: AbortSignal): Promise<void>;
  close(): void;
}
/** UI composition: owns the sole public data MdbaseClient and journal proxy.
 * Call assess only after the app's actual same-scope semantic setup assessment.
 * Recovery is bounded UI READ work, not a long Worker control RPC/timer/queue. */
export async function openAppWebCollectionClient(handoff: AppWebCollectionHandoff, options: {
  app: ClientOptions["app"]; signal: AbortSignal;
  /** The app's declared timer criteria: the default for channel registrations. */
  timerCriteria?: readonly string[];
}): Promise<AppWebCollectionClient> {
  if (handoff.schema !== "mdbn-app-collection/1" || used.has(handoff.dataPort) || used.has(handoff.controlPort) || handoff.dataPort === handoff.controlPort ||
    !["inspect", "approved-new", "reconcile-original"].includes(handoff.setupMode) || (handoff.people !== undefined && handoff.people !== true) ||
    (handoff.privateDevice !== undefined && (handoff.privateDevice !== true || handoff.people !== undefined)) || options.signal.aborted) throw fail("binding");
  if(handoff.timerPort && (used.has(handoff.timerPort) || handoff.timerPort===handoff.dataPort || handoff.timerPort===handoff.controlPort)) throw fail("binding");
  used.add(handoff.dataPort); used.add(handoff.controlPort); if(handoff.timerPort)used.add(handoff.timerPort);
  const scope = Object.freeze({...handoff.scope}), generation = handoff.generation, setupMode = handoff.setupMode, peopleEnabled = handoff.people === true;
  const dataPort = handoff.dataPort, controlPort = handoff.controlPort, signal = options.signal;
  let stopped = false, client: MdbaseClient | null = null, control: AppCollectionControlClient | null = null, connector: AppLocalConnector | null = null;
  let timers: TimersApi | undefined;
  const close = () => {
    if (stopped) return; stopped = true; signal.removeEventListener("abort", close);
    // Failure in one closer cannot leave another client/control waiter live.
    for (const stop of [() => timers?.close(), () => control?.close(), () => client?.close(), () => connector?.close(), () => dataPort.close(), () => controlPort.close()]) {
      try {stop();} catch { /* local fail-stop; original Worker still owns native/SQL */ }
    }
  };
  signal.addEventListener("abort", close, {once: true});
  try {
    connector = appLocalConnector(dataPort, {...scope, isCurrent: () => !stopped && !signal.aborted});
    control = appCollectionControlClient(controlPort, {scope, generation}, {signal, isCurrent: () => !stopped, onClose: close,
      ...(peopleEnabled ? {people: true} : {})});
    if(handoff.timerPort)timers=new TimersApi(appTimerPortClient(handoff.timerPort,{scope,generation},{signal,onClose:()=>{}}),{criteria:options.timerCriteria??[]});
    client = await MdbaseClient.connect({app: options.app, connector, reconnect: false, signal, ledger: control.ledger,
      drafts: browserDraftDatabase(appRecordDraftsDatabase(scope))});
    if (stopped || signal.aborted) {
      // An ignored-abort connect may deliver AFTER the earlier closer set
      // stopped while client was still null. Own/close that original late
      // client directly; the idempotent earlier closer cannot do it again.
      client.close(); throw fail("fenced");
    }
    const people = peopleEnabled ? createAppCollectionPeople(client, control) : undefined;
    return Object.freeze({client, resourceSetup: control.resourceSetup, ...(people ? {people} : {}), journal: control.journal, scope, setupMode, close, ...(timers ? {timers} : {}),
      assess: (state: "ready" | "setup_required", signal: AbortSignal) => control!.assess(state, signal),
      setForeground: (active: boolean, signal: AbortSignal) => control!.setForeground(active, signal),
    });
  } catch (error) {close(); throw error;}
}

