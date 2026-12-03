import type { NoteLocation } from "./model";
import { EditorGatewayError } from "./gateway";
import { t } from "@lingui/core/macro";
import { isAlias, isMap, isScalar, parseDocument } from "yaml";
import {
  effectiveCapabilities,
  fileGrant,
  isMdbaseError,
  MdbaseError,
  uuidv7,
  type Mdbase,
  type MdbaseApplicationConnection,
  type MdbaseApplicationDeclaration,
  type MdbaseClient,
  type TypePackPlan,
  type TypeSummary,
  type wire
} from "@mdbase-dev/sdk";
import type { CollectionDescription, DataContractSelector, JsonObject, MdbaseDiagnostic, MdbaseFileSource, PendingMutationSummary, TypePackAssessment, TypePackProvision } from "./connect-types";
import type { MdbaseRecordChange } from "./connect-types";
import { NativeNoteObservation } from "./native-note-observation";
import { downloadNativeFile, streamNativeFile, type NativeFileSelection } from "./native-file-download";
import { fileAssetKey } from "./file-reference-resolution";
import { connectServerUrl } from "./connect-endpoint";
import { legacyNoteDraft, purgePrivateDrafts } from "./legacy-note-draft";
import { NextEditorRecords } from "./next-editor-records";
import { bodySearchWhere, tagSearchWhere } from "./body-search";
import type {
  CollectionAuthorizationOptions,
  CollectionAuthorizationTarget,
  CollectionFile,
  CollectionGateway,
  CollectionSessionSnapshot,
  ConnectionSummary,
  CreateNoteInput,
  EditorCollectionDescription,
  FileListRequest,
  FileReadRequest,
  FileUploadRequest,
  Backlink,
  ImportedNoteDraft,
  LinkTarget,
  MutationOperationOptions,
  DeletedNote,
  DocumentReplacement,
  NoteDocument,
  NoteHistoryReader,
  NoteObservation,
  RenamePreflight,
  TypeDocument,
  TypePackApplyResult
} from "./model";
import type { EditorSyncState } from "./app-state-types";
import { EDITOR_APP_ID } from "./note-history";

// The SDK reserves one quarter for reads, leaving 3 s to await the receipt.
const NOTE_SESSION_TIMEOUT_MS = 4000;

type CollectionOperation = CollectionDescription["operations"][number];

/** Editor operations a native v2 capability grants. Type documents are written
 * create-only or revision-guarded through `resources`; type packs install
 * through the SDK's guarded `typePacks` plan/apply. The replica checks every
 * actual operation; this map only shapes the UI. */
const CAPABILITY_OPERATIONS: Readonly<Record<string, readonly CollectionOperation[]>> = {
  "collection.read": ["describe", "changes", "read", "query", "validate", "read_type"],
  "records.create": ["create"],
  "records.edit": ["update", "rename"],
  "records.delete": ["delete"],
  "definitions.manage": ["create_type", "update_type", "assess_type_pack", "apply_type_pack"]
};

const INSTALLED_BY = "dev.mdbase.editor";
/** Reviewed plans kept for apply, newest last. */
const PLAN_MEMORY = 8;
const RECEIPT_TIMEOUT_MS = 30_000;
const DOWNLOAD_STALL_MS = 45_000;
/** The replica holds a history read for up to 5 minutes while it indexes the log on first use. */
const HISTORY_TIMEOUT_MS = 330_000;
/** Referring records per backlinks page; record views carry no body. */
const FILE_PAGE_SIZE = 500;
const BACKLINKS_PAGE = 500;
/** The replica caps a query page at 1,000 rows and may return a smaller page to fit its byte budget. */
const SEARCH_PAGE = 1_000;
const BACKLINKS_ATTEMPTS = 3;
/** Links per resolve_links request (the replica's bound). */
const RESOLVE_LINKS_BATCH = 512;

/** Production scopes belong to the SDK, for both cloud copies and Private
 * collections. Isolated tests may supply their own fenced scope actions. */
export type EditorScopeActions = Pick<Mdbase, "chooseAnother" | "reauthorize" | "select" | "forget">
  & Partial<Pick<Mdbase, "getSnapshot" | "subscribe" | "requestAccess">>;

/** One borrowed collection. People access exists only when the SDK supplies its
 * scoped client; document access never implies metadata permission. */
export type EditorConnection = Pick<MdbaseApplicationConnection, "id" | "displayName" | "generation" | "records" | "files" | "isCurrent">
  & { readonly people?: MdbaseApplicationConnection["people"] };

/** The editor's collection gateway over one borrowed public SDK connection.
 * The root follows SDK lifecycle, selection and readiness; this adapter never
 * closes the client, never retries a write under a fresh identity, and stops
 * at every await once the original connection is no longer current. */
export class NativeEditorGateway implements CollectionGateway {
  private readonly client: MdbaseClient;
  private readonly records: NextEditorRecords;
  private readonly listeners = new Set<(snapshot: CollectionSessionSnapshot) => void>();
  private disposed = false;
  private membershipDowngrade = false;
  private readonly stops: Array<() => void> = [];
  private readonly scopeLifetime = new AbortController();
  private readonly accountNames = new Map<string, string>();
  private readonly plans = new Map<string, TypePackPlan>();

