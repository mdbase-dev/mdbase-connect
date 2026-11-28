## Changed

- Speed up collection snapshot installation and index rebuilding by reusing parsed record metadata and batching SQLite inserts for paths, modification times, and type memberships.
