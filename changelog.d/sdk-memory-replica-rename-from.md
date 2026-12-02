## Fixed

- The SDK's `MemoryReplica` now refuses a rename from a stale path with the same `conflict` code and `renamed` reason as the native replica, and checks the rename's `ifRevision` first, as the native replica does.
