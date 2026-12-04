import { WriteResultUnavailable, EditorGatewayError, gatewayError, OccupiedCreatePath } from "./gateway";
import { t } from "@lingui/core/macro";
import { isMdbaseError, MdbaseError, revisionOf, type MdbaseClient, type PlainValue, type RecordView, type Write, type wire } from "@mdbase-dev/sdk";
import type { JsonObject, MdbaseRecordChange } from "./connect-types";
import type { CreateNoteInput, DeletedNote, DocumentReplacement, NoteDocument, NoteLocation } from "./model";
import { createdBody } from "./note";

export interface NextEditorPendingMutation {
  mutationId: string;
  operation: "create" | "update" | "rename" | "delete";
  recordIds: string[];
  createdAt: string;
}

/** How long a save waits for the log before it counts as saved on this device (as `client.save()`). */
const RECEIPT_WAIT_MS = 3_000;

/** Direct record operations outside an editing lease, including path and whole-source changes.
 * A write the replica captured is saved: confirmed, or saved on this device when
 * the log hasn't confirmed it within the wait; the SDK's write ledger keeps and
 * settles those. Only an unknown outcome is kept here, for recovery by its exact
 * ID. Sign-in owns the client. */
export class NextEditorRecords {
  private readonly lifetime = new AbortController();
  /** Captured writes whose original receipt has yet to settle. */
  private readonly unknown = new Map<string, { mutation: NextEditorPendingMutation; records?: readonly RecordView[] }>();
  /** Serializes direct writes so overlapping commands check the previous receipt first. */
  private writeTail: Promise<void> = Promise.resolve();
  /** Per create ID until confirmed: the first request, and every property key requested since. */
  private readonly creates = new Map<string, { first: string; keys: Set<string> }>();

  /** `isCurrent` is the borrowed SDK connection's currentness; a retired
   * connection fences every later await, including receipt readback. */
  constructor(private readonly client: MdbaseClient, private readonly isCurrent: () => boolean = () => true) {}

  async read(path: string, id?: string, signal?: AbortSignal): Promise<NoteDocument> {
    const current = this.signal(signal);
    const record = await this.client.get(id ?? { path }, { include: noteInclude, signal: current });
    this.check(current);
    completeSource(record);
    return noteDocument(record);
  }

  /** With `input.id`, a retry lands once. The same intent keeps the first landed
   * attempt's content, so a retry with edited input then applies the edit as an
   * update (and rename) of the created note. */
  async create(input: CreateNoteInput, signal?: AbortSignal): Promise<NoteDocument> {
    const id = input.id ?? crypto.randomUUID();
    const body = createdBody(input);
    const operation = {
      id, path: input.path, ...(input.type ? { type: input.type } : {}),
      frontmatter: input.properties as Record<string, PlainValue>, body,
    };
    const request = JSON.stringify(operation);
    const attempt = input.id === undefined ? undefined : this.creates.get(id) ?? { first: request, keys: new Set<string>() };
    if (attempt) {
      for (const key of Object.keys(input.properties)) attempt.keys.add(key);
      this.creates.set(id, attempt);
    }
    // Even if the form has changed, replay the original operation byte-for-byte.
    // After a path refusal a different filename starts its own mutation for this ID.
    const original = attempt && attempt.first !== request ? JSON.parse(attempt.first) as typeof operation : operation;
    let created: NoteDocument;
    try {
      created = await this.write("create", id, options => this.client.create(original, options),
        signal, attempt && revisionOf(attempt.first)) as NoteDocument;
    } catch (error) {
      if (!isMdbaseError(error, "conflict") || (error.reason !== "path_taken" && error.reason !== "path_conflict")) throw error;
      this.creates.delete(id);
      throw new OccupiedCreatePath(error.toProblem(), { mutationId: error.mutationId });
    }
    if (!attempt) return created;
    if (attempt.first !== request) {
      const current = this.signal(signal);
      const record = await this.writableRecord(created, current, created.revision);
      const unset = [...attempt.keys].filter(key => !(key in input.properties) && key in created.frontmatter);
      created = await this.write("update", id, options => this.client.update(record, {
        patch: input.properties as Record<string, PlainValue>, ...(unset.length ? { unset } : {}),
        ...(created.body === body ? {} : { body }), ifRevision: record.revision,
      }, options), current) as NoteDocument;
      if (created.path !== input.path) created = await this.rename(created, input.path, false, signal);
    }
    this.creates.delete(id);
    return created;
  }

