import { observationStart, emitRequestObservation, isUncertain } from "./application/request-observation.js";
/**
 * Files: handles, streams, progress and materialization (`replica-client-api.md` §10).
 *
 * Apps see file handles and byte streams. Blob parts, sealing and the carrying
 * transport stay inside the replica.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import type { CborValue } from "./cbor.js";
import { hash as hashCodec, hashFromBytes, list, plainAnswer, uint, uuid as uuidCodec } from "./codec.js";
import type { ChangesWatch, MdbaseClient, ReadOptions, Write, WriteOptions } from "./client.js";
import { isMdbaseError, MdbaseError, mdbaseError } from "./errors.js";
import { withMutation, type Session } from "./session.js";
import { ownRequestDeadline, withRequestDeadline } from "./request-deadline.js";
import { uuidv7 } from "./values.js";

/** How long an upload or read waits for the replica's one attachment region (a
 * transfer holds it at most a minute without progress) before reporting it busy. */
const REGION_BUSY_WAIT_MS = 90_000;
/** Longer than the replica's region-busy budget. Applies only while an upload
 * owns the FIFO slot, from its first source read through its commit reply. */
const UPLOAD_STALL_MS = 120_000;

/** Wait for a FIFO turn or a Blob read, neither of which accepts a signal. */
function waitForUpload<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const stop = () => reject(mdbaseError("cancelled", "upload aborted"));
    if (signal.aborted) { stop(); return; }
    signal.addEventListener("abort", stop, {once: true});
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Whether `e` refused to open a transfer because the attachment region is in use:
 * nothing was opened, so opening again is safe. */
function regionBusy(e: unknown, until: number): e is MdbaseError {
  return isMdbaseError(e, "unavailable") && e.reason === "hosted_chunk_busy" && Date.now() < until;
}
/** Wait as the replica asked (bounded) before opening a transfer again. */
function regionPause(e: MdbaseError, what: string, signal?: AbortSignal): Promise<void> {
  const ms = Math.min(Math.max(e.retryAfterMs ?? 1000, 250), 5000);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(mdbaseError("cancelled", `${what} aborted`));
    const done = () => { signal?.removeEventListener("abort", stop); resolve(); };
    const timer = setTimeout(done, ms);
    const stop = () => { clearTimeout(timer); reject(mdbaseError("cancelled", `${what} aborted`)); };
    signal?.addEventListener("abort", stop, { once: true });
  });
}
import { ChangesResult, FileChunk, fileChunk, fileStreamFailure, FileView, fileView, listFilesResult, ListFilesResult, Materialization, materialization, MediaClass, mediaClass, openUploadParams, OpenUploadParams, openUploadResult, receipt as receiptCodec, transferProgress, TransferProgress, uploadChunkParams, Uuid } from "./wire.js";
import type { HelloResult } from "./wire.js";

/** Convenience reads that return whole bytes are capped, as today (§10.2). */
export const MAX_CONVENIENCE_BYTES = 64 * 1024 * 1024;
/** Bytes held per stream for chunks that overtake their `read_file` response. */
const EARLY_CHUNK_BYTES = 8 * 1024 * 1024;

export type FileRef = Uuid | { path: string } | FileView;

/** What a session may do with files. Same vocabulary as Connect's file capability. */
export type FileAction = "list" | "read" | "add" | "replace" | "move" | "delete";
/** Where file actions apply: the whole file namespace, or only these folders
 * (compared by the replica's path key; records are never folder-scoped). */
export type FileScope = { readonly kind: "collection" } | { readonly kind: "selected_folders"; readonly folders: readonly string[] };
export interface FileGrant {
  readonly actions: readonly FileAction[];
  readonly scope: FileScope;
}

// policy.md §5: files have no capability group of their own.
const FILE_ACTION_CAPABILITY: ReadonlyArray<readonly [FileAction, string]> = [
  ["list", "collection.read"],
  ["read", "collection.read"],
  ["add", "records.create"],
  ["replace", "records.edit"],
  ["move", "records.edit"],
  ["delete", "records.delete"],
];

