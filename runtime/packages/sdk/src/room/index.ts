/**
 * Live rooms (ADR 0015): people editing the same note see each other's typing.
 * This entry carries Yjs, which is why it is not part of the main one. Open a
 * record with `records.open(ref, { room: liveRooms })` and bind the editor to
 * `roomText(session.getSnapshot())`.
 */
export { ROOM_FEATURE, ROOM_FILE_FEATURE } from "../records/room.js";
export type { RoomEvents, RoomFlight, RoomUnsaved } from "../records/room.js";
export { joinRoom, liveRooms, roomText, type RoomHandle } from "./live.js";
