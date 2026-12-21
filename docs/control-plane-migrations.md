# Control-plane migrations

Production pre-deploy applies the control-plane schema with
`pnpm --filter @mdbase/connect-server migrate`. At startup the production
server opens the database, verifies the migration ledger, and retires active
legacy contract-scoped grants before serving requests. The retirement pass
can update data. Development startup and other callers of the server's
`createDatabase` helper also run the migration runner.

The MCP gateway uses a separate database. Its pre-deploy command is
`pnpm --filter @mdbase/connect-mcp migrate`.

Migrations live in `services/server/migrations` and run in filename order. The
`schema_migrations` ledger records each filename and SHA-256 checksum. Applied
files are immutable: the migration command fails if an existing filename has
different contents. The runner takes a PostgreSQL advisory lock, so concurrent
pre-deploy jobs serialize safely. It tries the lock once per second. Set
`MDBASE_CONNECT_MIGRATION_LOCK_WAIT_MS` to the total wait in milliseconds
(default 180000, or three minutes). Zero makes one immediate attempt.

On timeout the command exits with status 1 and writes one JSON line to stderr.
`holders` lists matching sessions, including any waiters (`granted: false`).
An empty list means the contention cleared before inspection. A null list means
the catalog query failed. Restricted or missing session details are marked
`activity_details_unavailable`. Client addresses are classified in the database.
Client-supplied application names other than the Connect pool name, `psql` and
the empty string are redacted.

The pre-versioned schema is recorded once as `0000_legacy_baseline`. Its
bootstrap exists only to create an empty database or import an installation
from before the ledger, and is frozen. Numbered SQL files are the sole
authority for every subsequent schema change; do not add columns, tables,
indexes, constraints, backfills, or type changes to the bootstrap. Migrations
are transactional unless the file starts with `-- mdbase:no-transaction`.

Server CI first creates real PostgreSQL databases with the exact server and
provider images from `.github/previous-release.env`. Candidate tests exercise
an authenticated OAuth authorization write and notification recovery against
those upgraded stores. Release preparation must advance both images to the
immediately preceding release.

Production changes follow expand-and-contract:

1. Add nullable columns, new tables, or compatible indexes.
2. Deploy code that can read both old and new states.
3. Backfill through an idempotent migration or a separately monitored job.
4. Move reads and writes to the new representation.
5. Remove the old representation only in a later release, after the rollback
   window closes.

Pending removals:
- Drop `next_devices.mode_switch_advertised` in a later migration once no
  Connect server older than migration `0110_next_collection_mode_capability_v2`
  is still serving.

Application rollback does not roll back database migrations. Consequently,
every migration in a deploy must remain compatible with the previously live
application release. `mdbase-cloud-ops/bin/check-release-safety` enforces that
versioned migration files are additive and are never edited or removed.

JSONB values are part of the persisted schema too. A Rust or TypeScript type
change is not backward compatible merely because no SQL column changed. Any
incompatible field representation needs a numbered data migration and a
previous-release fixture that reads the upgraded value through candidate code.
