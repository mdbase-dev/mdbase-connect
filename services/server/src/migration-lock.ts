import { createHash } from "node:crypto";
import type { DatabaseConnection } from "./database-types.js";

export const MIGRATION_LOCK_ID = 1_291_842_019;
export class MigrationLockTimeout extends Error {}

export async function acquireMigrationLock(connection: DatabaseConnection, isolatedTestSchema = false): Promise<void> {
  const configured = process.env.MDBASE_CONNECT_MIGRATION_LOCK_WAIT_MS ?? "180000";
  const waitMs = Number(configured);
  if (!/^\d+$/.test(configured) || !Number.isSafeInteger(waitMs)) {
    throw new Error("MDBASE_CONNECT_MIGRATION_LOCK_WAIT_MS must be a nonnegative integer.");
  }

  const key = [MIGRATION_LOCK_ID];
  if (isolatedTestSchema) {
    const schema = (await connection.query<{ schema: string | null }>("SELECT current_schema() AS schema")).rows[0]?.schema;
    if (!schema || schema === "public" || schema === "information_schema" || schema.startsWith("pg_")) {
      throw new Error("Isolated migration locks require a private test schema.");
    }
    key.push(createHash("sha256").update(schema).digest().readInt32BE(0));
  }
  const args = isolatedTestSchema ? "$1::integer, $2::integer" : "$1::bigint";
  const deadline = performance.now() + waitMs;
  for (;;) {
    const result = await connection.query<{ acquired: boolean }>(`SELECT pg_try_advisory_lock(${args}) AS acquired`, key);
    if (result.rows[0]!.acquired) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(1_000, remaining)));
  }

  // PostgreSQL stores the bigint halves as unsigned OIDs, in a separate
  // namespace from two-int locks. Match this database too (pg_locks is global).
  const matchKey = isolatedTestSchema
    ? "l.classid = $1::integer::oid AND l.objid = $2::integer::oid AND l.objsubid = 2"
    : "l.classid = (($1::bigint >> 32) & 4294967295)::oid AND l.objid = ($1::bigint & 4294967295)::oid AND l.objsubid = 1";
  const holders = await connection.query(
    `SELECT l.pid, l.mode, l.granted,
       CASE WHEN a.application_name IN ('mdbase-connect-control-plane', 'psql', '')
         THEN a.application_name WHEN a.application_name IS NOT NULL THEN '[redacted]' END AS application_name,
       a.backend_type, a.state,
       floor(extract(epoch FROM statement_timestamp() - a.backend_start))::integer AS backend_start_age_seconds,
       floor(extract(epoch FROM statement_timestamp() - a.xact_start))::integer AS xact_start_age_seconds,
       floor(extract(epoch FROM statement_timestamp() - a.state_change))::integer AS state_change_age_seconds,
       CASE WHEN a.backend_start IS NULL THEN NULL
         WHEN a.client_addr IS NULL OR a.client_addr <<= inet '127.0.0.0/8' OR a.client_addr = inet '::1' THEN 'local'
         WHEN a.client_addr <<= inet '10.0.0.0/8' OR a.client_addr <<= inet '172.16.0.0/12'
           OR a.client_addr <<= inet '192.168.0.0/16' OR a.client_addr <<= inet 'fc00::/7' THEN 'private'
         ELSE 'other' END AS client_addr_class,
       a.backend_start IS NULL AS activity_details_unavailable
     FROM pg_locks l LEFT JOIN pg_stat_activity a ON a.pid = l.pid
     WHERE l.locktype = 'advisory' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
       AND ${matchKey}
     ORDER BY l.granted DESC, l.pid`, key
  ).then(result => result.rows, () => null);
  throw new MigrationLockTimeout(JSON.stringify({ event: "migration_lock_timeout", wait_ms: waitMs, holders }));
}
