import { PropertyEdits } from "./property-edits";
import { isMdbaseError, MdbaseError, type RecordSessionSnapshot, type PlainValue, type RecordLease, type RecordSession } from "@mdbase-dev/sdk";
import { t } from "@lingui/core/macro";
import type { CollectionTypeDescriptor, JsonObject } from "./connect-types";
import type { CollectionGateway, NoteDocument, TitleSource } from "./model";
import { noteDocument } from "./next-editor-records";
import { EditorGatewayError } from "./gateway";
import { newNoteEditorKey } from "./new-note";
import { editableNote, persistedBody, titlePatch } from "./note";

export type SaveState = "saved" | "waiting" | "saving" | "conflict" | "recovery" | "error";
export type NoteActivity = "saving" | "properties" | "renaming" | "moving" | "deleting" | "validating";

export interface Draft {
  title: string;
  body: string;
  source: TitleSource;
}

/** During review the SDK keeps the original base and updates its remote record. */
export function displayedRecord(snapshot: RecordSessionSnapshot) {
  return snapshot.checkpoint?.needsReview && snapshot.remote ? snapshot.remote : snapshot.record;
}

/**
 * The editor's view of one open note. The SDK record session owns the write
 * queue, revision checks, conflicts and recovery; the note session projects
 * its Markdown into the editor's title/body draft and back.
 */
export class NoteSession {
  readonly propertyEdits = new PropertyEdits();
  readonly editorSessionKey: string;
  draft: Draft;
  activity?: NoteActivity;
  activityDetail?: string;
  mutationController?: AbortController;
  mutationCancellable?: boolean;
  error?: string;
  refusedEdit?: { error: MdbaseError; baseBody: string };
  /** Staged tombstone: set when deletion starts, cleared if it fails. */
  deleted?: boolean;
  /** An earlier version is being written over the note; the editor takes no typing meanwhile. */
  restoring?: boolean;
  /** How many times the record session replaced the text itself; an editor showing the note takes each in whole. */
  replaced = 0;

  constructor(
    private readonly lease: RecordLease,
    private readonly types: () => CollectionTypeDescriptor[]
  ) {
    this.editorSessionKey = newNoteEditorKey(this.snapshot.record);
    this.draft = this.project();
  }

  get snapshot() { return this.lease.session.getSnapshot(); }
  get path() { return displayedRecord(this.snapshot).path; }
  get document() { return noteDocument(displayedRecord(this.snapshot), this.snapshot.state === "saved_on_device"); }
  get remoteDocument() { return this.snapshot.remote && noteDocument(this.snapshot.remote); }
  get pendingRequestId() { return this.snapshot.state === "recovery" ? this.snapshot.recovery?.mutationId : undefined; }
  get dirty() { return !!this.refusedEdit || this.snapshot.dirty; }
  get needsReview() { return !!this.snapshot.checkpoint?.needsReview; }
  get windowWriting() {
    const { checkpoint, dirty, recovery } = this.snapshot;
    return this.propertyEdits.dirty || !!this.refusedEdit ||
      ((dirty || !!recovery) && !(checkpoint?.stored && !checkpoint.problem));
  }
  get deletedElsewhere() { return this.snapshot.state === "deleted"; }

  get saveState(): SaveState {
    if (this.refusedEdit) return "error";
    const { state } = this.snapshot;
    if (this.needsReview || state === "deleted" || state === "saved_on_device") return "saved";
    return state === "unsaved" ? "waiting" : state;
  }

  subscribe(listener: () => void) { return this.lease.session.subscribe(listener); }
  setBody(body: string) { this.lease.session.setBody(body); }
  patchFrontmatter(patch: Parameters<RecordSession["patchFrontmatter"]>[0]) { this.lease.session.patchFrontmatter(patch); }
  resolve(keep: "mine" | "theirs") { this.lease.session.resolve({ keep }); }
  reviewDraft(keep: "mine" | "theirs") { return this.lease.session.reviewDraft(keep); }
  release() { this.lease.release(); }
  async save() {
    if (this.refusedEdit) return { ok: false as const, problem: this.refusedEdit.error.toProblem() };
    return this.lease.session.flush();
  }
  async sync() {
    const result = await this.save();
    if (!result.ok) throw new MdbaseError(result.problem);
    return result;
  }
  async flush() {
    do {
      if (this.needsReview) throw new Error(t`Recover the unsaved edits in this note before changing it.`);
      await this.sync();
      // A pending checkpoint still owns its capture. Repeated flushes would
      // wait for the same receipt forever and expose the old base revision.
      if (this.snapshot.recovery || this.snapshot.state === "saved_on_device" || this.needsReview) throw new Error(t`Check whether this change went through before trying again.`);
    } while (this.dirty);
  }

