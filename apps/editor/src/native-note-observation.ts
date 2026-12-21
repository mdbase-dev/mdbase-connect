import { EditorGatewayError } from "./gateway";
import { t } from "@lingui/core/macro";
import { isMdbaseError, MdbaseError, type ChangesWatch, type ChangesWatchState, type MdbaseClient, type RecordView, type wire } from "@mdbase-dev/sdk";
import type { QueryRecord } from "./connect-types";
import type {
  EditorCollectionChange,
  NativeCollectionChange,
  NoteFrontmatter,
  NoteObservation,
  NoteObservationSnapshot,
  ObservationOutcome,
  ObservationProblem,
  ObservationWatchStatus
} from "./model";

type Reason = "page" | "reload" | "changes" | "local" | "status";
type Note = QueryRecord<NoteFrontmatter>;
interface Overlay { upserts: readonly Note[]; removed: readonly string[]; committed: boolean }

const PAGE_SIZE = 500;
const PROGRESS_INTERVAL_MS = 100;

// These tab-local marks delimit the Editor's first metadata scan after SDK readiness.
function markInventory(stage: "start" | "first-page" | "complete" | "failed" | "cancelled", records: number): void {
  try { performance.mark(`mdbase:editor:inventory:${stage}`, { detail: { records } }); }
  catch { /* Timing diagnostics must never interrupt a read. */ }
}

/** Native note index over the borrowed public client. It owns no second record
 * engine: complete `pages()` snapshots, the SDK change watch, and exact `find()`
 * rereads by record ID. Optimistic overlays are presentation only. */
export class NativeNoteObservation implements NoteObservation {
  readonly ready: Promise<ObservationOutcome>;
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<(snapshot: NoteObservationSnapshot, delta: { readonly reason: Reason }) => void>();
  private readonly changeListeners = new Set<(change: EditorCollectionChange) => void>();
  private readonly watch: ChangesWatch;
  private readonly stopWatchState: () => void;
  private readonly stopLedger: () => void;
  /** Confirmed native index, keyed by original record ID. */
  private confirmed = new Map<string, Note>();
  private overlays: Overlay[] = [];
  private snapshot: NoteObservationSnapshot;
  private includeBody = false;
  private loading: Promise<ObservationOutcome> | undefined;
  private queued = new Set<string>();
  private draining = false;
  private refreshOnResume = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryDelay = 0;
  private closed = false;

  constructor(private readonly client: MdbaseClient, private readonly isCurrent: () => boolean = () => true) {
    this.snapshot = { records: [], state: "loading", generation: 1, problem: null, watchStatus: { state: "connecting" } };
    // Registered before the first page so no change between pages is missed.
    this.watch = client.watchChanges(batch => this.accept(batch));
    this.stopWatchState = this.watch.subscribe((state, error) => this.watchChanged(state, error));
    // A receipt can settle a local edit without another change to its Markdown.
    // Feed those records through the same exact reread as a collection change.
    const deferred = new Set<string>();
    const reconcileDeferred = () => {
      const writes = client.ledger.getSnapshot();
      if (writes.saveState === "saved_on_device") {
        for (const write of writes.pending) for (const id of write.records) deferred.add(id);
      }
      if (!writes.restored || !deferred.size) return;
      const pending = new Set(writes.pending.flatMap(write => write.records));
      for (const id of deferred) {
        if (pending.has(id)) continue;
        deferred.delete(id);
        if (client.ledger.stateOf(id) === "saved") this.queued.add(id);
      }
      if (this.queued.size) void this.drain();
    };
    this.stopLedger = client.ledger.subscribe(reconcileDeferred);
    reconcileDeferred();
    markInventory("start", 0);
    this.ready = this.load(false).then(outcome => {
      if (outcome.ok) markInventory("complete", this.confirmed.size);
      else markInventory(outcome.problem.code === "cancelled" ? "cancelled" : "failed", this.confirmed.size);
      return outcome;
    });
  }

  getSnapshot(): NoteObservationSnapshot { return this.snapshot; }

