import { decode, encode, type CborValue } from "../cbor.js";
import type { MdbaseClient, UpdateInput, Write } from "../client.js";
import { isMdbaseError, MdbaseError, mdbaseError } from "../errors.js";
import { isReplicaResponseProblem, WriteRefusal } from "../session.js";
import { revisionOf, toPlain, toValue, uuidv7, type PlainValue } from "../values.js";
import { fieldOf, type JsonValue, type Receipt, type RecordView } from "../plain.js";
import type { Problem } from "../wire.js";
import {
    admitText,
    complete,
    confirmed,
    copy,
    head,
    include,
    problem,
    isProtected,
    RetainedBytes,
    refusal,
    timeout,
} from "./witness.js";
import { browserDraftStore, DraftCheckpoint, packPatch, readDraft, type DraftBase, type StoredDraft } from "./checkpoint.js";
import { servesRooms, type RoomFlight, type RoomHandle, type RoomProvider, type RoomUnsaved } from "./room.js";
import type {
    RecordCheckpointEntry,
    RecordCheckpointOptions,
    RecordFlushOptions,
    RecordFlushResult,
    RecordOpenOptions,
    RecordRecovery,
    RecordRecoveryRef,
    RecordResolution,
    RecordSessionSnapshot,
    RecordSessionState,
} from "./types.js";

/** When a flush must finish, and how much of it the receipt wait leaves for readback. */
type Budget = { until: number; margin: number };
type Captured = {
    bound: boolean;
    recovery: RecordRecovery;
    body: string;
    patch: Map<string, CborValue | undefined>;
    /** Only the session that dispatched the update holds its exact inputs. */
    operation?: { target: RecordView; changes: UpdateInput; validation?: "warn" };
    /** The body went as a merge against `handed.base`, not against the record. */
    merged?: boolean;
    /** The write named no revision of the whole record: it was made in a
     * room, or merges handed-back text. */
    loose?: true;
};
/** Largest body a room holds, in UTF-8 bytes (`replica-client-api.md` §15). */
const MAX_ROOM_BODY = 1 << 20;
// A null key denotes the body. Each field keeps only its latest local intent,
// even when several writes are accepted on the device before going online.
/** How much of the text beside a typed run has to be beside it in the record. */
const BESIDE = 16;
/** Whether `whole` has what `body` added to `base`, which took nothing out:
 * each run of added text unbroken, with the text it was typed after or
 * before next to it. Letters found in order among other words are not it. */
function hasAdded(base: string, body: string, whole: string): boolean {
    // Both ends are marked, so a run at an end of the note is found only there.
    const text = `\0${body}\0`, record = `\0${whole}\0`;
    let kept = 0;
    for (let at = 0; at < body.length;) {
        if (body[at] === base[kept]) {
            kept++;
            at++;
            continue;
        }
        let end = at + 1;
        while (end < body.length && body[end] !== base[kept]) end++;
        // `text` is one mark ahead of `body`.
        if (!record.includes(text.slice(Math.max(0, at + 1 - BESIDE), end + 1)) && !record.includes(text.slice(at + 1, end + 1 + BESIDE))) return false;
        at = end;
    }
    return kept === base.length;
}
// `merged` marks a body the replica merged into the record: `value` is the
// text this session wrote, which the record need not show while it is pending.
type PendingEdits = Map<string | null, { mutation: string; value: CborValue | undefined; merged?: true }>;

/** Whether a body typed after `before`'s frontmatter can be written after
 * `current`'s: the block is the same, or was and is one that ends its last
 * line. Where the block came or went, or its closing line has no end, what
 * the body would be written after is not what it was typed after. */
function sameBlock(before: RecordView, current: RecordView): boolean {
    const was = head(before), written = head(current);
    return was !== null && written !== null && (was === written || (was.endsWith("\n") && written.endsWith("\n")));
}

function matches(record: RecordView, key: string | null, value: CborValue | undefined): boolean {
    if (key === null) return value === record.body;
    const actual = fieldOf(record.frontmatter, key);
    if (actual === undefined || value === undefined) return actual === value;
    // RecordView exposes the SDK's plain projection of native values.
    return equal(toValue(actual), toValue(toPlain(value)));
}

/** A status-only lookup may follow a submit, push or earlier lookup that named
 * the revision. Write can carry an optimistic view into its final receipt:
 * only an applied update can use that view, never a merge. */
function earlierWitness(recovery: RecordRecovery, confirmation: Receipt) {
    let applied: { receipt: Receipt; revision: string } | undefined;
    for (const receipt of [recovery.receipt, recovery.write?.receipt]) {
        if (receipt?.mutation !== confirmation.mutation) continue;
        const view = receipt.records?.find(record => record.id === recovery.recordId);
        if (!view) continue;
        const witness = { receipt, revision: view.revision };
        if (receipt.state === "confirmed" && confirmed(view)) return witness;
        if ((confirmation.status ?? receipt.status) === "applied") applied ??= witness;
    }
    return applied;
}

