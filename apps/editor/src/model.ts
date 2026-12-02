import type { CollectionDescription, DescribeOptions, CollectionFileDescriptor, CollectionTypeDocument, MdbaseFileProgress, MdbaseFileSource, JsonObject, MdbaseDiagnostic, MutationProgress, MdbaseUnavailableReason, RenamePreflightResult, DeletePreflightResult, DirectAccessStatus, RecordDocument, QueryRecord, TypePackProvision, TypePackAssessment } from "./connect-types";

export type TypePackApplyResult = import("./connect-types").TypePackApplyResult;

export type NoteFrontmatter = JsonObject;

/** `names_only`: the native SDK describe has type names, paths and contract
 * bindings but no type schemas/versions or contract schemas/implementation
 * digests. Those fields are then empty and must not drive upgrade decisions. */
export type EditorCollectionDescription = CollectionDescription & { readonly typing?: "names_only" };
/** Native inventory metadata stays exact. Legacy descriptors omit it;
 * absence (including an unknown future profile) never implies Markdown. */
export type CollectionFile = CollectionFileDescriptor
  & Partial<Pick<import("@mdbase-dev/sdk").FileView, "contentProfile" | "confirmedSeq">>;

export interface NoteSummary extends QueryRecord<NoteFrontmatter> {
  frontmatter: NoteFrontmatter;
  effectiveFrontmatter: NoteFrontmatter;
}

export type NoteDocument = RecordDocument<NoteFrontmatter> & {
  /** The native record includes changes that can still be refused at the log head. */
  pendingSync?: true;
};

export type NoteLocation = { path: string; id: string };

export type DeletedNote = NoteDocument & { recordId: string; restoreIntent: string };

export interface DocumentReplacement { path: string; document: string; revision: string }

export interface CollectionSnapshot {
  description: CollectionDescription;
  notes: NoteSummary[];
}

export interface ConnectionSummary {
  role?: "owner" | "editor" | "viewer";
  collectionId: string;
  displayName?: string;
  operations: string[];
  missingCapabilities?: string[];
  authorityKind?: "hosted" | "connector";
  /** A Private (end-to-end encrypted) collection: its content is never kept in
   * plain browser storage outside the SDK. */
  private?: true;
  directAccess?: DirectAccessStatus;
  fileActions?: string[];
}

export type CollectionSessionSnapshot =
  | { status: "unselected"; connections: ConnectionSummary[] }
  | {
      status: "start_failed";
      problem: { message: string; recovery: string };
      connections: ConnectionSummary[];
    }
  | { status: "destroyed"; connections: ConnectionSummary[] }
  | { status: "ready"; connection: ConnectionSummary; connections: ConnectionSummary[] }
  | {
      status: "unavailable";
      collectionId: string;
      reason: MdbaseUnavailableReason;
      connections: ConnectionSummary[];
    };

export type CollectionAuthorizationTarget =
  | "choose"
  | "selected"
  | { collectionId: string };

export type ImportedNoteDraft = NonNullable<import("@mdbase-dev/sdk").RecordCheckpointOptions["importDraft"]>;

export interface CreateNoteInput {
  /** Client-generated record ID (a UUID) for this one creation. Reuse it whenever
   * the creation is retried, even with edited input, until it is confirmed: it
   * names the write's intent, so it lands once, and an edit applies as an update. */
  id?: string;
  title: string;
  body: string;
  path: string;
  type?: string;
  titleField?: string;
  properties: JsonObject;
}

export interface RenamePreflight {
  affectedPaths: string[];
  warnings: string[];
  operation: RenamePreflightResult;
}

export interface DeletePreflight {
  brokenLinkPaths: string[];
  operation: DeletePreflightResult;
}

export interface MutationOperationOptions {
  signal?: AbortSignal;
  onProgress?: (progress: MutationProgress) => void;
}

export type TitleSource =
  | { kind: "frontmatter"; field: string }
  | { kind: "heading" }
  /** No declared title: a filename or readable body line stands in until retitled. */
  | { kind: "path"; title: string };

export interface EditableNote {
  title: string;
  body: string;
  source: TitleSource;
}

export interface NoteListProgress {
  notes: NoteSummary[];
  snapshot?: string;
  structureComplete: boolean;
  complete: boolean;
  total?: number;
  contentComplete?: boolean;
  contentLoaded?: number;
}

export interface NoteIndexResult {
  notes: NoteSummary[];
  snapshot?: string;
}

export interface NoteIndexRequest {
  signal?: AbortSignal;
  onProgress?: (progress: NoteListProgress) => void;
}

export interface NoteContentRequest extends NoteIndexRequest {
  snapshot?: string;
}

export interface FileListProgress {
  files: CollectionFile[];
  complete: boolean;
}

export interface FileListRequest {
  signal?: AbortSignal;
  onProgress?: (progress: FileListProgress) => void;
}

export interface FileReadRequest {
  signal?: AbortSignal;
  onProgress?: (progress: MdbaseFileProgress) => void;
}

export interface FileUploadRequest extends FileReadRequest {
  transferId?: string;
}

