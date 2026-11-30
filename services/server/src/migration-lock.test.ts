import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatabaseConnection, DatabasePool } from "./database-types.js";
import { acquireMigrationLock, MIGRATION_LOCK_ID } from "./migration-lock.js";
import { runControlPlaneMigrations } from "./migrations.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("control-plane migration lock", () => {
  it("retries a busy lock with nonblocking calls on the same client", async () => {
    vi.useFakeTimers();
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ acquired: false }] })
      .mockResolvedValueOnce({ rows: [{ acquired: true }] });
    const pending = acquireMigrationLock({ query } as unknown as DatabaseConnection);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(query.mock.calls).toEqual(Array(2).fill(["SELECT pg_try_advisory_lock($1::bigint) AS acquired", [MIGRATION_LOCK_ID]]));
  });

  it("stops at the total budget even when catalog inspection fails", async () => {
    vi.useFakeTimers();
    vi.stubEnv("MDBASE_CONNECT_MIGRATION_LOCK_WAIT_MS", "1500");
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("pg_locks")) throw new Error("private catalog error");
      return { rows: [{ acquired: false }] };
    });
    const release = vi.fn();
    const pool = { connect: async () => ({ query, release }) } as unknown as DatabasePool;
    const rejected = expect(runControlPlaneMigrations(pool, { lock: true })).rejects.toThrow(
      JSON.stringify({ event: "migration_lock_timeout", wait_ms: 1500, holders: null })
    );
    await vi.advanceTimersByTimeAsync(1500);
    await rejected;
    expect(query).toHaveBeenCalledTimes(4);
    expect(release.mock.calls).toEqual([[true]]);
  });

  it("closes the lock-owning session even when the migration fails", async () => {
    const error = new Error("migration failed");
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ acquired: true }] }).mockRejectedValueOnce(error);
    const release = vi.fn();
    const pool = { connect: async () => ({ query, release }) } as unknown as DatabasePool;
    await expect(runControlPlaneMigrations(pool, { lock: true })).rejects.toBe(error);
    expect(release.mock.calls).toEqual([[true]]);
  });
});
