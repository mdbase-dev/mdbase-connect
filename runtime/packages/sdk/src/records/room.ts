/**
 * What a record session needs of a live room (ADR 0015), without the room
 * itself: that is `@mdbase-dev/sdk/room`, which carries Yjs. An app that never
 * asks for a room loads none of it.
 */
import type { MdbaseClient } from "../client.js";
import type { Uuid } from "../wire.js";

/** The `hello` marker of a replica that serves rooms (`replica-client-api.md`
 * §15). The client asks for it on every connection. */
export const ROOM_FEATURE = "room-v1";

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
 * longer save it as a checkpoint. Its owner writes `body` as an ordinary edit
 * of `base`, which the writer merges by lines.
 */
export interface RoomUnsaved {
    /** The confirmed body the text was typed against. */
    base: string;
    /** The body as the room showed it. */
    body: string;
    /** A checkpoint that was on its way when the room closed. Until it
     * settles nobody knows whether the log has the body it carried. */
    flight?: RoomFlight;
}

/** A room checkpoint that has been submitted and has not settled. */
export interface RoomFlight {
    mutation: Uuid;
    /** The body the checkpoint leaves when it lands. */
    body: string;
    /** Whether the replica has taken the checkpoint: it has a receipt. */
    readonly captured: boolean;
    /** `confirmed` when it landed, `refused` when the record had changed
     * first. Rejects when it failed for another reason. */
    outcome: Promise<"confirmed" | "refused">;
}

/** @internal A joined room, as the record session drives it. */
export interface RoomHandle {
    readonly status: RecordRoomStatus;
    readonly text: unknown;
    /** Whether the log holds everything the room's text shows. */
    readonly saved: boolean;
    /** Resolves when the log holds everything the room's text shows. */
    flush(): Promise<void>;
    /** Leave the room, sending a last checkpoint of unsaved text when one can
     * be made. Returns what its text showed that the log lacks. */
    close(): RoomUnsaved | null;
}

/** @internal */
export interface RoomEvents {
    /** `status`, `text` or `saved` changed. */
    changed(): void;
    /** The room is over without `close` having been called: the record is
     * gone, the session may no longer read it, the replica skipped entries
     * the room had not saved against, or a checkpoint cannot be written. */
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
    join(client: MdbaseClient, record: Uuid, events: RoomEvents): Promise<RoomHandle>;
}
