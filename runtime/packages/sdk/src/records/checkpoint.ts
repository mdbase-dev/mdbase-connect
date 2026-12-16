import { decode, encode, fromHex, toHex, type CborValue } from "../cbor.js";
import { mdbaseError } from "../errors.js";
import { toValue, type JsonObject, type JsonValue } from "../plain.js";
import { revisionOf } from "../values.js";
import { problem } from "./witness.js";
import type { Problem } from "../wire.js";
import type { RecordCheckpointEntry, RecordCheckpointStore, RecordCheckpointOptions, RecordRecoveryRef } from "./types.js";

export interface DraftBase {
    body: string | null;
    revision: string | null;
    frontmatter: JsonObject;
}
type PackedPatch = [string, string | null][];
export interface StoredDraft {
    version: 1;
    base: DraftBase;
    body: string;
    patch: PackedPatch;
    /** `loose`: the write named no revision of the whole record. */
    capture: { ref: RecordRecoveryRef; body: string; patch: PackedPatch; loose?: true } | null;
}

// Retain exact native field types, including integral floats, large integers and unsets.
export function packPatch(patch: Map<string, CborValue | undefined>): PackedPatch {
    return [...patch].map(([k, v]) => [k, v === undefined ? null : toHex(encode(v))]);
}
function invalidDraft() {
    return mdbaseError("invalid_request", "The stored record draft cannot be read.");
}
function object(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object") return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === null || Object.getPrototypeOf(prototype) === null && !Array.isArray(value);
}
function json(value: unknown): value is JsonValue {
    if (Array.isArray(value)) return value.every(json);
    if (object(value)) return Object.values(value).every(json);
    return value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value);
}
function nullableText(value: unknown): value is string | null {
    return value === null || typeof value === "string";
}
function unpackPatch(patch: unknown) {
    if (!Array.isArray(patch)) throw invalidDraft();
    const fields = new Map<string, CborValue | undefined>();
    for (const pair of patch) {
        if (!Array.isArray(pair) || pair.length !== 2) throw invalidDraft();
        const [key, hex] = pair;
        if (typeof key !== "string" || !nullableText(hex) || fields.has(key)) throw invalidDraft();
        const value = hex === null ? undefined : decode(fromHex(hex));
        if (value !== undefined && !fieldValue(value)) throw invalidDraft();
        fields.set(key, value);
    }
    return fields;
}
/** A value `patchFrontmatter` stages: text-keyed data, no byte strings. */
function fieldValue(value: CborValue): boolean {
    if (value instanceof Uint8Array) return false;
    if (Array.isArray(value)) return value.every(fieldValue);
    if (value instanceof Map) return [...value].every(([key, v]) => typeof key === "string" && fieldValue(v));
    return true;
}
function decodeCapture(value: unknown, recordId: string) {
    if (value === null) return null;
    if (!object(value) || typeof value.body !== "string" || (value.loose !== undefined && value.loose !== true))
        throw invalidDraft();
    const ref = value.ref;
    if (!object(ref) || ref.recordId !== recordId || typeof ref.mutationId !== "string" ||
        !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ref.mutationId) || !nullableText(ref.baseRevision))
        throw invalidDraft();
    // The log names a mutation in lower case, and a receipt is matched by that name.
    return {body: value.body, patch: unpackPatch(value.patch), loose: value.loose,
        ref: {recordId, mutationId: ref.mutationId.toLowerCase(), baseRevision: ref.baseRevision}};
}
function importCheckpoint(input: NonNullable<RecordCheckpointOptions["importDraft"]>): StoredDraft {
    const {fields = {}, baseFrontmatter = {}, recovery} = input;
    if (!object(fields) || !Object.values(fields).every(v => v === undefined || json(v))) throw invalidDraft();
    const patch = packPatch(new Map(Object.entries(fields).map(([key, v]) => [key, v === undefined ? undefined : toValue(v)])));
    return {version: 1, body: input.body, patch,
        base: {body: input.baseBody, revision: input.baseRevision ?? null, frontmatter: baseFrontmatter},
        capture: recovery === undefined ? null : {body: input.body, patch,
            ref: {recordId: recovery.recordId, mutationId: recovery.mutationId, baseRevision: recovery.baseRevision}}};
}
/** Decode the same v1 shape for storage and imports before the session takes ownership. */
export function readDraft(entry: RecordCheckpointEntry | null, imported: RecordCheckpointOptions["importDraft"], id: string) {
    if (!entry && imported === undefined) return null;
    try {
        const packedImport = entry ? null : importCheckpoint(imported!);
        const draft: unknown = entry ? JSON.parse(entry.value) : packedImport;
        if (!object(draft) || draft.version !== 1 || typeof draft.body !== "string" || !object(draft.base)) throw invalidDraft();
        const {body, revision, frontmatter} = draft.base;
        if (!nullableText(body) || !nullableText(revision) || !object(frontmatter) || !Object.values(frontmatter).every(json)) throw invalidDraft();
        return {packedImport, body: draft.body, base: {body, revision, frontmatter: frontmatter as JsonObject},
            patch: unpackPatch(draft.patch), capture: decodeCapture(draft.capture, id)};
    } catch {
        throw entry ? invalidDraft() : mdbaseError("invalid_request", "The imported record draft cannot be read.");
    }
}
function stale() {
    return mdbaseError("conflict", "The stored draft changed in another editor.");
}
/** The browser's shared draft store, for clients no app host scopes. */
export const RECORD_DRAFTS_DATABASE = "mdbase.record-drafts.v1";
const databases = new Map<string, Promise<IDBDatabase>>();
/** Databases this page has opened, and how often each was erased since. */
const known = new Set<string>();
const erasures = new Map<string, number>();
function erased(name: string): void {
    known.delete(name);
    erasures.set(name, (erasures.get(name) ?? 0) + 1);
}
function openDatabase(name: string): Promise<IDBDatabase> {
    const opened = databases.get(name);
    if (opened) return opened;
    const forget = () => { if (databases.get(name) === opening) databases.delete(name); };
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => {
            // Erased while this page had no connection to hear of it: leave it so.
            if (known.has(name)) {
                erased(name);
                request.transaction!.abort();
                return;
            }
            const store = request.result.createObjectStore("drafts", { keyPath: ["key", "revision"] });
            store.createIndex("record", "key", { unique: true });
        };
        request.onsuccess = () => {
            const db = request.result;
            known.add(name);
            db.onversionchange = event => {
                // Erasure deletes the database: let it.
                if (event.newVersion === null) erased(name);
                forget();
                db.close();
            };
            db.onclose = forget;
            resolve(db);
        };
        request.onerror = () => reject(request.error);
    }).catch(error => { forget(); throw error; });
    databases.set(name, opening);
    return opening;
}

