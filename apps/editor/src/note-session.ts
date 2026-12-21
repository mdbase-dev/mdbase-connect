import type { EditorLease } from "./note-room";
import { PropertyEdits, type FieldPatch } from "./property-edits";
import { isErrorCode, MdbaseError, type RecordSessionSnapshot, type PlainValue, type RecordSession } from "@mdbase-dev/sdk";
import { t } from "@lingui/core/macro";
import type { CollectionTypeDescriptor, JsonObject } from "./connect-types";
import type { CollectionGateway, NoteDocument, TitleSource } from "./model";
import { noteDocument } from "./next-editor-records";
import { NOTE_SESSION_TIMEOUT_MS, editableNote, headingBodyFrom, newNoteEditorKey, persistedBody, sameFieldValue, titlePatch } from "./note";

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
  private readonly released = new AbortController();
  private readonly lifetime: AbortSignal;
  readonly propertyEdits = new PropertyEdits();
  readonly editorSessionKey: string;
  draft: Draft;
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
    private readonly lease: EditorLease,
    private readonly types: () => CollectionTypeDescriptor[]
  ) {
    this.lifetime = lease.signal ? AbortSignal.any([this.released.signal, lease.signal]) : this.released.signal;
    this.editorSessionKey = newNoteEditorKey(this.snapshot.record);
    this.draft = this.project();
  }

  get snapshot() { return this.lease.session.getSnapshot(); }
  get roomEditor() { return this.lease.roomEditor; }
  get markdown() { return this.roomEditor?.text?.toString() ?? this.snapshot.body; }
  get path() { return displayedRecord(this.snapshot).path; }
  get document() { return noteDocument(displayedRecord(this.snapshot), this.snapshot.state === "saved_on_device"); }
  get remoteDocument() { return this.snapshot.remote && noteDocument(this.snapshot.remote); }
  get pendingRequestId() { return this.snapshot.state === "recovery" ? this.snapshot.recovery?.mutationId : undefined; }
  get dirty() { return this.snapshot.dirty; }
  get reviewingDraft() { return !!this.snapshot.checkpoint?.needsReview; }
  get awaitingChoice() {
    return this.reviewingDraft || (this.snapshot.state === "conflict" && !!this.snapshot.remote) || !!this.propertyEdits.raw?.conflict;
  }
  get saveDue() {
    return !this.reviewingDraft && (this.snapshot.state === "unsaved" || this.snapshot.state === "saving");
  }
  get windowWriting() {
    const { checkpoint, dirty, recovery } = this.snapshot;
    return this.propertyEdits.dirty || (dirty && this.markdown !== this.snapshot.body) ||
      ((dirty || !!recovery) && !(checkpoint?.stored && !checkpoint.problem));
  }
  get deletedElsewhere() { return this.snapshot.state === "deleted"; }

  /** Only fixed codes reach the diagnostic, never server messages, field names or paths. */
  get saveReason() {
    const { state, problem } = this.snapshot;
    if (state !== "error" && state !== "conflict") return;
    if (problem?.code === "invalid_record" && problem.issues?.some(issue => issue.code === "schema_required")) return "schema_required";
    if (problem?.code === "conflict" && problem.reason === "revision") return "conflict_revision";
    return problem && isErrorCode(problem.code) ? problem.code : "unknown";
  }

  get saveState(): SaveState {
    const { state } = this.snapshot;
    if (this.reviewingDraft || state === "deleted" || state === "saved_on_device") return "saved";
    return state === "unsaved" ? "waiting" : state;
  }

  subscribe(listener: () => void) {
    let text = this.roomEditor?.text;
    text?.observe(listener);
    const stop = this.lease.session.subscribe(() => {
      const next = this.roomEditor?.text;
      if (text !== next) { text?.unobserve(listener); text = next; text?.observe(listener); }
      listener();
    });
    const unsubscribe = () => {
      this.lifetime.removeEventListener("abort", unsubscribe);
      stop();
      text?.unobserve(listener);
      text = undefined;
    };
    this.lifetime.addEventListener("abort", unsubscribe, { once: true });
    return unsubscribe;
  }
  /** A newly created note keeps accepting text in its creation buffer until
   * the session can take it, including while the first room join is pending. */
  get roomReady() { return !this.lifetime.aborted && (!this.snapshot.room || this.snapshot.room.status === "live"); }

  waitForRoom(timeoutMs?: number) {
    return this.waitUntil(() => this.roomReady, timeoutMs);
  }

  /** A record watch and the room-entry stream can deliver the same write
   * separately. A command taking these bytes waits for the displayed text. */
  async waitForShownContent(note: NoteDocument) {
    const matches = () => (this.snapshot.room ? this.roomEditor?.text?.toString() : this.snapshot.body) === note.body &&
      sameFieldValue(this.snapshot.frontmatter, note.frontmatter);
    if (!await this.waitUntil(matches, NOTE_SESSION_TIMEOUT_MS) || this.lifetime.aborted || !matches())
      throw new Error(t`This item changed elsewhere. Review the latest version before trying again.`);
    this.assertShown(note);
    this.assertDecided();
  }

  async flushShown(shown = this.document) {
    const note = await this.flush(shown);
    if (this.snapshot.room) await this.waitForShownContent(note);
    return note;
  }

  /** A whole-record replacement must not erase a peer edit received during its flush. */
  async replacementBase(shown = this.document) {
    const room = this.snapshot.room;
    const body = this.markdown;
    const fields = this.snapshot.frontmatter;
    const base = await this.flushShown(shown);
    if (room && (base.body !== body || !sameFieldValue(base.frontmatter, fields)))
      throw new Error(t`This item changed elsewhere. Review the latest version before trying again.`);
    return base;
  }

  private waitUntil(ready: () => boolean, timeoutMs?: number): Promise<boolean> {
    const signal = this.lifetime;
    if (signal.aborted || ready()) return Promise.resolve(!signal.aborted);
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        stop();
        resolve(!signal.aborted && ready());
      };
      const stop = this.subscribe(() => { if (ready()) finish(); });
      const timer = timeoutMs === undefined ? undefined : setTimeout(finish, timeoutMs);
      signal.addEventListener("abort", finish, { once: true });
    });
  }

  setBody(body: string) {
    const room = this.roomEditor;
    if (room?.text) room.replace(body);
    else this.lease.session.setBody(body);
  }
  patchFrontmatter(patch: Parameters<RecordSession["patchFrontmatter"]>[0]) { this.lease.session.patchFrontmatter(patch); }
  handoffFields(patch: FieldPatch, against: JsonObject) {
    const values = this.snapshot.frontmatter;
    const keys = Object.keys(patch).filter(key => !sameFieldValue(values[key], against[key]));
    if (keys.length) return { values, keys };
    const changes = Object.entries(patch).filter(([key, value]) => !sameFieldValue(values[key], value));
    if (changes.length) this.patchFrontmatter(Object.fromEntries(changes));
  }
  resolve(keep: "mine" | "theirs") { this.lease.session.resolve({ keep }); }
  reviewDraft(keep: "mine" | "theirs") { return this.lease.session.reviewDraft(keep); }
  release() { this.released.abort(); this.lease.release(); }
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

  assertDecided() {
    if (this.awaitingChoice) throw new Error(t`Recover the unsaved edits in this note before changing it.`);
  }

  /** A clean command uses the displayed version. Typing may advance it only by its own write. */
  async flush(shown = this.document) {
    this.assertShown(shown);
    this.assertDecided();
    const due = () => this.dirty || !!this.snapshot.recovery || this.snapshot.state === "saving";
    if (!due()) {
      if (this.snapshot.state === "saved_on_device") throw new Error(t`Check whether this change went through before trying again.`);
      return shown;
    }
    if (this.snapshot.room) {
      const result = await this.sync();
      if (result.saved || this.awaitingChoice || this.dirty || this.snapshot.recovery)
        throw new Error(t`Check whether this change went through before trying again.`);
      if (result.record.id !== shown.id || result.record.path !== shown.path)
        throw new Error(t`This item changed elsewhere. Review the latest version before trying again.`);
      this.assertShown(result.record);
      return noteDocument(result.record);
    }
    let submitted = this.snapshot.recovery;
    const stop = this.subscribe(() => { submitted = this.snapshot.recovery ?? submitted; });
    try {
      do {
        const result = await this.sync();
        if (this.snapshot.recovery || result.saved || this.awaitingChoice)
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
    return editableNote({ ...this.document, body: this.markdown, frontmatter: this.snapshot.frontmatter }, this.types());
  }

  edit(draft: Draft): void {
    const titleChanged = draft.title !== this.draft.title;
    const previous = this.draft;
    this.draft = draft;
    try {
      const content = this.markdown;
      let body = draft.body;
      if (this.roomEditor?.text) {
        let prefix = draft.source.kind === "heading" ? content.slice(0, headingBodyFrom(content)) : "";
        const prose = draft.body === previous.body ? content.slice(prefix.length) : draft.body;
        const eol = content.includes("\r\n") ? "\r\n" : "\n";
        if (titleChanged && draft.source.kind !== "frontmatter") {
          const title = draft.title.trim() || "Untitled";
          prefix = prefix ? prefix.replace(/^(#[ \t]+)\S.*?(?=\s*$)/, (_, marker) => marker + title) : "# " + title + eol + (prose ? eol : "");
        }
        if (prefix && prose && !previous.body && !prefix.endsWith(eol + eol)) prefix += prefix.endsWith(eol) ? eol : eol + eol;
        body = prefix + prose;
      } else body = persistedBody(draft.title, draft.body, draft.source);
      if (body !== content) this.setBody(body);
      const { frontmatter } = this.snapshot;
      const patch = titlePatch(draft.title, draft.source, frontmatter);
      if (titleChanged && !matchesTitlePatch(frontmatter, patch)) this.patchFrontmatter(patch as Record<string, PlainValue>);
    } catch (error) {
      this.draft = previous;
      this.reproject();
      throw error;
    }
  }

  /**
   * Re-derive the draft when the record session replaced the text itself
   * (an adopted remote version, "Use latest", discard). Returns whether it did.
   */
  reproject(metadataChanged = false): boolean {
    if (!this.roomEditor?.text && !metadataChanged && this.projects(this.draft)) return false;
    const next = this.project();
    if (this.roomEditor?.text && (this.draft.title.trim() || "Untitled") === next.title) next.title = this.draft.title;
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
  constructor(private readonly creating: (id: string) => boolean = () => false) {}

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
    if (this.creating(session.snapshot.record.id) || shown.includes(session.path) || session.awaitingChoice || session.windowWriting || session.activity || session.deleted ||
        session.mutationController || session.saveDue) return false;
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