  /** `declaration` is the bundled app declaration; with it the summary reports
   * declared capabilities this grant lacks, for the "update access" prompts. */
  constructor(
    private readonly application: EditorScopeActions,
    private readonly connection: EditorConnection,
    private readonly declaration?: MdbaseApplicationDeclaration
  ) {
    this.client = connection.records;
    // Relay grants and work before connecting use their own file authority.
    const request = application.requestAccess;
    if (request && application.getSnapshot?.().phase.kind !== "unsynced" && this.entry()?.kind !== "private") {
      this.requestAttachmentAccess = async () => {
        this.check();
        if (this.role() === "viewer" || !fileGrant(this.client.hello)?.actions.includes("add")) return "declined";
        const result = await request({ files: ["add"] }, {
          reason: t`Editor adds the files you choose to this collection.`, signal: this.scopeLifetime.signal
        });
        this.check();
        if (result.status === "granted") return result.actions.includes("add") ? "granted" : "declined";
        if (result.status === "declined" || result.status === "cancelled") return result.status;
        // The request ended without an answer: the caller reports that it failed.
        throw new Error("The attachment access request was not answered.");
      };
    }
    if (connection.id !== this.client.collection) throw new Error(t`The editor requires its original SDK collection client.`);
    if (this.isPrivate()) purgePrivateDrafts(connectServerUrl(), connection.id);
    this.records = new NextEditorRecords(this.client, () => this.current());
    let membership = this.membershipRole();
    this.membershipDowngrade = membership === "viewer";
    let fingerprint = this.current() ? JSON.stringify(this.sessionSnapshot()) : undefined;
    const changed = () => {
      if (!this.current()) return;
      // A Connect downgrade can arrive before signed policy. Once policy has
      // caught up, native status also owns upgrades of this open collection.
      if (this.client.hello.grant.role === "viewer") this.membershipDowngrade = false;
      const snapshot = this.sessionSnapshot();
      const next = JSON.stringify(snapshot);
      if (next === fingerprint) return;
      fingerprint = next;
      for (const listener of [...this.listeners]) listener(snapshot);
    };
    this.stops.push(this.client.onStatus(changed));
    const stop = this.application.subscribe?.(() => {
      const next = this.membershipRole();
      if (next !== membership) {
        membership = next;
        this.membershipDowngrade = next === "viewer";
      }
      changed();
    });
    if (stop) this.stops.push(stop);
    const people = connection.people;
    if (people) this.peopleDirectory = async (options: { signal?: AbortSignal } = {}) => {
      const directory = await people.directory({ members: "omit", signal: this.signal(options.signal) });
      this.check();
      for (const person of [directory.account, ...(directory.members ?? [])])
        if (person.accountId) this.accountNames.set(person.accountId, person.name);
      return directory;
    };
  }

  readonly requestAttachmentAccess?: CollectionGateway["requestAttachmentAccess"];

  /** Absent when the scope supplies no people client (including custom test adapters). */
  readonly peopleDirectory?: CollectionGateway["peopleDirectory"];

  /** Retire this scope. The borrowed client stays open for its SDK owner. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.scopeLifetime.abort("The editor collection scope was retired");
    for (const stop of this.stops) stop();
    this.records.dispose();
    const snapshot = this.sessionSnapshot();
    for (const listener of [...this.listeners]) listener(snapshot);
    this.listeners.clear();
  }

  sessionSnapshot(): CollectionSessionSnapshot {
    if (!this.current()) return { status: "unselected", connections: [] };
    const connection = this.summary();
    return { status: "ready", connection, connections: [connection] };
  }

  async startSession(): Promise<CollectionSessionSnapshot> { return this.sessionSnapshot(); }

  onSessionChange(listener: (snapshot: CollectionSessionSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.sessionSnapshot());
    return () => { this.listeners.delete(listener); };
  }

  selectConnection(collectionId: string): ConnectionSummary {
    if (collectionId !== this.connection.id || !this.current()) throw new Error(t`The selected collection is not ready.`);
    return this.summary();
  }

  /** The SDK's own sync state: its write ledger keeps changes on this device
   * while the collection can't be reached; the application's sync summary (or,
   * for a Private collection, the client's link) reports being offline. The
   * app's unsynced collection (work before connecting) never syncs: a local
   * confirmation is final, and it is saved only in this browser. */
  syncState(): EditorSyncState {
    if (!this.current()) return "synced";
    const phase = this.application.getSnapshot?.().phase;
    if (phase?.kind === "unsynced" && phase.collectionId === this.connection.id) return "unsynced";
    const { saveState } = this.client.ledger.getSnapshot();
    if (saveState === "rejected" || saveState === "saved_on_device") return saveState;
    const sync = phase?.kind === "ready" && phase.collectionId === this.connection.id ? this.application.getSnapshot?.().sync : null;
    return sync?.connection === "offline" || sync?.health === "unreachable" || this.client.status.connection === "offline" || this.client.link !== "open" ? "offline" : "synced";
  }

  onSyncState(listener: () => void): () => void {
    const stops = [this.client.ledger.subscribe(listener), this.client.onStatus(listener), this.client.onLink(listener),
      this.application.subscribe?.(listener)];
    return () => { for (const stop of stops) stop?.(); };
  }

  /** Browser apps reach a collection through relay or hosted access only; the
   * SDK reports browser direct access as unsupported at launch, so the editor
   * shows no "this computer" control rather than a prompt that cannot work. */
  async checkDirectAccess(): Promise<ConnectionSummary | null> { return null; }
  async requestDirectAccess(): Promise<ConnectionSummary | null> { return null; }

