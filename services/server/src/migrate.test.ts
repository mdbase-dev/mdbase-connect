import { expect, it, vi } from "vitest";

it("reports progress during the migration command, including pending SQL and data passes", async () => {
  vi.stubEnv("DATABASE_URL", "memory");
  const output = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    await import("./migrate.js");
    const lines = output.mock.calls.map(([line]) => JSON.parse(String(line)));
    const started = lines.filter(line => line.status === "started").map(line => line.migration_step);
    expect(started).toEqual(expect.arrayContaining([
      "open_database", "connect", "migration_ledger", "legacy_baseline", "sql_migrations",
      "0022_account_creation_email_claims", "legacy_grants", "legacy_email_claims", "close_database"
    ]));
    for (const step of started) {
      const events = lines.filter(line => line.migration_step === step);
      expect(events.map(line => line.status)).toEqual(["started", "finished"]);
      expect(events[1].elapsed_ms).toBeGreaterThanOrEqual(0);
    }
    expect(lines).toContainEqual({ migration_evidence: { legacyContractScopedGrantsRetired: 0 } });
  } finally {
    output.mockRestore();
    vi.unstubAllEnvs();
  }
});
