## Changed

- Reduced PostgreSQL work on each timer-worker poll by looking up active timers for revoked grants through the existing grant index.