/** One client's drafts, in the IndexedDB database `name` on this device. Erasing
 * the database ends this store: a later write is refused and does not create it
 * again. A client opened afterwards takes a store of its own. */
export function browserDraftDatabase(name: string): RecordCheckpointStore {
    const opened = erasures.get(name) ?? 0;
    const current = () => {
        if ((erasures.get(name) ?? 0) !== opened) throw mdbaseError("unavailable", "This client's record drafts were removed from this device.");
    };
    return draftStore(async () => {
        current();
        return openDatabase(name).finally(current);
    });
}
function draftStore(open: () => Promise<IDBDatabase>): RecordCheckpointStore {
    return {
        async read(key) {
            const db = await open();
            return new Promise((resolve, reject) => {
                const request = db.transaction("drafts").objectStore("drafts").index("record").get(key);
                request.onerror = () => reject(request.error);
                request.onsuccess = () => {
                    const row = request.result;
                    resolve(row?.revision ? { revision: row.revision, value: row.value } : null);
                };
            });
        },
        async replace(key, expected, next) {
            const db = await open();
            return new Promise<void>((resolve, reject) => {
                const tx = db.transaction("drafts", "readwrite");
                const store = tx.objectStore("drafts");
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error?.name === "ConstraintError" ? stale() : tx.error ?? stale());
                // A mismatched generation leaves the unique record key occupied and the add aborts.
                // Clearing leaves an empty marker (no draft text) so a stale writer cannot resurrect discarded text.
                try {
                    store.delete([key, expected ?? ""]);
                    store.add(next ? { key, ...next } : { key, revision: "" });
                    // Queue the complete CAS while the document still exists. An onsuccess read-modify-write
                    // would need a later event in a document that pagehide may already have destroyed.
                    tx.commit();
                } catch (error) {
                    tx.abort();
                    reject(error);
                }
            });
        },
    };
}
/** Its clients belong to no installation, so they keep drafts after one is erased. */
export const browserDraftStore: RecordCheckpointStore = draftStore(() => openDatabase(RECORD_DRAFTS_DATABASE));