  async authorize(target: CollectionAuthorizationTarget, options: CollectionAuthorizationOptions = {}): Promise<void> {
    const request = options.signal ? { signal: options.signal } : {};
    if (target === "choose") await this.application.chooseAnother(request);
    else if (target === "selected") await this.application.reauthorize(request);
    else await this.application.select(target.collectionId, request);
  }

  async forgetConnection(collectionId: string): Promise<void> {
    await this.application.forget(collectionId);
  }

  async describe(): Promise<EditorCollectionDescription> {
    const signal = this.signal();
    const full = await this.client.describe({ definitions: true, signal }).catch((error: unknown) => {
      // Older replicas, or catalogs over the replica's describe budget, still
      // open with names only; schema-driven features then stay off.
      if (isMdbaseError(error) && (error.code === "upgrade_required" || error.code === "too_large")) return undefined;
      throw error;
    });
    this.check();
    const described = full ?? await this.client.describe({ signal });
    this.check();
    let { settings } = described;
    if (settings === null) {
      settings = await this.describeLegacyTypesFolder(described, signal);
      this.check();
    }
    const versions = new Map(described.types.map((type) => [type.name, type.version]));
    return {
      protocolVersion: 1,
      collectionId: this.connection.id,
      displayName: this.connection.displayName,
      specVersion: described.specVersion,
      operations: this.operations(),
      // Native change cursors are opaque; observe() owns the watch position.
      changeCursor: 0,
      configuration: { settings },
      ...(full ? {} : { typing: "names_only" as const }),
      types: described.types.map(typeDescriptor),
      contracts: described.contracts.map((contract) => {
        const schemas = contract.schemas;
        const bindingSchema = jsonObject(schemas?.binding_schema);
        return {
          contractType: "record" as const,
          id: contract.id,
          version: contract.version,
          digest: contract.digest,
          schema: jsonObject(schemas?.record_schema) ?? {},
          ...(bindingSchema ? { bindingSchema } : {}),
          implementations: described.types.flatMap((type) => type.implements
            .filter((implementation) => implementation.contract === contract.id && implementation.version === contract.version)
            .map((implementation) => ({
              typeName: type.name,
              typePath: type.path,
              // Names-only describes carry no versions; 0 never reads as current.
              typeVersion: full ? versions.get(type.name) ?? 1 : 0,
              digest: implementation.digest ?? "",
              fields: implementation.fields,
              ...(implementation.binding === undefined ? {} : { binding: implementation.binding as JsonObject })
            })))
        };
      })
    };
  }

  /** Older replicas report null settings even though they validate mdbase.yaml.
   * Read only the field the Editor needs to display from that same resource. */
  private async describeLegacyTypesFolder(described: Awaited<ReturnType<MdbaseClient["describe"]>>, signal: AbortSignal) {
    if (!described.specVersion || described.issues.some(({ code }) => code === "invalid_config" || code === "invalid_timezone")) return null;
    const resource = await this.client.resources.get("mdbase.yaml", { signal }).catch((error: unknown) => {
      if (!isMdbaseError(error)) throw error;
      return null;
    });
    if (resource?.text === undefined) return null;
    const config = parseDocument(resource.text);
    if (config.errors.length || !isMap(config.contents)) return null;
    const node = config.get("settings", true);
    if (node === undefined) return { types_folder: "_types" };
    const settings = isAlias(node) ? node.resolve(config) : node;
    if (!isMap(settings)) return null;
    const folder = settings.get("types_folder", true);
    if (folder === undefined) return { types_folder: "_types" };
    const value = isAlias(folder) ? folder.resolve(config) : folder;
    if (!isScalar(value) || typeof value.value !== "string") return null;
    return { types_folder: value.value.replace(/^\/+|\/+$/g, "") };
  }

