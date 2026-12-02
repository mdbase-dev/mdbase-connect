import { PropertyEdits, type FieldPatch } from "./property-edits";
import { MdbaseError, type RecordSessionSnapshot, type PlainValue, type RecordLease, type RecordSession } from "@mdbase-dev/sdk";
import { t } from "@lingui/core/macro";
import type { CollectionTypeDescriptor, JsonObject } from "./connect-types";
import type { CollectionGateway, NoteDocument, TitleSource } from "./model";
import { noteDocument } from "./next-editor-records";
import { newNoteEditorKey } from "./new-note";
import { editableNote, persistedBody, sameFieldValue, titlePatch, untitledPath } from "./note";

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
  /** The title update and the original placeholder path its receipt may rename. */
  filenameFromTitle?: { from: string; title: string; mutation?: string; confirmed?: boolean; committed?: boolean };
  activity?: NoteActivity;
  activityDetail?: string;
  mutationController?: AbortController;
  mutationCancellable?: boolean;
  error?: string;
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
  get dirty() { return this.snapshot.dirty; }
  get needsReview() { return !!this.snapshot.checkpoint?.needsReview; }
  get saveDue() {
    return !this.needsReview && (this.snapshot.state === "unsaved" || this.snapshot.state === "saving");
  }
  get windowWriting() {
    const { checkpoint, dirty, recovery } = this.snapshot;
    return this.propertyEdits.dirty ||
      ((dirty || !!recovery) && !(checkpoint?.stored && !checkpoint.problem));
  }
  get deletedElsewhere() { return this.snapshot.state === "deleted"; }

  get saveState(): SaveState {
    const { state } = this.snapshot;
    if (this.needsReview || state === "deleted" || state === "saved_on_device") return "saved";
    return state === "unsaved" ? "waiting" : state;
  }

  subscribe(listener: () => void) { return this.lease.session.subscribe(listener); }
  setBody(body: string) { this.lease.session.setBody(body); }
  patchFrontmatter(patch: Parameters<RecordSession["patchFrontmatter"]>[0]) { this.lease.session.patchFrontmatter(patch); }
  handoffFields(patch: FieldPatch, against: JsonObject) {
    const values = this.snapshot.frontmatter;
    const keys = Object.keys(patch).filter(key => !sameFieldValue(values[key], against[key]));
    if (keys.length) return { values, keys };
    this.patchFrontmatter(patch);
  }
  resolve(keep: "mine" | "theirs") { this.lease.session.resolve({ keep }); }
  reviewDraft(keep: "mine" | "theirs") { return this.lease.session.reviewDraft(keep); }
  release() { this.lease.release(); }
  async save() {
    return this.lease.session.flush();
  }
  async sync() {
    const result = await this.save();
    if (!result.ok) throw new MdbaseError(result.problem);
    return result;
  }
  assertShown(shown: Pick<NoteDocument, "path" | "id" | "revision">) {
    const record = this.snapshot.record;
    if (record.id !== shown.id || record.path !== shown.path || record.revision !== shown.revision)
      throw new Error(t`This item changed elsewhere. Review the latest version before trying again.`);
  }

  /** A clean command uses the displayed version. Typing may advance it only by its own write. */
  async flush(shown = this.document) {
    this.assertShown(shown);
    if (this.needsReview) throw new Error(t`Recover the unsaved edits in this note before changing it.`);
    const due = () => this.dirty || !!this.snapshot.recovery || this.snapshot.state === "saving";
    if (!due()) {
      if (this.snapshot.state === "saved_on_device") throw new Error(t`Check whether this change went through before trying again.`);
      return shown;
    }
    let submitted = this.snapshot.recovery;
    const stop = this.subscribe(() => { submitted = this.snapshot.recovery ?? submitted; });
    try {
      do {
        const result = await this.sync();
        if (this.snapshot.recovery || result.saved || this.needsReview)
          throw new Error(t`Check whether this change went through before trying again.`);
        if (!due()) {
          const settled = this.snapshot.lastReceipt;
          const views = submitted && settled?.mutation === submitted.mutationId
            ? submitted.write?.receipt.records ?? settled.records : undefined;
          const receipt = views?.find(record => record.id === shown.id);
          if (!receipt || receipt.path !== shown.path || receipt.revision !== result.record.revision)
            throw new Error(t`This item changed elsewhere. Review the latest version before trying again.`);
          this.assertShown(receipt);
          return noteDocument(result.record);
        }
      } while (true);
    } finally { stop(); }
  }

  private project() {
    return editableNote({ ...this.document, body: this.snapshot.body, frontmatter: this.snapshot.frontmatter }, this.types());
  }

  rememberFilenameTitle() {
    this.filenameFromTitle = this.dirty && this.draft.title && untitledPath(this.path)
      ? { from: this.path, title: this.draft.title } : undefined;
  }

  observeTitleWrite(previous: RecordSessionSnapshot) {
    const intent = this.filenameFromTitle;
    if (!intent) return;
    const { recovery, lastReceipt, state } = this.snapshot;
    if (this.path !== intent.from || this.draft.title !== intent.title || this.needsReview ||
        state === "error" || state === "conflict" || state === "deleted") {
      this.filenameFromTitle = undefined;
      return;
    }
    // A title typed while another save is running belongs to the next capture.
    if (!intent.mutation && state === "saving" && recovery && recovery.mutationId !== previous.recovery?.mutationId) {
      // This is the base the SDK captured for submission. A body-only change
      // after the title edit was undone cannot supply the filename's receipt.
      if (editableNote(this.document, this.types()).title === intent.title.trim()) {
        this.filenameFromTitle = undefined;
        return;
      }
      intent.mutation = recovery.mutationId;
    }
    if (lastReceipt && lastReceipt.mutation === intent.mutation) {
      if (lastReceipt.state === "rejected" || lastReceipt.status === "conflicted") this.filenameFromTitle = undefined;
      else if (lastReceipt.state === "confirmed") intent.confirmed = true;
    }
  }

  edit(draft: Draft): void {
    const titleChanged = draft.title !== this.draft.title;
    const body = persistedBody(draft.title, draft.body, draft.source);
    const previous = this.draft;
    this.draft = draft;
    try {
      if (body !== this.snapshot.body) this.setBody(body);
      const { frontmatter } = this.snapshot;
      const patch = titlePatch(draft.title, draft.source, frontmatter);
      if (titleChanged && !matchesTitlePatch(frontmatter, patch)) this.patchFrontmatter(patch as Record<string, PlainValue>);
    } catch (error) {
      this.draft = previous;
      this.reproject();
      throw error;
    }
    if (titleChanged) this.rememberFilenameTitle();
  }

  /**
   * Re-derive the draft when the record session replaced the text itself
   * (an adopted remote version, "Use latest", discard). Returns whether it did.
   */
  reproject(metadataChanged = false): boolean {
    if (!metadataChanged && this.projects(this.draft)) return false;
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
    if (shown.includes(session.path) || session.needsReview || session.windowWriting || session.activity || session.deleted ||
        session.mutationController || session.saveDue || session.filenameFromTitle?.committed) return false;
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