  subscribe(listener: (snapshot: NoteObservationSnapshot, delta: { readonly reason: Reason }) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  subscribeChanges(listener: (change: EditorCollectionChange) => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  refresh(): Promise<ObservationOutcome> { return this.load(this.includeBody); }

  hydrate(ids?: readonly string[]): Promise<ObservationOutcome> {
    if (this.includeBody && this.snapshot.state === "ready") return Promise.resolve({ ok: true });
    // readMany issues eight gets at a time. For dense selections use the
    // existing paged scan when it takes fewer rounds (or exceeds the SDK cap).
    if (ids && ids.length <= Math.min(1000, 8 * Math.ceil(this.confirmed.size / PAGE_SIZE))) {
      return this.loadTitles(ids);
    }
    return this.load(true);
  }

  private async loadTitles(ids: readonly string[]): Promise<ObservationOutcome> {
    const signal = this.lifetime.signal;
    try {
      const records = await this.client.readMany(ids, { include: { body: true }, signal });
      this.check(signal);
      let changed = false;
      for (const record of records) {
        const note = this.confirmed.get(record.id);
        // A watch update or reload may have overtaken this read. Only enrich
        // the exact revision already in the inventory, never replace metadata.
        if (!note || note.revision !== record.revision || note.body !== undefined) continue;
        this.confirmed.set(record.id, { ...note, body: record.body });
        changed = true;
      }
      if (changed) this.publish({}, "reload");
      return { ok: true };
    } catch (error) {
      if (this.closed || signal.aborted || isMdbaseError(error, "cancelled")) return cancelled();
      return { ok: false, problem: nativeProblem(error) };
    }
  }

  optimistic(upserts: readonly Note[], removed: readonly string[] = []): { commit(): void; rollback(): void } {
    const overlay: Overlay = { upserts: [...upserts], removed: [...removed], committed: false };
    let settled = false;
    this.overlays.push(overlay);
    this.publish({}, "local");
    return {
      // Committing changes no shown record, only when a reread may retire it.
      commit: () => { if (settled) return; settled = true; overlay.committed = true; },
      rollback: () => {
        if (settled) return;
        settled = true;
        this.overlays = this.overlays.filter(candidate => candidate !== overlay);
        this.publish({}, "local");
      }
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
    clearTimeout(this.retryTimer);
    this.stopWatchState();
    this.stopLedger();
    this.watch();
    this.listeners.clear();
    this.changeListeners.clear();
    this.snapshot = { ...this.snapshot, state: "closed", watchStatus: { state: "closed" } };
  }

  private check(signal: AbortSignal): void {
    signal.throwIfAborted();
    if (this.closed || !this.isCurrent())
      throw new EditorGatewayError({ code: "cancelled", recovery: "none", message: t`This collection is no longer open in mdbase editor.` });
  }

  private load(includeBody: boolean): Promise<ObservationOutcome> {
    if (this.closed) return Promise.resolve(cancelled());
    // One complete snapshot at a time; a hydrate request widens the next one.
    if (this.loading) return this.includeBody || !includeBody ? this.loading : this.loading.then(() => this.load(includeBody));
    const first = this.snapshot.generation === 1 && this.snapshot.state === "loading" && !this.loading;
    const run = this.loadSnapshot(includeBody, first);
    this.loading = run;
    void run.then(outcome => {
      this.loading = undefined;
      // Page reads own the index until they settle. A batch queued during
      // pagination still needs its exact rereads when no new event arrives.
      if (outcome.ok || this.snapshot.state === "ready") void this.drain();
    });
    return run;
  }

  private async loadSnapshot(includeBody: boolean, first: boolean): Promise<ObservationOutcome> {
    const signal = this.lifetime.signal;
    const generation = first ? 1 : this.snapshot.generation + 1;
    const optionalHydration = includeBody && !this.includeBody
      && this.snapshot.state === "ready" && this.snapshot.problem === null;
    if (!first) this.publish({ state: "loading", generation, problem: null }, "reload");
    try {
      await this.watch.ready;
      this.check(signal);
      const next = new Map<string, Note>();
      const paths = new Set<string>();
      let asOf: number | undefined;
      let complete = false;
      let total: number | undefined;
      let nextProgress = 0;
      let nextProgressCount = 0;
      let markFirstPage = first;
      const onReset = () => {
        this.check(signal);
        next.clear();
        paths.clear();
        asOf = total = undefined;
        complete = false;
        nextProgress = nextProgressCount = 0;
        if (first) this.publish({ total: 0 }, "page");
      };
      for await (const page of this.client.pages({ limit: PAGE_SIZE }, {
        include: { effective: true, ...(includeBody ? { body: true } : {}) }, signal, onReset
      })) {
        this.check(signal);
        if (asOf !== undefined && asOf !== page.asOf) throw nativeFailure(t`The collection changed while its notes were loading. Reload to try again.`);
        asOf = page.asOf;
        total ??= page.totalCount;
        // The whole page is checked before any of it is kept: a first load shows
        // `next` itself, so a refused page must leave it as the last one left it.
        const ids = new Set<string>();
        for (const record of page.records) {
          if (next.has(record.id) || ids.has(record.id) || paths.has(record.path)) throw nativeFailure(t`The collection returned a note twice. Reload to try again.`);
          ids.add(record.id);
          paths.add(record.path);
        }
        for (const record of page.records) next.set(record.id, noteRecord(record));
        if (markFirstPage) {
          markFirstPage = false;
          markInventory("first-page", next.size);
        }
        complete = page.complete && !page.cursor;
        if (first && !complete) {
          // Nothing else writes the confirmed index while a load runs, so the
          // first load grows it in place instead of copying it per page.
          this.confirmed = next;
          // Publishing rebuilds the entire visible list. Doubling the published count
          // bounds that work across a scan even when each page arrives slowly.
          if (next.size >= nextProgressCount && performance.now() >= nextProgress) {
            nextProgressCount = next.size * 2;
            this.publish({ total }, "page");
            nextProgress = performance.now() + PROGRESS_INTERVAL_MS;
          }
        }
      }
      if (!complete) throw nativeFailure(t`The collection did not return a complete list of notes.`);
      this.check(signal);
      this.confirmed = next;
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.retryDelay = 0;
      this.includeBody ||= includeBody;
      // A complete reread retires committed overlays; staged ones stay until settled.
      this.overlays = this.overlays.filter(overlay => !overlay.committed);
      this.publish({ state: "ready", generation, total: total ?? next.size, problem: null }, first ? "page" : "reload");
      return { ok: true };
    } catch (error) {
      if (this.closed || signal.aborted || isMdbaseError(error, "cancelled")) return cancelled();
      const problem = nativeProblem(isMdbaseError(error, "invalid_request") && error.reason === "cursor_stale"
        ? new EditorGatewayError({ ...error.toProblem(), message: t`The collection changed while its notes were loading. Reload to try again.` }, { cause: error })
        : error);
      // A failed body upgrade leaves the last complete metadata inventory
      // usable. The hydration caller still receives the failure for retry.
      if (optionalHydration && this.snapshot.state === "loading") this.publish({ state: "ready" }, "reload");
      else this.publish({ state: "error", problem }, "reload");
      return { ok: false, problem };
    }
  }

  private accept(batch: wire.ChangesResult): void {
    if (this.closed) return;
    if (batch.reset) {
      this.queued.clear();
      this.emit({ source: "native", kind: "reset" });
      void (this.loading ? this.loading.then(() => this.refresh()) : this.refresh());
      return;
    }
    for (const change of batch.changes) {
      if (change.entity === "file") this.emit({ source: "native", kind: "file.changed", path: change.path });
      else this.queued.add(change.id);
    }
    void this.drain();
  }

  /** Exact rereads by original record ID, serialized after any complete snapshot.
   * The IDs queued when a batch starts are reread in order and published once,
   * then their changes are reported in the same order; later IDs form the next batch. */
  private async drain(): Promise<void> {
    if (this.draining || this.loading || this.closed || this.retryTimer !== undefined) return;
    this.draining = true;
    const signal = this.lifetime.signal;
    try {
      while (this.queued.size && !this.loading) {
        const changes: NativeCollectionChange[] = [];
        try {
          for (const id of [...this.queued]) {
            if (this.loading) break;
            // A reset clears the queue while a reread is awaited.
            if (!this.queued.delete(id)) continue;
            const previous = this.confirmed.get(id);
            const inventory = this.confirmed;
            let record: RecordView | null;
            try {
              record = await this.client.find(id, { include: { effective: true, ...(this.includeBody ? { body: true } : {}) }, signal });
            } catch (error) {
              this.check(signal);
              if (inventory !== this.confirmed) continue;
              // The feed has already advanced past this ID. Retry a passing
              // failure even if the collection never changes again.
              if (isMdbaseError(error) && error.recovery === "retry") {
                this.queued.add(id);
                this.retryDelay = Math.min(30_000, this.retryDelay * 2 || 250);
                this.retryTimer = setTimeout(() => {
                  this.retryTimer = undefined;
                  void this.drain();
                }, Math.max(this.retryDelay, error.retryAfterMs ?? 0));
                if (!this.snapshot.problem) this.publish({ problem: nativeProblem(error) }, "changes");
                return;
              }
              this.publish({ problem: nativeProblem(error) }, "changes");
              continue;
            }
            this.check(signal);
            if (inventory !== this.confirmed) continue;
            if (this.loading) { this.queued.add(id); break; }
            let change: NativeCollectionChange | undefined;
            if (!record) {
              if (previous) {
                this.confirmed.delete(id);
                change = { source: "native", kind: "record.deleted", path: previous.path };
              }
            } else {
              const note = noteRecord(record);
              this.confirmed.set(id, note);
              change = !previous ? { source: "native", kind: "record.created", path: note.path, revision: record.revision }
                : previous.path !== note.path ? { source: "native", kind: "record.renamed", from: previous.path, to: note.path, revision: record.revision }
                : { source: "native", kind: "record.updated", path: note.path, revision: record.revision };
            }
            if (!change) continue;
            this.retire(change.kind === "record.renamed" ? [change.from, change.to] : change.kind === "reset" ? [] : [change.path]);
            changes.push(change);
          }
        } finally {
          // What was reread is shown even when a later reread in the batch fails.
          const recovered = !this.queued.size && !this.loading && this.retryDelay > 0;
          if (recovered) this.retryDelay = 0;
          if (changes.length || recovered) {
            const problem = this.snapshot.problem;
            const clear = recovered && this.snapshot.state === "ready" && problem && "source" in problem
              && isMdbaseError(problem.error) && problem.error.recovery === "retry";
            this.publish(clear ? { problem: null } : {}, "changes");
            for (const change of changes) this.emit(change);
          }
        }
      }
    } catch (error) {
      if (!this.closed && !signal.aborted && !isMdbaseError(error, "cancelled")) this.publish({ problem: nativeProblem(error) }, "changes");
    } finally {
      this.draining = false;
    }
  }

  /** Committed overlays for reread paths are replaced by the confirmed records. */
  private retire(paths: readonly string[]): void {
    const reread = new Set(paths);
    this.overlays = this.overlays.flatMap(overlay => {
      if (!overlay.committed) return [overlay];
      const upserts = overlay.upserts.filter(note => !reread.has(note.path));
      const removed = overlay.removed.filter(path => !reread.has(path));
      return upserts.length || removed.length ? [{ ...overlay, upserts, removed }] : [];
    });
  }

  private watchChanged(state: ChangesWatchState, error: MdbaseError | null): void {
    if (this.closed) return;
    // The SDK catches up from its last cursor before reporting active.
    // An expired cursor delivers reset to accept(), which reloads the index.
    if (state === "stale") {
      this.refreshOnResume = this.watch.cursor === undefined || this.snapshot.state !== "ready" || !!this.snapshot.problem;
    }
    if (state === "active" && this.refreshOnResume) {
      this.refreshOnResume = false;
      void this.refresh();
    }
    const watchStatus = watchState(state);
    if (state === "failed") {
      this.publish({ state: "error", watchStatus, problem: nativeProblem(error ?? nativeFailure(t`The collection watch stopped.`)) }, "status");
      return;
    }
    this.publish({ watchStatus }, "status");
  }

  private records(): Note[] {
    const byPath = new Map<string, Note>();
    for (const note of this.confirmed.values()) byPath.set(note.path, note);
    for (const overlay of this.overlays) {
      for (const path of overlay.removed) byPath.delete(path);
      for (const note of overlay.upserts) byPath.set(note.path, note);
    }
    return [...byPath.values()];
  }

  private publish(patch: Partial<Omit<NoteObservationSnapshot, "records">>, reason: Reason): void {
    if (this.closed) return;
    // Initial pages have already been checked for duplicate paths. Watching and
    // overlay changes can introduce path collisions, so those still merge by path.
    const records = reason === "status" ? this.snapshot.records
      : reason === "page" && !this.overlays.length ? [...this.confirmed.values()] : this.records();
    const next = { ...this.snapshot, ...patch, records };
    // Pagination totals belong to the old read. A ready snapshot is the full
    // live membership, including watched changes and optimistic overlays.
    this.snapshot = next.state === "ready" ? { ...next, total: records.length } : next;
    for (const listener of [...this.listeners]) listener(this.snapshot, { reason });
  }

  private emit(change: NativeCollectionChange): void {
    for (const listener of [...this.changeListeners]) listener(change);
  }
}

function noteRecord(record: RecordView): Note {
  return {
    id: record.id,
    path: record.path,
    revision: record.revision,
    types: [...record.types],
    frontmatter: record.frontmatter,
    effectiveFrontmatter: record.effective ?? record.frontmatter,
    ...(record.body === undefined ? {} : { body: record.body }),
    file: { path: record.path, ...(record.mtime === undefined ? {} : { mtime: new Date(record.mtime).toISOString() }) }
  };
}

function watchState(state: ChangesWatchState): ObservationWatchStatus {
  if (state === "starting") return { state: "connecting" };
  if (state === "active") return { state: "connected" };
  if (state === "stale") return { state: "reconnecting", problem: { message: t`Reconnecting to the collection…` } };
  return { state: "closed" };
}

function nativeFailure(message: string): MdbaseError {
  return new EditorGatewayError({ code: "internal", recovery: "contact_support", message });
}

function nativeProblem(error: unknown): ObservationProblem {
  return {
    source: "native",
    code: isMdbaseError(error) ? error.code : "internal",
    message: error instanceof Error ? error.message : t`The collection could not be read.`,
    error
  };
}

function cancelled(): ObservationOutcome {
  const error = new EditorGatewayError({ code: "cancelled", recovery: "none", message: t`This collection is no longer open in mdbase editor.` });
  return { ok: false, problem: { source: "native", code: "cancelled", message: error.message, error } };
}
