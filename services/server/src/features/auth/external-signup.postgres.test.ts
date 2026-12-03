import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runControlPlaneMigrations } from "../../migrations.js";
import { accountCreationEmailClaimed } from "./account-creation-email-claims.js";
import { normalizeEmailAddress } from "./email-identity.js";
import { AuthenticationPolicyStore } from "./authentication-policy.js";
import { createDatabase, type DatabasePool } from "../../db.js";
import { ExternalSignupService } from "./external-signup.js";
import { AccountUnavailableError, createExternalSession } from "./external-auth.js";
import { tokenHash } from "../../security.js";

// Only an explicitly approved, local disposable database is accepted. The suite
// creates and drops its own unique schema, never public or another test's data.
const testUrl = process.env.MDBASE_CONNECT_TEST_DATABASE_URL;
const approved = process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL === "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS";
const describePostgres = testUrl && approved ? describe : describe.skip;
let admin: pg.Pool;
let db: DatabasePool;
let service: ExternalSignupService;
let schema: string;
const input = { name: "New Person", termsVersion: "terms-v1", privacyVersion: "privacy-v1", clientName: "Postgres test" };
function complete(proof: string, values = input) {
  return service.complete(proof, { ...values, proofId: tokenHash(proof) });
}
function identity(subject = randomUUID(), email = `${randomUUID()}@example.com`) {
  return { provider: "google" as const, subject, email, emailVerified: true, name: "New Person", login: null, avatarUrl: null };
}

