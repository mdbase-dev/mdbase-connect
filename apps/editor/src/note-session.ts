import { isMdbaseError } from "@mdbase-dev/sdk";
import { t } from "@lingui/core/macro";
import { MdbaseConnectError, type CollectionTypeDescriptor, type ConnectOutcome, type JsonObject } from "./connect-types";
import { MdbaseRecordSession } from "./record-session";
import { connectFailure, connectProblem, connectSuccess } from "./connect-types";
import { type MdbaseRecordSessionAdapter } from "./record-session";
import type { CollectionGateway, NoteDocument, TitleSource } from "./model";
import { gatewayError } from "./gateway";
import { editableNote, persistedBody, titlePatch } from "./note";
import type { RecoveryDraft } from "./draft-recovery";

export type SaveState = "saved" | "waiting" | "saving" | "conflict" | "recovery" | "error";
export type NoteActivity = "saving" | "properties" | "renaming" | "moving" | "deleting" | "validating";

export interface Draft {
  title: string;
  body: string;
  source: TitleSource;
}

export const AUTOSAVE_IDLE_MS = 650;

let editorSessionSequence = 0;

/**
 * The editor's view of one open note. The SDK record session owns the write
 * queue, revision checks, conflicts and recovery; the note session projects
 * its Markdown into the editor's title/body draft and back.
 */
export class NoteSession {
  readonly editorSessionKey: string;
  readonly record: MdbaseRecordSession<NoteDocument>;
  draft: Draft;
  activity?: NoteActivity;
  activityDetail?: string;
  mutationController?: AbortController;
  mutationCancellable?: boolean;
  error?: string;
  recoveryDraft?: RecoveryDraft;
  recoveryError?: string;
  /** Staged tombstone: set when deletion starts, cleared if it fails. */
  deleted?: boolean;
  /** An earlier version is being written over the note; the editor takes no typing meanwhile. */
  restoring?: boolean;
  /** Current destination of an externally moved note whose old text is still open. */
  movedTo?: string;
  /** How many times the record session replaced the text itself; an editor showing the note takes each in whole. */
  replaced = 0;

  constructor(
    document: NoteDocument,
    private readonly types: () => CollectionTypeDescriptor[],
    adapter: MdbaseRecordSessionAdapter<NoteDocument>,
    /** A new note keeps the editor it was written in; every other session gets its own. */
    editorSessionKey = `note-editor-${++editorSessionSequence}`
  ) {
    this.editorSessionKey = editorSessionKey;
    this.record = new MdbaseRecordSession(document, adapter, { autosave: { idleMs: AUTOSAVE_IDLE_MS } });
    this.draft = editableNote(document, types());
  }

  get document(): NoteDocument {
    return this.record.snapshot.record;
  }

  get remoteDocument(): NoteDocument | undefined {
    return this.record.snapshot.remote ?? undefined;
  }

  get pendingRequestId(): string | undefined {
    return this.record.snapshot.pendingRequestId;
  }

  /** Deleted by another app or device; the session keeps the last text it had. */
  get deletedElsewhere(): boolean {
    return this.record.snapshot.state === "deleted";
  }

  get saveState(): SaveState {
    const { state } = this.record.snapshot;
    return state === "unsaved" ? "waiting" : state === "deleted" ? "saved" : state;
  }

  edit(draft: Draft): void {
    this.draft = draft;
    this.record.setBody(persistedBody(draft.title, draft.body, draft.source));
    const { frontmatter } = this.record.snapshot;
    const patch = titlePatch(draft.title, draft.source, frontmatter);
    if (!matchesTitlePatch(frontmatter, patch)) this.record.patchFrontmatter(patch);
  }

  /**
   * Re-derive the draft when the record session replaced the text itself
   * (an adopted remote version, "Use latest", discard). Returns whether it did.
   */
  reproject(): boolean {
    if (this.projects(this.draft)) return false;
    const snapshot = this.record.snapshot;
    this.draft = editableNote({ ...snapshot.record, body: snapshot.body, frontmatter: snapshot.frontmatter }, this.types());
    return true;
  }

