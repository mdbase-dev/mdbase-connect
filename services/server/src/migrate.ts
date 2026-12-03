import { openDatabase } from "./db.js";
import { runControlPlaneMigrations } from "./migrations.js";
import { MigrationLockTimeout } from "./migration-lock.js";

async function logStep<T>(name: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now();
  console.info(JSON.stringify({ migration_step: name, status: "started" }));
  try {
    const result = await work();
    console.info(JSON.stringify({ migration_step: name, status: "finished", elapsed_ms: Math.round(performance.now() - start) }));
    return result;
  } catch (error) {
    console.info(JSON.stringify({ migration_step: name, status: "failed", elapsed_ms: Math.round(performance.now() - start) }));
    throw error;
  }
}

const db = await logStep("open_database", () => openDatabase());
try {
  const evidence = await runControlPlaneMigrations(db, {
    step: logStep,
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
  await logStep("close_database", () => db.end());
}