/**
 * The file actions and folder scope of a session, mapped from its native grant.
 * `null` when the scope is unknown: a grant session on a producer before API 1.2,
 * which does not report `file_folders`. The replica still checks every call.
 */
export function fileGrant(hello: HelloResult): FileGrant | null {
  const { grant } = hello;
  if (grant.grant !== undefined && hello.version.major === 1 && hello.version.minor < 2) return null;
  const held = new Set(grant.capabilities);
  // A grant is bounded by its member's role: viewers never write.
  const actions = FILE_ACTION_CAPABILITY
    .filter(([, capability]) => held.has(capability) && (capability === "collection.read" || grant.role !== "viewer"))
    .map(([action]) => action);
  const scope: FileScope = grant.fileFolders === undefined
    ? Object.freeze({ kind: "collection" as const })
    : Object.freeze({ kind: "selected_folders" as const, folders: Object.freeze([...grant.fileFolders]) });
  return Object.freeze({ actions: Object.freeze(actions), scope });
}

/** SDK-internal: the app's declared file actions joined with the person's
 * recorded choices. Not exported from the package index. */
export interface FileAccessGate {
  /** Throws a typed `forbidden` error (`access_required` / `access_undeclared`). */
  check(action: FileAction): void;
  allows(action: FileAction): boolean;
}
const gates = new WeakMap<FilesApi, FileAccessGate>();
export function bindFileAccess(files: FilesApi, gate: FileAccessGate): void { gates.set(files, gate); }

function fileRef(f: FileRef): CborValue {
  if (typeof f === "string") return uuidCodec.enc(f);
  if ("id" in f) return uuidCodec.enc(f.id);
  return f.path;
}

function fileId(f: FileRef): Uuid {
  if (typeof f === "string") return f;
  if ("id" in f) return f.id;
  throw mdbaseError("invalid_request", "this operation needs a file ID; get() the file first");
}

function m(entries: [number, CborValue | undefined][]): Map<number, CborValue> {
  const out = new Map<number, CborValue>();
  for (const [k, v] of entries) if (v !== undefined) out.set(k, v);
  return out;
}

export interface UploadOptions {
  signal?: AbortSignal;
  onProgress?: (p: TransferProgress) => void;
  /** Reuse to resume an interrupted upload (retry-safe). Default: a new UUIDv7. */
  transferId?: Uuid;
  /** Replace this file (absent = a new file). */
  fileId?: Uuid;
  /** CAS on replace: the digest the caller last saw. */
  ifRevision?: string;
  mutationId?: Uuid;
}

/** Anything the SDK can upload from. */
export type UploadSource = Uint8Array | Blob | ArrayBuffer;

/** A tracked upload receipt with its original, replica-owned file identity. */
export interface FileWrite extends Write {
  readonly fileId: Uuid;
}

async function sliceBytes(src: UploadSource, start: number, end: number): Promise<Uint8Array> {
  if (src instanceof Uint8Array) return src.subarray(start, end);
  if (src instanceof ArrayBuffer) return new Uint8Array(src, start, end - start);
  return new Uint8Array(await src.slice(start, end).arrayBuffer());
}

function sizeOf(src: UploadSource): number {
  if (src instanceof Uint8Array || src instanceof ArrayBuffer) return src.byteLength;
  return src.size;
}

export class FilesApi {
  private uploading: Promise<void> = Promise.resolve();
  private progress = new Map<Uuid | number, (p: TransferProgress) => void>();
  private streams = new Map<number, { onChunk(c: FileChunk): void; onEnd(e?: Error): void }>();
  private wired = new WeakSet<Session>();
  private opening = 0;
  private early = new Map<number, FileChunk[]>();
  private earlyFailures = new Map<number, MdbaseError>();

  constructor(private client: MdbaseClient) {
    client.onSession((s) => this.wire(s));
  }

