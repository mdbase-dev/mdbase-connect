import { spawnSync } from "node:child_process";
import pg from "pg";
import { expect, it } from "vitest";
import { MIGRATION_LOCK_ID } from "./migration-lock.js";

const testUrl = process.env.MDBASE_CONNECT_TEST_DATABASE_URL;
const approved = process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL === "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS";

it.skipIf(!testUrl || !approved)("reports only the matching bigint lock on CLI timeout", async () => {
  const url = new URL(testUrl!);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname)) {
    throw new Error("Migration lock tests require a dedicated local test database.");
  }
  const holder = new pg.Client({ connectionString: testUrl, application_name: "psql" });
  await holder.connect();
  try {
    await holder.query("BEGIN");
    const { rows: [{ pid }] } = await holder.query(
      "SELECT pg_backend_pid() AS pid, pg_advisory_lock_shared($1::bigint), pg_advisory_lock(0, $1::bigint::integer)", [MIGRATION_LOCK_ID]
    );
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], {
      cwd: new URL("../", import.meta.url),
      env: { ...process.env, DATABASE_URL: testUrl, MDBASE_CONNECT_MIGRATION_LOCK_WAIT_MS: "50" },
      encoding: "utf8", timeout: 10_000
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    const progress = result.stdout.trim().split("\n").map(line => JSON.parse(line));
    expect(progress.filter(line => line.migration_step === "migration_lock")).toEqual([
      { migration_step: "migration_lock", status: "started" },
      { migration_step: "migration_lock", status: "failed", elapsed_ms: expect.any(Number) }
    ]);
    expect(progress.some(line => line.migration_step === "migration_ledger")).toBe(false);
    const lines = result.stderr.trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({
      event: "migration_lock_timeout", wait_ms: 50,
      holders: [{
        pid, mode: "ShareLock", granted: true, application_name: "psql",
        backend_type: "client backend", state: "idle in transaction",
        backend_start_age_seconds: expect.any(Number), xact_start_age_seconds: expect.any(Number),
        state_change_age_seconds: expect.any(Number), client_addr_class: expect.stringMatching(/^(local|private)$/),
        activity_details_unavailable: false
      }]
    });
  } finally { await holder.end(); }
}, 15_000);