  /** Whether the draft's Markdown and title field match the record session's text. */
  private projects(draft: Draft): boolean {
    const snapshot = this.record.snapshot;
    if (persistedBody(draft.title, draft.body, draft.source) !== snapshot.body) return false;
    return matchesTitlePatch(snapshot.frontmatter, titlePatch(draft.title, draft.source, snapshot.frontmatter));
  }
}

function matchesTitlePatch(frontmatter: JsonObject, patch: JsonObject): boolean {
  return Object.entries(patch).every(([key, value]) => frontmatter[key] === value || JSON.stringify(frontmatter[key]) === JSON.stringify(value));
}

/** Note records through the collection gateway. `guard` wraps each write or recovery. */
export function noteRecordAdapter(
  gateway: Pick<CollectionGateway, "update" | "read" | "recoverNoteMutation" | "pendingNoteMutations">,
  guard: <Result>(operation: () => Promise<Result>) => Promise<Result> = (operation) => operation()
): MdbaseRecordSessionAdapter<NoteDocument> {
  return {
    revision: (note) => note.revision,
    pendingSync: (note) => Boolean(note.pendingSync),
    body: (note) => note.body ?? "",
    frontmatter: (note) => note.frontmatter,
    write: (base, change) => outcome(() => guard(() => gateway.update(base, change))),
    read: (base) => outcome(() => gateway.read(base.path)),
    recover: (requestId) => outcome(() => guard(() => recoveredNote(gateway, requestId))),
    isPending: (requestId) => gateway.pendingNoteMutations().some((pending) => pending.requestId === requestId)
  };
}

/** Note sessions and renames only own update/rename operations, which always
 * produce a document; a delete identity here is an invariant failure. */
export async function recoveredNote(gateway: Pick<CollectionGateway, "recoverNoteMutation">, requestId: string): Promise<NoteDocument> {
  const recovered = await gateway.recoverNoteMutation(requestId);
  if (!recovered) throw new Error(t`The interrupted operation removed this note. No new write was attempted.`);
  return recovered;
}

/** The gateway reports failures as errors; the session expects them as outcomes. */
async function outcome(operation: () => Promise<NoteDocument>): Promise<ConnectOutcome<NoteDocument>> {
  try {
    return connectSuccess(await operation());
  } catch (error) {
    if (error instanceof MdbaseConnectError) return connectFailure(error.problem);
    if (isMdbaseError(error, "not_found")) return connectFailure(connectProblem("file_not_found", gatewayError(error)));
    if (isMdbaseError(error, "outcome_unknown") && error.mutationId) {
      return connectFailure(connectProblem("operation_outcome_unknown", gatewayError(error), {
        operationOutcome: "unknown", details: { request_id: error.mutationId }
      }));
    }
    if (error instanceof Error) return connectFailure(connectProblem("operation_failed", gatewayError(error)));
    throw error;
  }
}

/** Throw a failed session outcome for the editor's error-based command flows. */
export function requireSaved<Value>(result: ConnectOutcome<Value>): Value {
  if (!result.ok) throw new MdbaseConnectError(result.problem);
  return result.value;
}

export function sessionDirty(session: NoteSession): boolean {
  return session.record.snapshot.dirty;
}

/** Owns note-session identity and path changes independently of React renders. */
export class NoteSessionStore {
  private readonly sessions = new Map<string, NoteSession>();
  active?: NoteSession;

  get(path: string): NoteSession | undefined {
    return this.sessions.get(path);
  }

  has(path: string): boolean {
    return this.sessions.has(path);
  }

  set(path: string, session: NoteSession): void {
    this.sessions.set(path, session);
  }

  activate(session: NoteSession): void {
    this.active = session;
  }

  deactivate(session?: NoteSession): void {
    if (!session || this.active === session) this.active = undefined;
  }

  move(from: string, document: NoteDocument, session: NoteSession): void {
    session.movedTo = undefined;
    session.record.acceptMoved(document);
    if (this.sessions.get(from) === session) this.sessions.delete(from);
    this.sessions.set(document.path, session);
  }

  delete(path: string): boolean {
    const session = this.sessions.get(path);
    if (session && this.active === session) this.active = undefined;
    return this.sessions.delete(path);
  }

  values(): IterableIterator<NoteSession> {
    return this.sessions.values();
  }

  clear(): void {
    for (const session of this.sessions.values()) session.record.dispose();
    this.active = undefined;
    this.sessions.clear();
  }
}