  /** The current session's file actions and folder scope ({@link fileGrant}). */
  get grant(): FileGrant | null {
    const grant = fileGrant(this.client.hello), gate = gates.get(this);
    // Reads are not gated; writes the person has not allowed are not offered.
    return grant && gate ? Object.freeze({ ...grant, actions: Object.freeze(grant.actions.filter((a) => a === "list" || a === "read" || gate.allows(a))) }) : grant;
  }

  /**
   * Follow non-record file changes: uploads and replacements are puts, a move is
   * a removal at the old path then a put at the new one, deletions are removals.
   * It is {@link MdbaseClient.watchChanges} narrowed to files, with the same
   * lifecycle, reconnect and `reset` (re-read your file cache) semantics; batches
   * with no file change are skipped. A removal the replica could not classify
   * is passed on (dropping an unknown ID is harmless); an unclassified put turns
   * the batch into a reset. Requires API 1.2, else `upgrade_required`.
   */
  watch(onChanges: (batch: ChangesResult) => void, options: { cursor?: string } = {}): ChangesWatch {
    const { version } = this.client.hello;
    if (version.major !== 1 || version.minor < 2) {
      throw mdbaseError("upgrade_required", "this replica's change feed does not name files", "change_entity_unsupported");
    }
    return this.client.watchChanges((batch) => {
      const changes = batch.changes.filter((c) => c.entity === "file" || (c.entity === undefined && c.kind === "remove"));
      const unclassified = batch.changes.some((c) => c.entity === undefined && c.kind === "put");
      if (unclassified) onChanges({ changes: [], cursor: batch.cursor, reset: true });
      else if (changes.length || batch.reset) onChanges({ changes, cursor: batch.cursor, reset: batch.reset });
    }, options);
  }

  private wire(s: Session): void {
    if (this.wired.has(s)) return;
    this.wired.add(s);
    s.onPush("transfer_progress", (p) => {
      try {
        const t = transferProgress.dec(p);
        this.progress.get(t.id)?.(t);
      } catch {
        // ignore
      }
    });
    s.onPush("file_chunk", (p) => {
      try {
        const c = fileChunk.dec(p);
        const st = this.streams.get(c.stream);
        if (st) st.onChunk(c);
        else if (this.opening > 0) {
          // Chunks can overtake the `read_file` response. The replica sends at most
          // 8 MiB unacknowledged per stream (§10.2); hold no more than that.
          const q = this.early.get(c.stream) ?? [];
          const held = q.reduce((n, x) => n + x.bytes.length, 0);
          if (held + c.bytes.length <= EARLY_CHUNK_BYTES && this.early.size < 16) {
            q.push(c);
            this.early.set(c.stream, q);
          }
        }
      } catch {
        // ignore
      }
    });
    // One download failed; the session and every other operation carry on.
    s.onPush("file_stream_failed", (p) => {
      try {
        const { stream, problem } = fileStreamFailure.dec(p);
        const st = this.streams.get(stream);
        if (st) {
          this.streams.delete(stream);
          st.onEnd(new MdbaseError(problem));
        } else if (this.opening > 0 && this.earlyFailures.size < 16) {
          this.earlyFailures.set(stream, new MdbaseError(problem));
        }
      } catch {
        // ignore
      }
    });
    s.onClose((e) => {
      for (const st of this.streams.values()) st.onEnd(e ?? mdbaseError("unavailable", "connection closed"));
      this.streams.clear();
    });
  }

  private async session(signal?: AbortSignal, read = false): Promise<Session> {
    const s = await (read ? this.client.readyForRead(signal) : this.client.ready({ signal }));
    this.wire(s);
    return s;
  }

  /** One page of the files in a folder. */
  listPage(
    o: { folder?: string; media?: MediaClass[]; cursor?: string; limit?: number; signal?: AbortSignal } = {},
  ): Promise<ListFilesResult> {
    return this.client.call(
      "list_files",
      m([
        [0, o.folder],
        [1, o.media?.map((x) => mediaClass.enc(x))],
        [2, o.cursor],
        [3, o.limit],
      ]),
      { codec: listFilesResult, retry: true, ...(o.signal ? { signal: o.signal } : {}) },
    );
  }