describePostgres("external signup PostgreSQL transactions", () => {
  beforeAll(async () => {
    const url = new URL(testUrl!);
    if (!["localhost", "127.0.0.1", "::1"].includes(url.hostname) || !/test/i.test(url.pathname)) {
      throw new Error("External signup tests require a dedicated local test database.");
    }
    schema = `mdbase_social_signup_test_${randomUUID().replaceAll("-", "")}`;
    admin = new pg.Pool({ connectionString: url.toString(), max: 2 });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    url.searchParams.set("options", `-csearch_path=${schema}`);
    db = await createDatabase(url.toString());
    const policy = new AuthenticationPolicyStore(db, "closed");
    await policy.update({ registrationMode: "open", passwordAuthEnabled: false, emailDeliveryEnabled: false, termsVersion: input.termsVersion, privacyVersion: input.privacyVersion, expectedRevision: 0, updatedBy: "operator:test", reason: "Isolated transaction tests" });
    service = new ExternalSignupService(db, policy, new Set(["google", "github"]));
  }, 60_000);

  it("protects unkeyed predecessor writes and looks up backfilled Unicode keys", async () => {
    // Vithkuqi case mapping arrived in Unicode 14. The database may use an
    // older ICU than Node, so the application must compute even the index key.
    const email = " \u{10570}E\u0301lodie@bücher.de ";
    const key = normalizeEmailAddress(email);
    const owner = randomUUID();
    await db.query("INSERT INTO users (id, email, name) VALUES ($1, $2, 'Legacy')", [owner, email]);
    expect(await accountCreationEmailClaimed(db, key)).toBe(true);
    await runControlPlaneMigrations(db);
    expect((await db.query("SELECT legacy_email_key FROM users WHERE id=$1", [owner])).rows)
      .toEqual([{ legacy_email_key: key }]);
    await db.query("DELETE FROM account_creation_email_claims WHERE user_id=$1", [owner]);
    expect(await accountCreationEmailClaimed(db, key)).toBe(true);
    expect(await accountCreationEmailClaimed(db, key.replace(/@.*/, "@other.example"))).toBe(false);

    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      for (const predicate of ["legacy_email_key = $1", "legacy_email_key IS NULL"]) {
        const plan = await client.query(`EXPLAIN SELECT email FROM users WHERE email IS NOT NULL AND ${predicate}`,
          predicate.includes("$1") ? [key] : []);
        expect(JSON.stringify(plan.rows)).toContain("users_legacy_email_key_idx");
      }
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  afterAll(async () => {
    await db?.end();
    if (admin && schema) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.end();
  }, 60_000);

  it("prunes expired sessions across accounts during external sign-in", async () => {
    const { userId, token } = await createExternalSession(db, identity());
    await db.query(`INSERT INTO sessions(id,user_id,token_hash,expires_at)
      VALUES(gen_random_uuid(),$1,'expired-session',now())`, [userId]);
    await createExternalSession(db, identity());
    const sessions = await db.query("SELECT token_hash FROM sessions WHERE user_id = $1", [userId]);
    expect(sessions.rows).toEqual([{ token_hash: tokenHash(token) }]);
  });

  it("does not reopen an account through a previously disconnected provider subject", async () => {
    const person = { ...identity(), email: null, emailVerified: false };
    const first = await createExternalSession(db, person);
    await db.query("DELETE FROM external_identities WHERE user_id = $1", [first.userId]);
    await expect(createExternalSession(db, person)).rejects.toBeInstanceOf(AccountUnavailableError);
    expect((await db.query("SELECT id FROM sessions WHERE user_id = $1", [first.userId])).rows).toHaveLength(1);
    expect((await db.query("SELECT subject FROM external_identities WHERE user_id = $1", [first.userId])).rows).toHaveLength(0);
  });

  it("allows exactly one redemption of a proof across connections", async () => {
    const proof = await service.create(identity(), "/");
    const results = await Promise.allSettled([complete(proof), complete(proof)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  it("serializes two independent proofs of one subject without duplicate onboarding", async () => {
    const person = identity();
    const first = await service.create(person, "/");
    const second = await service.create(person, "/");
    const sessions = await Promise.all([complete(first), complete(second)]);
    expect(new Set(sessions.map((session) => session.userId)).size).toBe(1);
    expect(sessions.filter((session) => session.createdAccount)).toHaveLength(1);
    // One account: a free and a trial grant, and the welcome plus two trial notices.
    for (const [table, rows] of [["account_onboarding", 0], ["account_entitlement_grants", 2], ["email_identities", 1], ["email_jobs", 3]] as const) {
      expect((await db.query(`SELECT user_id FROM ${table} WHERE user_id = $1`, [sessions[0].userId])).rows).toHaveLength(rows);
    }
  });

  it("allows only one provider to claim a verified email and rolls back the loser", async () => {
    const email = `${randomUUID()}@example.com`;
    const google = await service.create(identity(randomUUID(), email), "/");
    const github = await service.create({ ...identity(randomUUID(), email), provider: "github" }, "/");
    const results = await Promise.allSettled([complete(google), complete(github)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((await db.query("SELECT user_id FROM external_identities WHERE normalized_email = $1", [email])).rows).toHaveLength(1);
    expect((await db.query("SELECT user_id FROM account_creation_email_claims WHERE normalized_email = $1", [email])).rows).toHaveLength(1);
  });

  it("rolls back proof consumption, account, session, legal acceptance and grants when onboarding fails", async () => {
    const person = identity();
    const proof = await service.create(person, "/");
    const before = (await db.query("SELECT id FROM users")).rows.length;
    // Fails the last onboarding write, the trial-ended notice; earlier tests' rows stay unchecked.
    await db.query("ALTER TABLE email_jobs ADD CONSTRAINT test_signup_failure CHECK (message_kind <> 'storage_trial_ended') NOT VALID");
    try {
      await expect(complete(proof)).rejects.toThrow();
      expect((await db.query("SELECT id FROM users")).rows).toHaveLength(before);
      expect((await db.query("SELECT user_id FROM external_identities WHERE subject = $1", [person.subject])).rows).toHaveLength(0);
      expect((await db.query("SELECT user_id FROM account_creation_email_claims WHERE normalized_email = $1", [person.email])).rows).toHaveLength(0);
      expect((await db.query("SELECT token_hash FROM external_signup_challenges WHERE token_hash = $1", [tokenHash(proof)])).rows).toHaveLength(1);
    } finally {
      await db.query("ALTER TABLE email_jobs DROP CONSTRAINT test_signup_failure");
    }
    const retried = await complete(proof);
    expect(retried.createdAccount).toBe(true);
  });
});