/** Where a link written in a note leads, as the collection resolves it. */
export type LinkTarget =
  | { kind: "note"; path: string }
  | { kind: "file"; path: string }
  /** Several notes or files match equally; sorted candidate paths. */
  | { kind: "ambiguous"; candidates: string[] }
  | { kind: "missing" }
  /** Not a link the collection can follow (for example, it leaves the collection). */
  | { kind: "invalid" };

/** A note that links to another. */
export interface Backlink {
  path: string;
  /** The properties holding its links, in the note's order; none when every
   * link is in the note's text. */
  fields: string[];
}

/** Who wrote a note version: the signing device and its account, and the app
 * grant the write went through. */
export interface NoteVersionAuthor {
  /** The all-zero service account when the hosted device signed. */
  account: string;
  device: string;
  grant?: string;
  /** The grant's account, only when the hosted device signed. */
  grantAccount?: string;
}

/** One version of a note that the collection log still keeps. */
export interface NoteVersion {
  /** Its log position: what `NoteHistoryReader.version` reads, and `before` pages past. */
  seq: number;
  /** The writer's capture time (ms). */
  time: number;
  author: NoteVersionAuthor;
  kind: "created" | "edited" | "moved" | "deleted";
  /** The note's path after this version (before it, for a deletion). */
  path: string;
  /** Absent for a deletion. */
  revision?: string;
  /** `external`: an edit made in the folder, outside mdbase. */
  source: "api" | "external";
  /** The signing device's kind, such as `desktop`, `mobile` or `app_runtime`. */
  deviceKind: string;
  /** The grant's app ID. */
  app?: string;
}

/** One page of a note's versions, newest first. */
export interface NoteHistory {
  versions: NoteVersion[];
  /** The lowest log position read. */
  from: number;
  /** When the oldest kept entry was written (ms), if known. */
  fromTime?: number;
  /** Present while older versions may exist: pass it as `before`. */
  next?: number;
}

/** A note's history, read from the collection log by the note's current path. */
export interface NoteHistoryReader {
  /** One page of the note's kept versions, newest first. */
  list(path: string, options?: { before?: number; signal?: AbortSignal }): Promise<NoteHistory>;
  /** The exact text of the note's version at log position `seq`. */
  version(path: string, seq: number, options?: { signal?: AbortSignal }): Promise<string>;
}

export interface CollectionGateway {
  pendingNoteMutations(): readonly import("./connect-types").PendingMutationSummary[];
  /** Undefined only when the exact recovered operation was a confirmed delete. */
  recoverNoteMutation(requestId: string): Promise<NoteDocument | undefined>;
  sessionSnapshot(): CollectionSessionSnapshot;
  startSession(): Promise<CollectionSessionSnapshot>;
  onSessionChange(listener: (snapshot: CollectionSessionSnapshot) => void): () => void;
  selectConnection(collectionId: string): ConnectionSummary;
  checkDirectAccess(): Promise<ConnectionSummary | null>;
  requestDirectAccess(): Promise<ConnectionSummary | null>;
  authorize(
    target: CollectionAuthorizationTarget,
    options?: CollectionAuthorizationOptions
  ): Promise<void>;
  forgetConnection(collectionId: string): void | Promise<void>;
  describe(options?: DescribeOptions): Promise<CollectionDescription>;
  /** Native collections report the account's ID, which history authors carry. */
  peopleDirectory?(options?: { signal?: AbortSignal }): Promise<import("./connect-types").PeopleDirectory & { account: { accountId?: string } }>;
  /** Absent where the gateway serves no history. */
  readonly noteHistory?: NoteHistoryReader;
  /** Every page of one contract/type projection. */
  queryContract?(
    contract: import("./connect-types").DataContractSelector,
    options?: { signal?: AbortSignal }
  ): Promise<Array<{ path: string; values: import("./connect-types").JsonObject }>>;
  /** Absent where sync is not the gateway's to report. */
  syncState?(): import("./app-state-types").EditorSyncState;
  onSyncState?(listener: () => void): () => void;
  observe(): NoteObservation;
  /** Paths of every note whose text, lower-cased, contains `term`: the
   * runtime's `file.body.lower().contains(term)`, answered from its full-text
   * index for a lower-case term of three or more characters. */
  searchBodies(term: string, options?: { signal?: AbortSignal }): Promise<string[]>;
  /** Paths of every note with `tag` or a tag nested under it, among its
   * frontmatter `tags` and inline `#tags`: the runtime's `file.hasTag(tag)`.
   * Record views carry no tags, so this is how inline tags are found. */
  searchTag(tag: string, options?: { signal?: AbortSignal }): Promise<string[]>;
  /** The notes whose links resolve to `path`, from the collection's link
   * index (Core resolution; the note's links to itself excluded). */
  backlinks(path: string, options?: { signal?: AbortSignal }): Promise<Backlink[]>;
  /** Resolve links as written in the note at `from`, one result per link, in
   * order, by the collection's own rules (Core resolution; `from` may be unsaved). */
  resolveLinks(from: string, links: readonly string[], options?: { signal?: AbortSignal }): Promise<LinkTarget[]>;
  mostRecentNote(): Promise<string | undefined>;
  read(path: string): Promise<NoteDocument>;
  listFiles(options?: FileListRequest): Promise<CollectionFile[]>;
  readFile(file: CollectionFile, options?: FileReadRequest): Promise<Blob>;
  /** Write provisional chunks in order. Commit the destination only after this resolves. */
  downloadFile(file: CollectionFile, write: (chunk: Uint8Array) => Promise<void>, options: FileReadRequest): Promise<void>;
  /** Installation collections can ask Connect for optional attachment access. */
  readonly requestAttachmentAccess?: () => Promise<"granted" | "declined" | "cancelled">;
  uploadFile(path: string, source: MdbaseFileSource, options?: FileUploadRequest): Promise<CollectionFile>;
  create(input: CreateNoteInput): Promise<NoteDocument>;
  duplicate(document: NoteDocument, id: string): Promise<NoteDocument>;
  restore(document: DeletedNote): Promise<NoteDocument>;
  /** Revision-checked write of only the changed parts, against `base`. */
  openNote(path: string, id?: string, draft?: ImportedNoteDraft): Promise<import("@mdbase-dev/sdk").RecordLease>;
  update(base: NoteDocument, change: import("./connect-types").MdbaseRecordChange): Promise<NoteDocument>;
  updateProperties(path: string, patch: JsonObject, revision: string): Promise<NoteDocument>;
  updateDocuments(changes: DocumentReplacement[]): Promise<NoteDocument[]>;
  updateDocument(path: string, document: string, revision: string): Promise<NoteDocument>;
  preflightRename(from: string, to: string, revision: string): Promise<RenamePreflight>;
  rename(from: string | NoteLocation, to: string, revision: string, updateRefs?: boolean, options?: MutationOperationOptions): Promise<NoteDocument>;
  preflightDelete(path: string, revision: string): Promise<DeletePreflight>;
  delete(path: string, revision: string, options?: MutationOperationOptions): Promise<string>;
  validate(path: string): Promise<MdbaseDiagnostic[]>;
  readType(name: string): Promise<CollectionTypeDocument>;
  createType(document: string): Promise<CollectionTypeDocument>;
  updateType(document: CollectionTypeDocument, source: string): Promise<CollectionTypeDocument>;
  assessTypePack(
    provision: TypePackProvision,
    adoptResources?: Record<string, string>,
  ): Promise<TypePackAssessment>;
  applyTypePack(
    provision: TypePackProvision,
    assessment: TypePackAssessment,
    adoptResources?: Record<string, string>,
  ): Promise<TypePackApplyResult>;
}

