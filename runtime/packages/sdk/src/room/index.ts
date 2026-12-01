/**
 * Live rooms (ADR 0015). Not an entry point of the package yet: no replica
 * serves rooms, so nothing outside the tests constructs one.
 */
export { MAX_ROOM_BODY, Room } from "./room.js";
export type { RoomCheckpoint, RoomEntry, RoomMember, RoomOptions, RoomPort, RoomStatus, RoomUnsaved } from "./room.js";
export { PROFILE } from "./profile.js";
