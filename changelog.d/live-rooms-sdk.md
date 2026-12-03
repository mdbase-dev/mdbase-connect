## Added

- SDK: `records.open(ref, { room: liveRooms })` edits a record's body together with the other people who have it open, on replicas that serve live rooms (`room-v1`). The room's Yjs text comes from `roomText(snapshot)`, both exported by the new `@mdbase-dev/sdk/room` entry point, which takes `yjs` as an optional peer dependency. The session keeps saving frontmatter itself, and writes text a room could not save as an ordinary edit merged with the record. See `docs/sdk-record-editing.md`.
- SDK: `update` takes `bodyBaseText`, the body that `bodyBase` names, so a body written against an older version of the record is merged by lines rather than refused.
- SDK testing: `MemoryReplica` serves the room methods. `editElsewhere(ref, change, { snapshot: true })` moves the record as a replica that skipped entries does, and `rooms: false` leaves rooms out.
