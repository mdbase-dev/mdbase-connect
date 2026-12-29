import { DEADLINE_MS, requestIdentity, requestTimeoutMs, withRequestDeadline } from "./request-deadline.js";
import { performanceMark } from "./performance-mark.js";

/**
 * `MdbaseClient`: the SDK's main entry point over any transport.
 *
 * - Reads return the replica's local view: confirmed state plus pending local
 *   mutations (§3).
 * - Live queries are pushed (§4). Use a `limit` window with `include` off for lists,
 *   and fetch bodies per record on demand.
 * - Writes are intents with optimistic results (§5). The SDK mints mutation IDs, so
 *   resubmitting after a broken link is idempotent.
 * - Receipts move pending → confirmed / rejected (§6). Status is "confirmed through
 *   N, plus pending" (§7).
 * - The client reconnects by itself and restores every subscription. Offline is never
 *   an error.
 */
import { Float64, encode, type CborValue } from "./cbor.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { encodeAppBasesRequest, decodeAppBasesResult, type AppBasesRequest, type AppBasesResult, encodeAppBasesDiscoveryRequest, decodeAppBasesDiscoveryResult, encodeAppBasesSourceRequest, decodeAppBasesSourceResult, type AppBasesDiscoveryRequest, type AppBasesDiscoveryResult, type AppBasesSourceRequest, type AppBasesSourceResult } from "./app-host/bases-wire.js";
import { appBasesPages, type AppBasesPagesOptions } from "./app-host/bases-pages.js";
import { list, uint, uuid as uuidCodec, uuidFromBytes } from "./codec.js";
import {recordValidations, captureValidation, bindValidation, type RecordValidation} from "./validation.js";
import { isMdbaseError, mdbaseError, MdbaseError } from "./errors.js";
import { FilesApi } from "./files.js";
import { recordHistory, recordHistoryParams, recordVersion, recordVersionParams, type HistoryOptions, type RecordHistory, type RecordVersion } from "./history.js";
import { settleWrite, type Settlement, type SettleOptions } from "./settle.js";
import { readMany as readManyRecords, queryPages as readQueryPages, type ReadManyOptions } from "./read-helpers.js";
import {RecordsApi, type Records, type RecordOpenOptions, type RecordLease, type RecordCheckpointStore} from "./records.js";
import {executeSavedView, listSavedViews, readSavedViewSource, type ExecuteViewOptions, type ListViewsResult} from "./saved-views.js";
import {createViewSource, updateViewSource, readViewSourceRecord, type ViewSourceCreateInput, type ViewSourceWriteOptions, type ViewSourceReadOptions} from "./view-sources.js";
import { contractRecordWire, contractWritePlan, type ContractRecordView, type ContractSelector, type ContractWritePlan } from "./contract-records.js";
import { contractQueryResult, type ContractQueryOptions, type ContractQueryResult, type ContractRef } from "./contract-query.js";
import { LiveListener, LiveQueryState, LiveResult } from "./live.js";
import { RecordSet, type RecordSetOptions } from "./record-set.js";
import { PRESENCE_FEATURE, PresenceApi } from "./presence.js";
import { ROOM_FEATURE, ROOM_FILE_FEATURE } from "./records/room.js";
import { rememberWitness, witnessesFor } from "./witness.js";
import { API_VERSIONS, isReplicaResponseProblem, problemCodec, schemaToError, Session, withMutation, WriteRefusal } from "./session.js";
import type { Connector } from "./transport/port.js";
import { usesNextRelayFence } from "./transport/read-fence-policy.js";
import { applyTypePack, planTypePack, type TypePackApplyResult, type TypePackOptions, type TypePackPlan, type TypePackProvision } from "./type-packs.js";
import { diffEdits, PlainValue, revisionOf, toFmMap, toValue, uuidv7, valueEquals } from "./values.js";
import {
  PendingDevice,
  pendingDevice,
  RecoveryKeyStatus,
  recoveryKeyCreated,
  recoveryKeyStatus,
  accountKeyStatus,
  AccountKeyStatus,
} from "./private.js";
import {
  backlinksResult,
  ResolveLinksResult,
  resolveLinksResult,
  describeResult,
  newTypeFile,
  DescribeTypingResult,
  describeTypingResult,
  DESCRIBE_TYPING_MAX_PATHS,
  DESCRIBE_TYPING_MAX_TYPES,
  listPendingResult,
  listResourcesResult,
  Preflight,
  ResourceView,
  resourceView,
  ViewSourceDocument,
} from "./wire.js";
import { memoryWriteLedgerStore, WriteLedger, type WriteLedgerStore, type WriteLedgerView } from "./write-ledger.js";
import { decodePlain, plainAnswer, type Codec } from "./codec.js";
import type { Plain } from "./plain.js";
import type { BacklinksResult, ConflictEntry, DescribeResult, PendingMutation, QueryResult, QueryUpdate, Receipt, RecordView } from "./plain.js";
import type { HelloResult, Hold, Problem, SyncStatus } from "./wire.js";
import {
  BaseField,
  BodyEdit,
  changesResult,
  ChangesResult,
  conflictEntry,
  ConflictMode,
  fenceApply,
  FenceApply,
  fenceReport,
  FenceReportEntry,
  fenceResult,
  FmMap,
  hold,
  HoldResolution,
  holdResolution,
  include as includeCodec,
  Include,
  MutationSource,
  Op,
  queryResult,
  queryUpdate,
  receipt as receiptCodec,
  recordView,
  submitParams,
  SubmitParams,
  ValidationLevel,
  submitResult,
  syncStatus,
  appliedPrefix as appliedPrefixCodec,
  appliedPrefixParams,
  AppliedPrefix,
  Uuid,
  Value,
} from "./wire.js";

export interface ClientOptions {
  connector: Connector;
  /** App ID and version, sent in `hello`. */
  app: { name: string; version: string };
  /** IANA time zone for this session's writes and queries. Defaults to the host's. */
  timezone?: string;
  /** Extra features to request ("fence", ...). */
  features?: string[];
  /** Reconnect after the link drops (default on). */
  reconnect?: false | { minDelayMs?: number; maxDelayMs?: number };
  /** Private collections: wait for a device replica to come online and serve the collection instead of failing. */
  waitForDevice?: boolean;
  /** Called while waiting for a device or the original Native grant to become live. */
  onWaiting?: (why: MdbaseError) => void;
  /** Where the write ledger persists (default: memory). Web apps get the replica's store. */
  ledger?: WriteLedgerStore;
  /** Where record drafts persist when `checkpoint.store` names none (default: this browser's
   * shared IndexedDB store). Web apps get a store of their installation and collection,
   * erased with it. */
  drafts?: RecordCheckpointStore;
  signal?: AbortSignal;
}

/** A type created by {@link MdbaseClient.createType}. */
export interface TypeCreation {
  name: string;
  path: string;
  /** The create-only resource write; its receipt settles the creation. */
  write: Write;
}

export interface DescribeOptions {
  /** Include type definitions/schemas and contract schemas. */
  definitions?: boolean;
  signal?: AbortSignal | undefined;
}

/** The link between this client and its replica (not the replica's sync state). */
export type LinkState = "open" | "reconnecting" | "closed";

/** Local subscription state, not cache completeness or fresh authority. */
export type ChangesWatchState = "starting" | "active" | "stale" | "failed" | "closed";
export interface ChangesWatch {
  (): void;
  /** First current-session watch ACK; rejects initial failure or stop. */
  readonly ready: Promise<void>;
  readonly state: ChangesWatchState;
  readonly error: MdbaseError | null;
  /** The feed position this watch has delivered up to: the last batch's
   * cursor, or the last catch-up page's when it had nothing to deliver.
   * `undefined` until the first catch-up read. A cache that has applied every
   * delivered batch can stop the watch and later resume with
   * `watchChanges(onChanges, { cursor })`; a cursor the replica can no longer
   * serve resumes with `reset: true`. */
  readonly cursor: string | undefined;
  subscribe(listener: (state: ChangesWatchState, error: MdbaseError | null) => void): () => void;
}

/** Changes asked for at a time while a watch catches up from its cursor. */
const CHANGES_PAGE = 1000;
/** With `waitForDevice`: the computer is offline, or online but not serving the collection yet. */
const DEVICE_WAITS = new Set(["no_device_online", "not_served", "device_not_serving"]);

/** A spec 11 query object. Plain objects are converted to data maps. */
export type Query = {
  types?: string[];
  where?: string;
  order_by?: PlainValue;
  select?: PlainValue;
  limit?: number;
  cursor?: string;
  timezone?: string;
  context?: PlainValue;
  [key: string]: PlainValue | undefined;
};

/** Snapshot plain query data without losing Float64 kind/signed zero, exact
 * integers, ordered Maps or omitted fields (structuredClone loses prototypes). */
function snapshotQueryValue(value: PlainValue | undefined): PlainValue | undefined {
  if (value instanceof Float64) return new Float64(value.value);
  if (value instanceof Date) return new Date(value) as unknown as PlainValue;
  if (Array.isArray(value)) return value.map(item => snapshotQueryValue(item) as PlainValue);
  if (value instanceof Map) return new Map([...value].map(([key, item]) => [key, snapshotQueryValue(item) as PlainValue]));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshotQueryValue(item)]));
  return value;
}

export interface PagesReset {
  reason: "cursor_expired" | "cursor_stale";
  error: MdbaseError;
  /** Pages emitted since the previous start; clear ALL accumulated results. */
  pagesYielded: number;
  signal?: AbortSignal;
}

export interface PagesOptions {
  /** Opt in to one first-page restart. Must clear accumulated results before
   * resolving, even when the replacement query has the same asOf. Without this
   * callback a stale/expired cursor is thrown, never silently retried. */
  onReset?: (reset: PagesReset) => void | Promise<void>;
}

export type RecordRef = Uuid | { path: string } | RecordView | ContractRecordView;

function refValue(ref: RecordRef): CborValue {
  if (typeof ref === "string") return uuidCodec.enc(ref);
  if ("id" in ref && typeof (ref as RecordView).id === "string") return uuidCodec.enc((ref as RecordView).id);
  return (ref as { path: string }).path;
}

function refId(ref: RecordRef): Uuid {
  if (typeof ref === "string") return ref;
  if ("id" in ref) return ref.id;
  throw mdbaseError("invalid_request", "this operation needs a record ID, not a path; get() the record first");
}

function includeValue(inc?: Include): CborValue | undefined {
  return inc ? includeCodec.enc(inc) : undefined;
}

/** The account secret `R` is exactly 32 bytes; refused locally before any request. */
function accountSecret(secret: Uint8Array): void {
  if (!(secret instanceof Uint8Array) || secret.length !== 32) throw mdbaseError("invalid_request", "the account secret is 32 bytes", "account_secret_length");
}

/** The `hello` feature that lets `validate` page through every record. */
const VALIDATE_PAGE = "validate-page-v1";
const BASES_DISCOVERY_UNREADABLE = "bases-discovery-unreadable-v1";
const BASES_ROW_PROPERTIES = "bases-row-properties-v1";
const CONTRACT_QUERY_ORDER = "contract-query-order-v1";
const CONTRACT_QUERY_ORDER_MTIME = "contract-query-order-mtime-v1";
const SUBMIT_EXTERNAL_SOURCE = "submit-external-source-v1";

function params(entries: [number, CborValue | undefined][]): Map<number, CborValue> {
  const m = new Map<number, CborValue>();
  for (const [k, v] of entries) if (v !== undefined) m.set(k, v);
  return m;
}

/** A replica that predates record history answers `unknown_method` (§4.4). */
function historyRead<T>(read: Promise<T>): Promise<T> {
  return read.catch((e: unknown) => {
    if (isMdbaseError(e, "invalid_request") && e.reason === "unknown_method") {
      throw mdbaseError("upgrade_required", "This collection's replica has no record history.", "history_unsupported");
    }
    throw e;
  });
}

function withCurrentGrant(hello: HelloResult, grant: HelloResult["grant"] | undefined): HelloResult {
  const prior = hello.grant;
  if (!grant || prior.grant === grant.grant && prior.role === grant.role
    && valueEquals(prior.capabilities, grant.capabilities)
    && valueEquals(prior.fileFolders ?? null, grant.fileFolders ?? null)) return hello;
  return { ...hello, grant };
}

export interface CreateInput {
  /** A record ID minted by the caller; default a new UUIDv7. */
  id?: Uuid;
  type?: string;
  path?: string;
  frontmatter?: Map<string, PlainValue> | { [k: string]: PlainValue | undefined };
  body?: string;
  /** Complete source instead of frontmatter + body. */
  document?: string;
  /**
   * Create through a record contract: `frontmatter` holds contract fields, which
   * the replica maps to the implementing type's record fields (and sets `type`).
   * Unmapped contract fields and an invalid resulting view are refused before
   * anything is submitted. Not with `document`.
   */
  contract?: ContractSelector;
}

export interface UpdateInput {
  /** Refuse with not_found/deleted rather than restoring a tombstone at replay. */
  requireLive?: boolean;
  /** Rewrite inbound links on path-stored field moves (default true). */
  updateRefs?: boolean;
  /** Set these top-level keys. */
  patch?: Map<string, PlainValue> | { [k: string]: PlainValue | undefined };
  unset?: string[];
  add?: { [field: string]: PlainValue[] };
  remove?: { [field: string]: PlainValue[] };
  /** Replace the body. With a RecordView target, it is sent as a 3-way merge. */
  body?: string;
  bodyEdits?: BodyEdit[];
  bodyBase?: string;
  /** The body `bodyBase` names, for a merge against a body the record has
   * since moved on from. Without it the replica needs to have kept that body. */
  bodyBaseText?: string;
  /** Opt-in whole-document CAS. */
  ifRevision?: string;
  /**
   * Update through a record contract: `patch` and `unset` name contract fields,
   * mapped by the replica to record fields (nested record fields are merged with
   * the current record, sending their observed values as `base`). The record
   * must implement the contract. `patch`, `unset`, the body options and `ifRevision`
   * apply, in one atomic update.
   */
  contract?: ContractSelector;
  /**
   * With `contract`: an untyped record (no type membership) first takes the
   * selected implementing type through the collection's explicit type key, in
   * the same atomic update; its ID, body and other fields are kept. A record
   * that already implements the contract is updated as usual; one with other
   * types is refused (`invalid_request`/`data_contract_promote_typed`). Older
   * replicas refuse the option with `invalid_request`.
   */
  promote?: boolean;
}