/** Serializes writes from one session. The storage CAS protects independent clients. */
export class DraftCheckpoint {
    private tail: Promise<void> = Promise.resolve();
    private revision: string | null;
    /** Another window owns the observed revision. Only a review choice may replace it. */
    displaced = false;
    private contentHash: string | null;
    private version = 0;
    private storedVersion: number;
    private timer?: ReturnType<typeof setTimeout>;
    private background?: Promise<void>;
    private events?: AbortController;
    private disposed = false;
    problem: Problem | null = null;

    constructor(
        private readonly store: RecordCheckpointStore,
        private readonly key: string,
        initial: RecordCheckpointEntry | null,
        private readonly keepDraft: () => Promise<void>,
        private readonly publish: () => void,
    ) {
        this.revision = initial?.revision ?? null;
        this.contentHash = initial ? revisionOf(initial.value) : null;
        this.storedVersion = initial ? this.version : -1;
    }
    get stored(): boolean {
        return this.storedVersion === this.version;
    }
    /** Another editor's draft is stored: one this session never read. */
    get competing(): boolean {
        return this.displaced && this.revision !== null;
    }
    /** Stop writing. What is stored stays as it is. */
    detach(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.events?.abort();
    }
    resume(): void {
        if (typeof window === "undefined") return;
        this.events = new AbortController();
        const options = { signal: this.events.signal };
        window.addEventListener("pagehide", this.flushBackground, options);
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "hidden") this.flushBackground();
        }, options);
    }
    suspend(): void {
        if (this.timer !== undefined) this.flushBackground();
        this.events?.abort();
    }
    /** The client closed: store what was typed last, then schedule nothing more. */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        if (this.timer !== undefined || this.background) void this.keepDraft().catch(() => {});
        this.detach();
    }
    edited(): void {
        this.version++;
        if (!this.disposed && this.timer === undefined && !this.background)
            this.timer = setTimeout(this.flushBackground, 250);
    }
    private flushBackground = (): void => {
        if (this.disposed || this.background) return;
        const version = this.version;
        this.background = this.keepDraft().catch(() => {}).finally(() => {
            this.background = undefined;
            if (version !== this.version) this.flushBackground();
        });
    };
    async write(draft: StoredDraft | null, action?: "mine" | "theirs" | "resend" | "review", signal?: AbortSignal): Promise<void> {
        clearTimeout(this.timer);
        this.timer = undefined;
        const version = this.version;
        const payload = draft === null ? null : JSON.stringify(draft);
        const pending = this.tail.then(async () => {
            signal?.throwIfAborted();
            // A draft the other editor stored was never shown here. A choice made
            // before this write learnt of it is not a choice to replace it.
            if (this.displaced && (action !== "theirs" && (action !== "mine" || this.revision !== null))) throw stale();
            const hash = payload === null ? null : revisionOf(payload);
            if (action === "review") {
                // Display the stored edits without claiming their generation. The choice claims it.
                this.contentHash = hash;
            } else if (this.displaced && action === "theirs") {
                // Discard this window's draft. The other window still owns its copy.
                this.revision = null;
                this.contentHash = null;
            } else if (action || hash !== this.contentHash) {
                const next = payload === null ? null : { revision: crypto.randomUUID(), value: payload };
                try {
                    await this.store.replace(this.key, this.revision, next);
                } catch (error) {
                    // What is stored is no longer the draft as it stands, typed again or not.
                    this.storedVersion = -1;
                    // Host stores need only reject a mismatch. Check the generation
                    // to distinguish that refusal from a storage failure.
                    const held = await this.store.read(this.key).catch(() => undefined);
                    if (held !== undefined && (held?.revision ?? null) !== this.revision) {
                        this.revision = held?.revision ?? null;
                        this.displaced = true;
                        throw stale();
                    }
                    throw error;
                }
                this.revision = next?.revision ?? null;
                this.contentHash = hash;
            }
            this.displaced = false;
            this.storedVersion = draft ? version : -1;
            this.problem = null;
        });
        this.tail = pending.catch(() => {});
        try {
            await pending;
        } catch (error) {
            this.problem = problem(error);
            throw error;
        } finally {
            this.publish();
        }
    }
}