  async queryContract(contract: DataContractSelector, options: { signal?: AbortSignal } = {}): Promise<Array<{ path: string; values: JsonObject }>> {
    const signal = this.signal(options.signal);
    const records: Array<{ path: string; values: JsonObject }> = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await this.client.queryContract({ id: contract.id, version: contract.version }, { pageSize: 128, signal, ...(cursor ? { cursor } : {}) });
      this.check();
      for (const record of result.records) {
        const projection = contract.type
          ? record.implementations.find((implementation) => implementation.typeName === contract.type)
          : record.implementations.length === 1 ? record.implementations[0] : undefined;
        const path = result.page.records.find((view) => view.id === record.id)?.path;
        if (projection && path) records.push({ path, values: projection.fields });
      }
      cursor = result.page.cursor;
      if (cursor) {
        if (cursors.has(cursor)) throw new Error(t`The collection repeated a query page.`);
        cursors.add(cursor);
      } else if (!result.page.complete) throw new Error(t`The collection did not return every record for this contract.`);
    } while (cursor);
    return records;
  }

  observe(): NoteObservation {
    this.check();
    return new NativeNoteObservation(this.client, () => this.current());
  }

  searchBodies(term: string, options: { signal?: AbortSignal } = {}): Promise<string[]> {
    return this.matchingPaths(bodySearchWhere(term), options.signal);
  }

  searchTag(tag: string, options: { signal?: AbortSignal } = {}): Promise<string[]> {
    return this.matchingPaths(tagSearchWhere(tag), options.signal);
  }

  /** Every page of the paths matching `where`. */
  private async matchingPaths(where: string, outer: AbortSignal | undefined): Promise<string[]> {
    const signal = this.signal(outer);
    const paths: string[] = [];
    let complete = false;
    const onReset = () => {
      this.check();
      paths.length = 0;
      complete = false;
    };
    for await (const page of this.client.pages({ where, limit: SEARCH_PAGE }, { signal, onReset })) {
      this.check();
      for (const record of page.records) paths.push(record.path);
      complete = page.complete && !page.cursor;
    }
    if (!complete) throw new Error(t`The collection did not return a complete list of notes.`);
    return paths;
  }

  /** Every page of one backlinks answer. A local change between pages ends
   * that answer (`cursor_stale`); the contract says to start again, which is
   * bounded here so a constantly changing collection still fails visibly. */
  async backlinks(path: string, options: { signal?: AbortSignal } = {}): Promise<Backlink[]> {
    const signal = this.signal(options.signal);
    for (let attempt = 1; ; attempt++) {
      const paths: Backlink[] = [];
      let cursor: string | undefined;
      try {
        do {
          const page = await this.client.backlinks({ path }, { limit: BACKLINKS_PAGE, signal, ...(cursor ? { cursor } : {}) });
          this.check();
          if (!page.complete) throw new Error(t`The collection did not return a complete list of notes.`);
          for (const backlink of page.backlinks) {
            const fields = backlink.links.flatMap((link) => link.field ? [link.field] : []);
            paths.push({ path: backlink.record.path, fields: [...new Set(fields)] });
          }
          cursor = page.cursor;
        } while (cursor);
        return paths;
      } catch (error) {
        if (attempt < BACKLINKS_ATTEMPTS && isMdbaseError(error, "invalid_request") && error.reason === "cursor_stale") continue;
        throw error;
      }
    }
  }

  /** A note's kept versions. History is read by record, so each read finds the
   * note's record from its current path first. */
  readonly noteHistory: NoteHistoryReader = {
    list: async (path, { before, signal: outer } = {}) => {
      const signal = this.signal(outer, HISTORY_TIMEOUT_MS);
      const { id } = await this.client.get({ path }, { signal });
      const history = await this.client.history.list(id, { ...(before === undefined ? {} : { before }), signal });
      this.check();
      // A local app-runtime write may have no grant to supply the app name.
      // The paired account and device together identify this installation.
      const signIn = this.application.getSnapshot?.().signIn;
      if (signIn?.state !== "paired" || !signIn.accountId) return history;
      return {
        ...history,
        versions: history.versions.map((version) => version.app === undefined && version.source === "api"
          && version.deviceKind === "app_runtime" && version.author.device === signIn.deviceId
          && version.author.account === signIn.accountId ? { ...version, app: EDITOR_APP_ID } : version)
      };
    },
    version: async (path, seq, { signal: outer } = {}) => {
      const signal = this.signal(outer, HISTORY_TIMEOUT_MS);
      const { id } = await this.client.get({ path }, { signal });
      const { document } = await this.client.history.version(id, seq, { signal });
      this.check();
      return document;
    }
  };

  async resolveLinks(from: string, links: readonly string[], options: { signal?: AbortSignal } = {}): Promise<LinkTarget[]> {
    const signal = this.signal(options.signal);
    const targets: LinkTarget[] = [];
    for (let start = 0; start < links.length; start += RESOLVE_LINKS_BATCH) {
      const page = await this.client.resolveLinks(from, links.slice(start, start + RESOLVE_LINKS_BATCH), { signal });
      this.check();
      if (!page.complete) throw new Error(t`Search is incomplete.`);
      for (const resolution of page.resolutions) {
        switch (resolution.kind) {
          case "record": targets.push({ kind: "note", path: resolution.path! }); break;
          case "file": targets.push({ kind: "file", path: resolution.path! }); break;
          case "ambiguous": targets.push({ kind: "ambiguous", candidates: resolution.candidates ?? [] }); break;
          case "not_found": targets.push({ kind: "missing" }); break;
          case "invalid": targets.push({ kind: "invalid" }); break;
        }
      }
    }
    return targets;
  }

  async mostRecentNote(): Promise<string | undefined> {
    const result = await this.client.query({ order_by: [{ field: "file.mtime", direction: "desc" }], limit: 1 }, { signal: this.signal() });
    this.check();
    return result.records[0]?.path;
  }

  read(path: string, id?: string): Promise<NoteDocument> { return this.records.read(path, id); }

  async listFiles({ signal, onProgress }: FileListRequest = {}): Promise<CollectionFile[]> {
    const current = this.signal(signal);
    const files: CollectionFile[] = [];
    const ids = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const page = await this.connection.files.listPage({ limit: FILE_PAGE_SIZE, signal: current, ...(cursor ? { cursor } : {}) });
      this.check();
      for (const file of page.files) {
        if (ids.has(file.id)) throw new Error(t`The collection listed a file twice.`);
        ids.add(file.id);
        files.push(collectionFile(file));
      }
      if (page.complete) {
        if (page.files.length === FILE_PAGE_SIZE && !page.cursor) {
          console.warn("The runtime returned a full final file page. The file inventory may be incomplete.");
        }
        break;
      }
      cursor = page.cursor;
      if (!cursor) throw new Error(t`The collection did not return every file.`);
      if (cursors.has(cursor)) throw new Error(t`The collection repeated a file page.`);
      cursors.add(cursor);
      onProgress?.({ files: [...files], complete: false });
    }
    onProgress?.({ files: [...files], complete: true });
    return files;
  }

  async readFile(file: CollectionFile, { signal, onProgress }: FileReadRequest = {}): Promise<Blob> {
    const bytes = await this.withFileSelection(file, this.signal(signal), onProgress, downloadNativeFile);
    return new Blob([bytes as BlobPart]);
  }

  /** Files beyond the preview limit can take minutes, so the download has no
   * overall deadline. It fails only when the source sends nothing for 45 s;
   * time spent in `write` does not count. */
  async downloadFile(file: CollectionFile, write: (chunk: Uint8Array) => Promise<void>, { signal, onProgress }: FileReadRequest): Promise<void> {
    this.check();
    signal?.throwIfAborted();
    const stalled = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resetDeadline = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stalled.abort(), DOWNLOAD_STALL_MS);
    };
    resetDeadline();
    try {
      await this.withFileSelection(file, signal ? AbortSignal.any([signal, stalled.signal]) : stalled.signal, onProgress,
        (...args) => streamNativeFile(...args, async chunk => {
          clearTimeout(timer);
          await write(chunk);
          resetDeadline();
        }));
    } catch (error) {
      if (stalled.signal.aborted && !signal?.aborted)
        throw new EditorGatewayError({ code: "unavailable", recovery: "none", message: t`The download stopped receiving data. Try again.` });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async withFileSelection<T>(file: CollectionFile, signal: AbortSignal, onProgress: FileReadRequest["onProgress"],
    read: (...args: Parameters<typeof downloadNativeFile>) => Promise<T>
  ): Promise<T> {
    const current = AbortSignal.any([signal, this.scopeLifetime.signal]);
    if (file.confirmedSeq === undefined)
      throw new Error(t`This file has no native confirmation metadata. Reload its preview.`);
    const key = fileAssetKey(file);
    const selected: NativeFileSelection = {
      id: file.fileId, path: file.path, digest: file.revision, size: file.size,
      contentProfile: file.contentProfile, confirmedSeq: file.confirmedSeq
    };
    // Selection/inventory effects abort the caller's request. Also fence scalar
    // mutation and every settlement against this original borrowed scope.
    const isCurrent = () => this.current() && !current.aborted && fileAssetKey(file) === key;
    const check = () => {
      if (!isCurrent()) throw new EditorGatewayError({ code: "cancelled", recovery: "none", message: t`This file selection is no longer current.` });
    };
    check();
    try {
      const result = await read({
        downloadStream: (ref, options) => this.connection.files.downloadStream(ref, {
          ...options,
          ...(onProgress ? { onProgress: (progress: wire.TransferProgress) => {
            if (isCurrent()) onProgress({ phase: "downloading", transferredBytes: progress.done, totalBytes: progress.total });
          } } : {})
        })
      }, selected, { signal: current, isCurrent });
      check();
      return result;
    } catch (error) {
      check();
      throw error;
    }
  }

  async uploadFile(path: string, source: MdbaseFileSource, { signal, onProgress, transferId }: FileUploadRequest = {}): Promise<CollectionFile> {
    await this.checkWritable();
    this.check();
    signal?.throwIfAborted();
    // Unknown/older grants stay closed. The native replica checks folder scope
    // and every actual operation; this UI gate never grants authority.
    if (!this.connection.files.grant?.actions.includes("add"))
      throw unsupported(t`Attaching files is not available for this collection in mdbase editor yet.`);
    const bytes = ArrayBuffer.isView(source)
      ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : source;
    const mutationId = uuidv7();
    // Only the caller cancels the SDK transfer. The Editor can stop waiting
    // while the original mutation continues on the replica.
    const idle = new AbortController();
    const current = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
    let timer: ReturnType<typeof setTimeout>;
    const resetDeadline = () => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(new DOMException("Upload stalled", "TimeoutError")), 45_000);
    };
    resetDeadline();
    let lastProgress: wire.TransferProgress | undefined;
    let waiting = true;
    let rejectAbort!: (error: MdbaseError) => void;
    const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
    void aborted.catch(() => {});
    const onAbort = () => rejectAbort(new EditorGatewayError({
      code: "outcome_unknown", recovery: "resolve_outcome", message: t`The file upload outcome is unknown.`
    }, { mutationId, cause: current.reason }));
    current.addEventListener("abort", onAbort, { once: true });
    // The SDK can still be cleaning up a submitted transfer after its signal
    // aborts. Bound the UI's wait and preserve the original mutation identity.
    const settle = <T>(operation: Promise<T>) => Promise.race([operation, aborted]);
    try {
      const write = await settle(this.connection.files.upload(path, bytes, {
        signal, mutationId,
        ...(transferId ? { transferId } : {}),
        onProgress: progress => {
          if (!waiting || current.aborted || !this.current()) return;
          if (!lastProgress || progress.phase !== lastProgress.phase || progress.done > lastProgress.done) {
            lastProgress = progress;
            resetDeadline();
          }
          onProgress?.({ phase: "uploading", transferredBytes: progress.done, totalBytes: progress.total });
        }
      }));
      try {
        this.check();
        const receipt = await settle(this.client.awaitReceipt(write.mutationId, { timeoutMs: RECEIPT_TIMEOUT_MS, signal: current }));
        this.check();
        if (receipt.mutation !== write.mutationId || receipt.state !== "confirmed" || receipt.status !== "applied"
          || (receipt.conflicts?.length ?? 0) !== 0 || receipt.published === "publishing" || receipt.published === "not_published")
          throw new EditorGatewayError({ code: "outcome_unknown", recovery: "resolve_outcome", message: t`This file upload is not confirmed. Resolve its original operation before trying again.` });
        const file = await settle(this.connection.files.get(write.fileId, { signal: current }));
        this.check();
        if (file.id !== write.fileId || file.confirmedSeq !== receipt.seq || file.hold || file.state === "pending_upload")
          throw new EditorGatewayError({ code: "outcome_unknown", recovery: "resolve_outcome", message: t`The current file does not confirm this upload. Resolve its original operation before trying again.` });
        return collectionFile(file);
      } catch (error) {
        // Receipt/readback/currentness failures retain the original mutation ID.
        const Problem = error instanceof MdbaseError && !(error instanceof EditorGatewayError) ? MdbaseError : EditorGatewayError;
        throw new Problem(error instanceof MdbaseError ? error.toProblem()
          : { code: "outcome_unknown", recovery: "resolve_outcome", message: t`The file upload outcome is unknown.` },
        { mutationId: write.mutationId, cause: error });
      }
    } finally {
      waiting = false;
      clearTimeout(timer!);
      current.removeEventListener("abort", onAbort);
    }
  }

  async openNote(path: string, id?: string, draft?: ImportedNoteDraft) {
    this.check();
    const server = connectServerUrl();
    const isPrivate = this.isPrivate();
    const legacy = isPrivate || draft ? undefined : legacyNoteDraft(server, this.connection.id, path);
    const importDraft = draft ?? (legacy?.draft && !legacy.matches(await this.read(path)) ? legacy.draft : undefined);
    const room = this.operations().includes("update") && this.client.hello.features.includes("room-v1") && this.syncState() !== "offline"
      ? await import("./note-room") : undefined;
    const lease = await this.client.records.open(id ?? { path }, {
      room: room?.liveRooms, autosave: { idleMs: 650 }, requireLive: true, timeoutMs: NOTE_SESSION_TIMEOUT_MS,
      signal: this.scopeLifetime.signal,
      ...(isPrivate ? {} : { checkpoint: { scope: `mdbase-editor:${server}`, importDraft } })
    });
    try {
      this.check();
      legacy?.finish(lease.session.getSnapshot(), !!importDraft);
      if (!room) return lease;
      const roomEditor = new room.NoteRoom(lease, this.client, id => this.accountNames.get(id));
      const stop = roomEditor.watchSaves(NOTE_SESSION_TIMEOUT_MS);
      const released = new AbortController();
      const signal = AbortSignal.any([this.scopeLifetime.signal, released.signal]);
      signal.addEventListener("abort", stop, { once: true });
      return { session: lease.session, roomEditor, signal, release() { released.abort(); lease.release(); } };
    } catch (error) { lease.release(); throw error; }
  }

  async create(input: CreateNoteInput): Promise<NoteDocument> { await this.checkWritable(); return this.records.create(input); }
  async duplicate(document: NoteDocument, destination: string, id: string): Promise<NoteDocument> { await this.checkWritable(); return this.records.duplicate(document, destination, id); }
  async restore(document: DeletedNote): Promise<NoteDocument> { await this.checkWritable(); return this.records.restore(document); }
  async update(base: NoteDocument, change: MdbaseRecordChange): Promise<NoteDocument> { await this.checkWritable(); return this.records.update(base, change); }
  async updateProperties(path: NoteLocation, patch: JsonObject, revision: string): Promise<NoteDocument> { await this.checkWritable(); return this.records.updateProperties(path, patch, revision); }
  async updateDocument(path: NoteLocation, document: string, revision: string): Promise<NoteDocument> { await this.checkWritable(); return this.records.updateDocument(path, document, revision); }
  async updateDocuments(changes: DocumentReplacement[]): Promise<NoteDocument[]> { await this.checkWritable(); return this.records.updateDocuments(changes); }

  async preflightRename(from: NoteLocation, to: string): Promise<RenamePreflight> {
    const result = await this.records.preflightRename(from, to);
    const affectedPaths = uniquePaths(result.rewrites);
    const brokenPaths = uniquePaths(result.broken);
    return {
      affectedPaths,
      warnings: brokenPaths.map((path) => t`A link in ${path} will stay broken.`),
      operation: { from: from.path, to, dryRun: true, wouldRename: true, referencesAffected: result.rewrites.map((rewrite) => ({ path: rewrite.path, ...(rewrite.field ? { field: rewrite.field } : {}) })) }
    };
  }

  async rename(from: NoteLocation, to: string, updateRefs = true, options: MutationOperationOptions = {}): Promise<NoteDocument> {
    await this.checkWritable();
    return this.records.rename(from, to, updateRefs, options.signal);
  }

  async delete(path: NoteLocation, revision: string, options: MutationOperationOptions = {}): Promise<string> {
    await this.checkWritable();
    return this.records.delete(path, revision, options.signal);
  }

  pendingNoteMutations(): readonly PendingMutationSummary[] {
    return this.records.pendingMutations().map((pending) => ({
      requestId: pending.mutationId,
      operation: pending.operation,
      fingerprint: pending.recordIds.join(","),
      status: "outcome_unknown",
      createdAt: pending.createdAt
    }));
  }

  recoverNoteMutation(requestId: string): Promise<NoteDocument | undefined> { return this.records.recover(requestId); }

  async validate(path: string): Promise<MdbaseDiagnostic[]> {
    const validations = await this.client.validate({ refs: [{ path }], signal: this.signal() });
    this.check();
    return validations.flatMap((validation) => validation.issues.map((issue) => ({
      severity: issue.severity,
      code: issue.code,
      message: issue.message,
      path: validation.path,
      tier: issue.tier,
      ...(issue.location ? { location: issue.location } : {}),
      ...(issue.typeName ? { type: issue.typeName } : {})
    })));
  }

  async readType(name: string): Promise<TypeDocument> {
    const signal = this.signal();
    const type = (await this.client.describe({ signal })).types.find((candidate) => candidate.name === name);
    this.check();
    if (!type) throw new EditorGatewayError({ code: "not_found", recovery: "refresh", message: t`The type ${name} is not defined in this collection.` });
    const resource = await this.client.resources.get(type.path, { signal });
    this.check();
    if (resource.text === undefined) throw unsupported(t`The collection did not return this type definition's source.`);
    return { name: type.name, path: resource.path, revision: resource.revision, document: resource.text };
  }

  /** Core derives the name and `<types_folder>/<name>.md` path; the write is
   * create-only, so a concurrent creator of the same type loses with conflict. */
  async createType(document: string): Promise<TypeDocument> {
    await this.checkWritable();
    const signal = this.signal();
    const created = await this.client.createType(document, { signal });
    this.check();
    await this.confirmed(created.write.mutationId, signal, "type");
    return this.typeAt(created.path, document, signal);
  }

  /** Guarded by the reviewed revision: an edit made elsewhere since it was
   * opened is refused as a conflict, never overwritten. */
  async updateType(current: TypeDocument, source: string): Promise<TypeDocument> {
    await this.checkWritable();
    const signal = this.signal();
    const write = await this.client.resources.put(current.path, source, { baseRevision: current.revision, signal });
    this.check();
    await this.confirmed(write.mutationId, signal, "type");
    return this.typeAt(current.path, source, signal);
  }

  async assessTypePack(provision: TypePackProvision, adoptResources: Record<string, string> = {}): Promise<TypePackAssessment> {
    const plan = await this.client.typePacks.plan(provision, { installedBy: INSTALLED_BY, adopt: adoptResources, signal: this.signal() });
    this.check();
    this.plans.delete(plan.digest);
    this.plans.set(plan.digest, plan);
    for (const digest of [...this.plans.keys()].slice(0, Math.max(0, this.plans.size - PLAN_MEMORY))) this.plans.delete(digest);
    return assessmentOf(plan);
  }

  /** Applies exactly the reviewed plan as one guarded mutation and waits for
   * its receipt; any change since review is refused, never re-planned. */
  async applyTypePack(provision: TypePackProvision, assessment: TypePackAssessment, adoptResources: Record<string, string> = {}): Promise<TypePackApplyResult> {
    await this.checkWritable();
    let plan = this.plans.get(assessment.assessmentDigest);
    if (!plan) {
      plan = await this.client.typePacks.plan(provision, { installedBy: INSTALLED_BY, adopt: adoptResources, signal: this.signal() });
      this.check();
      if (plan.digest !== assessment.assessmentDigest) {
        throw new EditorGatewayError({ code: "conflict", recovery: "refresh", reason: "concurrent_modification", message: t`The collection changed since this setup was reviewed. Review it again.` });
      }
    }
    const signal = this.signal();
    const result = await this.client.typePacks.apply(plan, { signal });
    this.check();
    this.plans.delete(plan.digest);
    if (result.write) await this.confirmed(result.write.mutationId, signal, t`type pack install`);
    return { ...assessmentOf(plan), receipt: result.receipt, cleanupDeferred: false };
  }

  /** Waits for a definition write's receipt; anything short of confirmed and
   * applied is reported, never assumed. */
  private async confirmed(mutationId: string, signal: AbortSignal, subject: string): Promise<void> {
    const receipt = await this.client.awaitReceipt(mutationId, { timeoutMs: RECEIPT_TIMEOUT_MS, signal });
    this.check();
    if (receipt.state === "rejected") throw receipt.problem ? new MdbaseError(receipt.problem) : new Error(t`The ${subject} was rejected.`);
    if (receipt.status === "conflicted") throw new EditorGatewayError({ code: "conflict", recovery: "resolve_conflict", message: t`The ${subject} has a conflict. Resolve it before continuing.` });
    if (receipt.state !== "confirmed") {
      throw new EditorGatewayError({ code: "outcome_unknown", recovery: "resolve_outcome", message: t`The ${subject} is not confirmed yet. Check the collection before trying again.` });
    }
  }

  /** Reads back the confirmed type source and the name Core gives it. */
  private async typeAt(path: string, written: string, signal: AbortSignal): Promise<TypeDocument> {
    const resource = await this.client.resources.get(path, { signal });
    this.check();
    if (resource.text !== written) {
      throw new EditorGatewayError({ code: "conflict", recovery: "refresh", reason: "concurrent_modification", message: t`This type changed after it was saved. Reload it before editing again.` });
    }
    const type = (await this.client.describe({ signal })).types.find((candidate) => candidate.path === path);
    this.check();
    if (!type) throw new EditorGatewayError({ code: "invalid_request", recovery: "fix_request", reason: "invalid_type_definition", message: t`The collection does not read this file as a type definition. Check its name and kind.` });
    return { name: type.name, path, revision: resource.revision, document: resource.text };
  }

  private summary(): ConnectionSummary {
    const missing = this.missingCapabilities();
    return { collectionId: this.connection.id, role: this.role(), displayName: this.connection.displayName, operations: this.operations(), fileActions: this.fileActions(),
      ...(this.isPrivate() ? { private: true as const } : {}),
      ...(missing.length ? { missingCapabilities: missing } : {}) };
  }

  /** Declared capability groups the current grant lacks (SDK-computed). */
  private missingCapabilities(): string[] {
    if (!this.declaration || !this.current() || this.role() === "viewer") return [];
    return [...(effectiveCapabilities(this.declaration, this.connection)?.missing ?? [])];
  }

  private operations(): CollectionOperation[] {
    const viewer = this.role() === "viewer";
    const granted = new Set(this.client.hello.grant.capabilities.filter((capability) => !viewer || capability === "collection.read"));
    return [...new Set(Object.entries(CAPABILITY_OPERATIONS).flatMap(([capability, operations]) => granted.has(capability) ? operations : []))];
  }

  /** Never widened: only an explicit file action in the grant is reported. */
  private fileActions(): string[] {
    const viewer = this.role() === "viewer";
    return (this.connection.files.grant?.actions ?? []).filter((action) => !viewer || action === "list" || action === "read");
  }

  private role(): "owner" | "editor" | "viewer" {
    if (this.membershipDowngrade) return "viewer";
    const hello = this.client.hello;
    // API 1.3 SDKs keep hello.grant current. Remove the membership fallback
    // when Editor's beta.141 SDK/native pin is replaced.
    if (hello.version.minor >= 3) return hello.grant.role;
    return this.membershipRole() ?? hello.grant.role;
  }

  private membershipRole() {
    return this.entry()?.role;
  }

  private isPrivate() {
    const entry = this.entry();
    return entry?.kind === "private" || entry?.mode === "private";
  }

  private entry() {
    return this.application.getSnapshot?.().collections.find((entry) => entry.collectionId === this.connection.id);
  }

  private async checkWritable(): Promise<void> {
    this.check();
    if (this.role() === "viewer") throw new EditorGatewayError({
      code: "forbidden", recovery: "none", reason: "read_only",
      message: t`You have view access, so changes can't be saved.`
    });
  }

  private current(): boolean { return !this.disposed && this.client.link !== "closed" && this.connection.isCurrent(); }

  private check(): void {
    if (!this.current()) throw new EditorGatewayError({ code: "cancelled", recovery: "none", message: t`This collection is no longer open in mdbase editor.` });
  }

  private signal(extra?: AbortSignal, timeoutMs = 45_000): AbortSignal {
    this.check();
    extra?.throwIfAborted();
    return AbortSignal.any([...(extra ? [extra] : []), AbortSignal.timeout(timeoutMs)]);
  }
}