  private project() {
    return editableNote({ ...this.document, body: this.snapshot.body, frontmatter: this.snapshot.frontmatter }, this.types());
  }

  edit(draft: Draft): void {
    const titleChanged = draft.title !== this.draft.title;
    this.draft = draft;
    const body = persistedBody(draft.title, draft.body, draft.source);
    if (this.refusedEdit && this.snapshot.body !== this.refusedEdit.baseBody && this.snapshot.body !== body) {
      this.refusedEdit.error = new EditorGatewayError({ code: "conflict", recovery: "refresh", message: t`The note changed elsewhere. Copy your text before reopening it.` });
      return;
    }
    try {
      if (body !== this.snapshot.body) this.setBody(body);
      const { frontmatter } = this.snapshot;
      const patch = titlePatch(draft.title, draft.source, frontmatter);
      if (titleChanged && !matchesTitlePatch(frontmatter, patch)) this.patchFrontmatter(patch as Record<string, PlainValue>);
      if (this.refusedEdit) {
        this.refusedEdit = undefined;
        this.reproject();
      }
    } catch (error) {
      if (!isMdbaseError(error) || error.reason !== "record_session_budget") throw error;
      this.refusedEdit = { error, baseBody: this.snapshot.body };
      this.draft = draft;
    }
  }

  /**
   * Re-derive the draft when the record session replaced the text itself
   * (an adopted remote version, "Use latest", discard). Returns whether it did.
   */
  reproject(metadataChanged = false): boolean {
    if (this.refusedEdit || (!metadataChanged && this.projects(this.draft))) return false;
    const next = this.project();
    if (next.body === this.draft.body && next.title === this.draft.title &&
        JSON.stringify(next.source) === JSON.stringify(this.draft.source)) return false;
    this.draft = next;
    return true;
  }

  /** Whether the draft's Markdown and title field match the record session's text. */
  private projects(draft: Draft): boolean {
    const snapshot = this.snapshot;
    if (persistedBody(draft.title, draft.body, draft.source) !== snapshot.body) return false;
    return matchesTitlePatch(snapshot.frontmatter, titlePatch(draft.title, draft.source, snapshot.frontmatter));
  }
}

function matchesTitlePatch(frontmatter: JsonObject, patch: JsonObject): boolean {
  return Object.entries(patch).every(([key, value]) => frontmatter[key] === value || JSON.stringify(frontmatter[key]) === JSON.stringify(value));
}

/** Note sessions and renames only own update/rename operations, which always
 * produce a document; a delete identity here is an invariant failure. */
export async function recoveredNote(gateway: Pick<CollectionGateway, "recoverNoteMutation">, requestId: string): Promise<NoteDocument> {
  const recovered = await gateway.recoverNoteMutation(requestId);
  if (!recovered) throw new Error(t`The interrupted operation removed this note. No new write was attempted.`);
  return recovered;
}

/** Owns note-session identity and path changes independently of React renders. */
export class NoteSessionStore {
  private readonly sessions = new Map<string, NoteSession>();
  active?: NoteSession;

  get(path: string): NoteSession | undefined {
    if (this.active?.path === path) return this.active;
    let deleted: NoteSession | undefined;
    for (const session of this.sessions.values()) {
      if (session.path !== path) continue;
      if (!session.deletedElsewhere) return session;
      deleted = session;
    }
    return deleted;
  }

  has(path: string): boolean {
    return !!this.get(path);
  }

  byId(id: string) { return this.sessions.get(id); }

  set(session: NoteSession): void {
    this.sessions.set(session.snapshot.record.id, session);
  }

  activate(session: NoteSession): void {
    this.active = session;
  }

  deactivate(session?: NoteSession): void {
    if (!session || this.active === session) this.active = undefined;
  }

  delete(session: NoteSession) {
    this.deactivate(session);
    this.sessions.delete(session.snapshot.record.id);
    session.release();
  }

  values(): IterableIterator<NoteSession> {
    return this.sessions.values();
  }

  releaseIfUnused(session: NoteSession, shown: readonly string[]) {
    if (shown.includes(session.path) || session.windowWriting || session.activity || session.deleted ||
        session.mutationController || session.snapshot.state === "saving") return false;
    this.delete(session);
    return true;
  }

  releaseHidden(shown: readonly string[]) {
    for (const session of this.sessions.values()) {
      if (session !== this.active) this.releaseIfUnused(session, shown);
    }
  }

  clear(): void {
    for (const session of this.sessions.values()) session.release();
    this.active = undefined;
    this.sessions.clear();
  }
}
