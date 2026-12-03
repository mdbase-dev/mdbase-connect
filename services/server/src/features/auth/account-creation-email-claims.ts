import type { DatabaseConnection, DatabaseQueryable } from "../../database-types.js";
import { legacyUserEmailKey } from "./email-identity.js";

export type AccountCreationEmailClaimSource =
  | "email_identity"
  | "external_identity"
  | "legacy_user";

export async function accountCreationEmailClaimed(
  db: DatabaseQueryable,
  normalizedEmail: string
): Promise<boolean> {
  const result = await db.query(
    `SELECT user_id FROM account_creation_email_claims
     WHERE normalized_email = $1
     UNION ALL
     SELECT user_id FROM email_identities
     WHERE normalized_email = $1 AND retired_at IS NULL
     UNION ALL
     SELECT user_id FROM external_identities
     WHERE normalized_email = $1 AND email_verified = true
     UNION ALL
     SELECT id FROM users WHERE email IS NOT NULL AND legacy_email_key = $1
     LIMIT 1`,
    [normalizedEmail]
  );
  if (result.rows[0]) return true;

  // A predecessor can still insert a raw email between pre-deploy and
  // retirement. The same partial index finds only its as-yet unkeyed rows.
  const pending = await db.query<{ email: string }>(
    "SELECT email FROM users WHERE email IS NOT NULL AND legacy_email_key IS NULL"
  );
  return pending.rows.some(({ email }) => legacyUserEmailKey(email) === normalizedEmail);
}

export async function backfillLegacyAccountCreationEmailClaims(
  db: DatabaseConnection
): Promise<void> {
  for (;;) {
    const pending = await db.query<{ id: string; email: string }>(
      `SELECT id, email FROM users WHERE email IS NOT NULL AND legacy_email_key IS NULL
       ORDER BY id LIMIT 500`
    );
    if (!pending.rows.length) return;
    const ids = pending.rows.map(user => user.id);
    const values = pending.rows.flatMap(user => [user.id, legacyUserEmailKey(user.email)]);
    const tuples = ids.map((_, i) => `($${2 * i + 1}::uuid, $${2 * i + 2}::text)`);
    const claimIds = ids.map((_, i) => `$${i + 1}::uuid`);
    await db.query("BEGIN");
    try {
      await db.query(
        `UPDATE users SET legacy_email_key = batch.key
         FROM (VALUES ${tuples.join(", ")}) AS batch(id, key)
         WHERE users.id = batch.id AND users.legacy_email_key IS NULL`, values
      );
      // The legacy backfill chooses the first id if raw addresses normalize to the
      // same key. An existing claim always keeps its original owner.
      await db.query(
        `INSERT INTO account_creation_email_claims (normalized_email, user_id, source)
         SELECT legacy_email_key, id, 'legacy_user' FROM users
         WHERE id IN (${claimIds.join(", ")}) AND legacy_email_key <> '' ORDER BY id
         ON CONFLICT (normalized_email) DO NOTHING`, ids
      );
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
  }
}

export async function reserveAccountCreationEmail(
  db: DatabaseQueryable,
  input: {
    normalizedEmail: string;
    userId: string;
    source: AccountCreationEmailClaimSource;
  }
): Promise<boolean> {
  const claimed = await db.query<{ user_id: string }>(
    `INSERT INTO account_creation_email_claims
       (normalized_email, user_id, source)
     VALUES ($1, $2, $3)
     ON CONFLICT(normalized_email) DO UPDATE SET
       normalized_email = excluded.normalized_email
     WHERE account_creation_email_claims.user_id = excluded.user_id
     RETURNING user_id`,
    [input.normalizedEmail, input.userId, input.source]
  );
  return claimed.rows[0]?.user_id === input.userId;
}
