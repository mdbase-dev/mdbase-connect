import { openDatabase } from "./db.js";
import { runControlPlaneMigrations } from "./migrations.js";
import { MigrationLockTimeout } from "./migration-lock.js";

const db = await openDatabase();
try {
  const evidence = await runControlPlaneMigrations(db, {
    lock: Boolean(
      process.env.DATABASE_URL
      && process.env.DATABASE_URL !== "memory"
    )
  });
  console.info(JSON.stringify({ migration_evidence: evidence }));
} catch (error) {
  if (!(error instanceof MigrationLockTimeout)) throw error;
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await db.end();
}