  async duplicate(document: NoteDocument, destination: string, id: string, signal?: AbortSignal): Promise<NoteDocument> {
    const record = await this.writableRecord(document, this.signal(signal), document.revision);
    return this.write("create", id, current => this.client.create({ id, path: destination, document: record.document! }, current), signal, id) as Promise<NoteDocument>;
  }

  restore(deleted: DeletedNote, signal?: AbortSignal): Promise<NoteDocument> {
    const version = { path: deleted.path, doc: deleted.document };
    return this.write("update", deleted.recordId, options => this.client.submit([{
      kind: "document", id: deleted.recordId, base: version, new: version, ifRevision: deleted.revision,
    }], options), signal, deleted.restoreIntent) as Promise<NoteDocument>;
  }

  async update(base: NoteDocument, change: MdbaseRecordChange, signal?: AbortSignal): Promise<NoteDocument> {
    const current = this.signal(signal);
    const record = await this.writableRecord(base, current, base.revision);
    const fields = Object.entries(change.patch ?? {});
    const unset = fields.filter(([, value]) => value === undefined).map(([key]) => key);
    return this.write("update", record.id, options => this.client.update(record, {
      patch: Object.fromEntries(fields.filter(([, value]) => value !== undefined)) as Record<string, PlainValue>,
      ...(unset.length ? { unset } : {}),
      ...(change.body === undefined ? {} : { body: change.body }),
      ifRevision: base.revision,
      requireLive: true,
    }, { ...options, conflictMode: "reject" }), current) as Promise<NoteDocument>;
  }

  async updateProperties(path: NoteLocation, patch: JsonObject, revision: string, signal?: AbortSignal): Promise<NoteDocument> {
    const current = this.signal(signal);
    const record = await this.writableRecord(path, current, revision);
    return this.write("update", record.id, options => this.client.update(record, { patch: patch as Record<string, PlainValue>, ifRevision: revision }, options), current) as Promise<NoteDocument>;
  }

  async updateDocument(path: NoteLocation, document: string, revision: string, signal?: AbortSignal): Promise<NoteDocument> {
    const current = this.signal(signal);
    const record = await this.writableRecord(path, current, revision);
    return this.write("update", record.id, options => this.client.replaceDocument(record, document, { ...options, ifRevision: revision }), current) as Promise<NoteDocument>;
  }

  async updateDocuments(changes: DocumentReplacement[], signal?: AbortSignal): Promise<NoteDocument[]> {
    const current = this.signal(signal);
    const ops = await Promise.all(changes.map(async change => {
      const record = await this.writableRecord(change, current, change.revision);
      return { kind: "document" as const, id: record.id, ifRevision: change.revision,
        base: { path: record.path, doc: record.document! }, new: { path: change.path, doc: change.document } };
    }));
    return this.writeMany("update", ops.map(op => op.id), options => this.client.submit(ops, options), current);
  }

  async rename(path: NoteLocation, to: string, updateRefs = true, signal?: AbortSignal): Promise<NoteDocument> {
    const op = renameOperation(path, to, updateRefs);
    return this.write("rename", op.id, async options => {
      await this.writableRecord(path, options.signal);
      return this.client.submit([op], options);
    }, signal) as Promise<NoteDocument>;
  }

  async delete(path: NoteLocation, revision: string, signal?: AbortSignal): Promise<string> {
    const current = this.signal(signal);
    const id = recordId(path);
    await this.write("delete", id, async options => {
      const record = await this.writableRecord(path, current, revision);
      return this.client.delete(record, { ...options, ifRevision: revision });
    }, current);
    return id;
  }

  async preflightRename(path: NoteLocation, to: string, signal?: AbortSignal): Promise<wire.Preflight> {
    const current = this.signal(signal);
    await this.writableRecord(path, current);
    const { receipt } = await this.client.submit([renameOperation(path, to, true)], { dryRun: true, signal: current });
    this.check(current);
    if (receipt.state === "rejected") throw new MdbaseError(receipt.problem!);
    return receipt.preflight ?? { rewrites: [], broken: [] };
  }

  pendingMutations(): readonly NextEditorPendingMutation[] { return [...this.unknown.values()].map(entry => entry.mutation); }

  async recover(mutationId: string, signal?: AbortSignal): Promise<NoteDocument | undefined> {
    const mutation = this.unknown.get(mutationId);
    if (!mutation) throw new Error(t`The exact interrupted note operation is unavailable. No new write was attempted.`);
    return (await this.confirm(mutation.mutation, this.signal(signal), mutation.records))[0];
  }

