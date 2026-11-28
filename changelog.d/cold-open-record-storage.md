## Changed

- Browser replicas install snapshots and replay record changes faster. New SQLite record tables store document blobs in rowid tables, and replay batches record and lookup-key updates within each transaction.
