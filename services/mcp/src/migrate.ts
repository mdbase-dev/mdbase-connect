import { createDatabase } from "./db.js";

const db = await createDatabase(process.env.DATABASE_URL, { migrateSchema: true });
await db.end();