export class RecordSessionImpl {
    private base: RecordView;
    private body: string;
    private patch = new Map<string, CborValue | undefined>();
    private remote: RecordView | null = null;
    private captured: Captured | null = null;
    private pendingEdits: PendingEdits = new Map();
    private driveGeneration = 0;
    private lastReceipt: Receipt | null = null;
    private state: RecordSessionState;
    private why: Problem | null = null;
    private snapshot!: RecordSessionSnapshot;
    private listeners = new Set<() => void>();
    private life = new AbortController();
    private running: Promise<RecordFlushResult> | null = null;
    /** Whether `running` may submit the draft, or only settles a captured write. */
    private writing = false;
    private refreshRunning: Promise<void> | null = null;
    private refreshAgain = false;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private active = false;
    private idle: number | false = false;
    private requireLive = false;
    private defaultTimeout = 30_000;
    private rooms: RoomProvider | null = null;
    /** The room that holds the body. While there is one, this session's own
     * draft is the frontmatter patch alone and `body` follows the record. */
    private room: RoomHandle | null = null;
    private joining = false;
    /** The revision at which the replica last refused a room, so that one
     * refusal is not asked again until the record changes. */
    private declined: string | null = null;
    /** `body` is text a room handed back. It was typed against `base` here,
     * not against the record, and is saved as a merge with whatever the
     * record has become. */
    private handed: { base: string; flight?: RoomFlight; missing?: { revision: string; checkpoints: (string | undefined)[] } } | null = null;
    constructor(
        private readonly client: MdbaseClient,
        record: RecordView,
        private readonly admit: (bytes: number, operation: "open" | "edit") => void,
    ) {
        complete(record);
        admitText(record.document!);
        admitText(record.body!);
        this.base = copy(record);
        this.body = record.body!;
        this.state = isProtected(record) ? "conflict" : this.restState;
        this.admit(this.retainedBytes(), "open");
        this.publish();
    }
    private checkpoint?: DraftCheckpoint;
    private checkpointProblem?: Problem;
    private draftBase?: DraftBase;
    private needsReview = false;
    private choosing = false;
    async openCheckpoint(options: RecordCheckpointOptions, signal?: AbortSignal): Promise<void> {
        if (!options.scope.trim())
            throw mdbaseError("invalid_request", "Record drafts require an application storage scope.");
        const key = JSON.stringify([options.scope, this.client.hello.grant.account ?? null, this.client.collection, this.id]);
        const store = options.store ?? browserDraftStore;
        let entry: RecordCheckpointEntry | null;
        try {
            entry = await store.read(key);
        } catch (error) {
            this.checkpointProblem = problem(error);
            this.publish();
            return;
        }
        signal?.throwIfAborted();
        let draft = readDraft(entry, options.importDraft, this.id);
        this.checkpoint = new DraftCheckpoint(store, key, entry, this.keepDraft, () => this.publish());
        // Nothing to ask about: the stored draft is cleared, and stays to be
        // reviewed if it cannot be.
        if (draft && !draft.capture && !draft.packedImport && this.holds(this.base, draft.base.body, draft.body, draft.patch) &&
            await this.checkpoint.write(null, "theirs", signal).then(() => true, () => false)) draft = null;
        signal?.throwIfAborted();
        if (draft) {
            if (draft.packedImport) {
                admitText(draft.body);
                if (draft.base.body !== null) admitText(draft.base.body);
                if (draft.capture) admitText(draft.capture.body);
            }
            this.needsReview = true;
            this.draftBase = draft.base;
            this.body = draft.body;
            this.patch = draft.patch;
            this.remote = copy(this.base);
            if (draft.capture) {
                const { ref, body, patch, loose } = draft.capture;
                // The checkpoint binds this mutation to the record in its storage key.
                this.captured = { bound: true, body, patch, recovery: { ...ref, write: null, receipt: null }, ...(loose ? { loose } : {}) };
            }
            this.state = this.captured ? "recovery" : "conflict";
            if (draft.packedImport) this.admit(this.retainedBytes(), "open");
        }
        this.publish();
        if (draft?.packedImport) await this.checkpoint.write(draft.packedImport, undefined, signal);
    }
    /** Whether `record` already has a draft's text: the draft added to the
     * body it was typed on and took nothing out of it, it sets no field, and
     * the record has each thing it added where it was typed. Text typed in a room
     * comes back like this when the others in the room saved it, or when the
     * session's last checkpoint landed after the page had gone. Saving it
     * again would write those words a second time. */
    private holds(record: RecordView, base: string | null, body: string, patch: ReadonlyMap<string, unknown>): boolean {
        return patch.size === 0 && base !== null && (body === base ? body === record.body : hasAdded(base, body, record.body!));
    }
    /** The log cannot take a save now. */
    private get away(): boolean {
        return this.client.ledger.getSnapshot().deferred;
    }
    /** The draft last handed to the store had a room's typing in it. */
    private typedKept = false;
    /** Store the room's unsaved typing while the log is out of reach, and
     * drop that copy once the room has saved it or the log is back. */
    private keepTyped = (): void => {
        if (this.room && (this.away || this.typedKept)) this.checkpoint?.edited();
    };
    private currentBase(): DraftBase {
        return { body: this.handed?.base ?? this.base.body!, revision: this.base.revision, frontmatter: this.base.frontmatter };
    }
    private storedDraft(): StoredDraft | null {
        // What was typed in the room and is not saved yet is kept too while
        // the log is out of reach: the room holds its text until it returns.
        // In reach, the room saves at the next pause and nothing is stored,
        // so the windows of one device do not meet over a copy.
        const typed = this.room && this.away ? this.room.draft : null;
        this.typedKept = typed !== null;
        if (!this.drafted && !this.captured && !this.needsReview && !typed) return null;
        const capture = this.captured;
        const ref = capture?.recovery;
        const base = typed ? { ...(this.draftBase ?? this.currentBase()), body: typed.base } : this.draftBase ?? this.currentBase();
        // In a room `body` follows the record: it is not this session's edit.
        // A draft still to be reviewed is, whatever the record has become.
        const body = typed ? typed.body : this.needsReview || this.bodyDrafted || base.body === null ? this.body : base.body;
        return { version: 1, base, body, patch: packPatch(this.patch),
            capture: capture && ref ? { ref: { mutationId: ref.mutationId, recordId: ref.recordId, baseRevision: ref.baseRevision },
                body: capture.body, patch: packPatch(capture.patch), ...(capture.loose ? { loose: true as const } : {}) } : null };
    }
    keepDraft = (): Promise<void> => this.writeDraft();
    private async writeDraft(resend?: "resend"): Promise<void> {
        if (this.choosing || !this.checkpoint) return;
        try {
            await this.checkpoint.write(this.storedDraft(), resend);
        } catch (error) {
            if (resend && this.checkpoint.displaced) this.captured = null;
            // Another window of this device stored a draft. In a room it is
            // most likely in the room too and holds this text: its copy stays
            // and this window carries on without one.
            if (this.room && !this.drafted && !this.needsReview && this.checkpoint.displaced) {
                await this.checkpoint.write(null, "theirs").catch(() => {});
                throw error;
            }
            if (!this.needsReview && this.checkpoint.displaced) {
                this.needsReview = true;
                this.leaveRoom();
                this.draftBase ??= this.currentBase();
                this.remote = null;
                this.state = "conflict";
                this.publish();
                // A failed flush reads the record on its refusal path.
                if (!this.running) await this.refresh();
            }
            throw error;
        }
    }
    private reviewRequired() {
        return refusal("conflict", "Choose which draft to keep before editing.", "record_draft_review");
    }
    reviewDraft = async (keep: "mine" | "theirs"): Promise<void> => {
        this.ensure();
        if (!this.needsReview || this.choosing) throw this.reviewRequired();
        // A flush whose write is settled is only finishing: the snapshot
        // already shows the draft for review, so the choice waits for it.
        if (this.running && !this.captured) {
            await this.running.catch(() => {});
            this.ensure();
            if (!this.needsReview || this.choosing) throw this.reviewRequired();
        }
        if (this.running || this.captured)
            throw refusal("outcome_unknown", "Settle the original mutation before choosing.", "record_recovery_required");
        const remote = this.remote;
        if (!remote || !confirmed(remote))
            throw refusal("conflict", "A confirmed current record is required for review.", "native_protection_resolution_required");
        this.choosing = true;
        try {
            const current = await this.read(this.life.signal);
            if (remote.revision !== current.revision || !confirmed(current)) {
                this.remote = current;
                this.publish();
                throw this.reviewRequired();
            }
            // A draft the record has come to hold has nothing to keep: its
            // body would only take out what was written since.
            const mine = keep === "mine" && this.body !== this.draftBase!.body && !this.holds(remote, this.draftBase!.body, this.body, this.patch);
            const body = mine ? this.body : remote.body!;
            const patch = keep === "mine" ? this.patch : new Map<string, CborValue | undefined>();
            const base = { body: remote.body!, revision: remote.revision, frontmatter: remote.frontmatter };
            const dirty = body !== remote.body || patch.size > 0;
            let stored = true;
            if (keep === "mine" && this.checkpoint!.competing) {
                // The other editor's draft was never shown here, so it is not
                // this choice's to replace. These edits carry on unstored, as
                // when the store could not be read, and are saved as usual.
                this.checkpointProblem = this.checkpoint!.problem!;
                this.checkpoint!.detach();
                this.checkpoint = undefined;
                stored = false;
            } else {
                await this.checkpoint!.write(dirty ? { version: 1, base, body, patch: packPatch(patch), capture: null } : null, keep);
            }
            this.needsReview = false;
            this.handed = null;
            this.base = remote;
            this.draftBase = dirty && stored ? base : undefined;
            this.body = body;
            this.patch = patch;
            this.remote = null;
            this.state = dirty ? "unsaved" : "saved";
            this.why = null;
            this.publish();
            this.schedule();
        } finally {
            this.choosing = false;
        }
    };
    async restore(
        signal: AbortSignal | undefined,
        hint?: RecordRecoveryRef,
    ): Promise<void> {
        if (this.captured) {
            if (hint && hint.mutationId !== this.captured.recovery.mutationId)
                throw mdbaseError(
                    "invalid_request",
                    "record already owns another recovery identity",
                    "record_recovery_mismatch",
                );
            return;
        }
        if (hint) {
            if (hint.recordId !== this.id)
                throw mdbaseError(
                    "invalid_request",
                    "recovery belongs to another native record",
                    "record_identity_mismatch",
                );
            this.captured = {
                bound: false,
                body: this.body,
                patch: new Map(),
                recovery: { ...hint, receipt: null, write: null },
            };
        }
        if (!this.active && !hint && this.base.state.state === "pending" && !this.pendingEdits.size) {
            const edits: PendingEdits = new Map();
            for (const { ops, receipt } of await this.client.pendingWrites({ signal })) {
                for (const op of ops) {
                    if (op.kind !== "update" || op.id !== this.id) continue;
                    const mutation = receipt.mutation;
                    // SDK body writes may be encoded as splices. The replica
                    // already applied them; keep its projected body verbatim.
                    if (op.body !== undefined && op.bodyBase !== undefined) {
                        edits.set(null, { mutation, value: op.body, merged: true });
                    } else if (op.body !== undefined || op.bodyEdits?.length) {
                        const body = op.body ?? receipt.records?.find(record => record.id === this.id)?.body ?? this.base.body!;
                        edits.set(null, { mutation, value: body });
                    }
                    for (const [key, value] of Object.entries(op.patch ?? {}))
                        edits.set(key, { mutation, value: toValue(value) });
                    for (const key of op.unset ?? []) edits.set(key, { mutation, value: undefined });
                }
            }
            this.pendingEdits = edits;
        }
        signal?.throwIfAborted();
        if (this.captured) {
            this.state = "recovery";
            this.why = refusal(
                "outcome_unknown",
                "recover the original native mutation before another edit",
                "record_recovery_required",
            ).toProblem();
            this.publish();
        }
    }
    get id(): string {
        return this.base.id;
    }
    /** Whether this session has a draft of its own to write. What a room
     * holds is the room's to save. */
    private get drafted(): boolean {
        return this.bodyDrafted || this.patch.size > 0;
    }
    private get bodyDrafted(): boolean {
        return this.body !== (this.handed ? this.handed.base : this.base.body);
    }
    get dirty(): boolean {
        return this.drafted || (this.room !== null && !this.room.saved);
    }
    /** Whether the log holds every write this session made. */
    private get confirmed(): boolean {
        return !this.pendingEdits.size && confirmed(this.base);
    }
    /** The state of a session with no draft of its own. */
    private get restState(): "saved" | "saved_on_device" | "unsaved" {
        if (this.room && !this.room.saved) return "unsaved";
        return this.confirmed ? "saved" : "saved_on_device";
    }
    private rested(record: RecordView): RecordFlushResult {
        return this.confirmed ? { ok: true, record: copy(record) } : { ok: true, record: copy(record), saved: "on_device" };
    }
    get retained(): boolean {
        // A pending record alone is nothing of this session's: whoever opens
        // it again reads the writes still pending from the client.
        return this.needsReview || !!this.checkpoint?.problem || this.dirty || this.handed?.flight !== undefined || this.captured !== null || this.pendingEdits.size > 0;
    }
    getSnapshot = (): RecordSessionSnapshot => this.snapshot;
    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    };
    resume(options: RecordOpenOptions): void {
        if (!this.active) {
            this.life = new AbortController();
            this.active = true;
            this.checkpoint?.resume();
            // Only a room's typing follows whether the log is in reach.
            if (options.room) this.life.signal.addEventListener("abort", this.client.ledger.subscribe(this.keepTyped), { once: true });
        }
        this.requireLive = options.requireLive ?? false;
        this.defaultTimeout = timeout(options.timeoutMs);
        this.idle = options.autosave ? options.autosave.idleMs : false;
        this.rooms = options.room ?? null;
        this.declined = null;
        this.schedule();
        this.seekRoom();
    }
    /** The client closed. */
    dispose(): void {
        this.leaveRoom();
        this.checkpoint?.dispose();
        this.suspend();
    }
    suspend(): void {
        this.active = false;
        this.leaveRoom();
        this.checkpoint?.suspend();
        this.clearTimer();
        this.life.abort();
    }

    // ---- the room (ADR 0015) ----

    /** Join the record's room when the session was opened with one and has
     * nothing of its own to save: a room starts from the confirmed record. */
    private seekRoom(): void {
        const rooms = this.rooms;
        if (!rooms || this.room || this.joining || !this.active || this.running) return;
        if (this.state !== "saved" || this.handed || this.needsReview || this.checkpoint?.problem) return;
        if (this.declined === this.base.revision || !servesRooms(this.client.hello, rooms.feature)) return;
        if (new TextEncoder().encode(this.base.body!).length > MAX_ROOM_BODY) {
            this.declined = this.base.revision;
            return;
        }
        this.joining = true;
        const life = this.life;
        const asked = this.base.revision;
        rooms.join(this.client, this.id)
            .then(
                (joined) => {
                    this.joining = false;
                    // The body may have a draft of its own since the session asked.
                    const open = this.state === "saved" || this.state === "saved_on_device" || this.state === "unsaved" || this.state === "saving";
                    if (life !== this.life || !this.active || !open || this.bodyDrafted || this.handed || this.needsReview) {
                        joined.close();
                        return this.publish();
                    }
                    this.room = joined;
                    joined.listen({
                        changed: () => {
                            if (this.room === joined) this.roomChanged();
                        },
                        typed: () => {
                            if (this.room === joined) this.keepTyped();
                        },
                        ended: (unsaved) => {
                            if (this.room !== joined) return;
                            this.room = null;
                            this.adopt(unsaved);
                            this.publish();
                            this.schedule();
                        },
                    });
                    if (this.room === joined) this.roomChanged();
                },
                () => {
                    // Refused: the record is edited without a room, as before.
                    this.joining = false;
                    this.declined = asked;
                    this.publish();
                },
            );
        this.publish();
    }
    /** The client has a new session with the replica, which may give a room
     * the last one refused. */
    reconnected(): void {
        this.declined = null;
        this.seekRoom();
    }
    private roomChanged(): void {
        if (this.state === "saved" || this.state === "saved_on_device" || this.state === "unsaved") {
            this.state = this.dirty ? "unsaved" : this.restState;
        }
        this.keepTyped();
        this.publish();
    }
    private leaveRoom(): void {
        const room = this.room;
        if (!room) return;
        this.room = null;
        this.adopt(room.close());
        this.publish();
    }
    /** Take text a room could not save as this session's own draft. */
    private adopt(unsaved: RoomUnsaved | null): void {
        if (!unsaved) return;
        const flight = unsaved.flight;
        this.handed = flight ? { base: unsaved.base, flight } : { base: unsaved.base };
        this.body = unsaved.body;
        if (flight) {
            flight.outcome.then(
                (landed) => {
                    if (this.handed?.flight !== flight) return;
                    this.landed(flight, landed);
                    void this.refresh();
                    this.schedule();
                },
                // Nobody knows. The next save asks the replica.
                () => this.schedule(),
            );
        }
        if (this.checkpoint) {
            this.draftBase ??= this.currentBase();
            this.checkpoint.edited();
        }
        if (!this.captured && this.state !== "conflict" && this.state !== "deleted") {
            this.state = "unsaved";
            this.why = null;
        }
    }
    /** The flight of the handed-back text is decided. */
    private landed(flight: RoomFlight, landed: boolean): void {
        const handed = this.handed!;
        delete handed.flight;
        // The log has the checkpoint's body: the text was typed on top of it.
        if (landed) handed.base = flight.body;
        // What the stored draft says of the text changes with its base. A
        // write that is settling stores the draft itself when it is done.
        if (this.checkpoint && !this.captured) {
            this.draftBase = this.drafted ? this.currentBase() : undefined;
            void this.keepDraft().catch(() => {});
        }
    }
    /** Whether the draft still applies to `current`.
     *
     * A draft of the body alone follows a change to the frontmatter: the
     * body is as it was, and so is the block it is written after.
     *
     * A draft that sets or removes a field is written against the record it
     * was made on, because what a field patch does depends on the rest of
     * the frontmatter, the path and the type. It follows only a rename that
     * left the source and every field the record shows as they were.
     *
     * Text in a room, or handed back by one, is not a change to the record's
     * body, and its fields are written by name: no field the draft sets may
     * have changed. */
    private follows(current: RecordView): boolean {
        if (this.room || this.handed) return [...this.patch.keys()].every((key) => matches(current, key, this.shown(key)));
        if (current.body !== this.base.body) return false;
        if (this.patch.size)
            return current.revision === this.base.revision && equal(toValue(current.frontmatter), toValue(this.base.frontmatter));
        return sameBlock(this.base, current);
    }
    /** Take `current` as the record the draft is made against. A body this
     * session has not changed is the record's. A stored draft is against it
     * too, except where the text is a room's: that draft's base is the text
     * the room had. A conflict already shown is shown against it. */
    private rebase(current: RecordView): void {
        const body = this.room || (!this.handed && !this.bodyDrafted) ? current.body! : this.body;
        const moved = current.revision !== this.base.revision || current.path !== this.base.path;
        this.body = body;
        this.base = copy(current);
        if (this.remote) this.remote = copy(current);
        if (moved && this.draftBase && !this.room && !this.handed) {
            this.draftBase = this.currentBase();
            this.checkpoint!.edited();
        }
    }
    /** A field as the record this draft was made against has it. */
    private shown(key: string): CborValue | undefined {
        const before = fieldOf(this.base.frontmatter, key);
        return before === undefined ? undefined : toValue(before);
    }
    /** Have the room save its text, within the flush's time. A room that
     * cannot hands its text back, and the session writes it itself. */
    private async flushRoom(signal: AbortSignal, budget: Budget): Promise<void> {
        const room = this.room!;
        const base = this.base;
        const result = await within(room.flush().then(() => null, (error: unknown) => error), signal, budget);
        signal.throwIfAborted();
        if (result === null || this.room !== room) return;
        this.leaveRoom();

        // A type installed after the note was written may require a field it
        // never had. Only tolerate that same omission on the same revision,
        // and only for the room's text. Never invent a value for the field.
        const handed = this.handed;
        if (!handed || handed.base !== base.body || this.patch.size || !confirmed(base) ||
            !isMdbaseError(result, "invalid_record") || result.issues?.length !== 1) return;
        const issue = result.issues[0]!;
        const details = issue.details;
        if (issue.code !== "schema_required" || !details || typeof details !== "object" || Array.isArray(details)
            || typeof details.location !== "string" || typeof details.type !== "string") return;
        // Closing a room can send one last checkpoint before it leaves.
        const checkpoints = [result.mutationId, handed.flight?.mutation];
        const [existing] = await this.client.validate({ refs: [base], signal }).catch(() => []);
        const errors = existing?.issues.filter(i => i.severity === "error");
        if (errors?.length === 1 && errors[0]!.code === issue.code &&
            errors[0]!.location === details.location && errors[0]!.typeName === details.type)
            handed.missing = { revision: base.revision, checkpoints };
    }
    /** A checkpoint was on its way when the room handed its text back. Wait
     * for it: whether it landed decides what the text is merged against. */
    private async awaitFlight(signal: AbortSignal, budget: Budget): Promise<void> {
        const handed = this.handed!;
        const flight = handed.flight!;
        // `adopt` hears an outcome that is known first, and sets the base.
        const over = await within(flight.outcome.then(() => true, () => true), signal, budget);
        signal.throwIfAborted();
        if (handed.flight !== flight) return;
        // Nothing has said whether the log took it. The replica's receipt for
        // it does, when it has one.
        const state = await this.client.receipt(flight.mutation, { signal }).then(
            (receipt) => receipt.state,
            (error: unknown) => {
                if (isMdbaseError(error, "not_found")) return null;
                throw error;
            },
        );
        signal.throwIfAborted();
        if (handed.flight !== flight) return;
        // Still on its way to the replica: nothing says where the text stands
        // until the replica answers for it.
        if (state === null && !over) throw mdbaseError("unavailable", "The room's last save has not reached the replica yet.", "room_checkpoint_unsettled");
        // A replica that cannot say leaves the record to: it has the
        // checkpoint's body or it does not.
        const landed = state === "pending" || state === "confirmed" || (state === "unknown" && (await this.read(signal)).body === flight.body);
        if (handed.flight !== flight) return;
        this.landed(flight, landed);
        if (state !== "pending") return;
        // The log is away and the checkpoint is on this device, so the text
        // goes on top of it, and the session watches the checkpoint like any
        // write it has pending.
        this.pendingEdits = new Map(this.pendingEdits).set(null, { mutation: flight.mutation, value: flight.body });
    }
    private ensure(): void {
        if (!this.active)
            throw mdbaseError("cancelled", "record lease has been released");
    }
    setBody = (body: string): void => {
        this.ensure();
        if (this.needsReview) throw this.reviewRequired();
        if (this.room || this.joining) throw this.inRoom();
        admitText(body);
        this.admit(this.retainedBytes(body), "edit");
        this.body = body;
        this.edited();
    };
    patchFrontmatter = (
        patch:
            | Map<string, PlainValue>
            | { [key: string]: PlainValue | undefined },
    ): void => {
        this.ensure();
        if (this.needsReview) throw this.reviewRequired();
        const next = new Map(this.patch);
        for (const [key, input] of patch instanceof Map
            ? patch
            : Object.entries(patch)) {
            if (typeof key !== "string") throw mdbaseError("invalid_request", "Field names must be text.");
            const value =
                input === undefined
                    ? undefined
                    : decode(encode(toValue(input)));
            const before = Object.hasOwn(this.base.frontmatter, key)
                ? toValue(this.base.frontmatter[key])
                : undefined;
            if (
                !this.captured?.patch.has(key) &&
                ((value === undefined && before === undefined) ||
                    (value !== undefined &&
                        before !== undefined &&
                        equal(value, before)))
            )
                next.delete(key);
            else next.set(key, value);
        }
        this.admit(this.retainedBytes(this.body, next), "edit");
        this.patch = next;
        this.edited();
    };
    private inRoom(): MdbaseError {
        return mdbaseError("invalid_request", "The record's body is in a live room: type into the room's text.", "record_room");
    }
    private edited(): void {
        if (this.checkpoint) {
            this.checkpoint.edited();
            this.draftBase ??= this.currentBase();
            if (!this.drafted && !this.captured) this.draftBase = undefined;
        }
        if (
            !this.captured &&
            this.state !== "conflict" &&
            this.state !== "deleted"
        ) {
            this.state = this.dirty ? "unsaved" : this.restState;
            this.why = null;
        }
        this.publish();
        this.schedule();
    }
    // A publication drops the old references. Comparing the inputs also covers
    // state changed between awaits, before its next publication.
    private measurement?: { inputs: unknown[]; bytes: number; retained: RetainedBytes };
    retainedBytes(body = this.body, patch = this.patch, resolved?: RecordView): number {
        const base = resolved ?? this.base;
        const remote = resolved ? null : this.remote;
        const draftBase = resolved ? undefined : this.draftBase;
        const handed = resolved ? null : this.handed;
        const capture = this.captured;
        const recovery = capture?.recovery;
        const inputs = [base, remote, body, patch, draftBase, handed?.base, handed?.flight?.body,
            capture?.body, capture?.patch, capture?.operation, recovery?.mutationId, recovery?.baseRevision, this.pendingEdits, this.lastReceipt];
        let measured = this.measurement;
        if (!measured || !inputs.every((v, i) => v === measured!.inputs[i])) {
            const retained = new RetainedBytes();
            let bytes = retained.record(base) + retained.text(body) + retained.data(patch) + retained.data(this.pendingEdits);
            if (remote) bytes += retained.record(remote);
            if (this.lastReceipt) bytes += retained.receipt(this.lastReceipt, base.id);
            if (draftBase) {
                bytes += retained.text(draftBase.body ?? "") + retained.text(draftBase.revision ?? "");
                if (draftBase.frontmatter !== base.frontmatter) bytes += retained.data(draftBase.frontmatter);
            }
            if (handed) bytes += retained.text(handed.base) + retained.text(handed.flight?.body ?? "");
            if (capture) bytes += retained.text(capture.body) + retained.data(capture.patch)
                + retained.text(capture.recovery.mutationId) + retained.text(capture.recovery.baseRevision ?? "");
            if (capture?.operation) bytes += retained.record(capture.operation.target) + retained.data(capture.operation.changes);
            measured = {inputs, retained, bytes};
            // Only keep measurements of state the session actually owns.
            if (arguments.length === 0) this.measurement = measured;
        }
        let bytes = measured.bytes;
        if (recovery?.receipt || recovery?.write) {
            const receipts = new RetainedBytes(measured.retained);
            for (const receipt of new Set([recovery.receipt, recovery.write?.receipt])) {
                if (receipt && receipt !== this.lastReceipt) bytes += receipts.receipt(receipt, base.id);
            }
        }
        return bytes;
    }
    private publish(): void {
        this.measurement = undefined;
        const fm = new Map<string, JsonValue>(
            Object.entries(this.base.frontmatter),
        );
        for (const [k, v] of this.patch) {
            if (v === undefined) fm.delete(k);
            else fm.set(k, toPlain(v));
        }
        const lastReceipt = this.lastReceipt && copy(this.lastReceipt);
        this.snapshot = Object.freeze({
            ...(this.checkpoint || this.checkpointProblem ? { checkpoint: { needsReview: this.needsReview, stored: this.checkpoint?.stored ?? false,
                baseFrontmatter: structuredClone(this.draftBase?.frontmatter ?? this.base.frontmatter),
                baseBody: this.draftBase ? this.draftBase.body : this.base.body!, baseRevision: this.draftBase ? this.draftBase.revision : this.base.revision,
                problem: this.checkpoint?.problem ?? this.checkpointProblem ?? null } } : {}),
            state: this.state,
            body: this.body,
            frontmatter: structuredClone(Object.fromEntries(fm)),
            record: copy(this.base),
            remote: this.remote ? copy(this.remote) : null,
            dirty: this.dirty,
            problem: this.why,
            lastReceipt,
            recovery: this.captured
                ? Object.freeze({ ...this.captured.recovery, receipt: this.captured.recovery.receipt === this.lastReceipt ? lastReceipt : this.captured.recovery.receipt })
                : null,
            room: this.room
                ? Object.freeze({ status: this.room.status, text: this.room.text })
                : this.joining
                  ? Object.freeze({ status: "joining" as const, text: null })
                  : null,
        });
        for (const listener of [...this.listeners]) {
            try {
                listener();
            } catch {
                /* Consumer callback does not own native recovery. */
            }
        }
        this.seekRoom();
    }
    private clearTimer(): void {
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = undefined;
    }
    private schedule(): void {
        this.clearTimer();
        if (
            this.active && !this.needsReview && !this.checkpoint?.problem &&
            this.idle !== false &&
            (this.drafted || this.handed?.flight) &&
            this.state === "unsaved" &&
            !this.running
        ) {
            this.timer = setTimeout(() => {
                this.timer = undefined;
                void this.flush().catch(() => {});
            }, this.idle);
        }
    }
    private async read(signal: AbortSignal): Promise<RecordView> {
        const record = await this.client.get(this.id, { include, signal });
        signal.throwIfAborted();
        complete(record, this.id);
        return record;
    }
    /** The projection can change after either a refusal or a successful write
     * followed by a peer edit. Only the original MID distinguishes them. */
    private async readWithReceipts(signal: AbortSignal) {
        const receipts = new Map<string, Receipt>();
        for (;;) {
            const current = await this.read(signal);
            if (this.captured) return { current, receipts };
            const count = receipts.size;
            for (const [key, { mutation, value, merged }] of this.pendingEdits) {
                // A merged body is the replica's to compose, so the record is
                // no witness of it: only its receipt says it is still there.
                const present = merged || matches(current, key, value);
                if (!confirmed(current) && present && !merged) continue;
                if (!receipts.has(mutation)) {
                    const receipt = await this.client.receipt(mutation, { signal });
                    signal.throwIfAborted();
                    if (receipt.mutation !== mutation)
                        throw refusal("outcome_unknown", "native receipt changed identity", "mutation_identity_mismatch");
                    receipts.set(mutation, receipt);
                }
                const receipt = receipts.get(mutation)!;
                if (receipt.state === "unknown" || (receipt.state === "pending" && !present))
                    throw refusal("outcome_unknown", "the projection does not qualify this device write yet", "unqualified_readback");
            }
            // The projection can advance during receipt lookup. Re-read after
            // each newly consulted group, including any other mutations exposed by that read.
            if (receipts.size === count) return { current, receipts };
        }
    }

    /** Restore only a refused write's missing edits. Newer typing and field
     * edits win, including an explicit unset; unrelated remote fields survive. */
    private reconcilePending(current: RecordView, receipts: Map<string, Receipt>): void {
        if (!receipts.size) return;
        const remaining = new Map(this.pendingEdits);
        const patch = new Map(this.patch);
        const bodyEdited = this.bodyDrafted;
        let body = bodyEdited ? this.body : current.body!;
        let rolledBack = false;
        for (const [key, { mutation, value }] of this.pendingEdits) {
            const receipt = receipts.get(mutation);
            if (!receipt || receipt.state === "pending" || receipt.state === "unknown") continue;
            remaining.delete(key);
            if ((receipt.state !== "rejected" && receipt.status !== "conflicted") || matches(current, key, value)) continue;
            rolledBack = true;
            if (key === null) {
                if (!bodyEdited) body = value as string;
            } else if (!patch.has(key)) {
                patch.set(key, value);
            }
        }
        const latest = this.lastReceipt && receipts.get(this.lastReceipt.mutation);
        if (rolledBack) {
            for (const [key, value] of patch) {
                if (matches(current, key, value)) patch.delete(key);
            }
            const differs = body !== current.body || patch.size > 0;
            this.base = copy(current);
            this.remote = differs ? copy(current) : null;
            this.body = body;
            this.patch = patch;
            // The text a refused write held is not in the log to merge against.
            this.handed = null;
            if (differs) {
                this.state = "conflict";
                this.why = refusal("conflict", "a device write was refused at head", "record_session_conflict").toProblem();
            }
        }
        this.pendingEdits = remaining;
        if (latest) this.lastReceipt = copy(latest);
    }

    /** Native change notifications are hints only; hydrate the same UUID. */
    refresh = (): Promise<void> => {
        if (!this.active) return Promise.resolve();
        if (this.refreshRunning) {
            this.refreshAgain = true;
            return this.refreshRunning;
        }
        const signal = this.life.signal;
        this.refreshRunning = (async () => {
            do {
                this.refreshAgain = false;
                const generation = this.driveGeneration;
                try {
                    const { current, receipts } = await this.readWithReceipts(signal);
                    if (generation !== this.driveGeneration) {
                        this.refreshAgain = true;
                        continue;
                    }
                    if (this.captured || this.running) {
                        // A captured write settles from its receipt, never from
                        // this hint; re-settle it here so a write that confirms
                        // after its flush gave up still ends saved.
                        if (this.captured && !this.running)
                            void this.start(false, {}).catch(() => {});
                        continue;
                    }
                    if (this.needsReview) {
                        this.remote = copy(current);
                        this.state = "conflict";
                        this.publish();
                        continue;
                    }
                    this.reconcilePending(current, receipts);
                    // Read again: a record that was deleted is back under its
                    // ID. Its draft is a draft again, of the record as it is.
                    if (this.state === "deleted") {
                        this.state = "unsaved";
                        this.why = null;
                    }
                    // Text a room handed back that the record came to hold is no draft.
                    const held = !!this.handed && !this.handed.flight && this.holds(current, this.handed.base, this.body, this.patch);
                    if (held && this.draftBase) {
                        this.draftBase = undefined;
                        this.checkpoint!.edited();
                    }
                    if (held || (!this.drafted && !this.handed?.flight)) {
                        this.base = copy(current);
                        this.body = current.body!;
                        this.handed = null;
                        this.remote = null;
                        this.state = isProtected(current)
                            ? "conflict"
                            : this.restState;
                        this.why = null;
                    } else if (!isProtected(current) && ((this.state !== "conflict" && !this.remote) || this.room || this.handed) && this.follows(current)) {
                        // What changed is not what the draft changes. A draft
                        // that waits for the person's choice waits for it
                        // against the record as it is now, below.
                        this.rebase(current);
                        if (this.state === "saved" || this.state === "saved_on_device" || this.state === "unsaved")
                            this.state = this.dirty ? "unsaved" : this.restState;
                    } else if (
                        this.remote ||
                        current.revision !== this.base.revision ||
                        current.path !== this.base.path ||
                        isProtected(current)
                    ) {
                        // A choice already asked for is made against the
                        // record as it is now, whatever revision that is.
                        this.remote = copy(current);
                        this.state = "conflict";
                        this.why = refusal(
                            "conflict",
                            "record changed while this draft was open",
                            "record_session_conflict",
                        ).toProblem();
                    }
                    this.publish();
                } catch (error) {
                    if (signal.aborted) return;
                    if (generation !== this.driveGeneration || this.running) {
                        this.refreshAgain = !this.running;
                        continue;
                    }
                    this.why = problem(error);
                    this.state =
                        this.why.code === "not_found"
                            ? "deleted"
                            : this.captured
                              ? "recovery"
                              : "error";
                    this.publish();
                }
            } while (this.refreshAgain && !signal.aborted);
        })().finally(() => {
            this.refreshRunning = null;
        });
        return this.refreshRunning;
    };
    observerProblem(why: Problem): void {
        if (!this.active) return;
        this.why = why;
        this.state = this.captured ? "recovery" : "error";
        this.publish();
    }
    flush = (options: RecordFlushOptions = {}): Promise<RecordFlushResult> => {
        this.ensure();
        this.clearTimer();
        return this.start(true, options);
    };
    /**
     * Run a drive. `write` submits the draft; otherwise it only settles a
     * captured write. A flush arriving during a settle-only drive runs after
     * it, and so does one for room text the running drive may have passed.
     */
    private start(
        write: boolean,
        options: RecordFlushOptions,
    ): Promise<RecordFlushResult> {
        const duration = timeout(options.timeoutMs ?? this.defaultTimeout);
        const limit = deadline(duration);
        const callerSignal = AbortSignal.any([
            ...(options.signal ? [options.signal] : []),
            limit.signal,
        ]);
        const prior = this.running;
        // A peer's validated deadline/cancellation bounds only its wait. The
        // original drive retains its original signal, MID, receipt and draft.
        // Unless the room has text the running drive may already have passed.
        if (prior && (this.writing || !write) && !(write && this.room && !this.room.saved))
            return wait(prior, callerSignal).finally(limit.clear);
        const signal = AbortSignal.any([this.life.signal, callerSignal]);
        // The receipt wait ends before the flush deadline, so running out of
        // time while offline reads back as kept on this device, not cancelled.
        const budget: Budget = {
            until: Date.now() + duration,
            margin: Math.min(2_000, Math.floor(duration / 4)),
        };
        const drive = () => {
            this.driveGeneration++;
            return this.drive(signal, budget, write);
        };
        // A flush that waited behind another past its own time does not run.
        const expired = (): RecordFlushResult => ({ ok: false, problem: problem(callerSignal.reason) });
        const next = () => (callerSignal.aborted ? expired() : drive());
        const run: Promise<RecordFlushResult> = (
            prior ? prior.then(next, drive) : drive()
        ).finally(() => {
            this.driveGeneration++;
            limit.clear();
            if (this.running !== run) return;
            this.running = null;
            this.writing = false;
            this.schedule();
            this.seekRoom();
        });
        this.running = run;
        this.writing = write;
        if (!prior) return run;
        // Its own time bounds the wait behind the other drive. Once it has
        // answered, a later flush is not this one: it runs after it.
        return wait(prior.then(() => {}, () => {}), callerSignal).then(() => run, () => {
            if (this.running === run) this.writing = false;
            return expired();
        });
    }
    private async drive(
        signal: AbortSignal,
        budget: Budget,
        submit: boolean,
        refused: unknown = null,
    ): Promise<RecordFlushResult> {
        let flushed = false;
        /** The revision a write of this drive named and has not been
         * answered for, when it changes the record itself and not a room's or
         * handed-back text. */
        let named: string | null = null;
        /** This drive makes a refused write again: it is the last attempt. */
        const again = refused !== null;
        try {
            for (;;) {
                signal.throwIfAborted();
                if (this.captured) {
                    const pending = await this.settle(signal, budget);
                    named = null; // This drive no longer owns an unanswered revision check.
                    if (this.checkpoint) await this.keepDraft();
                    if (pending) return { ok: true, record: pending, saved: "on_device" };
                    continue;
                }
                // A draft write that failed is made again, so that a flush does
                // not end with something stored that the session no longer holds.
                if (this.checkpoint?.problem && !this.checkpoint.displaced) await this.keepDraft();
                if (this.needsReview && submit) throw this.reviewRequired();
                if (!submit) return this.rested(this.base);
                if (this.room && !this.room.saved && !flushed) {
                    flushed = true;
                    await this.flushRoom(signal, budget);
                    continue;
                }
                if (this.handed?.flight) {
                    await this.awaitFlight(signal, budget);
                    continue;
                }
                const { current, receipts } = await this.readWithReceipts(signal);
                // A checkpoint write can lose its generation during this read.
                if (this.needsReview) {
                    this.remote = current;
                    throw this.reviewRequired();
                }
                this.reconcilePending(current, receipts);
                if (isProtected(current)) {
                    this.remote = copy(current);
                    throw refusal(
                        "conflict",
                        "native hold/unresolved edits require native resolution before saving",
                        "native_protection_resolution_required",
                    );
                }
                if (this.state === "deleted")
                    throw refusal(
                        "conflict",
                        "the original record was deleted",
                        "record_deleted",
                    );
                // Made again after a refusal, and the draft is gone meanwhile:
                // the write this flush made was refused.
                if (refused && !this.drafted) throw refused;
                if (!this.drafted) {
                    this.base = copy(current);
                    this.body = current.body!;
                    this.handed = null;
                    this.remote = null;
                    this.state = this.restState;
                    this.why = null;
                    this.publish();
                    return this.rested(current);
                }
                if (
                    this.state === "conflict" ||
                    // A choice was asked for, and a failed read since changed the state.
                    this.remote ||
                    // The same source at another path can be another record:
                    // its path holds fields, and says how the source is read.
                    ((current.revision !== this.base.revision || current.path !== this.base.path) && !this.follows(current))
                ) {
                    this.remote = copy(current);
                    throw refusal(
                        "conflict",
                        "explicitly resolve the current native revision before saving",
                        "record_session_conflict",
                    );
                }
                complete(this.base, this.id);
                this.rebase(current); // The actual current native state, not inferred confirmation.
                const handed = this.handed;
                // A room's record changes under this session all the time, and
                // handed-back text is merged: neither write names a revision.
                // Unless the text was typed on top of a body write that is
                // still pending: if the log refuses that one, a merge would
                // take its text out of this one, so they fail together.
                // An exception for an existing omission must also name the
                // exact revision we validated, even for a body merge.
                const missing = handed?.missing?.revision === this.base.revision && !this.patch.size && this.body !== handed.base;
                const whole = handed ? missing || this.pendingEdits.has(null) : !this.room;
                const body = this.body,
                    patch = new Map(this.patch),
                    mutationId = uuidv7();
                const captured: Captured = {
                    bound: true,
                    body,
                    patch,
                    recovery: {
                        mutationId,
                        recordId: this.id,
                        baseRevision: whole ? this.base.revision : null,
                        receipt: null,
                        write: null,
                    },
                };
                if (!whole) captured.loose = true;
                if (handed && body !== handed.base) captured.merged = true;
                this.captured = captured;
                this.state = "saving";
                this.why = null;
                this.publish();
                if (this.checkpoint) {
                    try {
                        await this.keepDraft();
                        signal.throwIfAborted();
                    } catch (error) {
                        this.captured = null; // Dispatch has not started.
                        throw error;
                    }
                }
                const changes: UpdateInput = whole ? { ifRevision: this.base.revision } : {};
                if (this.requireLive) changes.requireLive = true;
                if (captured.merged) {
                    changes.body = body;
                    changes.bodyBase = revisionOf(handed!.base);
                    changes.bodyBaseText = handed!.base;
                } else if (!this.room && !handed && body !== this.base.body) changes.body = body;
                const sets = new Map<string, PlainValue>(),
                    unset: string[] = [];
                for (const [key, value] of patch) {
                    if (value === undefined) unset.push(key);
                    else sets.set(key, value as PlainValue);
                }
                if (sets.size) changes.patch = sets;
                if (unset.length) changes.unset = unset;
                named = captured.loose || handed ? null : this.base.revision;
                // Made again after a refusal, and undone while the capture was
                // stored: nothing is sent, and the refusal stands.
                if (refused && !this.drafted) {
                    this.captured = null;
                    throw refused;
                }
                refused = null; // The draft is written again: this write answers for it.
                captured.operation = { target: copy(this.base), changes, validation: missing ? "warn" : undefined };
                await this.sendCaptured(captured, signal);
            }
        } catch (error) {
            // An edit made while this waits clears `this.why`: the problem of
            // this drive is its own until it is published.
            let why = problem(error);
            this.why = why;
            if (this.checkpoint && !this.checkpoint?.problem) await this.keepDraft().catch(() => {});
            if (!this.captured && !this.remote && (this.needsReview || why.code === "conflict")) {
                // A CAS can fail after the pre-check. Resolution needs the
                // actual current source, never the stale pre-submit base.
                try {
                    const current = await this.read(signal);
                    // The record left the revision the write named, by a change
                    // the draft does not depend on: write to what it is now, once.
                    if (named !== null && !again && !this.needsReview && !this.checkpoint?.problem && this.drafted &&
                        current.revision !== named && !isProtected(current) && this.follows(current))
                        return this.drive(signal, budget, submit, error);
                    this.remote = copy(current);
                }
                catch (readError) { why = problem(readError); }
            }
            this.why = why;
            this.state = this.captured
                ? "recovery"
                : why.code === "conflict"
                  ? "conflict"
                  : why.code === "not_found"
                    ? "deleted"
                    : why.code === "outcome_unknown"
                      ? "recovery"
                      : "error";
            this.publish();
            return { ok: false, problem: why };
        }
    }
    private async sendCaptured(capture: Captured, signal: AbortSignal): Promise<Receipt> {
        const { target, changes, validation } = capture.operation!;
        const { mutationId } = capture.recovery;
        let write: Write;
        try {
            write = await this.client.update(target, changes, { mutationId, include, validation, conflictMode: "reject", signal });
        } catch (error) {
            if (error instanceof WriteRefusal) this.captured = null;
            throw error;
        }
        signal.throwIfAborted();
        if (write.mutationId !== mutationId)
            throw refusal("outcome_unknown", "native write changed its original mutation identity", "mutation_identity_mismatch");
        capture.recovery = { ...capture.recovery, write, receipt: write.receipt };
        this.publish();
        return write.receipt;
    }
    private async settle(signal: AbortSignal, budget: Budget): Promise<RecordView | void> {
        const captured = this.captured!,
            original = captured.recovery;
        const lookup = () => this.client.awaitReceipt(original.mutationId, {
            timeoutMs: Math.max(1, budget.until - Date.now() - budget.margin), signal,
        });
        let receipt: Receipt;
        try {
            receipt = await lookup();
        } catch (error) {
            signal.throwIfAborted();
            if (!captured.bound || !isMdbaseError(error, "not_found") || !isReplicaResponseProblem(error.cause)) throw error;
            if (captured.operation) {
                if (this.checkpoint) await this.writeDraft("resend");
                signal.throwIfAborted();
                receipt = await this.sendCaptured(captured, signal);
                if (receipt.state === "pending") receipt = await lookup();
            } else {
                if (!this.needsReview || !this.checkpoint) throw error;
                // The checkpoint holds the edits, but only the dispatching session holds the operation.
                this.captured = null;
                await this.checkpoint.write(this.storedDraft(), "review", signal);
                this.remote = await this.read(signal);
                this.state = "conflict";
                this.why = null;
                this.publish();
                return;
            }
        }
        signal.throwIfAborted();
        if (receipt.mutation !== original.mutationId)
            throw refusal(
                "outcome_unknown",
                "native receipt belongs to another mutation",
                "mutation_identity_mismatch",
            );
        const linkedRecord = receipt.records?.find(
            (record) => record.id === original.recordId,
        );
        const linked = linkedRecord !== undefined;
        if (
            (receipt.records?.length && !linked) ||
            (!captured.bound && receipt.state === "confirmed" && !linked)
        ) {
            throw refusal(
                "outcome_unknown",
                "receipt does not bind the original native record identity",
                "receipt_record_witness_required",
            );
        }
        if (linked) captured.bound = true;
        this.lastReceipt = copy(receipt);
        const prior = !linked && receipt.state === "confirmed" ? earlierWitness(captured.recovery, receipt) : undefined;
        captured.recovery = { ...captured.recovery, receipt: prior?.receipt.state === "confirmed" ? prior.receipt : this.lastReceipt };
        this.publish();
        if (receipt.state === "unknown")
            throw refusal(
                "outcome_unknown",
                "original native mutation is not settled; no resubmit",
                "record_receipt_pending",
            );
        if (receipt.state === "rejected" || receipt.status === "conflicted") {
            // The original outcome is now known. Retain its genuine lastReceipt;
            // no new intent is produced until explicit conflict resolution.
            this.captured = null;
            // Discard the speculative peer copy shown while the receipt was pending.
            this.remote = null;
            throw receipt.problem
                ? new MdbaseError(receipt.problem)
                : refusal(
                      "conflict",
                      "original mutation conflicted",
                      "record_session_conflict",
                  );
        }
        /** Whether the write carried the field as the draft still has it. */
        const sent = (key: string): boolean => {
            if (!captured.patch.has(key)) return false;
            const value = captured.patch.get(key), latest = this.patch.get(key);
            return value === undefined ? latest === undefined : latest !== undefined && equal(value, latest);
        };
        if (this.needsReview && receipt.state === "confirmed") {
            // The receipt settles the capture: it is never submitted again.
            // The acknowledged save moves the base body, before a read can
            // fail: what was done to the text after it, an undo among them,
            // is the draft to keep.
            this.captured = null;
            this.remote = null;
            if (!captured.loose && this.body !== captured.body && this.draftBase)
                this.draftBase = { ...this.draftBase, body: captured.body };
            const current = await this.read(signal);
            // The draft is in the record when it reads the body and the save
            // carried every field: the receipt is the witness of a value's
            // type, which the plain form the record shows is not.
            if (confirmed(current) && current.body === this.body &&
                [...this.patch.keys()].every((key) => sent(key) && matches(current, key, this.patch.get(key)))) {
                this.base = current;
                this.patch.clear();
                this.draftBase = undefined;
                this.needsReview = false;
                this.state = this.restState;
            } else {
                this.remote = current;
                this.state = "conflict";
            }
            this.why = null;
            this.publish();
            return;
        }
        const current = await this.read(signal);
        // Still pending after the wait: the write is kept on this device and the
        // ledger settles it. Not a failure, and nothing is resubmitted.
        const kept = receipt.state === "pending";
        const edits: PendingEdits = new Map(this.pendingEdits);
        const whole = !captured.loose;
        const submitted = new Map<string | null, CborValue | undefined>(captured.patch);
        if (!captured.merged && whole && captured.body !== (this.draftBase?.body ?? this.base.body)) submitted.set(null, captured.body);
        for (const [key, value] of submitted) {
            if (kept) edits.set(key, { mutation: receipt.mutation, value });
            else edits.delete(key);
        }
        // A merged body is the replica's to compose, so the record is no witness of it.
        if (captured.merged) {
            if (kept) edits.set(null, { mutation: receipt.mutation, value: captured.body, merged: true });
            else edits.delete(null);
        }
        // Without a named revision the record may hold later writes already,
        // such as the room's next checkpoint.
        if (kept ? isProtected(current) || [...submitted].some(([key, value]) => !matches(current, key, value))
                 : whole ? !confirmed(current) : isProtected(current))
            throw refusal(
                "outcome_unknown",
                "record readback does not qualify the native receipt",
                "unqualified_readback",
            );
        if (this.checkpoint && kept) {
            this.state = "saved_on_device";
            this.publish();
            return current;
        }
        // Only ordinary record edits were typed against the submitted source.
        const revision = linkedRecord?.revision ?? (!this.room && !this.handed && !captured.merged
            ? prior?.revision : undefined);
        // Native receipt lookups can omit inline records. A live, bound write can
        // finish if readback has its body and every field still in the submitted patch.
        const fieldsNeedReview = (): boolean => this.patch.size > 0 && (
            revision !== undefined || current.body !== captured.body ||
            this.patch.size !== captured.patch.size ||
            [...this.patch].some(([key, value]) => !sent(key) || !matches(current, key, value))
        );
        // Text typed since was typed over the body the write carried, so it
        // carries on while the record reads that body: the next write is of
        // the body alone, on the record as it is now. A receipt looked up by
        // its mutation names no revision, and a field may have changed since.
        const typedNeedsReview = (): boolean => this.body !== captured.body &&
            (!!this.room || !!this.handed || captured.merged || current.body !== captured.body);
        if (this.checkpoint && whole && current.revision !== revision &&
            (typedNeedsReview() || fieldsNeedReview())) {
            this.needsReview = true;
            // As for a draft read back from the device: the acknowledged save
            // moves the base body, so an undo made after it is the draft.
            if (!captured.merged && this.body !== captured.body)
                this.draftBase = { ...(this.draftBase ?? this.currentBase()), body: captured.body };
            this.remote = copy(current);
            this.captured = null;
            this.state = "conflict";
            this.publish();
            return;
        }
        const sameBody = this.body === captured.body;
        // More typing was based on the submitted text. If a peer changed it
        // after confirmation, the next save needs an explicit choice of body.
        // If current is the exact revision our own receipt confirmed, a
        // normalized body (such as a trailing newline) is our own write.
        const acknowledgedOwnRevision = current.revision === revision;
        // Whatever the write carried: typing since it was captured was typed
        // over the body the record had then.
        const bodyChanged =
            !kept &&
            !sameBody &&
            !captured.merged &&
            !this.handed &&
            !acknowledgedOwnRevision &&
            current.body !== captured.body &&
            current.body !== this.body;
        // A field edited since was edited over what this session showed: its
        // own write where it made one, the record otherwise. Unless the
        // record reads as the draft wants it anyway. The edit stays in the
        // draft all the same: what the record shows may be pending, and is
        // the plain form of a value, not its type.
        const fieldChanged = [...this.patch.keys()].some((key) =>
            !sent(key) && !matches(current, key, this.patch.get(key)) &&
            !matches(current, key, captured.patch.has(key) ? captured.patch.get(key) : this.shown(key)));
        const conflict = bodyChanged || fieldChanged;
        if (!kept && captured.operation?.validation === "warn") {
            for (const id of this.handed?.missing?.checkpoints ?? [])
                if (id) void this.client.ledger.acknowledge(id).catch(() => {});
        }
        this.pendingEdits = edits;
        // A new map: the measurement of what the session holds compares its inputs by identity.
        this.patch = new Map([...this.patch].filter(([key]) => !sent(key)));
        this.base = copy(current);
        // A write that carried no body says nothing of text handed back since.
        if (sameBody && (whole || captured.merged || !this.handed)) {
            this.body = current.body!;
            this.handed = null;
        } else if (captured.merged) {
            // Typed since, on top of the text that was merged.
            this.handed = { base: captured.body };
        }
        this.captured = null;
        this.draftBase = this.checkpoint && this.drafted ? this.currentBase() : undefined;
        this.remote = conflict ? copy(current) : null;
        if (conflict)
            throw refusal("conflict", "record changed while saving an earlier draft", "record_session_conflict");
        this.state = this.dirty ? "unsaved" : this.restState;
        this.why = null;
        this.publish();
    }
    resolve = (choice: RecordResolution): void => {
        this.ensure();
        if (this.needsReview) throw this.reviewRequired();
        if (this.captured || this.running)
            throw refusal(
                "outcome_unknown",
                "recover the original mutation before resolving or preparing another",
                "record_recovery_required",
            );
        if ("body" in choice && (this.room || this.joining)) throw this.inRoom();
        const remote = this.remote;
        if (!remote || !confirmed(remote))
            throw refusal(
                "conflict",
                "a confirmed unprotected native record is required for resolution",
                "native_protection_resolution_required",
            );
        const body =
            "body" in choice
                ? choice.body
                : choice.keep === "theirs" || this.body === this.base.body
                  ? remote.body!
                  : this.body;
        const patch =
            "keep" in choice && choice.keep === "theirs"
                ? new Map<string, CborValue | undefined>()
                : this.patch;
        if ("body" in choice) {
            admitText(body);
            this.admit(this.retainedBytes(body, patch, remote), "edit");
        }
        // The person chose a body: it is a draft against `remote` now.
        this.handed = null;
        this.base = copy(remote);
        this.body = body;
        this.patch = patch;
        this.remote = null;
        this.state = this.dirty ? "unsaved" : "saved";
        if (this.checkpoint) { this.draftBase = this.drafted ? this.currentBase() : undefined; void this.keepDraft().catch(() => {}); }
        this.why = null;
        this.publish();
        this.schedule();
    };
}
function equal(a: CborValue, b: CborValue): boolean {
    const x = encode(a),
        y = encode(b);
    return x.length === y.length && x.every((v, i) => v === y[i]);
}
/** What `promise` resolves to, or undefined when the flush's time for
 * waiting runs out or the flush is cancelled first. */
