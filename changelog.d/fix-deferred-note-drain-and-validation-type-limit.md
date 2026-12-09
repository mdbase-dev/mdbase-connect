## Fixed

- Drained deferred ordinary note observations immediately after resource
  bootstrap recovery (without waiting for the 60-second rescan interval or
  splitting multi-file resource updates across 64-item ingest slices) and
  counted remaining deferred observations in status `pending`.
- Aligned current-record validation's type-count budget with the 1,024-file
  resource inventory limit so validating a note works in collections with
  1,001–1,024 types.
