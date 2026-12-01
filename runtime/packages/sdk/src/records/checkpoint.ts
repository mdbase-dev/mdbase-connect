import { decode, encode, fromHex, toHex, type CborValue } from "../cbor.js";
import { mdbaseError } from "../errors.js";
import type { JsonObject } from "../plain.js";
import { revisionOf } from "../values.js";
import { MAX_BYTES, problem } from "./witness.js";
import type { Problem } from "../wire.js";
import type { RecordCheckpointEntry, RecordCheckpointStore, RecordRecoveryRef } from "./types.js";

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
    capture: { ref: RecordRecoveryRef; body: string; patch: PackedPatch } | null;
}

// Retain exact native field types, including integral floats, large integers and unsets.
export function packPatch(patch: Map<string, CborValue | undefined>): PackedPatch {
    return [...patch].map(([k, v]) => [k, v === undefined ? null : toHex(encode(v))]);
}
export function unpackPatch(patch: PackedPatch): Map<string, CborValue | undefined> {
    return new Map(patch.map(([k, v]) => [k, v === null ? undefined : decode(fromHex(v))]));
}

function stale() {
    return mdbaseError("conflict", "The stored draft changed in another editor.");
}
async function withStore<T>(mode: IDBTransactionMode, work: (s: IDBObjectStore, done: (value: T) => void) => void): Promise<T> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("mdbase.record-drafts.v1", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("drafts");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    try {
        return await new Promise<T>((resolve, reject) => {
            const tx = db.transaction("drafts", mode);
            let value: T;
            tx.oncomplete = () => resolve(value);
            tx.onabort = () => reject(tx.error ?? stale());
            work(tx.objectStore("drafts"), result => { value = result; });
        });
    } finally {
        db.close();
    }
}

export const browserDraftStore: RecordCheckpointStore = {
    read: key => withStore("readonly", (store, done) => {
        const req = store.get(key);
        req.onsuccess = () => done(req.result ?? null);
    }),
    replace: (key, expected, next) => withStore("readwrite", (store, done) => {
        const req = store.get(key);
        req.onsuccess = () => {
            if ((req.result?.revision ?? null) !== expected) return store.transaction.abort();
            if (next === null) store.delete(key);
            else store.put(next, key);
            done(undefined);
        };
    }),
};

/** Serializes writes from one session. The storage CAS protects independent clients. */
export class DraftCheckpoint {
    private tail: Promise<void> = Promise.resolve();
    private revision: string | null;
    private contentHash: string | null;
    private version = 0;
    private storedVersion: number;
    private timer?: ReturnType<typeof setTimeout>;
    private background?: Promise<void>;
    private events?: AbortController;
    problem: Problem | null = null;

    private constructor(
        private readonly store: RecordCheckpointStore,
        private readonly key: string,
        private initial: RecordCheckpointEntry | null,
        private readonly snapshot: () => StoredDraft | null,
        private readonly publish: () => void,
    ) {
        this.revision = initial?.revision ?? null;
        this.contentHash = initial ? revisionOf(initial.value) : null;
        this.storedVersion = initial ? this.version : -1;
    }
    static async open(store: RecordCheckpointStore, key: string, snapshot: () => StoredDraft | null, publish: () => void) {
        return new DraftCheckpoint(store, key, await store.read(key), snapshot, publish);
    }
    get stored(): boolean {
        return this.storedVersion === this.version;
    }
    read(recordId: string): StoredDraft | null {
        const entry = this.initial;
        this.initial = null;
        if (!entry) return null;
        if (entry.value.length * 2 > MAX_BYTES) throw mdbaseError("invalid_request", "The stored draft exceeds the record session budget.");
        const draft: StoredDraft = JSON.parse(entry.value);
        if (draft.version !== 1 || typeof draft.body !== "string" || (draft.base?.body !== null && typeof draft.base?.body !== "string") ||
            (draft.capture && draft.capture.ref.recordId !== recordId)) {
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
        this.background = this.flush().catch(() => {}).finally(() => {
            this.background = undefined;
            if (version !== this.version) this.flushBackground();
        });
    };
    flush(): Promise<void> {
        clearTimeout(this.timer);
        this.timer = undefined;
        return this.write(this.snapshot());
    }
    async write(draft: StoredDraft | null, checkCurrent = false): Promise<void> {
        const version = this.version;
        const payload = draft === null ? null : JSON.stringify(draft);
        const pending = this.tail.then(async () => {
            if (payload !== null && payload.length * 2 > MAX_BYTES)
                throw mdbaseError("invalid_request", "The draft exceeds the record checkpoint budget.");
            const hash = payload === null ? null : revisionOf(payload);
            if (checkCurrent || hash !== this.contentHash) {
                const next = payload === null ? null : { revision: crypto.randomUUID(), value: payload };
                await this.store.replace(this.key, this.revision, next);
                this.revision = next?.revision ?? null;
                this.contentHash = hash;
            }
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