async function within<T>(promise: Promise<T>, signal: AbortSignal, budget: Budget): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop!: () => void;
    try {
        return await Promise.race([
            promise,
            new Promise<undefined>((resolve) => {
                stop = () => resolve(undefined);
                timer = setTimeout(stop, Math.max(1, budget.until - Date.now() - budget.margin));
                signal.addEventListener("abort", stop, { once: true });
            }),
        ]);
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
    }
}
/** A deadline signal on the page's timers, cleared once its drive ends. */
function deadline(ms: number): { signal: AbortSignal; clear: () => void } {
    const controller = new AbortController();
    const timer = setTimeout(
        () =>
            controller.abort(
                new DOMException("record flush timed out", "TimeoutError"),
            ),
        ms,
    );
    return { signal: controller.signal, clear: () => clearTimeout(timer) };
}
function wait<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
        const stop = () => {
            cleanup();
            reject(mdbaseError("cancelled", "record flush waiter cancelled"));
        };
        const cleanup = () => signal.removeEventListener("abort", stop);
        if (signal.aborted) {
            stop();
            return;
        }
        signal.addEventListener("abort", stop, { once: true });
        promise.then(
            (value) => {
                cleanup();
                resolve(value);
            },
            (error) => {
                cleanup();
                reject(error);
            },
        );
    });
}