function collectionFile(file: wire.FileView): CollectionFile {
  if (!file.digest.startsWith("sha256:")) throw new Error(t`The collection returned a file without its content digest.`);
  return {
    fileId: file.id,
    path: file.path,
    revision: file.digest,
    contentDigest: file.digest as `sha256:${string}`,
    size: file.size,
    mediaClass: file.media,
    ...(file.mediaType === undefined ? {} : { mediaType: file.mediaType }),
    ...(file.contentProfile === undefined ? {} : { contentProfile: file.contentProfile }),
    confirmedSeq: file.confirmedSeq,
    // Consumers treat an unparsable time as unknown; no time is invented.
    modifiedAt: file.mtime === undefined ? "" : new Date(file.mtime).toISOString()
  };
}

function uniquePaths(values: ReadonlyArray<{ path: string }>): string[] {
  return [...new Set(values.map((value) => value.path))];
}

function unsupported(message: string): MdbaseError {
  return new EditorGatewayError({ code: "invalid_request", recovery: "fix_request", reason: "unsupported", message });
}

function typeDescriptor(type: TypeSummary): EditorCollectionDescription["types"][number] {
  const definition = jsonObject(type.definition);
  const description = definition?.description;
  const collection = jsonObject(definition?.collection);
  const lifecycle = jsonObject(definition?.lifecycle);
  return {
    name: type.name,
    path: type.path,
    ...(type.version === undefined ? {} : { version: type.version }),
    ...(type.revision === undefined ? {} : { revision: type.revision }),
    ...(typeof description === "string" ? { description } : {}),
    ...(definition ? { definition } : {}),
    schema: jsonObject(type.schema) ?? {},
    ...(collection ? { collection } : {}),
    ...(lifecycle ? { lifecycle } : {}),
    extensions: jsonObject(definition?.extensions) ?? {}
  };
}

function jsonObject(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

/** The editor's assessment shape from the SDK plan (no contract setups). */
function assessmentOf(plan: TypePackPlan): TypePackAssessment {
  return {
    status: plan.status,
    applicable: plan.canApply,
    assessmentDigest: plan.digest,
    ...(plan.current ? { current: plan.current } : {}),
    desired: plan.desired,
    resources: plan.resources.map((resource) => ({ ...resource, digest: resource.digest ?? "" })),
    lock: { target: "mdbase.lock.yaml", action: plan.lock.action, digest: plan.lock.digest },
    contractSetups: { choices: [], resources: [] }
  };
}
