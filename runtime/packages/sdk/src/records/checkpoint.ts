import { decode, encode, fromHex, toHex, type CborValue } from "../cbor.js";
import { mdbaseError } from "../errors.js";
import type { JsonObject } from "../plain.js";
import { revisionOf } from "../values.js";
import { MAX_TEXT_UNITS, problem } from "./witness.js";
import type { Problem } from "../wire.js";
import type { RecordCheckpointEntry, RecordCheckpointStore, RecordRecoveryRef } from "./types.js";

// The v1 JSON stores the base, draft and captured edit. One UTF-16 code
// unit can take six JSON characters (also six hex digits for a three-byte
// UTF-8 field encoded by packPatch). Keep the existing envelope allowance.
const MAX_CHECKPOINT_BYTES = 8 * 1024 * 1024 + 3 * MAX_TEXT_UNITS * 6 * 2;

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
export function unpackPatch(patch: PackedPatch): Map<string, CborValue | undefined> {
    return new Map(patch.map(([k, v]) => [k, v === null ? undefined : decode(fromHex(v))]));
}

/** A mutation a receipt can be looked up by. Any other leaves a capture that never settles. */
export function mutationId(value: unknown): value is string {
    return typeof value === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}
function stale() {
    return mdbaseError("conflict", "The stored draft changed in another editor.");
}
let database: Promise<IDBDatabase> | undefined;
function openDatabase(): Promise<IDBDatabase> {
    return database ??= new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("mdbase.record-drafts.v1", 1);
        request.onupgradeneeded = () => {
            const store = request.result.createObjectStore("drafts", { keyPath: ["key", "revision"] });
            store.createIndex("record", "key", { unique: true });
        };
        request.onsuccess = () => {
            const db = request.result;
            const invalidate = () => { database = undefined; db.close(); };
            db.onversionchange = invalidate;
            db.onclose = invalidate;
            resolve(db);
        };
        request.onerror = () => reject(request.error);
    }).catch(error => { database = undefined; throw error; });
}

export const browserDraftStore: RecordCheckpointStore = {
    async read(key) {
        const db = await openDatabase();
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
        const db = await openDatabase();
        return new Promise<void>((resolve, reject) => {
            const tx = db.transaction("drafts", "readwrite");
            const store = tx.objectStore("drafts");
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error?.name === "ConstraintError" ? stale() : tx.error ?? stale());
            // A mismatched generation leaves the unique record key occupied and the add aborts.
            // Clearing leaves an empty marker so a stale writer cannot resurrect discarded text.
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
    problem: Problem | null = null;

    constructor(
        private readonly store: RecordCheckpointStore,
        private readonly key: string,
        private initial: RecordCheckpointEntry | null,
        private readonly keepDraft: () => Promise<void>,
        private readonly publish: () => void,
    ) {
        if (initial && initial.value.length * 2 > MAX_CHECKPOINT_BYTES)
            throw mdbaseError("invalid_request", "The stored draft exceeds the record checkpoint budget.", "record_session_budget");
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
    read(recordId: string): StoredDraft | null {
        const entry = this.initial;
        this.initial = null;
        if (!entry) return null;
        const draft: StoredDraft = JSON.parse(entry.value);
        if (draft.version !== 1 || typeof draft.body !== "string" || (draft.base?.body !== null && typeof draft.base?.body !== "string") ||
            (draft.capture && (draft.capture.ref.recordId !== recordId || !mutationId(draft.capture.ref.mutationId)))) {
            throw mdbaseError("invalid_request", "The stored record draft cannot be read.");
        }
        return draft;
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
    edited(): void {
        this.version++;
        if (this.timer === undefined && !this.background)
            this.timer = setTimeout(this.flushBackground, 250);
    }
    private flushBackground = (): void => {
        if (this.background) return;
        const version = this.version;
        this.background = this.keepDraft().catch(() => {}).finally(() => {
            this.background = undefined;
            if (version !== this.version) this.flushBackground();
        });
    };
    async write(draft: StoredDraft | null, choice?: "mine" | "theirs"): Promise<void> {
        clearTimeout(this.timer);
        this.timer = undefined;
        const version = this.version;
        const payload = draft === null ? null : JSON.stringify(draft);
        const pending = this.tail.then(async () => {
            // A draft the other editor stored was never shown here. A choice made
            // before this write learnt of it is not a choice to replace it.
            if (this.displaced && (!choice || (choice === "mine" && this.revision !== null))) throw stale();
            if (payload !== null && payload.length * 2 > MAX_CHECKPOINT_BYTES)
                throw mdbaseError("invalid_request", "The draft exceeds the record checkpoint budget.", "record_session_budget");
            const hash = payload === null ? null : revisionOf(payload);
            if (this.displaced && choice === "theirs") {
                // Discard this window's draft. The other window still owns its copy.
                this.revision = null;
                this.contentHash = null;
            } else if (choice || hash !== this.contentHash) {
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