  dispose(): void { this.lifetime.abort(); }

  private async writableRecord(target: NoteLocation, signal: AbortSignal, revision?: string): Promise<RecordView> {
    this.check(signal);
    this.checkSettled();
    const record = await this.client.get(recordId(target), { include: revision === undefined ? undefined : noteInclude, signal });
    this.check(signal);
    if (record.id !== target.id || (revision !== undefined && (record.path !== target.path || record.revision !== revision)))
      throw new EditorGatewayError({ code: "conflict", reason: "revision_mismatch", recovery: "refresh", message: t`This note changed after it was opened. Reload before saving.` });
    if (record.state.hold || record.state.unresolved)
      throw new EditorGatewayError({ code: "conflict", reason: "protected_edit", recovery: "resolve_conflict", message: t`Resolve this note's protected edit before changing it.` });
    if (revision !== undefined) completeSource(record);
    return record;
  }

  /** With `intent`, the SDK derives the mutation ID from it, so a retried
   * action resubmits the same mutation; it is learned from the write or error. */
  private async write(operation: NextEditorPendingMutation["operation"], recordId: string,
    submit: (options: { mutationId?: string; intent?: string; signal: AbortSignal; include: typeof noteInclude }) => Promise<Write>, signal?: AbortSignal,
    intent?: string): Promise<NoteDocument | undefined> {
    try {
      return (await this.writeMany(operation, [recordId], submit, signal, intent))[0];
    } catch (error) {
      if (error instanceof WriteResultUnavailable) throw error.cause;
      throw error;
    }
  }

  private async writeMany(operation: NextEditorPendingMutation["operation"], recordIds: string[],
    submit: (options: { mutationId?: string; intent?: string; signal: AbortSignal; include: typeof noteInclude }) => Promise<Write>, signal?: AbortSignal,
    intent?: string): Promise<NoteDocument[]> {
    const current = this.signal(signal);
    const previous = this.writeTail;
    let release!: () => void;
    const next = new Promise<void>(resolve => { release = resolve; });
    this.writeTail = previous.then(() => next);
    try {
      await waitForTurn(previous, current);
      this.check(current);
      this.checkSettled();
      const mutation = { mutationId: intent === undefined ? crypto.randomUUID() : "", operation, recordIds, createdAt: new Date().toISOString() };
      let submitted: Write["receipt"] | undefined;
      try {
        const write = await submit({ ...(intent === undefined ? { mutationId: mutation.mutationId } : { intent }), signal: current, include: noteInclude });
        if (intent !== undefined) mutation.mutationId = write.mutationId;
        this.check(current);
        if (write.mutationId !== mutation.mutationId) throw new Error(t`The native write changed its mutation identity.`);
        submitted = write.receipt;
      } catch (error) {
        if (!mutation.mutationId && error instanceof MdbaseError && error.mutationId) mutation.mutationId = error.mutationId;
        // An error code alone does not prove non-capture: only the exact receipt
        // settles it. No receipt for this ID means nothing was written.
        if (!mutation.mutationId || !await this.captured(mutation.mutationId)) throw error;
      }
      return await this.confirm(mutation, current, submitted?.records, submitted?.state === "confirmed" ? submitted : undefined);
    } finally { release(); }
  }

  private async captured(mutationId: string): Promise<boolean> {
    try { await this.client.receipt(mutationId, { signal: AbortSignal.timeout(10_000) }); return true; }
    catch (error) { return !isMdbaseError(error, "not_found"); }
  }