/** What every read takes. `signal` may be passed as `undefined`, so a caller's
 * own optional signal goes straight in under `exactOptionalPropertyTypes`. */
export interface ReadOptions {
  signal?: AbortSignal | undefined;
}

/** A read that returns records. */
export interface RecordReadOptions extends ReadOptions {
  /** What each record carries beyond its path, type and frontmatter. */
  include?: Include;
}

export interface WriteOptions {
  mutationId?: Uuid;
  /**
   * A stable name for this one write, such as a draft ID. Retrying with the same
   * `intent` in the same collection sends the same mutation (and, for `create`,
   * the same record ID), so a write retried after a lost reply lands once; the
   * first attempt's content wins. Use a new name for each new write.
   */
  intent?: string;
  conflictMode?: ConflictMode;
  timezone?: string;
  include?: Include;
  dryRun?: boolean;
  /** Hold for log confirmation, or final local file publication (not confirmation). */
  wait?: "pending" | "confirmed" | "published";
  /**
   * Validation level for this write's single-record checks (spec 04); default
   * the collection's `settings.validation`. Only `error` refuses a write with
   * `invalid_record`. A sync tool sends `warn`: files it carries are never
   * rejected for validity. Older replicas ignore it and refuse at `error`.
   */
  validation?: ValidationLevel;
  /**
   * Mutation source (`intent.md` §1); default `"api"`.
   *
   * Pass `"external"` only when mirroring observed on-disk files from a local
   * host session (`document`, `file_put`, `file_delete`, `file_move` ops only):
   * lifecycle (`on_create`/`on_update`) and single-record validation do not run,
   * preserving exact on-disk bytes and fields (`dateCreated`, `id`, etc.).
   * Refused on granted sessions (`forbidden`) and on replicas that do not
   * advertise `submit-external-source-v1` (`upgrade_required`).
   */
  source?: MutationSource;
  /** Makes the one `update` op a room checkpoint carrying these bytes
   * (`replica-client-api.md` §15). The room module sends it. */
  room?: Uint8Array;
  signal?: AbortSignal;
}

/** The mutation and record IDs an intent name stands for in one collection. */
async function intentIds(collection: Uuid, intent: string): Promise<[Uuid, Uuid]> {
  if (typeof intent !== "string" || !intent) throw mdbaseError("invalid_request", "intent must be a non-empty string");
  const b = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`mdbase-intent/1\0${collection}\0${intent}`)));
  const id = (o: number) => { const u = b.slice(o, o + 16); u[6] = 0x80 | (u[6]! & 0x0f); u[8] = 0x80 | (u[8]! & 0x3f); return uuidFromBytes(u); };
  return [id(0), id(16)];
}

type ReceiptListener = (r: Receipt) => void;

// Log confirmation and local publication are independent outcomes. Rejected or
// unknown receipts settle both promises; confirmation alone cannot drop a file
// write still publishing. Always inspect Write's merged publication metadata.
function needsReceipt(r: Receipt): boolean {
  return r.state === "pending" || (r.state === "confirmed" && r.published === "publishing");
}
function mergePublication(r: Receipt, previous: Receipt): Receipt {
  const prior = previous.published;
  return prior === "published" || prior === "not_published" || (r.published === undefined && prior !== undefined)
    ? { ...r, published: prior }
    : r;
}

/**
 * A submitted write. `receipt` is what the replica answered (usually `pending` with
 * optimistic `records`). `confirmed` settles when it leaves `pending`.
 */
export class Write {
  private listeners = new Set<ReceiptListener>();
  private settle!: { resolve(r: Receipt): void; reject(e: MdbaseError): void };
  private settlePublished!: { resolve(r: Receipt): void; reject(e: MdbaseError): void };
  /** Resolves with the confirmed receipt; rejects with the problem if rejected or unknown. */
  readonly confirmed: Promise<Receipt>;
  /** Final local file result, possibly BEFORE log confirmation. `not_published`
   * is a final non-publication, not success. Without files, settles at confirmation.
   * Rejects rejected/unknown outcomes; not a native custody/durable ACK gate. */
  readonly published: Promise<Receipt>;

  /** The record a single-record write targets (create, update, replace, rename, delete). */
  recordId?: Uuid;

  constructor(public receipt: Receipt) {
    this.confirmed = new Promise((resolve, reject) => (this.settle = { resolve, reject }));
    this.published = new Promise((resolve, reject) => (this.settlePublished = { resolve, reject }));
    // Callers that only look at `receipt` must not see unhandled rejections.
    this.confirmed.catch(() => {});
    this.published.catch(() => {});
    this.update(receipt);
  }

  get mutationId(): Uuid {
    return this.receipt.mutation;
  }

  /** The records as they now read locally (optimistic until confirmed). */
  get records(): RecordView[] {
    return this.receipt.records ?? [];
  }

  get state(): Receipt["state"] {
    return this.receipt.state;
  }