/** Native observation failure: the original SDK error, never a synthesized Connect problem. */
export interface NativeObservationProblem {
  source: "native";
  code: string;
  message: string;
  error: unknown;
}
export type ObservationProblem = import("./connect-types").ConnectProblem | NativeObservationProblem;
export type ObservationOutcome = { ok: true } | { ok: false; problem: ObservationProblem };
/** Presentation subset of watch state; the Connect observer's status satisfies it. */
export type ObservationWatchStatus =
  | { state: "connecting" | "connected" | "closed" }
  | { state: "reconnecting" | "reset_required"; problem: { message: string } };
export interface NoteObservationSnapshot {
  readonly records: readonly QueryRecord<NoteFrontmatter>[];
  readonly state: "loading" | "ready" | "error" | "closed";
  readonly generation: number;
  readonly total?: number;
  readonly problem: ObservationProblem | null;
  readonly watchStatus: ObservationWatchStatus | null;
}
/** Collection changes reported by a native observation. Its reset
 * carries no Connect event cursor or raw wire payload. */
export type NativeCollectionChange =
  | { source: "native"; kind: "record.created" | "record.updated" | "record.deleted"; path: string; revision?: string }
  | { source: "native"; kind: "record.renamed"; from: string; to: string; revision?: string }
  | { source: "native"; kind: "file.changed"; path: string }
  | { source: "native"; kind: "reset" };
export type EditorCollectionChange = import("./connect-types").CollectionChange | NativeCollectionChange;
/** The collection-owned index observation the editor consumes. Implemented by
 * the Connect observer and by the native SDK observation; not a second index. */
export interface NoteObservation {
  readonly ready: Promise<ObservationOutcome>;
  getSnapshot(): NoteObservationSnapshot;
  subscribe(listener: (snapshot: NoteObservationSnapshot, delta: { readonly reason: "page" | "reload" | "changes" | "local" | "status" }) => void): () => void;
  subscribeChanges(listener: (change: EditorCollectionChange) => void): () => void;
  refresh(): Promise<ObservationOutcome>;
  hydrate(): Promise<ObservationOutcome>;
  /** Commit only after the write succeeds; a later reread retires a committed overlay. */
  optimistic(upserts: readonly QueryRecord<NoteFrontmatter>[], removed?: readonly string[]): { commit(): void; rollback(): void };
  close(): void;
}

export interface CollectionAuthorizationOptions {
  signal?: AbortSignal;
  presentation?: "redirect" | "popup";
}

export type TypeDocument = CollectionTypeDocument;