  private async confirm(mutation: NextEditorPendingMutation, signal: AbortSignal, submitted?: readonly RecordView[], confirmed?: Write["receipt"]): Promise<NoteDocument[]> {
    // Still pending after the wait is saved on this device, not a failure.
    let receipt: Write["receipt"];
    try {
      receipt = confirmed ?? await this.client.awaitReceipt(mutation.mutationId, { timeoutMs: RECEIPT_WAIT_MS, signal }).catch((error: unknown) => {
        if (isMdbaseError(error, "cancelled")) throw error;
        this.check(signal);
        return this.client.receipt(mutation.mutationId, { signal });
      });
      this.check(signal);
      if (receipt.mutation !== mutation.mutationId) throw new Error(t`The native receipt changed its mutation identity.`);
      if (receipt.state === "unknown")
        throw new EditorGatewayError({ code: "outcome_unknown", recovery: "resolve_outcome", message: t`This note change is not confirmed. Check the interrupted operation before trying again.` }, { mutationId: mutation.mutationId });
    } catch (error) {
      this.unknown.set(mutation.mutationId, { mutation, records: submitted });
      throw error;
    }
    this.unknown.delete(mutation.mutationId);
    if (receipt.state === "rejected")
      throw new MdbaseError(receipt.problem ?? { code: "conflict", recovery: "resolve_conflict", message: t`The note change was rejected.` });
    if (receipt.status === "conflicted")
      throw new MdbaseError({ code: "conflict", recovery: "resolve_conflict", message: t`This note change has a conflict. Resolve it before continuing.` });
    if (mutation.operation === "delete") return [];
    try {
      const witnesses = mutation.recordIds.map(id => {
        const witness = submitted?.find(view => view.id === id) ?? receipt.records?.find(view => view.id === id);
        if (!witness) throw missingWriteVersion();
        return witness;
      });
      // A read may fill in bytes for a witnessed revision. The receipt owns
      // every revision and path that will be returned to the command.
      const missing = witnesses.filter(view => view.document === undefined || view.body === undefined);
      const options = { include: noteInclude, signal };
      let sources: RecordView[] = [];
      if (missing.length === 1) sources = [await this.client.get(missing[0].id, options)];
      if (missing.length > 1) sources = await this.client.readMany(missing.map(view => view.id), options);
      this.check(signal);
      return witnesses.map(witness => {
        const source = sources.find(view => view.id === witness.id) ?? witness;
        if (source.revision !== witness.revision) throw missingWriteVersion();
        completeSource(source);
        return noteDocument({ ...witness, body: source.body, document: source.document }, receipt.state === "pending");
      });
    } catch (error) {
      if (receipt.state === "pending") this.unknown.set(mutation.mutationId, { mutation, records: submitted });
      throw new WriteResultUnavailable(gatewayError(error), { cause: error });
    }
  }

  private checkSettled() {
    if (this.unknown.size) throw new Error(t`Check your unconfirmed change before making another one. Nothing new was saved.`);
  }

  private check(signal: AbortSignal): void {
    if (!this.isCurrent())
      throw new EditorGatewayError({ code: "cancelled", recovery: "none", message: t`This collection is no longer open in mdbase editor.` });
    signal.throwIfAborted();
  }

  private signal(extra?: AbortSignal): AbortSignal {
    this.check(this.lifetime.signal);
    extra?.throwIfAborted();
    return AbortSignal.any([this.lifetime.signal, ...(extra ? [extra] : []), AbortSignal.timeout(45_000)]);
  }
}

export function noteDocument(record: RecordView, pending = record.state.state === "pending"): NoteDocument {
  requireSource(record);
  return { ...(pending ? { pendingSync: true as const } : {}),
      id: record.id, path: record.path, revision: record.revision, types: [...record.types],
      frontmatter: record.frontmatter, effectiveFrontmatter: record.effective ?? record.frontmatter,
      body: record.body, document: record.document,
      file: { path: record.path, ...(record.mtime === undefined ? {} : { mtime: new Date(record.mtime).toISOString() }) } };
}

function renameOperation(target: NoteLocation, to: string, updateRefs: boolean) {
  return { kind: "rename" as const, id: recordId(target), from: target.path, to, updateRefs };
}

function recordId(target: NoteLocation) {
  if (!target.id) throw new Error(t`This item changed elsewhere. Review the latest version before trying again.`);
  return target.id;
}

const noteInclude = { body: true, effective: true, document: true };
function requireSource(record: RecordView): asserts record is RecordView & { body: string; document: string } {
  if (record.body === undefined || record.document === undefined)
    throw unsupported(t`Mdbase did not return the complete note source. No source was reconstructed.`);
}
function completeSource(record: RecordView): asserts record is RecordView & { body: string; document: string } {
  requireSource(record);
  if (revisionOf(record.document) !== record.revision)
    throw unsupported(t`The complete note source does not match its native revision. No source was reconstructed or submitted.`);
}
function missingWriteVersion() {
  return new EditorGatewayError({ code: "outcome_unknown", reason: "unqualified_readback", recovery: "refresh",
    message: t`The original complete note source is unavailable.` });
}
function unsupported(message: string): MdbaseError { return new EditorGatewayError({ code: "invalid_request", recovery: "fix_request", reason: "unsupported", message }); }

function waitForTurn(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void previous.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}