  /** Every file in a folder (all pages). */
  async *list(
    o: { folder?: string; media?: MediaClass[]; pageSize?: number; signal?: AbortSignal } = {},
  ): AsyncGenerator<FileView> {
    let cursor: string | undefined;
    for (;;) {
      const page = await this.listPage({
        ...o,
        ...(cursor ? { cursor } : {}),
        ...(o.pageSize ? { limit: o.pageSize } : {}),
      });
      yield* page.files;
      if (!page.cursor) return;
      cursor = page.cursor;
    }
  }

  /** One file's handle by ID or path. `o.signal` cancels the read. */
  get(f: FileRef, o: ReadOptions = {}): Promise<FileView> {
    return this.client.call("get_file", m([[0, fileRef(f)]]), {
      codec: fileView,
      retry: true,
      ...(o.signal ? { signal: o.signal } : {}),
    });
  }

  /** Confirm a completed transfer and return its verified file metadata. The
   * default 30 s wait covers confirmation, publication and readback together.
   * On an uncertain outcome, resolve the original mutation before retrying. */
  async settle(write: FileWrite, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<FileView> {
    const { mutationId, fileId } = write;
    const timeoutMs = options.timeoutMs ?? 30_000;
    try {
      return await withRequestDeadline(timeoutMs, options.signal, async signal => {
        let receipt = write.receipt;
        if (receipt.state === "pending") {
          try { receipt = await this.client.awaitReceipt(mutationId, { timeoutMs, signal }); }
          catch (cause) {
            if (signal.aborted) throw signal.reason;
            throw new MdbaseError({ code: "outcome_unknown", recovery: "resolve_outcome", message: "Could not verify the upload receipt." }, { cause });
          }
        }
        if (receipt.mutation !== mutationId) throw mdbaseError("internal", "Received an unrelated upload receipt.");
        if (receipt.state === "rejected") throw new MdbaseError(receipt.problem ?? {
          code: "conflict", recovery: "resolve_conflict", message: "The upload was rejected.",
        });
        if (receipt.state !== "confirmed" || receipt.status !== "applied" || receipt.conflicts?.length || receipt.seq === undefined) {
          throw mdbaseError("outcome_unknown", "The upload has no confirmed applied receipt.");
        }
        // File-backed replicas can confirm before publication finishes. A push
        // can also overtake the await response or omit an earlier publication.
        const publication = write.receipt.published === "published" || write.receipt.published === "not_published"
          ? write.receipt.published : receipt.published ?? write.receipt.published;
        if (publication === "publishing") {
          await new Promise<void>((resolve, reject) => {
            const abort = () => { unsubscribe(); reject(signal.reason); };
            const unsubscribe = write.onReceipt(updated => {
              if (updated.state !== "rejected" && updated.state !== "unknown" &&
                  updated.published !== "published" && updated.published !== "not_published") return;
              unsubscribe();
              signal.removeEventListener("abort", abort);
              if (updated.state === "rejected" && updated.problem) reject(new MdbaseError(updated.problem));
              else if (updated.state !== "rejected" && updated.state !== "unknown" && updated.published === "published") resolve();
              else reject(mdbaseError("outcome_unknown", "The file publication was not confirmed."));
            });
            if (signal.aborted) abort();
            else signal.addEventListener("abort", abort, { once: true });
          });
        } else if (publication === "not_published") {
          throw mdbaseError("outcome_unknown", "The file was not published.");
        }
        let file: FileView;
        try { file = await this.get(fileId, { signal }); }
        catch (cause) {
          if (signal.aborted) throw signal.reason;
          throw new MdbaseError({ code: "outcome_unknown", recovery: "resolve_outcome", message: "Could not verify the uploaded file." }, { cause });
        }
        if (file.id !== fileId || file.confirmedSeq !== receipt.seq || file.hold || file.state === "pending_upload") {
          throw mdbaseError("outcome_unknown", "The current file does not confirm this upload.");
        }
        return file;
      }, { operation: "receipt", appVersion: this.client.appVersion });
    } catch (error) {
      throw withMutation(error, "file settlement", { mutationId });
    }
  }

  /**
   * Upload a file. Resumable: on a dropped link it reconnects and sends only the chunks
   * the replica lacks. Returns the `file_put` write: `confirmed` means the bytes are
   * durable in the collection. Concurrent calls run in FIFO order on the
   * session's single upload lane. A queued caller can cancel immediately. Two
   * minutes without progress ends the active transfer with `upload_stalled`.
   * Confirmation runs outside the lane.
   */
  async upload(path: string, source: UploadSource, o: UploadOptions = {}): Promise<FileWrite> {
    const options = { ...o };
    const previous = this.uploading;
    const upload = waitForUpload(previous, options.signal).then(() => this.uploadQueued(path, source, options));
    // A skipped waiter may settle before its predecessor. Keep the next caller
    // behind both, even when the skipped waiter was already aborted at enqueue.
    const settled = upload.then(() => {}, () => {});
    this.uploading = previous.then(() => settled);
    return upload;
  }

  private async uploadQueued(path: string, source: UploadSource, o: UploadOptions): Promise<FileWrite> {
    gates.get(this)?.check(o.fileId ? "replace" : "add");
    if (o.signal?.aborted) throw mdbaseError("cancelled", "upload aborted");
    const started = observationStart();
    let bytesMoved = 0;
    let lastAdvance: number | undefined;
    const stalled = new AbortController();
    const signal = o.signal ? AbortSignal.any([o.signal, stalled.signal]) : stalled.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    const armWatchdog = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stalled.abort(), UPLOAD_STALL_MS);
    };
    const progress = (done?: number) => {
      if (!active || signal.aborted) return;
      if (done !== undefined && done > bytesMoved) {
        bytesMoved = done;
        lastAdvance = observationStart();
      }
      armWatchdog();
    };
    const mutationId = o.mutationId ?? uuidv7();
    let commitSent = false;
    const release = ownRequestDeadline(signal);
    armWatchdog();
    try {
      return await this.transfer(path, source, {...o, signal, mutationId}, progress, () => { commitSent = true; });
    } catch (error) {
      const timedOut = stalled.signal.aborted && signal.reason === stalled.signal.reason;
      if (timedOut || isUncertain(error)) {
        emitRequestObservation(started, {operation: "upload", appVersion: this.client.appVersion,
          bytesMoved, progressing: !timedOut && lastAdvance !== undefined &&
            observationStart() - lastAdvance < UPLOAD_STALL_MS});
      }
      if (signal.aborted && signal.reason === stalled.signal.reason && isMdbaseError(error, "cancelled")) {
        throw withMutation(mdbaseError(commitSent ? "outcome_unknown" : "unavailable",
          "File upload made no progress for two minutes", "upload_stalled"), "upload", {mutationId});
      }
      throw error;
    } finally { active = false; clearTimeout(timer); release(); }
  }

  private async transfer(path: string, source: UploadSource, o: UploadOptions & {signal: AbortSignal; mutationId: Uuid},
    progress: (done?: number) => void, committing: () => void): Promise<FileWrite> {
    const size = sizeOf(source);
    const h = sha256.create();
    const step = 4 * 1024 * 1024;
    for (let off = 0; off < size; off += step) {
      h.update(await waitForUpload(sliceBytes(source, off, Math.min(size, off + step)), o.signal));
      progress();
    }
    const digest = hashFromBytes(h.digest());
    const transfer = o.transferId ?? uuidv7();
    const open: OpenUploadParams = { transfer, path, size, digest, mutationId: o.mutationId };
    if (o.fileId) open.fileId = o.fileId;
    if (o.ifRevision) open.ifRevision = o.ifRevision;
    const observed = new Map<TransferProgress["phase"], number>();
    const onProgress = (p: TransferProgress) => {
      if (p.done > (observed.get(p.phase) ?? -1)) {
        observed.set(p.phase, p.done);
        progress(p.done);
      }
      o.onProgress?.(p);
    };
    this.progress.set(transfer, onProgress);
    const busyUntil = Date.now() + REGION_BUSY_WAIT_MS;
    try {
      for (;;) {
        try {
          return await this.uploadOnce(source, size, open, o, onProgress, committing);
        } catch (e) {
          // A dropped link may resume the same transfer. A busy region never opened it.
          if (!o.signal.aborted && isMdbaseError(e, "unavailable") && this.client.link === "reconnecting") continue;
          if (!regionBusy(e, busyUntil)) throw e;
          await regionPause(e, "upload", o.signal);
        }
      }
    } catch (e) {
      this.progress.delete(transfer);
      await this.releaseUpload(transfer, AbortSignal.timeout(1000)).catch(() => {});
      throw withMutation(e, "upload", {mutationId: open.mutationId});
    }
  }

  private async uploadOnce(source: UploadSource, size: number, open: OpenUploadParams, o: UploadOptions,
    onProgress: (p: TransferProgress) => void, committing: () => void): Promise<FileWrite> {
    const s = await this.session(o.signal);
    const sig = o.signal ? { signal: o.signal } : {};
    const opened = await s.request("open_upload", openUploadParams.enc(open), { codec: openUploadResult, ...sig });
    if (opened.fileId === undefined) {
      const required = s.hello.version.minor >= 1;
      throw mdbaseError(required ? "internal" : "upgrade_required", "the replica does not return upload file identity", {
        reason: required ? "file_upload_identity_missing" : "file_upload_identity_unsupported",
      });
    }
    if (opened.transfer !== open.transfer || (open.fileId !== undefined && opened.fileId !== open.fileId)) {
      throw mdbaseError("internal", "the replica returned an unrelated upload identity", {
        reason: "file_upload_identity_mismatch",
      });
    }
    const have = new Set(opened.received);
    // Empty uploads have no input fragments; native commit seals the empty object.
    const chunks = Math.ceil(size / opened.chunkSize);
    let done = have.size * opened.chunkSize;
    // A few chunks in flight keeps the link busy without unbounded buffering.
    const inflight = new Set<Promise<void>>();
    for (let i = 0; i < chunks; i++) {
      if (have.has(i)) continue;
      const start = i * opened.chunkSize;
      const bytes = await waitForUpload(sliceBytes(source, start, Math.min(size, start + opened.chunkSize)), o.signal);
      const p = s
        .request("upload_chunk", uploadChunkParams.enc({ transfer: open.transfer, index: i, bytes }), sig)
        .then(() => {
          done += bytes.length;
          onProgress({ id: open.transfer, phase: "receiving", done: Math.min(done, size), total: size });
        });
      inflight.add(p);
      void p.finally(() => inflight.delete(p)).catch(() => {});
      if (inflight.size >= 4) await Promise.race(inflight);
    }
    await Promise.all(inflight);
    committing();
    const r = await s.request("commit_upload", m([[0, uuidCodec.enc(open.transfer)]]), {
      codec: plainAnswer(receiptCodec),
      ...sig,
    });
    const w = Object.assign(this.client._track(r), { fileId: opened.fileId });
    if (o.onProgress) {
      this.progress.set(open.transfer, o.onProgress);
      void w.confirmed.finally(() => this.progress.delete(open.transfer)).catch(() => {});
    } else {
      this.progress.delete(open.transfer);
    }
    return w;
  }

  /** Release the upload lane. An already captured write remains durable; use its receipt to resolve the outcome. */
  abortUpload(transferId: Uuid): Promise<void> {
    return this.releaseUpload(transferId);
  }

  private releaseUpload(transferId: Uuid, signal?: AbortSignal): Promise<void> {
    return this.client.call("abort_upload", m([[0, uuidCodec.enc(transferId)]]), { signal }).then(() => {});
  }

  /**
   * Stream a file's bytes, pinned to one revision. Chunks arrive in order; the stream
   * closes only after the replica verified the whole-file digest. For canonical
   * unindexed Markdown Blob sources, only a full read is supported: partial ranges
   * refuse `unindexed_full_read_required`, and successful close additionally gates
   * exact source count and UTF-8. Earlier chunks are provisional; `.file` resolves
   * metadata, not final source verification. Cancellation rejects pending metadata
   * and requests cleanup of the original pending request or returned stream, even
   * when it wins before the stream ID is installed. AttachmentV1 ranges stay unchanged.
   */
  downloadStream(
    f: FileRef,
    o: {
      signal?: AbortSignal;
      onProgress?: (p: TransferProgress) => void;
      range?: [offset: number, length: number];
      revision?: string;
    } = {},
  ): ReadableStream<Uint8Array> & { file: Promise<FileView> } {
    let streamId: number | null = null;
    let session: Session | null = null;
    let fileResolve!: (f: FileView) => void;
    let fileReject!: (e: unknown) => void;
    const file = new Promise<FileView>((res, rej) => ((fileResolve = res), (fileReject = rej)));
    file.catch(() => {});
    const self = this;
    const pending = new AbortController();
    const cancelledError = mdbaseError("cancelled", "file download cancelled");
    let cancelled = false;
    let finished = false;
    let cancelSent = false;
    let detachAbort = () => {};
    const cancelRemote = () => {
      if (streamId === null) return;
      self.streams.delete(streamId);
      self.early.delete(streamId);
      if (!cancelSent) {
        cancelSent = true;
        void session?.request("cancel_stream", m([[0, streamId]])).catch(() => {});
      }
    };
    const cancel = () => {
      if (finished) return;
      cancelled = true;
      detachAbort();
      fileReject(cancelledError);
      // Stop session acquisition or an unsettled read_file request. If its
      // response already settled, start must still cancel the late stream ID.
      pending.abort();
      cancelRemote();
    };
    const stream = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        const onAbort = () => {
          if (finished || cancelled) return;
          cancel();
          ctrl.error(cancelledError);
        };
        detachAbort = () => o.signal?.removeEventListener("abort", onAbort);
        o.signal?.addEventListener("abort", onAbort, { once: true });
        if (o.signal?.aborted) { onAbort(); return; }
        try {
          session = await self.session(pending.signal, true);
          if (cancelled) return;
          const p = m([[0, fileRef(f)]]);
          if (o.range) p.set(1, [o.range[0], o.range[1]]);
          if (o.revision) p.set(2, hashCodec.enc(o.revision));
          // Register before requesting: chunks may arrive right after the response.
          let total = 0;
          let received = 0;
          self.opening++;
          let r: Map<number, CborValue>;
          try {
            const busyUntil = Date.now() + REGION_BUSY_WAIT_MS;
            for (;;) {
              try {
                r = (await session.request("read_file", p, { signal: pending.signal })) as Map<number, CborValue>;
                break;
              } catch (e) {
                // Another transfer holds the replica's one attachment region.
                if (!regionBusy(e, busyUntil)) throw e;
                await regionPause(e, "download", pending.signal);
              }
            }
          } finally {
            self.opening--;
          }
          streamId = uint.dec(r.get(0) ?? null);
          const early = self.early.get(streamId) ?? [];
          const earlyFailure = self.earlyFailures.get(streamId);
          self.early.delete(streamId);
          self.earlyFailures.delete(streamId);
          if (self.opening === 0) {
            self.early.clear();
            self.earlyFailures.clear();
          }
          if (cancelled) {
            // reader.cancel on the already-closed local stream cannot run its
            // underlying cancel twice. Own this late cleanup inside the SDK.
            cancelRemote();
            finished = true;
            return;
          }
          const view = fileView.dec(r.get(1) ?? null);
          fileResolve(view);
          total = o.range ? o.range[1] : view.size;
          const deliver = (c: FileChunk) => {
            if (cancelled || finished) return;
            ctrl.enqueue(c.bytes);
            received += c.bytes.length;
            o.onProgress?.({ id: streamId!, phase: "streaming", done: received, total });
            // Progress callbacks can synchronously abort/cancel this reader.
            if (cancelled || finished) return;
            void session!.request("ack_chunks", m([[0, streamId!], [1, c.offset + c.bytes.length]])).catch(() => {});
            if (c.last && !cancelled && !finished) {
              finished = true;
              detachAbort();
              self.streams.delete(streamId!);
              ctrl.close();
            }
          };
          self.streams.set(streamId, {
            onChunk: deliver,
            onEnd: (e) => {
              finished = true;
              detachAbort();
              ctrl.error(e ?? mdbaseError("unavailable", "stream ended"));
            },
          });
          for (const c of early) deliver(c);
          if (earlyFailure && !finished) {
            self.streams.delete(streamId);
            finished = true;
            detachAbort();
            ctrl.error(earlyFailure);
          }
        } catch (e) {
          finished = true;
          detachAbort();
          if (self.opening === 0) {
            self.early.clear();
            self.earlyFailures.clear();
          }
          cancelRemote();
          fileReject(e);
          ctrl.error(e);
        }
      },
      cancel,
    });
    return Object.assign(stream, { file });
  }

  /** The fully verified source as bytes (at most 64 MiB; larger files use
   * `downloadStream`). Includes canonical unindexed Markdown Blob sources;
   * ordinary Blob support and AttachmentV1 behavior are unchanged. */
  async download(f: FileRef, o: { signal?: AbortSignal; onProgress?: (p: TransferProgress) => void } = {}): Promise<Uint8Array> {
    const view = typeof f === "object" && "size" in f ? f : await this.get(f, o);
    if (view.size > MAX_CONVENIENCE_BYTES) {
      throw mdbaseError("too_large", `file is ${view.size} bytes; use downloadStream`, {
        details: { limit: MAX_CONVENIENCE_BYTES },
      });
    }
    const out = new Uint8Array(view.size);
    let off = 0;
    const reader = this.downloadStream(view, o).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out.set(value, off);
      off += value.length;
    }
    return out.subarray(0, off);
  }

  /** Materialize a remote file on this device. `o.signal` cancels the request. */
  fetch(f: FileRef, o: ReadOptions = {}): Promise<void> {
    return this.client
      .call("fetch_file", m([[0, uuidCodec.enc(fileId(f))]]), { retry: true, ...(o.signal ? { signal: o.signal } : {}) })
      .then(() => {});
  }

  /** Drop the local copy of a confirmed, unheld file (hosting app only). */
  evict(f: FileRef): Promise<void> {
    return this.client.call("evict_file", m([[0, uuidCodec.enc(fileId(f))]])).then(() => {});
  }

  getMaterialization(): Promise<Materialization> {
    return this.client.call("get_materialization", null, { codec: materialization, retry: true });
  }

  setMaterialization(v: Materialization): Promise<void> {
    return this.client.call("set_materialization", materialization.enc(v)).then(() => {});
  }

  /** Move a file; `updateRefs` rewrites links to it. */
  async move(
    f: FileView,
    to: string,
    o: WriteOptions & { updateRefs?: boolean; ifRevision?: string } = {},
  ): Promise<Write> {
    gates.get(this)?.check("move");
    const op = { kind: "file_move" as const, id: f.id, from: f.path, to, updateRefs: o.updateRefs ?? true };
    return this.client.submit([o.ifRevision ? { ...op, ifRevision: o.ifRevision } : op], o);
  }

  /** Delete a file. With a FileView, a concurrent replacement supersedes the delete. */
  async delete(f: FileRef, o: WriteOptions & { ifRevision?: string } = {}): Promise<Write> {
    gates.get(this)?.check("delete");
    const op: import("./wire.js").Op = { kind: "file_delete", id: fileId(f) };
    if (typeof f === "object" && "digest" in f) op.base = f.digest;
    if (o.ifRevision) op.ifRevision = o.ifRevision;
    return this.client.submit([op], o);
  }
}

export { list };
