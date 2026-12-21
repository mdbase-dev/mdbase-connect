import pg from "pg";
import { expect, it, vi } from "vitest";
import { createDatabase } from "./db.js";

it("opens persistent storage without DDL and bounds pre-deploy queries", async () => {
  const query = vi.spyOn(pg.Pool.prototype, "query").mockResolvedValue({ rows: [] } as never);
  const databaseUrl = "postgres://localhost/mcp_test";
  try {
    const runtime = await createDatabase(databaseUrl);
    await runtime.end();
    expect(query).not.toHaveBeenCalled();

    const migration = await createDatabase(databaseUrl, { migrateSchema: true });
    await migration.end();
    expect(query.mock.calls.some(([sql]) => String(sql).includes("CREATE TABLE"))).toBe(true);
    expect(query.mock.contexts[0]).toMatchObject({ options: {
      connectionTimeoutMillis: 5000, statement_timeout: 15000, query_timeout: 20000,
      lock_timeout: 5000, idle_in_transaction_session_timeout: 10000
    } });
  } finally { query.mockRestore(); }
});