  onReceipt(fn: ReceiptListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** SDK-internal: apply a newer receipt. Kept in the published types (apps' tests use it). */
  update(r: Receipt): void {
    let merged = r.records || !this.receipt.records ? r : { ...r, records: this.receipt.records };
    // Preserve final publication through delayed/missing pushes without mutating input.
    merged = mergePublication(merged, this.receipt);
    this.receipt = merged;
    for (const fn of [...this.listeners]) fn(this.receipt);
    // A contradictory rejected/unknown packet must not resolve publication first.
    if (r.state === "rejected" || r.state === "unknown") {
      const error = new MdbaseError(r.problem ?? {
        code: r.state === "unknown" ? "outcome_unknown" : "internal",
        recovery: r.state === "unknown" ? "resolve_outcome" : "contact_support",
        message: `mutation ${r.state}`,
      }, { mutationId: r.mutation });
      this.settle.reject(error);
      this.settlePublished.reject(error);
    } else {
      const pub = this.receipt.published;
      if (pub === "published" || pub === "not_published" || (r.state === "confirmed" && pub === undefined)) {
        this.settlePublished.resolve(this.receipt);
      }
      if (r.state === "confirmed") this.settle.resolve(this.receipt);
    }
  }
}

/** A create, with the record ID the SDK minted: known even when the replica
 * omits optimistic records from its response. */
export interface RecordWrite extends Write {
  readonly recordId: Uuid;
}

/** A live query handle. */
export class LiveQuery implements LiveQueryState {
  private result = new LiveResult();
  private listeners = new Set<LiveListener>();
  private subId: number | null = null;
  private closedFlag = false;
  /** Rejects if the first subscribe fails; resolves on the first snapshot. */
  readonly ready: Promise<void>;
  private readyResolve!: () => void;
  private readyReject!: (e: MdbaseError) => void;
  /** The last error from (re)subscribing, if the subscription is currently broken. */
  error: MdbaseError | null = null;

  /** @internal */
  constructor(
    private client: MdbaseClient,
    private query: Query,
    private include: Include | undefined,
  ) {
    this.ready = new Promise((res, rej) => ((this.readyResolve = res), (this.readyReject = rej)));
    this.ready.catch(() => {});
  }

  get records(): readonly RecordView[] {
    return this.result.records;
  }
  get complete(): boolean {
    return this.result.complete;
  }
  get asOf(): number {
    return this.result.asOf;
  }
  get stale(): boolean {
    return this.result.stale;
  }
  /** Full native metadata bound to asOf; never reconstructed from the window. */
  get metadata(): QueryUpdate["metadata"] {
    return this.result.metadata;
  }
  get closed(): boolean {
    return this.closedFlag;
  }
  get(id: Uuid): RecordView | undefined {
    return this.result.get(id);
  }

  /** Call `fn` now and on every change. Returns an unsubscribe function. */
  subscribe(fn: LiveListener): () => void {
    this.listeners.add(fn);
    fn(this, null);
    return () => this.listeners.delete(fn);
  }

  /** Change the query (for example a larger `limit` window). Re-subscribes.
   * `o.include` replaces what each record carries; without it the current
   * include is kept. */
  async setQuery(query: Query, o: { include?: Include } = {}): Promise<void> {
    const { include = this.include } = o;
    this.query = query;
    this.include = include;
    this.result.markStale();
    this.emit(null);
    await this.client._resubscribeLive(this);
  }

  close(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    this.result.markStale();
    this.client._closeLive(this);
    this.listeners.clear();
  }

  /** @internal */
  _params(): CborValue {
    return params([
      [0, toValue(this.query)],
      [1, includeValue(this.include)],
    ]);
  }
  /** @internal */
  _setSub(id: number | null): void {
    this.subId = id;
  }
  /** @internal */
  get _sub(): number | null {
    return this.subId;
  }
  /** @internal */
  _apply(u: QueryUpdate): void {
    if (this.closedFlag) return;
    this.result.apply(u);
    if (u.kind === "snapshot") {
      this.error = null;
      this.readyResolve();
    }
    this.emit(u);
  }
  /** @internal */
  _markStale(): void {
    this.result.markStale();
    this.emit(null);
  }
  /** @internal */
  _fail(e: MdbaseError, first: boolean): void {
    this.error = e;
    if (first) this.readyReject(e);
    this.emit(null);
  }

  private emit(u: QueryUpdate | null): void {
    for (const fn of [...this.listeners]) fn(this, u);
  }
}

/** Fence handler offered by an editor host (§14). */
export type FenceHandler = (
  req: FenceApply,
) => Promise<{ outcome: "applied" | "not_open" | "buffer_changed"; buffer?: string }>;

/** Collection data reads, not status/receipts/writes or historical proof probes. */
const READ_METHODS = new Set([
  "get", "query", "query_contract_v1", "subscribe", "changes", "backlinks", "list_resources", "get_resource",
  "describe", "describe_typing", "list_files", "get_file", "read_file",
  "list_holds", "list_conflicts", "validate", "new_type_file", "get_contract_v1", "map_contract_write_v1",
  "plan_type_pack_v1", "record_history", "record_version",
]);

export class MdbaseClient {
  private session: Session | null;
  private linkState: LinkState = "open";
  private linkError: MdbaseError | null = null;
  private linkListeners = new Set<(s: LinkState, why: MdbaseError | null) => void>();
  private lastStatus: SyncStatus;
  private currentHello: HelloResult;
  private statusListeners = new Set<(s: SyncStatus) => void>();
  private lives = new Set<LiveQuery>();
  private livesBySub = new Map<number, LiveQuery>();
  private subscribing = 0;
  private early = new Map<number, QueryUpdate[]>();
  private writes = new Map<Uuid, Write>();
  private unclaimed = new Map<Uuid, Receipt>();
  private reconnectWaiters: (() => void)[] = [];
  private restorers: ((s: Session) => Promise<void> | void)[] = [];
  private fenceHandler: FenceHandler | null = null;
  private readonly fenceReads: boolean;
  private readFloor: number;
  private readFencedAt: number | null = null;
  private readFenceWaiters: (() => void)[] = [];
  private closing = false;
  private readonly collectionId: Uuid;
  private holdsWatch: { listeners: Set<(h: Hold[]) => void>; last: Hold[] | null } = {
    listeners: new Set(),
    last: null,
  };
  private conflictsWatch: { listeners: Set<(c: ConflictEntry[]) => void>; last: ConflictEntry[] | null } = {
    listeners: new Set(),
    last: null,
  };
  /** Files: handles, uploads, downloads (§10). */
  readonly files: FilesApi;
  /** Presence on records (§11). */
  readonly presence: PresenceApi;
  private readonly writeLedger: WriteLedger;
  private ledgerStarted = false;
  private queryAnswered = false;
  private transportDeferred = false;

  private constructor(
    private opts: ClientOptions,
    session: Session,
  ) {
    this.recordSessions = new RecordsApi(this, opts.drafts);
    this.session = session;
    this.collectionId = session.hello.collection;
    this.lastStatus = session.hello.status;
    this.currentHello = withCurrentGrant(session.hello, session.hello.status.grant);
    this.fenceReads = usesNextRelayFence(opts.connector);
    this.readFloor = session.hello.status.confirmedThrough;
    this.files = new FilesApi(this);
    this.presence = new PresenceApi(this);
    this.writeLedger = new WriteLedger(opts.ledger ?? memoryWriteLedgerStore(), {
      receipt: (id) => this.receipt(id),
      pendingWrites: () => this.pendingWrites(),
    });
    this.attach(session);
    void session.request("subscribe_status", null).catch(() => {});
    if (opts.ledger) this.startLedger();
  }

  /**
   * Unconfirmed and refused writes, and the overall save state. Survives a
   * reload when the connector persists it (web apps do). Event-driven: it
   * settles from receipts and the replica's status push, never by polling.
   */
  get ledger(): WriteLedgerView {
    this.startLedger();
    return this.writeLedger;
  }

  private startLedger(): void {
    if (this.ledgerStarted) return;
    this.ledgerStarted = true;
    const restored = this.writeLedger.restore();
    let previous = this.lastStatus;
    this.onStatus((s) => {
      const settled = s.pending < previous.pending || s.confirmedThrough > previous.confirmedThrough;
      previous = s;
      this.updateDeferred();
      // A tab can capture or confirm the write during restore's receipt lookup.
      // Compare counts once the persisted entries have been reconciled.
      void restored.then(async () => {
        if (settled) await this.writeLedger.recheck();
        if (this.lastStatus.pending > this.writeLedger.pendingCount) await this.writeLedger.adopt();
      });
    });
    this.onLink(() => this.updateDeferred());
  }

  private updateDeferred(): void {
    this.writeLedger.setDeferred(this.transportDeferred || this.linkState !== "open" || this.lastStatus.connection === "offline");
  }

  /** @internal The host's transport cannot deliver writes right now (offline, unreachable, busy). */
  setTransportDeferred(deferred: boolean): void {
    this.transportDeferred = deferred;
    if (this.ledgerStarted) this.updateDeferred();
  }

  /**
   * Connect to a replica and say hello. With `waitForDevice`, a private collection whose
   * computer is offline or not serving it right now keeps retrying (calling `onWaiting`)
   * instead of failing.
   * A next-relay pre-live grant waits up to 30 seconds on this same connector.
   * This is initial hello only: no application request or unknown write is replayed.
   */
  static async connect(opts: ClientOptions): Promise<MdbaseClient> {
    return withRequestDeadline(DEADLINE_MS.connect, opts.signal, signal => MdbaseClient.open({ ...opts, signal }));
  }

  private static async open(opts: ClientOptions): Promise<MdbaseClient> {
    // A next-relay connection keeps its original connector/policy across awaits.
    const nextRelay = usesNextRelayFence(opts.connector);
    if (nextRelay) opts = { ...opts };
    let delay = (opts.reconnect && opts.reconnect.minDelayMs) || 1000;
    let signal = opts.signal;
    let deadline: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timeout: MdbaseError | undefined;
    const stopped = () => opts.signal?.aborted || !timeout ? mdbaseError("cancelled", "connect aborted") : timeout;
    try {
      for (;;) {
        try {
          const attemptSignal = signal;
          const session = await new Promise<Session>((resolve, reject) => {
            const abort = () => reject(stopped());
            if (attemptSignal?.aborted) { abort(); return; }
            attemptSignal?.addEventListener("abort", abort, { once: true });
            // A host bridge may ignore cancellation. Settle on the deadline and
            // retire any late hello; it must never publish a client or send work.
            void Session.open(opts.connector, MdbaseClient.helloParams(opts), attemptSignal).then(opened => {
              attemptSignal?.removeEventListener("abort", abort);
              if (attemptSignal?.aborted) {
                try { opened.close(); } catch { /* Late initial hello: close best effort. */ }
                reject(stopped());
              } else resolve(opened);
            }, error => { attemptSignal?.removeEventListener("abort", abort); reject(error); });
          });
          if (signal?.aborted) { session.close(); throw stopped(); }
          return new MdbaseClient(opts, session);
        } catch (e) {
          if (signal?.aborted) throw stopped();
          const pending = nextRelay && isMdbaseError(e, "unavailable")
            && (e.reason === "grant_lease_expired" || e.reason === "authorization_unavailable");
          if (!(pending || opts.waitForDevice && isMdbaseError(e, "unavailable") && DEVICE_WAITS.has(e.reason ?? ""))) throw e;
          if (pending && !deadline) {
            deadline = new AbortController();
            timeout = mdbaseError("unavailable", "The approved grant did not become live within 30 seconds", { reason: "grant_activation_timeout", details: e.toProblem().details });
            signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
            timer = setTimeout(() => deadline!.abort(), 30_000);
          }
          opts.onWaiting?.(e);
          await new Promise<void>((res, rej) => {
            const done = () => { clearTimeout(t); signal?.removeEventListener("abort", abort); };
            const abort = () => { done(); rej(stopped()); };
            const t = setTimeout(() => { done(); res(); }, pending ? Math.min(1000, delay) : delay);
            if (signal?.aborted) abort();
            else signal?.addEventListener("abort", abort, { once: true });
          });
          delay = Math.min(15_000, delay * 2);
        }
      }
    } finally { clearTimeout(timer); }
  }

  private static helloParams(opts: ClientOptions) {
    const tz = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    return {
      versions: API_VERSIONS,
      clientName: opts.app.name,
      clientVersion: opts.app.version,
      features: [...new Set([...(opts.features ?? []), PRESENCE_FEATURE, ROOM_FEATURE, ROOM_FILE_FEATURE, "declared-collection-setup-v1", "file-stream-failure-v1", VALIDATE_PAGE, BASES_DISCOVERY_UNREADABLE, BASES_ROW_PROPERTIES, CONTRACT_QUERY_ORDER, CONTRACT_QUERY_ORDER_MTIME, SUBMIT_EXTERNAL_SOURCE])],
      ...(tz ? { timezone: tz } : {}),
    };
  }

  // ---------------------------------------------------------------- session and link

  /** The negotiated session, with its latest role-effective grant. */
  get hello(): HelloResult {
    this.currentSession();
    return this.currentHello;
  }

  get collection(): Uuid {
    return this.collectionId;
  }

  get link(): LinkState {
    return this.linkState;
  }

  /**
   * Why the link is not open: the last connect error. `reason: "no_device_online"`
   * means a private collection has no device replica reachable right now; show
   * "waiting for one of your devices" rather than an error.
   */
  get linkProblem(): MdbaseError | null {
    return this.linkError;
  }

  onLink(fn: (s: LinkState, why: MdbaseError | null) => void): () => void {
    this.linkListeners.add(fn);
    return () => this.linkListeners.delete(fn);
  }

  close(): void {
    this.closing = true;
    this.recordSessions.dispose();
    this.session?.close();
    this.setLink("closed");
    this.wakeReadFence();
  }

  /** Next-relay consistency floor ONLY; not keyed/readable/Saved authority. */
  get readFenced(): boolean { return this.readFencedAt !== null; }

  /** @internal Wait for the next-relay consistency floor (other connectors never wait). */
  async readFence(signal?: AbortSignal): Promise<void> {
    if (!this.fenceReads) return;
    return withRequestDeadline(DEADLINE_MS.read, signal, bounded => this.waitForReadFence(bounded));
  }

  private async waitForReadFence(signal: AbortSignal): Promise<void> {
    while (this.readFencedAt !== null) {
      if (this.linkState === "closed") throw this.linkError ?? mdbaseError("unavailable", "client closed");
      if (signal?.aborted) throw mdbaseError("cancelled", "aborted while the replica catches up");
      await new Promise<void>(res => {
        const done = () => {
          signal?.removeEventListener("abort", done);
          const i = this.readFenceWaiters.indexOf(done);
          if (i >= 0) this.readFenceWaiters.splice(i, 1);
          res();
        };
        this.readFenceWaiters.push(done);
        signal?.addEventListener("abort", done, { once: true });
      });
    }
    if (this.linkState === "closed") throw this.linkError ?? mdbaseError("unavailable", "client closed");
    if (signal?.aborted) throw mdbaseError("cancelled", "aborted while the replica catches up");
  }

  /** Recheck session identity after waiting for catch-up (SDK-internal use). */
  async readyForRead(signal?: AbortSignal, immediate = false): Promise<Session> {
    if (!this.fenceReads) return immediate ? this.currentSession() : this.ready({ signal });
    for (;;) {
      const s = immediate ? this.currentSession() : await this.ready({ signal });
      await this.readFence(signal);
      if (s === this.session && !s.closed && this.readFencedAt === null) return s;
      if (immediate) this.currentSession();
    }
  }

  private wakeReadFence(): void { for (const w of this.readFenceWaiters.splice(0)) w(); }

  private noteReplica(s: Session): void {
    if (!this.fenceReads) return;
    const behind = s.hello.status.confirmedThrough < this.readFloor;
    this.readFencedAt = behind ? this.readFloor : null;
    if (!behind) this.wakeReadFence();
  }

  private noteReceipt(r: Receipt): void {
    if (this.ledgerStarted) this.writeLedger.observe(r);
    if (this.fenceReads && this.readFencedAt === null && r.state === "confirmed" && r.seq !== undefined) {
      this.readFloor = Math.max(this.readFloor, r.seq);
    }
  }

  /** The open session, or throw `unavailable` (SDK-internal use). */
  currentSession(): Session {
    if (!this.session || this.session.closed) {
      if (this.linkState === "closed" && this.linkError) throw this.linkError;
      throw mdbaseError("unavailable", "not connected to the replica", { reason: "reconnecting" });
    }
    return this.session;
  }

  /** @internal Wait until a session is open (or the client closes); `o.signal` cancels the wait. */
  async ready(o: ReadOptions = {}): Promise<Session> {
    if (this.session && !this.session.closed && !o.signal?.aborted) return this.session;
    return withRequestDeadline(DEADLINE_MS.connect, o.signal, signal => this.waitForSession(signal));
  }

  private async waitForSession(signal: AbortSignal): Promise<Session> {
    for (;;) {
      if (this.linkState === "closed") throw this.linkError ?? mdbaseError("unavailable", "client closed");
      if (this.session && !this.session.closed) return this.session;
      if (signal?.aborted) throw mdbaseError("cancelled", "aborted while reconnecting");
      await new Promise<void>((res) => {
        const wake = () => {
          signal.removeEventListener("abort", wake);
          const index = this.reconnectWaiters.indexOf(wake);
          if (index >= 0) this.reconnectWaiters.splice(index, 1);
          res();
        };
        this.reconnectWaiters.push(wake);
        signal.addEventListener("abort", wake, { once: true });
      });
    }
  }

  /**
   * Advanced: run a request on the current session; on a dropped link, wait for the
   * reconnect and retry when `retry` (idempotent requests only).
   *
   * With a `codec` the answer is decoded and its values are plain JSON, as from
   * every other method. Without one it is the exact CBOR answer: decode that
   * with a `wire` codec to keep `Map` order, `Float64` and `bigint`.
   */
  call(method: string, p: CborValue, o?: { signal?: AbortSignal; retry?: boolean }): Promise<CborValue>;
  call<T>(method: string, p: CborValue, o: { signal?: AbortSignal; codec: Codec<T>; retry?: boolean }): Promise<Plain<T>>;
  async call<T>(
    method: string,
    p: CborValue,
    o: { signal?: AbortSignal; codec?: Codec<T>; retry?: boolean } = {},
  ): Promise<CborValue | Plain<T>> {
    return withRequestDeadline(requestTimeoutMs(method, p), o.signal,
      signal => this.callOnSession(method, p, { ...o, signal }), requestIdentity(method, p));
  }

  private async callOnSession<T>(
    method: string, p: CborValue,
    o: { signal: AbortSignal; codec?: Codec<T>; retry?: boolean },
  ): Promise<CborValue | Plain<T>> {
    // Pin the decoder before any route/request await. Observation must use the
    // SAME codec passed to dispatch, not caller options mutated while pending.
    const codec = o.codec;
    const read = this.fenceReads && READ_METHODS.has(method);
    let retried = false;
    for (;;) {
      const s = read ? await this.readyForRead(o.signal, !o.retry) : o.retry ? await this.ready({ signal: o.signal }) : this.currentSession();
      try {
        const r = await s.request<CborValue | Plain<T>>(method, p, {
          ...(o.signal ? { signal: o.signal } : {}),
          ...(codec ? { codec: plainAnswer(codec) } : {}),
        });
        if (read && (s !== this.session || s.closed || this.closing)) {
          if (o.retry && !this.closing) continue;
          throw mdbaseError("unavailable", "the session changed during the read", { reason: "reconnecting" });
        }
        // Explicit receipt probes are not reads, but their decoded confirmed
        // position contributes to next-relay consistency just like a push.
        // Never observe a late/closed session or an arbitrary caller codec.
        if (s === this.session && !s.closed && !this.closing &&
            codec === receiptCodec && (method === "receipt" || method === "await"))
          this.noteReceipt(r as Receipt);
        return r;
      } catch (e) {
        const lost = isMdbaseError(e, "unavailable") && s.closed;
        if (!(o.retry && lost && this.opts.reconnect !== false && !this.closing)) {
          // A refusal of the retry cannot prove the first attempt applied
          // nothing. Strip response provenance, retaining the actual problem.
          if (retried && isReplicaResponseProblem(e)) throw new MdbaseError(e.toProblem(), { cause: e });
          throw e;
        }
        retried = true;
      }
    }
  }

  /** @internal Register work to redo on every new session (re-subscribe). */
  onSession(fn: (s: Session) => Promise<void> | void): void {
    this.restorers.push(fn);
  }

  /** Pass head witnesses between replicas (log-entry.md §11); best effort. */
  private relayWitnesses(s: Session): void {
    const own = s.hello.headWitness;
    if (own) rememberWitness(this.collectionId, own, s.device);
    const others = witnessesFor(this.collectionId, own);
    if (others.length) {
      // Proposed method; a replica without it answers unknown_method, which is fine.
      void s.request("report_witnesses", params([[0, others]])).catch(() => {});
    }
  }

  /** Transport-authenticated replica identity (Noise target), NOT hello/witness
   * self-claims. Absent when the transport has no authenticated device identity. */
  get authenticatedDevice(): string | undefined {
    return this.currentSession().device;
  }

  /** The replica's latest signed head witness from `hello`, if it sent one. */
  get headWitness(): Uint8Array | undefined {
    return this.session?.hello.headWitness;
  }

  private attach(s: Session): void {
    this.relayWitnesses(s);
    s.onPush("query_update", (p) => {
      if (this.fenceReads && this.session !== s) return;
      let u: QueryUpdate;
      try {
        u = decodePlain(queryUpdate, p);
      } catch {
        return;
      }
      const l = this.livesBySub.get(u.sub);
      if (l) l._apply(u);
      else if (this.subscribing > 0) {
        // The first push can overtake the `subscribe` response: hold it briefly.
        // Bounded: a few pushes per pending subscribe at most.
        const q = this.early.get(u.sub) ?? [];
        if (q.length < 64 && this.early.size < 64) {
          q.push(u);
          this.early.set(u.sub, q);
        }
      }
    });
    s.onPush("receipt", (p) => {
      try {
        const r = decodePlain(receiptCodec, p);
        if (this.session === s) this.noteReceipt(r);
        const w = this.writes.get(r.mutation);
        if (w) {
          w.update(r);
          if (!needsReceipt(w.receipt)) this.writes.delete(r.mutation);
        } else {
          // The push can overtake the `submit` response; keep it for `_track`.
          const prior = this.unclaimed.get(r.mutation);
          this.unclaimed.set(r.mutation, prior ? mergePublication(r, prior) : r);
          if (this.unclaimed.size > 256) this.unclaimed.delete(this.unclaimed.keys().next().value!);
        }
      } catch {
        // ignore malformed receipts from a newer replica
      }
    });
    s.onPush("status", (p) => {
      if (this.session !== s) return;
      try {
        this.setStatus(syncStatus.dec(p));
      } catch {
        // ignore
      }
    });
    s.onPush("holds", (p) => {
      try {
        this.emitHolds(list(hold).dec(p));
      } catch {
        // ignore
      }
    });
    s.onPush("conflicts", (p) => {
      try {
        this.emitConflicts(decodePlain(list(conflictEntry), p));
      } catch {
        // ignore
      }
    });
    s.onPush("closed", (p) => {
      // The replica ended the session (grant revoked, collection gone).
      let err: MdbaseError;
      try {
        err = new MdbaseError(problemCodec.dec(p));
      } catch {
        err = mdbaseError("unauthenticated", "the replica closed the session");
      }
      s.closeWith(err);
    });
    s.handle("fence_apply", async (p) => {
      if (!this.fenceHandler) {
        throw mdbaseError("invalid_request", "this client offers no fence", { reason: "unknown_method" });
      }
      return fenceResult.enc(await this.fenceHandler(fenceApply.dec(p)));
    });
    s.onClose((e) => this.onSessionClosed(s, e));
  }

  private onSessionClosed(s: Session, e?: MdbaseError): void {
    if (this.session !== s) return;
    for (const l of this.lives) {
      l._setSub(null);
      l._markStale();
    }
    this.livesBySub.clear();
    this.early.clear();
    if (this.closing || this.opts.reconnect === false) {
      this.setLink("closed", e ?? null);
      return;
    }
    if (e && (e.code === "unauthenticated" || e.code === "upgrade_required" || e.code === "forbidden")) {
      // Retrying cannot help: the app must reauthorize or upgrade.
      this.setLink("closed", e);
      return;
    }
    this.setLink("reconnecting", e ?? null);
    void this.reconnectLoop();
  }

  private async reconnectLoop(): Promise<void> {
    const cfg = this.opts.reconnect || {};
    const min = cfg.minDelayMs ?? 250;
    const max = cfg.maxDelayMs ?? 15_000;
    let delay = min;
    while (!this.closing) {
      try {
        const s = await Session.open(this.opts.connector, MdbaseClient.helloParams(this.opts));
        if (this.closing) {
          s.close();
          return;
        }
        if (s.hello.collection !== this.collectionId) {
          s.close();
          throw mdbaseError("invalid_request", "reconnected to a different collection");
        }
        this.session = s;
        this.currentHello = withCurrentGrant(s.hello, s.hello.status.grant);
        this.attach(s);
        this.noteReplica(s);
        this.setStatus(s.hello.status);
        this.setLink("open");
        for (const w of this.reconnectWaiters.splice(0)) w();
        await this.restore(s);
        return;
      } catch (e) {
        if (isMdbaseError(e) && ["unauthenticated", "forbidden", "upgrade_required"].includes(e.code)) {
          this.setLink("closed", e);
          return;
        }
        if (isMdbaseError(e)) this.setLink("reconnecting", e);
        // Jittered exponential backoff (at least the replica's retry hint).
        const hint = isMdbaseError(e) ? (e.retryAfterMs ?? 0) : 0;
        await new Promise((r) => setTimeout(r, Math.max(hint, delay * (0.5 + Math.random() / 2))));
        delay = Math.min(max, delay * 2);
      }
    }
  }

  private async restore(s: Session): Promise<void> {
    const jobs: Promise<unknown>[] = [];
    jobs.push(s.request("subscribe_status", null).catch(() => {}));
    if (this.holdsWatch.listeners.size) jobs.push(this.refreshHolds(true).catch(() => {}));
    if (this.conflictsWatch.listeners.size) jobs.push(this.refreshConflicts(true).catch(() => {}));
    for (const l of this.lives) jobs.push(this._resubscribeLive(l, false, s).catch(() => {}));
    // Recover unsettled confirmation OR publication after a dropped session.
    for (const [id, w] of this.writes) {
      jobs.push(
        this.awaitReceipt(id)
          .then((r) => {
            w.update(r);
            if (!needsReceipt(w.receipt)) this.writes.delete(id);
          })
          .catch(() => {}),
      );
    }
    for (const fn of this.restorers) jobs.push(Promise.resolve(fn(s)).catch(() => {}));
    await Promise.all(jobs);
  }

  private setLink(s: LinkState, why: MdbaseError | null = null): void {
    if (this.linkState === "closed") return;
    if (s === "closed" && this.fenceReads) queueMicrotask(() => this.wakeReadFence());
    if (this.linkState === s && this.linkError?.reason === why?.reason) return;
    this.linkState = s;
    this.linkError = s === "open" ? null : why;
    if (s === "closed") for (const wake of this.reconnectWaiters.splice(0)) wake();
    for (const fn of [...this.linkListeners]) fn(s, this.linkError);
  }

  // ---------------------------------------------------------------- status (§7)

  /** The latest known status. */
  get status(): SyncStatus {
    return this.lastStatus;
  }

  /** Fresh status from the replica. */
  async getStatus(): Promise<SyncStatus> {
    if (!this.fenceReads) {
      const s = await this.call("get_status", null, { codec: syncStatus, retry: true });
      this.setStatus(s); return s;
    }
    for (;;) {
      const session = await this.ready();
      let s: SyncStatus;
      try { s = await session.request("get_status", null, { codec: syncStatus }); }
      catch (e) {
        if (isMdbaseError(e, "unavailable") && session.closed && !this.closing && this.opts.reconnect !== false) continue;
        throw e;
      }
      if (session !== this.session || session.closed) {
        if (this.closing) throw mdbaseError("unavailable", "client closed");
        continue;
      }
      this.setStatus(s); return s;
    }
  }

  /**
   * Read the retained historical chain at a captured hosted fence. READ/session
   * authorization is unchanged. No automatic retry/reconnect: a handover must
   * revalidate the authenticated session and all readiness gates after any await.
   * Missing chain or any error means remain hosted; never substitute asOf or the
   * current head/generations. Decoding does not authenticate a witness or switch.
   * `o.signal` cancels the read.
   */
  async appliedPrefix(seq: number, o: ReadOptions = {}): Promise<AppliedPrefix> {
    const p = appliedPrefixParams.enc({ seq });
    const r = await this.call("applied_prefix", p, {
      codec: appliedPrefixCodec, retry: false, ...(o.signal ? { signal: o.signal } : {}),
    });
    if (r.seq !== seq || (r.chain !== undefined && (seq === 0 || r.appliedThrough < seq))) {
      throw mdbaseError("invalid_request", "applied_prefix: inconsistent historical proof", "prefix_response");
    }
    return r;
  }

  /** Call `fn` with the status now and on every change (pushed, ≤ 4/s). */
  onStatus(fn: (s: SyncStatus) => void): () => void {
    this.statusListeners.add(fn);
    fn(this.lastStatus);
    return () => this.statusListeners.delete(fn);
  }

  private setStatus(s: SyncStatus): void {
    if (this.fenceReads) {
      if (this.readFencedAt !== null && s.confirmedThrough >= this.readFencedAt) {
        this.readFencedAt = null;
        this.wakeReadFence();
      }
      if (this.readFencedAt === null) this.readFloor = Math.max(this.readFloor, s.confirmedThrough);
    }
    this.lastStatus = s;
    this.currentHello = withCurrentGrant(this.currentHello, s.grant);
    for (const fn of [...this.statusListeners]) fn(s);
  }

  // ---------------------------------------------------------------- reads (§4)

  /**
   * Catalog summary: types with their version, source revision and contract
   * implementations, contracts, settings (§4.4). `definitions` adds each type's
   * definition and schema and each contract's schemas, bounded by the replica
   * (`too_large` when over budget; read them with `resources.get` instead).
   * A producer that cannot describe definitions fails `upgrade_required`.
   * `o.signal` cancels the read.
   */
  async describe(o: DescribeOptions = {}): Promise<DescribeResult> {
    const result = await this.call("describe", o.definitions ? params([[0, true]]) : null, {
      codec: describeResult,
      retry: true,
      ...(o.signal ? { signal: o.signal } : {}),
    });
    if (o.definitions && (result.types.some((t) => t.definition === undefined) || result.contracts.some((c) => c.schemas === undefined))) {
      throw mdbaseError("upgrade_required", "this replica does not describe definitions", "describe_definitions_unsupported");
    }
    return result;
  }

  /**
   * Create a type from its complete type-file `document`. The replica's Core
   * derives the name and path (`<types_folder>/<name>.md`) from the local
   * catalog, then the document is written create-only there, so a concurrent
   * creator loses with `conflict`. Refusals: `invalid_record` /
   * `invalid_type_definition` (unusable name, or the definition is invalid
   * when written), `conflict` / `type_conflict` (the name exists under any
   * casing) or `path_taken`, and `forbidden` without `definitions.manage`.
   * Update a type with `resources.put(path, document, { baseRevision })`,
   * using the path and revision from {@link describe}.
   */
  async createType(document: string, o: WriteOptions = {}): Promise<TypeCreation> {
    const { name, path } = await this.call("new_type_file", params([[0, document]]), {
      codec: newTypeFile,
      retry: true,
      ...(o.signal ? { signal: o.signal } : {}),
    });
    const write = await this.resources.put(path, document, { ...o, mustNotExist: true });
    return { name, path, write };
  }

  /**
   * Core's temporal typing for top-level fields under a query's exact `types` OR list
   * (`date` / `date_time` only when every type agrees; otherwise `none`). The answer is
   * bound to a catalog generation; nested paths are `none`. The SDK never infers typing.
   * `o.signal` cancels the read.
   */
  describeTyping(types: readonly string[], paths: readonly string[], o: ReadOptions = {}): Promise<DescribeTypingResult> {
    const strings = (a: readonly string[], max: number) =>
      Array.isArray(a) && a.length <= max && a.every((s) => typeof s === "string" && s.length > 0 && s.length <= 1024);
    if (!strings(types, DESCRIBE_TYPING_MAX_TYPES) || !strings(paths, DESCRIBE_TYPING_MAX_PATHS)) {
      return Promise.reject(mdbaseError("invalid_request", "describe_typing: at most 64 types and 256 non-empty paths", "typing_bounds"));
    }
    return this.call("describe_typing", params([[0, [...types]], [1, [...paths]]]), {
      codec: describeTypingResult, retry: true, ...(o.signal ? { signal: o.signal } : {}),
    }).then((r) => {
      if (r.fields.length !== paths.length || r.fields.some((f, i) => f.path !== paths[i])) {
        throw mdbaseError("internal", "describe_typing answered for different paths", "invalid_typing_response");
      }
      return r;
    });
  }

  /** One record by ID or path. Throws `not_found`. `o.include` adds the body
   * and other parts to the record; `o.signal` cancels the read. */
  get(ref: RecordRef, o: RecordReadOptions = {}): Promise<RecordView> {
    return this.call(
      "get",
      params([
        [0, refValue(ref)],
        [1, includeValue(o.include)],
      ]),
      { codec: recordView, retry: true, ...(o.signal ? { signal: o.signal } : {}) },
    );
  }

  /**
   * One record's valid view through a record contract, mapped by the replica's
   * Core. Refusals: `not_found` (no record, or `data_contract_not_implemented`
   * when it does not implement the contract), `not_found`/`data_contract_not_found`,
   * `invalid_request`/`data_contract_ambiguous` (select `type`; details: the types),
   * `invalid_record`/`data_contract_record_invalid` (with issues), and
   * `upgrade_required`/`contract_records_unsupported` from an older replica.
   * `o.signal` cancels the read.
   */
  async getContract(ref: RecordRef, contract: ContractSelector, o: ReadOptions = {}): Promise<ContractRecordView> {
    const r = await this.contractCall("get_contract_v1", params([
      [0, 1], [1, refValue(ref)], [2, contract.id], [3, contract.version], [4, contract.type],
    ]), (answer) => decodePlain(contractRecordWire, answer), o.signal);
    if (r.version !== 1) throw mdbaseError("upgrade_required", "unsupported contract record", "contract_records_unsupported");
    return {
      id: r.id, path: r.path, revision: r.revision, fields: r.fields,
      contract: { id: contract.id, version: contract.version, digest: r.contractDigest, type: r.type, implementationDigest: r.implementationDigest },
    };
  }

  /** @internal Contract fields as ordinary record changes, mapped by the replica. */
  private async contractPlan(
    contract: ContractSelector,
    target: RecordRef | undefined,
    fields: Map<string, CborValue> | undefined,
    unset: string[] | undefined,
    signal: AbortSignal | undefined,
    promote = false,
  ): Promise<ContractWritePlan> {
    const plan = await this.contractCall("map_contract_write_v1", params([
      [0, 1], [1, contract.id], [2, contract.version], [3, contract.type],
      [4, target === undefined ? undefined : refValue(target)], [5, fields], [6, unset?.length ? unset : undefined],
      [7, promote ? true : undefined],
      // Exact: the plan's patch and base go back in an op unchanged.
    ]), contractWritePlan.dec, signal);
    if (plan.version !== 1) throw mdbaseError("upgrade_required", "unsupported contract write plan", "contract_records_unsupported");
    return plan;
  }

  private async contractCall<T>(method: string, p: CborValue, decode: (answer: CborValue) => T, signal?: AbortSignal): Promise<T> {
    let answer: CborValue;
    try {
      answer = await this.call(method, p, { retry: true, ...(signal ? { signal } : {}) });
    } catch (e) {
      if (isMdbaseError(e, "invalid_request") && e.reason === "unknown_method") {
        throw mdbaseError("upgrade_required", "this replica does not serve contract-scoped records", "contract_records_unsupported");
      }
      throw e;
    }
    try { return decode(answer); } catch (e) { throw schemaToError(e, `${method} result`); }
  }

  /** Bounded ordered ordinary gets. Missing/refused reads fail the batch;
   * duplicate slots and the original signal are retained, not a snapshot.
   * `o.include` and `o.signal` apply to every get; `o.concurrency` bounds the
   * gets in flight. */
  readMany(refs: readonly RecordRef[], o: RecordReadOptions & ReadManyOptions = {}): Promise<RecordView[]> {
    return readManyRecords(this, refs, o);
  }

  /** One record, or `null` when there is none. `o` is as for {@link get}. */
  async find(ref: RecordRef, o: RecordReadOptions = {}): Promise<RecordView | null> {
    try {
      return await this.get(ref, o);
    } catch (e) {
      if (isMdbaseError(e, "not_found")) return null;
      throw e;
    }
  }

  /**
   * One page of a query, evaluated by the replica (body predicates and links
   * included, §4). Pass `result.cursor` back as `query.cursor` for the next:
   * more pages follow exactly while there is a cursor, and a page may hold
   * fewer than `limit` records. A page is empty only when nothing more
   * matches.
   * `o.include` adds the body and other parts to each record; `o.signal`
   * cancels the read.
   * `o.contract` is not supported by the live replica dispatch. Supplying it
   * returns `invalid_request` with reason `unknown_param`; no contract filter
   * is applied. The option remains encoded unchanged for API compatibility.
   */
  async query(query: Query, o: RecordReadOptions & { contract?: string } = {}): Promise<QueryResult> {
    let result = await this.queryPage(query, o);
    // A page whose where terms the index cannot answer ends at the request's
    // source budget, and may have read only records that do not match
    // (replica-client-api §4): follow its cursor, so one page never answers
    // "nothing" while matches may follow (connect#2511).
    while (result.records.length === 0 && result.hasMore === true && result.cursor !== undefined) {
      o.signal?.throwIfAborted();
      result = await this.queryPage({ ...query, cursor: result.cursor }, o);
    }
    return this.firstQueryResult(result);
  }

  private queryPage(query: Query, o: RecordReadOptions & { contract?: string }): Promise<QueryResult> {
    return this.call(
      "query",
      params([
        [0, toValue(query)],
        [1, includeValue(o.include)],
        [2, o.contract],
      ]),
      { codec: queryResult, retry: true, ...(o.signal ? { signal: o.signal } : {}) },
    );
  }

  private firstQueryResult<T>(result: T): T {
    if (!this.queryAnswered) {
      this.queryAnswered = true;
      performanceMark("mdbase:query:first-result");
    }
    return result;
  }

  /** Canonical contract projections with validation issues and ordinary cursor
   * metadata. Positive page sizes clamp to the producer's maximum (1000 when
   * `contract-query-order-v1` is negotiated, 128 on older producers); use the
   * returned cursor for the remaining records. `orderBy` uses the spec 11
   * `order_by` grammar over contract fields and `file.*`, bound to the cursor;
   * older producers refuse `orderBy` with `upgrade_required`. Ordering by
   * `file.mtime` additionally requires `contract-query-order-mtime-v1`. */
  async queryContract(contract: ContractRef, options: ContractQueryOptions = {}): Promise<ContractQueryResult> {
    const requested = options.pageSize ?? 128;
    if (!Number.isInteger(requested) || requested < 1 || !contract.id || contract.id.length > 1024 || !contract.version || contract.version.length > 128
      || (options.where !== undefined && (!options.where || options.where.length > 4096)))
      throw mdbaseError("invalid_request", "invalid contract page selection");
    let orderWire: CborValue | undefined;
    let ordersByMtime = false;
    if (options.orderBy !== undefined) {
      if (!Array.isArray(options.orderBy) || options.orderBy.length < 1 || options.orderBy.length > 8)
        throw mdbaseError("invalid_request", "invalid contract order_by", "invalid_query");
      const terms: { field: string; direction?: "asc" | "desc" }[] = [];
      for (const term of options.orderBy) {
        if (!term || typeof term !== "object" || Array.isArray(term))
          throw mdbaseError("invalid_request", "invalid contract order_by term", "invalid_query");
        const keys = Object.keys(term);
        if (keys.some(k => k !== "field" && k !== "direction") || typeof term.field !== "string" || !term.field || term.field.length > 256
          || (term.direction !== undefined && term.direction !== "asc" && term.direction !== "desc"))
          throw mdbaseError("invalid_request", "invalid contract order_by term", "invalid_query");
        if (term.field === "file.mtime") ordersByMtime = true;
        terms.push(term.direction === undefined ? { field: term.field } : { field: term.field, direction: term.direction });
      }
      orderWire = toValue(terms);
    }
    const session = await this.readyForRead(options.signal);
    const extended = session.hello.features.includes(CONTRACT_QUERY_ORDER);
    if (orderWire !== undefined && !extended)
      throw mdbaseError("upgrade_required", "This replica does not support ordered contract queries.", "contract_query_order_unsupported");
    if (ordersByMtime && !session.hello.features.includes(CONTRACT_QUERY_ORDER_MTIME))
      throw mdbaseError("upgrade_required", "This replica does not support ordering contract queries by file.mtime.", "contract_query_order_mtime_unsupported");
    const limit = Math.min(requested, extended ? 1000 : 128);
    const result = await this.call("query_contract_v1", params([
      [0, 1], [1, contract.id], [2, contract.version], [3, limit], [4, options.cursor], [5, options.where], [6, orderWire],
    ]), { codec: contractQueryResult, retry: true, ...(options.signal ? { signal: options.signal } : {}) });
    if (result.version !== 1) throw mdbaseError("upgrade_required", "unsupported contract query result", "contract_query_version");
    if (result.records.length !== result.page.records.length || result.records.some((record, i) => record.id !== result.page.records[i]?.id))
      throw mdbaseError("unavailable", "invalid contract query record binding", "contract_query_response");
    return this.firstQueryResult(result);
  }

  /**
   * One page of the records whose links resolve to `target`, from the
   * replica's link index with Core resolution over the local view (pending
   * changes included; the target's links to itself excluded). Referrers come
   * in path order, each with its links to the target. Pass the returned
   * `cursor` for the next page (`limit` 1–1000, default 128); a page may hold
   * fewer than `limit`, and only an absent cursor ends the list. Any local
   * change between pages refuses the continuation with `cursor_stale`: start
   * again from the first page. A replica without the method refuses with
   * `upgrade_required` / `backlinks_unsupported` (§4.2).
   */
  backlinks(
    target: RecordRef,
    o: { include?: Include; limit?: number; cursor?: string; signal?: AbortSignal } = {},
  ): Promise<BacklinksResult> {
    return this.call(
      "backlinks",
      params([
        [0, refValue(target)],
        [1, includeValue(o.include)],
        [2, o.limit],
        [3, o.cursor],
      ]),
      { codec: backlinksResult, retry: true, ...(o.signal ? { signal: o.signal } : {}) },
    ).catch((e: unknown) => {
      if (isMdbaseError(e, "invalid_request") && e.reason === "unknown_method") {
        throw mdbaseError("upgrade_required", "This collection's replica can't list backlinks yet.", "backlinks_unsupported");
      }
      throw e;
    });
  }

  /**
   * Resolve link occurrences written in the note at `from`, exactly as the
   * replica resolves them for backlinks and rename: Core parsing and spec 08
   * resolution over the local view, pending changes included. `from` need not
   * exist yet (an unsaved draft). Each entry is one occurrence as written —
   * `[[target]]`, `![[target#anchor|alias]]`, `[text](path)`, `![alt](path)` —
   * and the result holds one resolution per entry, in order: a record or file
   * with its ID and path, `ambiguous` with sorted candidate paths, or
   * `not_found` / `invalid`. Titles and aliases are not link keys. 1–512
   * entries of at most 4096 bytes each. A replica without the method refuses
   * with `upgrade_required` / `resolve_links_unsupported` (§4.3).
   */
  resolveLinks(from: string, links: readonly string[], o: { signal?: AbortSignal } = {}): Promise<ResolveLinksResult> {
    return this.call(
      "resolve_links",
      params([
        [0, from],
        [1, [...links]],
      ]),
      { codec: resolveLinksResult, retry: true, ...(o.signal ? { signal: o.signal } : {}) },
    ).catch((e: unknown) => {
      if (isMdbaseError(e, "invalid_request") && e.reason === "unknown_method") {
        throw mdbaseError("upgrade_required", "This collection's replica can't resolve links yet.", "resolve_links_unsupported");
      }
      throw e;
    });
  }

  /**
   * Record history (§4.4, API 1.4): the versions of a record that the log still
   * retains. Needs `collection.read` and `history.read` through a grant without
   * a folder scope. A replica without history,
   * the hosted replica and a local-only collection refuse with
   * `upgrade_required` / `history_unsupported`.
   */
  readonly history = {
    /** One page of a record's versions, newest first. Pass `next` as `before`
     * for older ones. `o.signal` cancels the read. */
    list: (record: Uuid, o: HistoryOptions = {}): Promise<RecordHistory> =>
      historyRead(this.call("record_history", recordHistoryParams.enc({ record, before: o.before, limit: o.limit }), {
        codec: recordHistory, retry: true, ...(o.signal ? { signal: o.signal } : {}),
      })),
    /** The exact document of the version at log position `seq`, checked
     * against its revision. `o.signal` cancels the read. */
    version: (record: Uuid, seq: number, o: ReadOptions = {}): Promise<RecordVersion> =>
      historyRead(this.call("record_version", recordVersionParams.enc({ record, seq }), {
        codec: recordVersion, retry: true, ...(o.signal ? { signal: o.signal } : {}),
      })),
  };

  /** Definitions: `mdbase.yaml`, type files, contract files (§4.1). */
  readonly resources = {
    /** One definition by path. `o.signal` cancels the read. */
    get: (path: string, o: ReadOptions = {}): Promise<ResourceView> =>
      this.call("get_resource", params([[0, path]]), { codec: resourceView, retry: true, ...(o.signal ? { signal: o.signal } : {}) }),
    /** One bounded resource inventory page. Text defaults to false; limit defaults
     * to 64 (maximum 128). Preserve folder/text/limit on continuation. Collect all
     * pages before assessing a complete snapshot; stale/expired cursors require
     * explicit reassessment, never an automatic restart. */
    list: (o: { folder?: string; text?: boolean; cursor?: string; limit?: number; signal?: AbortSignal } = {}) =>
      this.call(
        "list_resources",
        params([
          [0, o.folder],
          [1, o.text],
          [2, o.cursor],
          [3, o.limit],
        ]),
        { codec: listResourcesResult, retry: true, ...(o.signal ? { signal: o.signal } : {}) },
      ),
    /**
     * Write a resource. CAS: pass the revision you read as `baseRevision`, or
     * `mustNotExist` to create only (a taken path is `conflict` / `path_taken`). Not both.
     */
    put: (
      path: string,
      doc: string,
      o: WriteOptions & { baseRevision?: string; mustNotExist?: boolean } = {},
    ): Promise<Write> => {
      if (o.baseRevision && o.mustNotExist) {
        return Promise.reject(mdbaseError("invalid_request", "baseRevision and mustNotExist are exclusive"));
      }
      return this.submit(
        [{
          kind: "resource_put",
          path,
          doc,
          ...(o.baseRevision ? { baseRevision: o.baseRevision } : {}),
          ...(o.mustNotExist ? { mustNotExist: true } : {}),
        }],
        o,
      );
    },
    delete: (path: string, o: WriteOptions & { baseRevision?: string } = {}): Promise<Write> =>
      this.submit([{ kind: "resource_delete", path, ...(o.baseRevision ? { baseRevision: o.baseRevision } : {}) }], o),
  };

  /** Type packs: `plan` (writes nothing), review, then `apply(plan)` as one
   * guarded all-or-nothing mutation (needs `definitions.manage`). */
  readonly typePacks = Object.freeze({
    plan: (pack: TypePackProvision, options: TypePackOptions): Promise<TypePackPlan> => planTypePack(this, pack, options),
    apply: (plan: TypePackPlan, o?: WriteOptions): Promise<TypePackApplyResult> => applyTypePack(this, plan, o),
  });

  /** Shared native record editor leases; no app-specific record index. */
  private readonly recordSessions: RecordsApi;
  readonly records: Records = Object.freeze({open: (ref:RecordRef, options?:RecordOpenOptions):Promise<RecordLease> => this.recordSessions.open(ref,options)});

  /** Saved views (§4.3). Source helpers use ordinary record ops/full CAS reads;
   * web app-host Bases reads use the separate native AppBases methods. */
  readonly views = {
    createSource: (input: ViewSourceCreateInput, options: ViewSourceWriteOptions): Promise<Write> =>
      createViewSource(this, input, options),
    updateSource: (seen: RecordView, document: string, options: ViewSourceWriteOptions): Promise<Write> =>
      updateViewSource(this, seen, document, options),
    getSourceRecord: (source: RecordRef, options: ViewSourceReadOptions = {}): Promise<RecordView> =>
      readViewSourceRecord(this, source, options),
    /** `mdbase.view` sources (spec 12 `list_views` shape), resolved over served
     * contract queries: the native runtime has no `list_views` RPC. `o.folder`
     * keeps the sources under one folder; `o.signal` cancels the read. */
    list: (o: { folder?: string; signal?: AbortSignal } = {}): Promise<ListViewsResult> => listSavedViews(this, o),
    /** Spec 11 named-view resolution, executed as one ordinary native query. */
    execute: (source: RecordRef, view: string, o: ExecuteViewOptions = {}): Promise<QueryResult> =>
      executeSavedView(this, source, view, o),
    /** The current source document of one `mdbase.view` record. `o.signal`
     * cancels the read. */
    readSource: (source: RecordRef, o: ReadOptions = {}): Promise<ViewSourceDocument> =>
      readSavedViewSource(this, source, o),
  };

  /**
   * Pending mutations of this session's owner (its grant, or the device), oldest
   * first (§6): a new session after a reload sees writes made before it. Follow
   * each with `awaitReceipt`, or keep the `mutationId` you chose and call
   * `receipt(id)` / `awaitReceipt(id)`. Pages through everything; `o.signal`
   * cancels the read.
   */
  async pendingWrites(o: ReadOptions = {}): Promise<PendingMutation[]> {
    const signal = o.signal;
    const out: PendingMutation[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await this.call(
        "list_pending",
        params([[0, after ? uuidCodec.enc(after) : undefined]]),
        { codec: listPendingResult, retry: true, ...(signal ? { signal } : {}) },
      );
      out.push(...page.pending);
      if (!page.next) return out;
      after = page.next;
    }
  }

  /**
   * What a rename would do to links (dry run, §5): the rewrites, and links left broken.
   * Throws the problem the real rename would get.
   */
  async preflightRename(target: RecordView, to: string, o: { updateRefs?: boolean } = {}): Promise<Preflight> {
    return this.preflight({ kind: "rename", id: target.id, from: target.path, to, updateRefs: o.updateRefs ?? true });
  }

  /** Links a delete would break (dry run, §5). */
  async preflightDelete(target: RecordRef): Promise<Preflight> {
    return this.preflight({ kind: "delete", id: refId(target) });
  }

  private async preflight(op: Op): Promise<Preflight> {
    const r = (await this.submit([op], { dryRun: true })).receipt;
    if (r.state === "rejected") throw new MdbaseError(r.problem!);
    return r.preflight ?? { rewrites: [], broken: [] };
  }

  /** Every cursor page of a query. The page size defaults to 500 when `limit`
   * is omitted. `o.include` and `o.signal` apply to every page.
   * Cursor resets require explicit caller clearing through `o.onReset`;
   * otherwise cursor_expired/cursor_stale is thrown unchanged. The query and
   * `o` are captured when iteration starts. */
  async *pages(query: Query, o: RecordReadOptions & PagesOptions = {}): AsyncGenerator<QueryResult> {
    const { include, signal, onReset } = o;
    const original = snapshotQueryValue(query) as Query;
    if (original.limit === undefined) original.limit = 500;
    const originalInclude = include ? { ...include } : undefined;
    const read: RecordReadOptions = { ...(originalInclude ? { include: originalInclude } : {}), ...(signal ? { signal } : {}) };
    let cursor = original.cursor, restarted = false, pagesYielded = 0;
    delete original.cursor;
    for (;;) {
      signal?.throwIfAborted();
      let page: QueryResult;
      try {
        page = await this.query(cursor !== undefined ? { ...original, cursor } : { ...original }, read);
      } catch (error) {
        if (!onReset || restarted || !isMdbaseError(error, "invalid_request") || error.recovery !== "fix_request" ||
            (error.reason !== "cursor_expired" && error.reason !== "cursor_stale")) throw error;
        signal?.throwIfAborted();
        await onReset({ reason: error.reason, error, pagesYielded, ...(signal ? { signal } : {}) });
        signal?.throwIfAborted();
        restarted = true;
        cursor = undefined;
        pagesYielded = 0;
        continue;
      }
      signal?.throwIfAborted();
      if (page.hasMore && !page.cursor) {
        throw mdbaseError("invalid_request", "Query requires offset paging", "query_cursor_required");
      }
      yield page;
      pagesYielded++;
      if (!page.cursor) return;
      cursor = page.cursor;
    }
  }

  /** Shared alias of pages(): whole native pages, no implicit cursor reset.
   * `o.include` and `o.signal` apply to every page; `o.onReset` opts in to one
   * first-page restart. */
  queryPages(query: Query, o: RecordReadOptions & PagesOptions = {}): AsyncGenerator<QueryResult> {
    return readQueryPages(this, query, o);
  }

  /**
   * Every record of the chosen types (default: all), read completely and then
   * kept current: the set an app lists, searches and renders from. Close it
   * when done.
   */
  recordSet(options: RecordSetOptions = {}): RecordSet {
    return new RecordSet(this, options);
  }

  /**
   * A live query: one window of at most 1,000 records and 1 MiB, with the
   * replica's order and counts. Subscribe for pushes; keep lists cheap with a
   * `limit` window and no bodies, and widen the window with `setQuery`. For a
   * whole collection use `recordSet`. `o.include` adds the body and other
   * parts to each record.
   */
  live(query: Query, o: { include?: Include } = {}): LiveQuery {
    const l = new LiveQuery(this, query, o.include);
    this.lives.add(l);
    void l.ready.then(() => { this.firstQueryResult(undefined); }, () => {});
    void this._resubscribeLive(l, true);
    return l;
  }

  /** @internal */
  async _resubscribeLive(l: LiveQuery, first = false, forSession?: Session): Promise<void> {
    const old = l._sub;
    if (old !== null) {
      this.livesBySub.delete(old);
      l._setSub(null);
      void this.call("unsubscribe", params([[0, old]])).catch(() => {});
    }
    try {
      const s = await this.readyForRead();
      if (this.fenceReads && (l.closed || (forSession && forSession !== s))) return;
      this.subscribing++;
      let id: number;
      try {
        const r = await s.request("subscribe", l._params());
        id = uint.dec((r as Map<number, CborValue>).get(0) ?? null);
      } finally {
        this.subscribing--;
      }
      const early = this.early.get(id) ?? [];
      this.early.delete(id);
      if (this.subscribing === 0) this.early.clear();
      if (l.closed || (this.fenceReads && (s !== this.session || s.closed))) {
        void s.request("unsubscribe", params([[0, id]])).catch(() => {});
        return;
      }
      l._setSub(id);
      this.livesBySub.set(id, l);
      for (const u of early) l._apply(u);
    } catch (e) {
      const err = schemaToError(e, "subscribe");
      // A dropped link is retried by the reconnect loop; anything else is the query's error.
      if (!(isMdbaseError(err, "unavailable") && this.linkState === "reconnecting")) l._fail(err, first);
    }
  }

  /** @internal */
  _closeLive(l: LiveQuery): void {
    this.lives.delete(l);
    const id = l._sub;
    if (id !== null) {
      this.livesBySub.delete(id);
      void this.call("unsubscribe", params([[0, id]])).catch(() => {});
    }
  }

  /** One page of the change feed, from `o.cursor` (default: the start) and of
   * at most `o.limit` changes. A `reset: true` result means "re-read what you
   * cache". `o.signal` cancels the read. */
  changes(o: { cursor?: string; limit?: number; signal?: AbortSignal } = {}): Promise<ChangesResult> {
    return this.call(
      "changes",
      params([
        [0, o.cursor ?? null],
        [1, o.limit],
      ]),
      { codec: changesResult, retry: true, ...(o.signal ? { signal: o.signal } : {}) },
    );
  }

  /**
   * Follow the change feed from `o.cursor` (default: the start). `onChanges` gets
   * every batch; `reset: true` means the app must re-read what it caches. Survives
   * reconnects.
   * `ready` confirms the first watch ACK, not a complete/current collection cache.
   * After reconnect, observe `state`; an already-resolved promise is not freshness.
   */
  watchChanges(onChanges: (batch: ChangesResult) => void, o: { cursor?: string } = {}): ChangesWatch {
    let last = o.cursor, stopped = false, epoch = 0;
    let state: ChangesWatchState = "starting", error: MdbaseError | null = null;
    let active: Session | null = null, controller: AbortController | null = null;
    let offPush: (() => void) | null = null, offClose: (() => void) | null = null;
    let clearEarly = () => {};
    let resolveReady!: () => void, rejectReady!: (e: MdbaseError) => void;
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    // A caller that never awaits `ready` must not get an unhandled rejection.
    ready.catch(() => {});
    const listeners = new Set<(state: ChangesWatchState, error: MdbaseError | null) => void>();
    const notify = (listener: (state: ChangesWatchState, error: MdbaseError | null) => void) => {
      try { listener(state, error); } catch { /* Observer exceptions cannot break cleanup. */ }
    };
    const publish = (next: ChangesWatchState, why: MdbaseError | null = null) => {
      state = next; error = why;
      for (const listener of [...listeners]) notify(listener);
    };
    const release = () => {
      offPush?.(); offPush = null; offClose?.(); offClose = null;
      const pending = controller; controller = null;
      clearEarly(); clearEarly = () => {};
      pending?.abort();
      active = null;
    };
    const detach = () => {
      this.restorers = this.restorers.filter(f => f !== start);
      offLink();
    };
    const fail = (why: MdbaseError) => {
      if (stopped) return;
      stopped = true; epoch++; release(); detach(); rejectReady(why);
      publish("failed", why); listeners.clear();
    };
    const stop = () => {
      if (state === "closed") return;
      stopped = true; epoch++; release(); detach();
      rejectReady(mdbaseError("cancelled", "change watch closed"));
      publish("closed"); listeners.clear();
    };
    const start = async (s: Session) => {
      if (stopped || s.closed || s !== this.session || active === s) return;
      epoch++; release(); active = s;
      const generation = epoch;
      const current = () => !stopped && generation === epoch && !s.closed && s === this.session;
      controller = new AbortController();
      const signal = controller.signal;
      try { await this.readFence(signal); } catch (e) { if (current()) fail(schemaToError(e, "changes watch")); return; }
      if (!current()) return;
      let initial = true, early: ChangesResult[] = [], weight = 0;
      clearEarly = () => { early.length = 0; weight = 0; };
      const deliver = (batch: ChangesResult) => {
        if (!current()) return;
        last = batch.cursor;
        try { onChanges(batch); } catch { /* Consumer owns its callback failure. */ }
      };
      offClose = s.onClose(why => {
        if (stopped || generation !== epoch) return;
        epoch++; release();
        const problem = why ?? mdbaseError("unavailable", "change watch session closed");
        rejectReady(problem); publish("stale", problem);
      });
      offPush = s.onPush("changes", payload => {
        if (!current()) return;
        try {
          const batch = changesResult.dec(payload);
          if (!initial) { deliver(batch); return; }
          // A batched transport can deliver pushes before the request continuation.
          // Bound retained startup metadata without making a measured-heap claim.
          const charge = 64 + batch.cursor.length * 2 + batch.changes.reduce((n, c) => n + 384 + c.path.length * 2, 0);
          if (early.length >= 16 || weight + charge > 1024 * 1024) {
            fail(mdbaseError("unavailable", "change watch startup buffer exceeded")); return;
          }
          weight += charge; early.push(batch);
        } catch (e) { fail(schemaToError(e, "changes push")); }
      });
      publish("starting");
      if (!current()) return;
      try {
        let page = await s.request("changes", params([[0, last ?? null], [1, CHANGES_PAGE], [2, true]]), { codec: changesResult, signal });
        for (;;) {
          if (!current()) return;
          last = page.cursor;
          if (page.changes.length || page.reset) deliver(page);
          if (!current()) return;
          if (page.changes.length < CHANGES_PAGE) break;
          // A full page may not be the last one. Every push held so far was sent
          // before this next request, so its reply (or a later page) repeats it.
          clearEarly();
          page = await s.request("changes", params([[0, last], [1, CHANGES_PAGE]]), { codec: changesResult, signal });
        }
        while (early.length && current()) deliver(early.shift()!);
        clearEarly(); initial = false;
        if (!current()) return;
        publish("active");
        if (current()) resolveReady();
      } catch (e) {
        if (current()) fail(schemaToError(e, "changes watch"));
      }
    };
    const offLink = this.onLink((link, why) => {
      if (link === "closed") {
        if (why) fail(why); else stop();
      }
    });
    this.onSession(start);
    void this.ready().then(start).catch(e => fail(schemaToError(e, "changes watch")));
    const watch = Object.assign(stop, { ready, subscribe: (listener: (state: ChangesWatchState, error: MdbaseError | null) => void) => {
      if (state !== "closed" && state !== "failed") listeners.add(listener);
      notify(listener);
      return () => { listeners.delete(listener); };
    } });
    Object.defineProperties(watch, { state: { get: () => state }, error: { get: () => error }, cursor: { get: () => last } });
    return Object.freeze(watch) as ChangesWatch;
  }

  /** Validate `o.refs`, or every record without them. Every record is validated a
   * page at a time when the replica grants `validate-page-v1`; each page is an
   * independent READ, so records changed meanwhile may be missed or repeated.
   * Older replicas validate every record in one bounded request. `o.signal`
   * cancels the read. */
  async validate(o: { refs?: readonly RecordRef[]; signal?: AbortSignal } = {}): Promise<RecordValidation[]> {
    const signal = o.signal;
    signal?.throwIfAborted();
    const {targets,expected}=captureValidation(o.refs);
    const call = (p: Map<number, CborValue>) => this.call("validate", p, {
      codec: recordValidations, retry: true, ...(signal ? { signal } : {}),
    }).catch(error => { signal?.throwIfAborted(); throw error; });
    if (targets !== undefined || !this.hello.features.includes(VALIDATE_PAGE)) {
      const result = await call(params([[0, targets]]));
      signal?.throwIfAborted();
      return bindValidation(result,expected);
    }
    const out: RecordValidation[] = [];
    for (let after: string | undefined; ;) {
      const page = await call(params([[1, new Map(after === undefined ? [] : [[0, uuidCodec.enc(after)]])]]));
      signal?.throwIfAborted();
      const last = page[page.length - 1];
      if (last === undefined) return out;
      out.push(...page);
      after = last.id;
    }
  }

  /** Independent native app-host Bases READ, exact original held session.
   * Unsupported transports refuse: no generic execute_view/data fallback.
   * Passing `request.rowProperties` projects catalog `types` and those effective
   * frontmatter properties onto each returned row in the same read; older
   * replicas without `bases-row-properties-v1` refuse with `upgrade_required`.
   * `o.signal` cancels the read. */
  async executeAppBases(request: AppBasesRequest, o: ReadOptions = {}): Promise<AppBasesResult> {
    const signal = o.signal;
    const window = request.window === undefined ? null : {...request.window};
    const rowProperties = request.rowProperties === undefined ? undefined : [...request.rowProperties];
    const bytes = encodeAppBasesRequest({...request, ...(window === null ? {} : {window}), ...(rowProperties === undefined ? {} : {rowProperties})});
    const session = await this.readyForRead(signal);
    if (rowProperties !== undefined && !session.hello.features.includes(BASES_ROW_PROPERTIES))
      throw mdbaseError("upgrade_required", "This replica does not support projected Bases row properties.", "bases_row_properties_unsupported");
    const reply = await session.readAppBases(bytes, signal);
    if (session !== this.session || session.closed || this.readFencedAt !== null) throw mdbaseError("unavailable", "original Bases session is no longer current");
    try { return decodeAppBasesResult(reply, window, rowProperties ?? null); }
    catch (error) { throw schemaToError(error, "app Bases result"); }
  }

  /** All rows of a saved view, page by page over native windows (prod
   * `executeViewPages`). Each page is an independent READ; `changedSinceFirst`
   * marks pages taken after the collection changed. */
  executeAppBasesPages(request: AppBasesRequest, options: AppBasesPagesOptions = {}) {
    return appBasesPages((r, signal) => this.executeAppBases(r, signal ? { signal } : {}), request, options);
  }

  /** One bounded native discovery page. Empty views do not mean EOF when a
   * continuation is present. Supplied handles never silently restart/retry.
   * With `reportUnreadable`, a replica that grants
   * `bases-discovery-unreadable-v1` skips records it cannot classify and names
   * them in `unreadable`; an older replica refuses the discovery as before, so
   * an empty `unreadable` on success always means none were skipped.
   * `o.signal` cancels the read. */
  async listAppBasesViews(request: AppBasesDiscoveryRequest, o: ReadOptions = {}): Promise<AppBasesDiscoveryResult> {
    const signal = o.signal;
    const limit = request.limit;
    encodeAppBasesDiscoveryRequest(request); // Refuse bad input before waiting for a session.
    const session = await this.readyForRead(signal);
    const reportUnreadable = request.reportUnreadable === true && session.hello.features.includes(BASES_DISCOVERY_UNREADABLE);
    const bytes = encodeAppBasesDiscoveryRequest({...request, reportUnreadable});
    const reply = await session.readAppBasesDiscovery("list-views",bytes,signal);
    try {
      if (session !== this.session || session.closed || this.readFencedAt !== null) throw mdbaseError("unavailable", "original Bases session is no longer current");
      return decodeAppBasesDiscoveryResult(reply,limit,reportUnreadable);
    } catch (error) { throw schemaToError(error,"app Bases discovery"); }
    finally { reply.fill(0); }
  }

  /** Exact current source for one native UUID/SHA/original ordinal, never path
   * aliases, inferred catalog entries, generic RPC or cached document fallback.
   * `o.signal` cancels the read. */
  async readAppBasesViewSource(request: AppBasesSourceRequest, o: ReadOptions = {}): Promise<AppBasesSourceResult> {
    const signal = o.signal;
    const original = {...request}, bytes = encodeAppBasesSourceRequest(original);
    const session = await this.readyForRead(signal);
    const reply = await session.readAppBasesDiscovery("read-view-source",bytes,signal);
    try {
      if (session !== this.session || session.closed || this.readFencedAt !== null) throw mdbaseError("unavailable", "original Bases session is no longer current");
      return decodeAppBasesSourceResult(reply,original);
    } catch (error) { throw schemaToError(error,"app Bases exact source"); }
    finally { reply.fill(0); }
  }

  // ---------------------------------------------------------------- writes (§5, §6)

  /** Submit operations as one mutation: they apply together or not at all. */
  async submit(ops: Op[], o: WriteOptions = {}): Promise<Write> {
    if (this.hello.version.minor >= 3 && this.hello.grant.role === "viewer") throw new WriteRefusal(mdbaseError("forbidden", "You have view access, so changes can't be saved.", "read_only"));
    if (o.source === "external" && !this.hello.features.includes(SUBMIT_EXTERNAL_SOURCE)) {
      if (this.hello.grant.grant !== undefined) {
        throw new WriteRefusal(mdbaseError("forbidden", "External-source submits require a local host session.", "external_source_forbidden"));
      }
      throw new WriteRefusal(mdbaseError("upgrade_required", "This collection's replica does not support external-source submits.", "external_source_unsupported"));
    }
    if (o.intent !== undefined && o.mutationId === undefined) o = { ...o, mutationId: (await intentIds(this.collectionId, o.intent))[0] };
    // Before the ledger takes the intent: a write that cannot be sent is not one to recover.
    if (this.closing) throw new WriteRefusal(mdbaseError("unavailable", "client closed"));
    const mutationId = o.mutationId ?? uuidv7();
    const p: SubmitParams = { ops, mutationId };
    if (o.conflictMode) p.conflictMode = o.conflictMode;
    if (o.timezone) p.timezone = o.timezone;
    if (o.dryRun) p.dryRun = true;
    if (o.include) p.include = o.include;
    if (o.wait) p.wait = o.wait;
    if (o.validation) p.validation = o.validation;
    if (o.source) p.source = o.source;
    if (o.room) p.room = o.room;
    let receipt: Receipt;
    try {
      const receipts = await withRequestDeadline(DEADLINE_MS.write, o.signal, async signal => {
        // Persistence belongs to the same request budget. Its store can settle
        // late, but an expired intent must never dispatch from that continuation.
        if (!o.dryRun) {
          this.startLedger();
          await this.writeLedger.begin(mutationId, ops);
          signal.throwIfAborted();
        }
        return this.call("submit", submitParams.enc(p), { codec: submitResult, retry: true, signal });
      });
      // One mutation has one receipt.
      if (receipts.length !== 1) throw mdbaseError("internal", "submit answered without exactly one receipt", "invalid_submit_response");
      receipt = receipts[0]!;
    } catch (e) {
      // Only an explicit submit refusal proves nothing applied. Storage failures,
      // cancellation and unknown/internal outcomes can follow capture, including
      // when delivered as response problems. A lost earlier attempt also lacks
      // response provenance (see call's retry boundary).
      if (o.dryRun) {
        if (isMdbaseError(e) && (e.code === "cancelled" || e.code === "outcome_unknown")) {
          throw withMutation(e, "submit", { mutationId });
        }
        throw e;
      }
      if (isReplicaResponseProblem(e) && [
        "invalid_request", "invalid_record", "not_found", "conflict",
        "unauthenticated", "forbidden", "collection_invalid", "rate_limited",
        "too_large", "upgrade_required",
      ].includes(e.code)) {
        void this.writeLedger.settle(mutationId, "refused");
        throw new WriteRefusal(e, { mutationId });
      }
      void this.writeLedger.settle(mutationId);
      throw withMutation(e, "submit", { mutationId });
    }
    return o.dryRun ? new Write(receipt) : this._track(receipt);
  }

  private async record(op: Op & { id: Uuid }, o: WriteOptions): Promise<RecordWrite> {
    return Object.assign(await this.submit([op], o), { recordId: op.id });
  }

  /** Create a record. The ID is minted here, so the app can use it before confirmation. */
  create(input: CreateInput, o: WriteOptions = {}): Promise<RecordWrite> {
    if (o.intent !== undefined && o.mutationId === undefined)
      return intentIds(this.collectionId, o.intent).then(([mutationId, id]) => this.create({ ...input, id: input.id ?? id }, { ...o, mutationId }));
    if (input.contract) return this.createThroughContract(input, input.contract, o);
    const op: Op = { kind: "create", id: input.id ?? uuidv7() };
    if (input.path !== undefined) op.path = input.path;
    if (input.type !== undefined) op.type = input.type;
    if (input.frontmatter !== undefined) op.frontmatter = toFmMap(input.frontmatter);
    if (input.body !== undefined) op.body = input.body;
    if (input.document !== undefined) op.document = input.document;
    return this.record(op, o);
  }

  private async createThroughContract(input: CreateInput, contract: ContractSelector, o: WriteOptions): Promise<RecordWrite> {
    if (input.document !== undefined) throw mdbaseError("invalid_request", "a contract create takes frontmatter fields, not a document");
    if (input.type !== undefined && contract.type !== undefined && input.type.toLowerCase() !== contract.type.toLowerCase()) {
      throw mdbaseError("invalid_request", "the create type and contract type must name the same type");
    }
    const selector = contract.type === undefined && input.type !== undefined ? { ...contract, type: input.type } : contract;
    const plan = await this.contractPlan(selector, undefined, toFmMap(input.frontmatter ?? {}), undefined, o.signal);
    const op: Op = { kind: "create", id: input.id ?? uuidv7(), type: plan.type, frontmatter: plan.patch };
    if (input.path !== undefined) op.path = input.path;
    if (input.body !== undefined) op.body = input.body;
    return this.record(op, o);
  }

  /**
   * Update a record by field-level intent. Pass the `RecordView` you edited from, and
   * the SDK sends `base` for every key you set or unset, and the body as a 3-way merge,
   * so concurrent edits merge instead of last-writer-wins.
   */
  update(target: RecordRef, changes: UpdateInput, o: WriteOptions = {}): Promise<Write> {
    if (changes.contract) return this.updateThroughContract(target, changes, changes.contract, o);
    return this.record(this.updateOp(target, changes), o);
  }

  private async updateThroughContract(target: RecordRef, c: UpdateInput, contract: ContractSelector, o: WriteOptions): Promise<Write> {
    if (c.add || c.remove) {
      throw mdbaseError("invalid_request", "a contract update takes only patch, unset, body and ifRevision");
    }
    const plan = await this.contractPlan(contract, target, c.patch ? toFmMap(c.patch) : undefined, c.unset, o.signal, c.promote);
    // The body is the record's own, not a contract field: it rides the same op.
    const seen = typeof target === "object" && "frontmatter" in target ? target : plan.id!;
    const body = this.updateOp(seen, { body: c.body, bodyEdits: c.bodyEdits, bodyBase: c.bodyBase, bodyBaseText: c.bodyBaseText });
    const op: Op & { kind: "update" } = { kind: "update", id: plan.id! };
    if (body.body !== undefined) op.body = body.body;
    if (body.bodyEdits) op.bodyEdits = body.bodyEdits;
    if (body.bodyBase !== undefined) op.bodyBase = body.bodyBase;
    if (body.bodyBaseText !== undefined) op.bodyBaseText = body.bodyBaseText;
    if (plan.patch.size) op.patch = plan.patch;
    if (plan.unset.length) op.unset = plan.unset;
    if (plan.base.length) op.base = plan.base;
    if (c.requireLive) op.requireLive = true;
    if (c.updateRefs !== undefined) op.updateRefs = c.updateRefs;
    if (c.ifRevision) op.ifRevision = c.ifRevision;
    return this.record(op, o);
  }

  /** Build an `update` op (exposed for batching with `submit`). */
  updateOp(target: RecordRef, c: UpdateInput): Op & { kind: "update" } {
    if (c.contract || c.promote) throw mdbaseError("invalid_request", "contract updates are mapped by the replica; use update()");
    const op: Op & { kind: "update" } = { kind: "update", id: refId(target) };
    const seen = typeof target === "object" && "frontmatter" in target ? (target as RecordView) : null;
    if (c.requireLive) op.requireLive = true;
    if (c.updateRefs !== undefined) op.updateRefs = c.updateRefs;
    if (c.patch) op.patch = toFmMap(c.patch);
    if (c.unset?.length) op.unset = c.unset;
    if (c.add) op.add = new Map(Object.entries(c.add).map(([k, v]) => [k, v.map(toValue)]));
    if (c.remove) op.remove = new Map(Object.entries(c.remove).map(([k, v]) => [k, v.map(toValue)]));
    if (c.ifRevision) op.ifRevision = c.ifRevision;
    if (c.bodyEdits?.length) {
      op.bodyEdits = c.bodyEdits;
      const base = c.bodyBase ?? (seen?.body !== undefined ? revisionOf(seen.body) : undefined);
      if (!base) throw mdbaseError("invalid_request", "bodyEdits need bodyBase (or a RecordView read with its body)");
      op.bodyBase = base;
    } else if (c.body !== undefined) {
      if (seen?.body !== undefined && c.bodyBase === undefined) {
        // Small edits travel as edits; the replica merges them against the base.
        const edits = diffEdits(seen.body, c.body);
        if (edits.length) {
          op.bodyEdits = edits;
          op.bodyBase = revisionOf(seen.body);
        }
      } else {
        op.body = c.body;
        if (c.bodyBase) op.bodyBase = c.bodyBase;
      }
    }
    if (c.bodyBaseText !== undefined && op.bodyBase !== undefined) op.bodyBaseText = c.bodyBaseText;
    if (seen) {
      const base: BaseField[] = [];
      const touched = [...(op.patch?.keys() ?? []), ...(op.unset ?? [])];
      for (const k of new Set(touched)) {
        // Core compares `observed` by value (`1` is `1.0`, key order is free), so
        // the plain value read is the value seen.
        const v = Object.hasOwn(seen.frontmatter, k) ? seen.frontmatter[k] : undefined;
        base.push(v === undefined ? { key: k } : { key: k, observed: toValue(v) });
      }
      if (base.length) op.base = base;
    }
    // Drop patch keys whose value didn't change from what was read: no-op writes
    // should not create conflicts.
    if (seen && op.patch) {
      for (const [k, v] of [...op.patch]) {
        const cur = Object.hasOwn(seen.frontmatter, k) ? seen.frontmatter[k] : undefined;
        if (cur !== undefined && valueEquals(toValue(cur), v)) {
          op.patch.delete(k);
          op.base = op.base?.filter((b) => b.key !== k);
        }
      }
      if (op.patch.size === 0) delete op.patch;
      if (op.base?.length === 0) delete op.base;
    }
    return op;
  }

  /** Replace a record's whole document. */
  replaceDocument(target: RecordRef, document: string, o: WriteOptions & { ifRevision?: string } = {}): Promise<Write> {
    const seen = typeof target === "object" && "path" in target && "revision" in target ? (target as RecordView) : null;
    const op: Op = { kind: "document", id: refId(target), new: { path: seen?.path ?? "", doc: document } };
    if (!seen) throw mdbaseError("invalid_request", "replaceDocument needs the RecordView it was edited from");
    if (seen.document !== undefined) op.base = { path: seen.path, doc: seen.document };
    if (o.ifRevision) op.ifRevision = o.ifRevision;
    return this.record(op, o);
  }

  /**
   * Delete a record. With a RecordView, a concurrent change supersedes the delete.
   * With `contract`, the record must implement it; the delete is then bound to
   * the revision checked, so a concurrent change supersedes it.
   */
  delete(target: RecordRef, o: WriteOptions & { ifRevision?: string; contract?: ContractSelector } = {}): Promise<Write> {
    if (o.contract) {
      const { contract, ...rest } = o;
      return this.contractPlan(contract, target, undefined, undefined, o.signal).then((plan) => {
        const op: Op = { kind: "delete", id: plan.id!, baseRevision: plan.revision! };
        if (rest.ifRevision) op.ifRevision = rest.ifRevision;
        return this.record(op, rest);
      });
    }
    const op: Op = { kind: "delete", id: refId(target) };
    if (typeof target === "object" && "revision" in target) op.baseRevision = (target as RecordView).revision;
    if (o.ifRevision) op.ifRevision = o.ifRevision;
    return this.record(op, o);
  }

  /** Rename (move) a record; `updateRefs` rewrites links to it (default true).
   * With `contract`, the record must implement it, and moves from its current path. */
  rename(
    target: RecordView | ContractRecordView,
    to: string,
    o: WriteOptions & { updateRefs?: boolean; ifRevision?: string; contract?: ContractSelector } = {},
  ): Promise<Write> {
    if (o.contract) {
      const { contract, ...rest } = o;
      return this.contractPlan(contract, target.id, undefined, undefined, o.signal).then((plan) =>
        this.rename({ ...target, id: plan.id!, path: plan.path! } as RecordView, to, rest));
    }
    const op: Op = { kind: "rename", id: target.id, from: target.path, to, updateRefs: o.updateRefs ?? true };
    if (o.ifRevision) op.ifRevision = o.ifRevision;
    return this.record(op, o);
  }

  /** @internal Track a receipt the replica returned outside `submit`. */
  _track(r: Receipt): Write {
    this.noteReceipt(r);
    let initial = r;
    const later = this.unclaimed.get(r.mutation);
    if (later) {
      this.unclaimed.delete(r.mutation);
      // Reconcile BEFORE constructing Write: a confirmed response that omits
      // publication is not the no-files case when a buffered push knows it.
      // Preserve response confirmation/seq/relocation/records over early pending
      // publication. Rejected/unknown response outcomes always remain refusals.
      initial = mergePublication(r, later);
      if (r.state === "pending" || (r.state === "confirmed" && (later.state === "rejected" || later.state === "unknown"))) {
        initial = mergePublication({ ...r, ...later }, initial);
      }
    }
    let w = this.writes.get(r.mutation);
    if (w) w.update(initial);
    else w = new Write(initial);
    if (needsReceipt(w.receipt)) this.writes.set(r.mutation, w);
    else this.writes.delete(r.mutation);
    return w;
  }

  /**
   * Settle a write: wait for the sync service to confirm it (3 s by default),
   * and with `read`, read the record back as it now reads here.
   *
   * Pass the write, the promise of one, or the mutation ID of an earlier write
   * whose result was `unknown`. The answer is a {@link Settlement}; the only
   * rejections are cancellation and a call that cannot be settled as asked.
   * Nothing is ever submitted again.
   *
   *     const saved = await db.settle(db.update(record, { patch }), { read: true });
   *     if (saved.outcome === "rejected") show(describeError(saved.problem));
   */
  settle(write: Write | Promise<Write> | Uuid, options: SettleOptions = {}): Promise<Settlement> {
    return settleWrite(this, write, options, (id) => this.ledgerStarted && this.writeLedger.mayHaveUnresolved(id));
  }

  /** The current receipt of a mutation. Failures carry `mutationId`. `o.signal` cancels the read. */
  receipt(mutation: Uuid, o: ReadOptions = {}): Promise<Receipt> {
    return this.call("receipt", params([[0, uuidCodec.enc(mutation)]]), {
      codec: receiptCodec,
      retry: true,
      ...(o.signal ? { signal: o.signal } : {}),
    }).catch((e: unknown) => { throw withMutation(e, "receipt", { mutationId: mutation }); });
  }

  /** Resolves when the receipt leaves `pending`, or at `o.timeoutMs` with the
   * pending receipt. `o.signal` cancels the wait. */
  awaitReceipt(mutation: Uuid, o: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined } = {}): Promise<Receipt> {
    return this.call(
      "await",
      params([
        [0, uuidCodec.enc(mutation)],
        [1, o.timeoutMs],
      ]),
      { codec: receiptCodec, retry: true, ...(o.signal ? { signal: o.signal } : {}) },
    ).catch((e: unknown) => { throw withMutation(e, "await", { mutationId: mutation }); });
  }

  // ---------------------------------------------------------------- holds and conflicts (§8)

  /** The current holds. `o.signal` cancels the read. */
  listHolds(o: ReadOptions = {}): Promise<Hold[]> {
    return this.call("list_holds", null, { codec: list(hold), retry: true, ...(o.signal ? { signal: o.signal } : {}) });
  }

  /** Call `fn` with the holds now and on every change. */
  onHolds(fn: (h: Hold[]) => void): () => void {
    const w = this.holdsWatch;
    w.listeners.add(fn);
    if (w.last) fn(w.last);
    if (w.listeners.size === 1) void this.refreshHolds(true).catch(() => {});
    return () => w.listeners.delete(fn);
  }

  private async refreshHolds(subscribe: boolean): Promise<void> {
    if (subscribe) await this.call("subscribe_holds", null, { retry: true });
    this.emitHolds(await this.listHolds());
  }

  private emitHolds(h: Hold[]): void {
    this.holdsWatch.last = h;
    for (const fn of [...this.holdsWatch.listeners]) fn(h);
  }

  /** Pass the hold shown to the user. A changed choice rejects with
   * `conflict/hold_changed`; refresh the list before asking again.
   * A bare ID resolves whatever choice is open (legacy behavior). */
  async resolveHold(target: Hold | Uuid, how: HoldResolution, use?: string): Promise<Write> {
    const choice = typeof target === "string" ? uuidCodec.enc(target)
      : [1, uuidCodec.enc(target.id), sha256(encode(hold.enc(target)))];
    const r = await this.call(
      "resolve_hold",
      params([
        [0, choice],
        [1, holdResolution.enc(how)],
        [2, use],
      ]),
      { codec: receiptCodec },
    );
    return this._track(r);
  }

  /** The current conflicts, of `o.record` only when given. `o.signal` cancels the read. */
  listConflicts(o: { record?: Uuid; signal?: AbortSignal } = {}): Promise<ConflictEntry[]> {
    return this.call("list_conflicts", o.record ? params([[0, uuidCodec.enc(o.record)]]) : null, {
      codec: list(conflictEntry),
      retry: true,
      ...(o.signal ? { signal: o.signal } : {}),
    });
  }

  onConflicts(fn: (c: ConflictEntry[]) => void): () => void {
    const w = this.conflictsWatch;
    w.listeners.add(fn);
    if (w.last) fn(w.last);
    if (w.listeners.size === 1) void this.refreshConflicts(true).catch(() => {});
    return () => w.listeners.delete(fn);
  }

  private async refreshConflicts(subscribe: boolean): Promise<void> {
    if (subscribe) await this.call("subscribe_conflicts", null, { retry: true });
    this.emitConflicts(await this.listConflicts());
  }

  private emitConflicts(c: ConflictEntry[]): void {
    this.conflictsWatch.last = c;
    for (const fn of [...this.conflictsWatch.listeners]) fn(c);
  }

  /** Accept what the record kept. */
  dismissConflict(entry: ConflictEntry, o: WriteOptions = {}): Promise<Write> {
    return this.submit([{ kind: "conflict_dismiss", mutation: entry.mutation, record: entry.conflict.id }], o);
  }

  /** Resolve a field conflict with a chosen value, dismissing it in the same mutation. */
  resolveConflict(entry: ConflictEntry, field: string, chosen: PlainValue, o: WriteOptions = {}): Promise<Write> {
    return this.submit(
      [
        { kind: "update", id: entry.conflict.id, patch: new Map([[field, toValue(chosen)]]) },
        { kind: "conflict_dismiss", mutation: entry.mutation, record: entry.conflict.id },
      ],
      o,
    );
  }

  // ---------------------------------------------------------------- private collections (§8.3)

  /**
   * Devices waiting for approval in a private collection. Offered only to the app
   * hosting the replica (no grant). `exchangeReady` is challenge/reveal readiness,
   * NOT approval/key delivery. Once ready, `sas` is the host-only comparison code
   * to display beside Allow; the user must check it matches on the other computer.
   * `o.signal` cancels the read.
   */
  pendingDevices(o: ReadOptions = {}): Promise<PendingDevice[]> {
    return this.call("pending_devices", null, { codec: list(pendingDevice), retry: true, ...(o.signal ? { signal: o.signal } : {}) });
  }

  /**
   * Confirm with the six digits displayed for the current host exchange, only
   * after the user visually checks they match on the requesting computer. Nothing
   * is typed. Never substitute a newer code after the user confirms. The replica
   * checks the current context and awaits the actual approval disposition.
   */
  approveDevice(device: Uuid, sas: string): Promise<void> {
    if (!/^\d{6}$/.test(sas)) {
      return Promise.reject(mdbaseError("invalid_request", "the code is six digits", "invalid_sas"));
    }
    return this.call(
      "approve_device",
      params([
        [0, uuidCodec.enc(device)],
        [1, sas],
      ]),
    ).then(() => {});
  }

  /** Dismiss this request until a fresh commitment is logged, including automatic renewal. Not revocation. */
  rejectDevice(device: Uuid): Promise<void> {
    return this.call("reject_device", params([[0, uuidCodec.enc(device)]])).then(() => {});
  }

  /**
   * The account key (AK1 §6; hosting app only, never over a cloud-copy thin session).
   * `secret` is the 32-byte account secret `R`; the replica derives the collection's
   * recovery device from it and drops it. The SDK keeps no copy.
   */
  readonly accountKey = {
    /** Setup step 2: check the enrolment and key the recovery device (an ordinary mutation). */
    setup: async (secret: Uint8Array): Promise<Write> => {
      accountSecret(secret);
      const r = await this.call("account_key_setup", params([[0, secret]]), { codec: receiptCodec });
      return this._track(r);
    },
    /** Unlock step 3: start the recovery-signed self-grant; poll `status` until `keyed` or `refused`. */
    unlock: async (secret: Uint8Array): Promise<void> => {
      accountSecret(secret);
      await this.call("account_key_unlock", params([[0, secret]]));
    },
    /** Where an account-key unlock stands on this replica. `o.signal` cancels
     * the read. */
    status: (o: ReadOptions = {}): Promise<AccountKeyStatus> =>
      this.call("account_key_status", null, { codec: accountKeyStatus, retry: true, ...(o.signal ? { signal: o.signal } : {}) }),
  };

  /** Recovery key for a private collection (hosting app only). */
  readonly recoveryKey = {
    /** Whether a recovery key is set up for this collection. */
    status: (): Promise<RecoveryKeyStatus> =>
      this.call("recovery_key_status", null, { codec: recoveryKeyStatus, retry: true }),
    /**
     * Create a recovery key. The returned phrase is shown to the user once and never
     * stored by the SDK; the replica keys a recovery device with it.
     */
    create: (): Promise<{ phrase: string; device: Uuid }> =>
      this.call("recovery_key_create", null, { codec: recoveryKeyCreated }),
    /** Join this device using a recovery phrase (when no other device is available). */
    import: (phrase: string): Promise<void> =>
      this.call("recovery_key_import", params([[0, phrase.trim()]])).then(() => {}),
  };

  // ---------------------------------------------------------------- editor fence (§14)

  /**
   * Offer the editor fence: the replica will route changes to open files through
   * `handler`. Requires the "fence" feature in `hello`.
   */
  offerFence(handler: FenceHandler): void {
    this.fenceHandler = handler;
  }

  /**
   * Report the files open in editors (on every connection, and on open, close,
   * dirty change, and after saves). A report says what the editors hold now and
   * replaces the one before it, so it is sent once: when the link drops first
   * this rejects `unavailable`, and the report to make on the next connection
   * is a new one.
   */
  reportFence(open: FenceReportEntry[]): Promise<void> {
    return this.call("fence_report", fenceReport.enc({ open })).then(() => {});
  }
}

/** Connect to a replica. */
export function connect(opts: ClientOptions): Promise<MdbaseClient> {
  return MdbaseClient.connect(opts);
}

export type { FmMap, Value };
