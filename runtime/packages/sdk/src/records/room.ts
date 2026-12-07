/**
 * What a record session needs of a live room (ADR 0015), without the room
 * itself: that is `@mdbase-dev/sdk/room`, which carries Yjs. An app that never
 * asks for a room loads none of it.
 */
import type { MdbaseClient } from "../client.js";
import type { HelloResult, Uuid } from "../wire.js";

/** The `hello` marker of a replica that serves rooms (`replica-client-api.md`
 * §15). The client asks for it on every connection. */
export const ROOM_FEATURE = "room-v1";
export const ROOM_FILE_FEATURE = "room-file-v1";

export function servesRooms(hello: HelloResult, feature = ROOM_FEATURE): boolean {
    return hello.features.includes(feature);
}

/**
 * - `joining`: waiting for the room's text. Show the record's body read-only.
 * - `live`: bind the editor to `text`.
 * - `moving`: the room is changing to another text. Show this one read-only.
 */
export type RecordRoomStatus = "joining" | "live" | "moving";

/** The live room a record session is in. */
export interface RecordRoom {
    readonly status: RecordRoomStatus;
    /** The room's Yjs text, which the editor binds to, or null while
     * `joining`. Read it with `roomText` from `@mdbase-dev/sdk/room`, which
     * types it. It is another object after `moving`. */
    readonly text: unknown;
}

/**
 * Text a room showed that the log lacks, handed back when the room can no
 * longer save it as a checkpoint. Either write `body` as an ordinary edit of
 * `base` (as a record session does), or ensure the text reaches the log
 * another way, such as through the file backing the editor.
 */
export interface RoomUnsaved {
    /** The confirmed body the text was typed against. */
    base: string;
    /** The body as the room showed it. */
    body: string;
    /** A checkpoint the room's shadow did not show the outcome of when the
     * room closed: the log may have the body it carried. */
    flight?: RoomFlight;
}

/** A room checkpoint that has been submitted, and that the room's shadow
 * does not show the outcome of. */
export interface RoomFlight {
    mutation: Uuid;
    /** The body the checkpoint leaves when it lands. */
    body: string;
    /** Whether the log took it. Rejects when the replica's answer was lost:
     * its receipt for `mutation` says, if it has one. */
    outcome: Promise<boolean>;
}

/** The part of a joined room used by the record session. */
export interface RoomHandle extends RecordRoom {
    /** Start receiving changes. Call once, as soon as you take the handle.
     * Applies buffered pushes in order and may call `ended` before returning. */
    listen(events: RoomEvents): void;
    /** Whether the log holds everything this membership has to save. A
     * viewer has nothing to save. */
    readonly saved: boolean;
    /** What this membership typed that the log lacks, with the confirmed body
     * it was typed against. A room that loses its connection keeps its text
     * and saves it when the connection returns; its owner keeps a copy of
     * this meanwhile, so that the text outlives the page. */
    readonly draft: RoomUnsaved | null;
    /** Ask the room to checkpoint now. Resolves when this membership has
     * nothing left to save. */
    flush(): Promise<void>;
    /** Send a final checkpoint of unsaved text when possible and leave after
     * the replica answers it. Immediately returns what the log is still
     * missing, including any checkpoint whose outcome is outstanding. */
    close(): RoomUnsaved | null;
}

/** Room notifications delivered from the first call to `listen` onwards. */
export interface RoomEvents {
    /** `status`, `text`, `writer` or `saved` changed. */
    changed(): void;
    /** This membership typed: `draft` has more in it. For an owner that
     * keeps a copy of it. */
    typed?(): void;
    /** The room ended on its own. The record may be gone, read access may
     * have been revoked, or the replica may have refused a rejoin. The room
     * also ends if it cannot follow an entry or save its text after a reset,
     * loss of write access, or an oversized checkpoint. Keep any unsaved
     * text in the editor until its owner has saved it. */
    ended(unsaved: RoomUnsaved | null): void;
}

/**
 * A room implementation. `liveRooms` from `@mdbase-dev/sdk/room` is the one;
 * pass it as `records.open(ref, { room: liveRooms })`.
 */
export interface RoomProvider {
    /** The `hello` feature a replica has when it serves these rooms. */
    readonly feature: typeof ROOM_FEATURE;
    /** @internal Join the record's room. Rejects when the replica refuses. */
    join(client: MdbaseClient, record: Uuid): Promise<RoomHandle>;
}
