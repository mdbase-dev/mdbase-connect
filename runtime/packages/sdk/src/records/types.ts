import type { RecordRef, Write } from "../client.js";
import type { PlainValue } from "../values.js";
import type { Uuid } from "../wire.js";
import type { JsonObject, JsonValue, Receipt, RecordView } from "../plain.js";
import type { Problem } from "../wire.js";
import type { RecordRoom, RoomProvider } from "./room.js";

export type RecordSessionState =
    | "saved"
    /** Kept on this device; the write ledger syncs it when the service is reachable. */
    | "saved_on_device"
    | "unsaved"
    | "saving"
    | "conflict"
    /** A submitted write may have applied; settle its original mutation first. */
    | "recovery"
    /** A definite refusal keeps the draft editable, without a recovery identity. */
    | "error"
    | "deleted";
export interface RecordRecoveryRef {
    readonly mutationId: Uuid;
    readonly recordId: Uuid;
    /** Absent on native operations that did not capture a whole-source CAS. */
    readonly baseRevision: string | null;
}
export interface RecordRecovery extends RecordRecoveryRef {
    readonly receipt: Receipt | null;
    /** The genuine SDK Write, or null if submission's outcome is uncertain. */
    readonly write: Write | null;
}
/** Opaque SDK draft, with a generation used for compare-and-swap. */
export interface RecordCheckpointEntry {
    readonly revision: string;
    readonly value: string;
}
/** A host may supply session-only storage. replace must atomically compare the
 * previous revision and reject a mismatch without writing. */
export interface RecordCheckpointStore {
    read(key: string): Promise<RecordCheckpointEntry | null>;
    replace(key: string, expected: string | null, next: RecordCheckpointEntry | null): Promise<void>;
}
export interface RecordCheckpointOptions {
    /** Application and local workspace / account storage scope. */
    scope: string;
    /** Defaults to IndexedDB on this device. */
    store?: RecordCheckpointStore;
    /** Import an existing app draft on first open. Remove its old copy only once the matching draft is stored without a checkpoint problem. */
    importDraft?: {
        /** Null when the older app did not record a base. */
        baseBody: string | null;
        baseRevision?: string;
        baseFrontmatter?: JsonObject;
        body: string;
        /** The fields the draft sets. A key with `undefined` removes the field. */
        fields?: { [key: string]: JsonValue | undefined };
        recovery?: RecordRecoveryRef;
    };
}
export interface RecordSessionSnapshot {
    readonly checkpoint?: {
        readonly stored: boolean;
        readonly baseFrontmatter: JsonObject;
        readonly needsReview: boolean;
        readonly baseBody: string | null;
        readonly baseRevision: string | null;
        readonly problem: Problem | null;
    };
    readonly state: RecordSessionState;
    readonly body: string;
    /** The record's frontmatter with this session's unsaved changes applied. */
    readonly frontmatter: JsonObject;
    readonly record: RecordView;
    readonly remote: RecordView | null;
    readonly dirty: boolean;
    readonly problem: Problem | null;
    readonly recovery: RecordRecovery | null;
    /** Actual last original receipt, including settled rejection/conflict. */
    readonly lastReceipt: Receipt | null;
    /** The live room that holds the body, when the session was opened with
     * `room` and the replica serves one. While it is set the body is edited
     * through the room's text, `setBody` is refused, and `body` is the
     * record's saved body. */
    readonly room: RecordRoom | null;
}
export type RecordResolution =
    | { readonly keep: "mine" | "theirs" }
    | { readonly body: string };
export interface RecordFlushOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}
export type RecordFlushResult =
    | {
          readonly ok: true;
          readonly record: RecordView;
          /** The write is kept on this device and not yet confirmed. */
          readonly saved?: "on_device";
      }
    | { readonly ok: false; readonly problem: Problem };
export interface RecordSession {
    /** Persist outstanding edits locally, including before closing an extension panel. */
    keepDraft(): Promise<void>;
    /** Apply the person's choice after a checkpoint was recovered. */
    reviewDraft(keep: "mine" | "theirs"): Promise<void>;
    getSnapshot(): RecordSessionSnapshot;
    subscribe(listener: () => void): () => void;
    setBody(body: string): void;
    patchFrontmatter(
        patch:
            | Map<string, PlainValue>
            | { [key: string]: PlainValue | undefined },
    ): void;
    /** Explicitly rebase a known settled CAS conflict. Native holds stay protected. */
    resolve(choice: RecordResolution): void;
    /** Definite refusals retain the draft; uncertain outcomes retain recovery. */
    flush(options?: RecordFlushOptions): Promise<RecordFlushResult>;
}
export interface RecordLease {
    readonly session: RecordSession;
    release(): void;
}
export interface RecordOpenOptions {
    checkpoint?: RecordCheckpointOptions;
    /** Apply requireLive to every update captured by this editing session. */
    requireLive?: boolean;
    autosave?: { idleMs: number } | false;
    timeoutMs?: number;
    signal?: AbortSignal;
    /** Caller-retained identity for a settled mutation whose readback failed.
     * Pending operations can also be recovered from the native pending API. */
    recovery?: RecordRecoveryRef;
    /** Edit the body with the other people who have the record open: pass
     * `liveRooms` from `@mdbase-dev/sdk/room`. The session joins the record's
     * room whenever it has no draft of its own and the replica serves rooms,
     * and edits the record as it does without one otherwise. */
    room?: RoomProvider;
}
export interface Records {
    open(ref: RecordRef, options?: RecordOpenOptions): Promise<RecordLease>;
}
