import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { AuthAdminUsageError, runAuthAdminCommand } from "../../auth-admin.js";
import { createDatabase, type DatabasePool } from "../../db.js";
import { pruneUsageHistory, USAGE_RETENTION_DAYS } from "./usage-report.js";

const resources: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (resources.length) await resources.pop()?.();
});

describe("usage report", () => {
  it("derives the activation funnel, consent outcomes, and per-application usage without identities", async () => {
    const db = await database();
    const alice = await user(db, "alice@example.com", 60);
    const bob = await user(db, "bob@example.com", 2);
    const carol = await user(db, "carol@example.com", 1);
    const dana = await user(db, "dana@example.com", 100);

    const invitation = randomUUID();
    await db.query(
      `INSERT INTO invitations
         (id, email, normalized_email, token_hash, created_by, expires_at,
          accepted_by_user_id, accepted_at)
       VALUES ($1, 'alice@example.com', 'alice@example.com', 'invite-token',
         'operator:test', now() + interval '7 days', $2, now())`,
      [invitation, alice]
    );
    await betaRequest(db, "alice@example.com", 70, invitation);
    await betaRequest(db, "bob@example.com", 5);
    await betaRequest(db, "dana@example.com", 10);
    await betaRequest(db, "waiting@example.com", 3);

    const connector = randomUUID();
    await db.query(
      `INSERT INTO connectors (id, user_id, name, token_hash)
       VALUES ($1, $2, 'Laptop', 'connector-token')`,
      [connector, alice]
    );
    const localCollection = randomUUID();
    await db.query(
      `INSERT INTO collections
         (id, user_id, connector_id, local_id, display_name, spec_version, created_at)
       VALUES ($1, $2, $3, $4, 'Notes', '0.3.0', NULL)`,
      [localCollection, alice, connector, randomUUID()]
    );
    const hostedCollection = randomUUID();
    await db.query(
      `INSERT INTO hosted_collections (id, user_id, display_name, template)
       VALUES ($1, $2, 'Hosted', 'blank')`,
      [hostedCollection, bob]
    );

    const tasksV1 = await application(db, "dev.tasks", "v1", "Tasks", 30);
    const tasksV2 = await application(db, "dev.tasks", "v2", "TaskNotes", 1);
    const reader = await application(db, "dev.reader", "v1", "Reader", 1);

    const aliceTasks = await grant(db, alice, tasksV1, { collectionId: localCollection, ageDays: 50 });
    await grant(db, bob, tasksV2, { hostedCollectionId: hostedCollection, ageDays: 2, revokedDaysAgo: 1 });
    await grant(db, bob, reader, { hostedCollectionId: hostedCollection, ageDays: 2 });
    await db.query(
      `INSERT INTO access_tokens (id, token_hash, grant_id, expires_at)
       VALUES ($1, 'access-token', $2, now() + interval '1 hour')`,
      [randomUUID(), aliceTasks]
    );
    await db.query(
      `INSERT INTO protocol_usage_telemetry
         (user_id, surface, protocol_axis, protocol_version, sample_count)
       VALUES ($1, 'direct', 'operation_transport', 3, 12)`,
      [alice]
    );

    const retryingBrowser = randomUUID();
    const abandoningBrowser = randomUUID();
    await authorization(db, tasksV1, {
      userId: alice, expiresInMinutes: -60, outcome: "completed", installationId: retryingBrowser
    });
    await authorization(db, reader, { userId: bob, expiresInMinutes: -60, outcome: "denied" });
    await authorization(db, tasksV2, {
      userId: carol, expiresInMinutes: -60, installationId: retryingBrowser
    });
    await authorization(db, tasksV2, {
      userId: null, expiresInMinutes: -60, installationId: abandoningBrowser
    });
    await authorization(db, tasksV2, {
      userId: null, expiresInMinutes: 10, installationId: abandoningBrowser, flow: "device_code"
    });
    await authorization(db, tasksV1, { userId: alice, expiresInMinutes: -60 * 24 * 60 });

    await pairing(db, { ageMinutes: 60, approved: true, consumed: true });
    await pairing(db, { ageMinutes: 60, approved: false, consumed: false });
    await pairing(db, { ageMinutes: 60 * 24 * 60, approved: false, consumed: false });

    const report = await runAuthAdminCommand(
      ["usage", "report", "--days", "30"],
      { db, defaultRegistrationMode: "closed" }
    ) as Record<string, any>;

    expect(report.accounts).toEqual({
      total: 4, suspended: 0, created_in_window: 2, signed_in_in_window: 0
    });
    expect(report.activation).toEqual({
      all_accounts: {
        accounts: 4, paired_computer: 1, collection: 2, grant: 2, active_in_window: 1
      },
      created_in_window: {
        accounts: 2, paired_computer: 0, collection: 1, grant: 1, active_in_window: 0
      }
    });
    expect(report.beta).toMatchObject({
      requests: { total: 4, pending: 3, invited: 1 },
      invitations: { active: 0, accepted: 1, revoked: 0, expired: 0, missing: 0 },
      accounts: {
        created_from_beta: 2,
        created_in_window: 1,
        preexisting: 1,
        request_to_signup_percent: 50,
        invited_to_signup_percent: 100
      },
      activation: {
        accounts: 2, paired_computer: 1, collection: 2, grant: 2, active_in_window: 1
      },
      recent_signups: [{
        created_at: expect.any(String),
        paired_computer: false,
        collection: true,
        grant: true,
        active_in_window: false
      }]
    });
    expect(report.consent).toEqual({
      started: 5, approved: 1, denied: 1, abandoned: 2, abandoned_before_sign_in: 1, pending: 1,
      installations: 3,
      installations_approved: 1,
      installations_abandoned_only: 1,
      abandoned_from_installations_that_approved: 1
    });
    expect(report.consent_by_flow).toEqual({
      authorization_code: {
        started: 4, approved: 1, denied: 1, abandoned: 2, abandoned_before_sign_in: 1, pending: 0,
        installations: 3,
        installations_approved: 1,
        installations_abandoned_only: 1,
        abandoned_from_installations_that_approved: 1
      },
      device_code: {
        started: 1, approved: 0, denied: 0, abandoned: 0, abandoned_before_sign_in: 0, pending: 1,
        installations: 1,
        installations_approved: 0,
        installations_abandoned_only: 0,
        abandoned_from_installations_that_approved: 0
      }
    });
    expect(report.pairing).toEqual({
      started: 2, approved: 1, completed: 1, expired_unapproved: 1, pending: 0
    });
    expect(report.collections).toEqual({
      local: { registered: 1, registered_in_window: 0, registration_time_unknown: 1 },
      hosted: { total: 1, created_in_window: 1 },
      native: {
        total: 0, private: 0, cloud_copy: 0, migrated_from_hosted: 0,
        created_in_window: 0, active_in_window: 0
      }
    });
    // Without a configured provider, hosted use is unknown rather than zero.
    expect(report.transport_users_in_window).toMatchObject({ direct: 1, relay: 0, hosted: null });
    expect(report.applications).toEqual([
      {
        family: "bundle:dev.tasks",
        name: "TaskNotes",
        distribution: "portable",
        synthetic: false,
        active_users_in_window: 1,
        users_with_active_grant: 1,
        users_with_installation: 0,
        active_grants: 1,
        local_active_grants: 1,
        hosted_active_grants: 0,
        native_active_grants: 0,
        approved_in_window: 1,
        revoked_in_window: 1,
        consent: {
          started: 4, approved: 1, denied: 0, abandoned: 2,
          abandoned_before_sign_in: 1, pending: 1,
          installations: 2,
          installations_approved: 1,
          installations_abandoned_only: 1,
          abandoned_from_installations_that_approved: 1
        },
        pairing: { started: 0, approved: 0, completed: 0, expired_unapproved: 0, pending: 0 }
      },
      {
        family: "bundle:dev.reader",
        name: "Reader",
        distribution: "portable",
        synthetic: false,
        active_users_in_window: 0,
        users_with_active_grant: 1,
        users_with_installation: 0,
        active_grants: 1,
        local_active_grants: 0,
        hosted_active_grants: 1,
        native_active_grants: 0,
        approved_in_window: 1,
        revoked_in_window: 0,
        consent: {
          started: 1, approved: 0, denied: 1, abandoned: 0,
          abandoned_before_sign_in: 0, pending: 0,
          installations: 1,
          installations_approved: 0,
          installations_abandoned_only: 0,
          abandoned_from_installations_that_approved: 0
        },
        pairing: { started: 0, approved: 0, completed: 0, expired_unapproved: 0, pending: 0 }
      }
    ]);

    const serialized = JSON.stringify(report);
    for (const hidden of [
      alice, bob, carol, dana, aliceTasks, localCollection, hostedCollection,
      retryingBrowser, abandoningBrowser
    ]) {
      expect(serialized).not.toContain(hidden);
    }
    expect(serialized).not.toContain("@example.com");
  });

  it("tracks weekly signup cohorts by token activity in each following week", async () => {
    const db = await database();
    const app = await application(db, "dev.tasks", "v1", "Tasks", 30);
    const returning = await user(db, "returning@example.com", 10);
    const lapsed = await user(db, "lapsed@example.com", 10);
    const recent = await user(db, "recent@example.com", 2);
    await user(db, "outside@example.com", 40);
    for (const [owner, tokenDaysAgo] of [
      [returning, [9, 0]],
      [lapsed, [9]],
      [recent, [0]]
    ] as const) {
      const collection = randomUUID();
      await db.query(
        `INSERT INTO hosted_collections (id, user_id, display_name, template)
         VALUES ($1, $2, 'Hosted', 'blank')`,
        [collection, owner]
      );
      const grantId = await grant(db, owner, app, { hostedCollectionId: collection, ageDays: 10 });
      for (const daysAgo of tokenDaysAgo) {
        await db.query(
          `INSERT INTO access_tokens (id, token_hash, grant_id, expires_at, created_at)
           VALUES ($1, $2, $3, now(), now() - ($4::text || ' days')::interval)`,
          [randomUUID(), randomUUID(), grantId, daysAgo]
        );
      }
    }

    const report = await runAuthAdminCommand(
      ["usage", "report", "--days", "21"],
      { db, defaultRegistrationMode: "closed" }
    ) as Record<string, any>;

    // Three whole weeks ending today; signups 10 days ago fall in the middle
    // cohort, whose second week is the current one.
    expect(report.retention.cohorts).toEqual([
      { starts_on: expect.any(String), accounts: 0, active_by_week: [0, 0, 0] },
      { starts_on: expect.any(String), accounts: 2, active_by_week: [2, 1] },
      { starts_on: expect.any(String), accounts: 1, active_by_week: [1] }
    ]);
    const starts = report.retention.cohorts.map((cohort: { starts_on: string }) =>
      Date.parse(`${cohort.starts_on}T00:00:00Z`)
    );
    expect(starts[1] - starts[0]).toBe(7 * 24 * 60 * 60 * 1_000);
    expect(starts[2] - starts[1]).toBe(7 * 24 * 60 * 60 * 1_000);
  });

  it("counts the last reported Desktop build per current pairing, including legacy computers", async () => {
    const db = await database(), owner = await user(db, "fleet@example.com", 2);
    const desktop = await nativeDevice(db, owner, "desktop");
    await db.query("UPDATE connectors SET connector_version='0.2.12' WHERE id=$1", [desktop]);
    const synthetic = await user(db, "fixture@example.com", 2);
    await db.query("UPDATE users SET test_account=true WHERE id=$1", [synthetic]);
    for (const [account, version, revoked] of [
      [owner, "0.1.0-beta.126", null], [owner, "0.1.0-beta.126", null], [owner, "0.1.0-beta.126", new Date()],
      [synthetic, "0.1.0-beta.126", null], [owner, null, null], [owner, "1.2.3-private-label", null]
    ]) {
      await db.query("INSERT INTO connectors(id,user_id,name,token_hash,connector_version,revoked_at) VALUES($1,$2,'Desk',$3,$4,$5)",
        [randomUUID(), account, randomUUID(), version, revoked]);
    }
    const report = await runAuthAdminCommand(["usage", "report", "--days", "1"], { db, defaultRegistrationMode: "closed" }) as Record<string, unknown>;
    expect(report.desktop_devices_by_version).toEqual({ "0.1.0-beta.126": 2, "0.2.12": 1, unknown: 2 });
  });

  it("counts native collections, grants, devices and installations", async () => {
    const db = await database();
    const alice = await user(db, "alice@example.com", 2);
    const bob = await user(db, "bob@example.com", 2);
    const carol = await user(db, "carol@example.com", 2);
    const tasks = await application(db, "dev.tasks", "v1", "Tasks", 1);

    const desktop = await nativeDevice(db, alice, "desktop");
    const browser = await nativeDevice(db, bob, "app-runtime", tasks);
    await db.query(
      `INSERT INTO device_activity_days (connector_id, day)
       VALUES ($1, CURRENT_DATE), ($1, CURRENT_DATE - 1),
              ($2, CURRENT_DATE - 1), ($2, CURRENT_DATE - 40)`,
      [desktop, browser]
    );

    const active = await nativeCollection(db, alice, "private");
    const hosted = randomUUID();
    await db.query(
      `INSERT INTO hosted_collections (id, user_id, display_name, template)
       VALUES ($1, $2, 'Hosted', 'blank')`,
      [hosted, carol]
    );
    await nativeCollection(db, carol, "cloud_copy", hosted);
    await db.query(
      `INSERT INTO next_migration_collections
         (collection_id, account_id, s_final, cutover_seq, barrier_f, final_digest)
       VALUES ($1, $2, 0, 1, 1, 'digest')`,
      [hosted, carol]
    );
    const stale = await nativeCollection(db, carol, "private");
    await db.query(
      `INSERT INTO next_collection_activity (collection_id, last_active_on)
       VALUES ($1, CURRENT_DATE), ($2, CURRENT_DATE - 40)`,
      [active, stale]
    );
    const left = await nativeCollection(db, alice, "private");
    await db.query("UPDATE next_collections SET left_sync_at = now() WHERE collection_id = $1", [left]);

    await db.query(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '1 day')`,
      [randomUUID(), carol, randomUUID()]
    );
    await pairing(db, { ageMinutes: 60, approved: true, consumed: true });
    await installationPairing(db, tasks);

    const report = await runAuthAdminCommand(
      ["usage", "report", "--days", "30"],
      { db, defaultRegistrationMode: "closed" }
    ) as Record<string, any>;

    expect(report.accounts.signed_in_in_window).toBe(1);
    // The browser installation is not a computer, but it is an approved app;
    // the left collection is not current.
    expect(report.activation.all_accounts).toEqual({
      accounts: 3, paired_computer: 1, collection: 2, grant: 1, active_in_window: 2
    });
    expect(report.collections.native).toEqual({
      total: 3,
      private: 2,
      cloud_copy: 1,
      migrated_from_hosted: 1,
      created_in_window: 2,
      active_in_window: 1
    });
    expect(report.transport_users_in_window.native).toEqual({
      desktop: 1, cli: 0, app_runtime: 1, mobile: 0
    });
    expect(report.applications).toEqual([
      expect.objectContaining({
        name: "Tasks",
        active_users_in_window: 1,
        users_with_active_grant: 0,
        users_with_installation: 1,
        approved_in_window: 1,
        pairing: { started: 1, approved: 0, completed: 0, expired_unapproved: 1, pending: 0 }
      })
    ]);
    expect(report.pairing).toMatchObject({ started: 1, approved: 1, expired_unapproved: 0 });
    expect(report.app_pairing).toMatchObject({ started: 1, approved: 0, expired_unapproved: 1 });
    expect(report.retention.cohorts.at(-1).active_by_week).toEqual([2]);
  });

  it("lists release canaries and test fixtures without counting them in totals", async () => {
    const db = await database();
    const alice = await user(db, "alice@example.com", 2);
    const tasks = await application(db, "dev.tasks", "v1", "Tasks", 1);
    const canary = await application(db, "dev.mdbase.release-canary", "v1", "Canary", 1);
    const webCanary = await application(db, "dev.mdbase.release-canary.web", "v1", "Web canary", 1);
    const fixture = await application(db, "dev.mdbase.test.fixture", "v1", "[test] fixture", 1);

    await authorization(db, tasks, { userId: alice, expiresInMinutes: -60, outcome: "completed" });
    await authorization(db, canary, { userId: null, expiresInMinutes: -60, flow: "device_code" });
    await authorization(db, webCanary, { userId: null, expiresInMinutes: -60 });
    await authorization(db, fixture, { userId: null, expiresInMinutes: -60 });
    await installationPairing(db, tasks);
    await installationPairing(db, canary);

    const report = await runAuthAdminCommand(
      ["usage", "report", "--days", "30"],
      { db, defaultRegistrationMode: "closed" }
    ) as Record<string, any>;

    expect(report.consent).toMatchObject({ started: 1, approved: 1, abandoned: 0, installations: 1 });
    expect(Object.keys(report.consent_by_flow)).toEqual(["authorization_code"]);
    expect(report.app_pairing).toMatchObject({ started: 1, expired_unapproved: 1 });
    expect(
      report.applications.map((entry: Record<string, any>) => [
        entry.name, entry.synthetic, entry.consent.started, entry.pairing.started
      ]).sort()
    ).toEqual([
      ["Canary", true, 1, 1],
      ["Tasks", false, 1, 1],
      ["Web canary", true, 1, 0],
      ["[test] fixture", true, 1, 0]
    ]);
  });

  it("leaves out Native companions and test accounts, and counts a denial as denied", async () => {
    const db = await database();
    const alice = await user(db, "alice@example.com", 2);
    const tester = await user(db, "tester@example.com", 2);
    const tasks = await application(db, "dev.tasks", "v1", "Tasks", 1);
    const challenge = Buffer.alloc(32, 7);

    // A pairing's Native companion, never attached because nobody picked Private.
    await installationPairing(db, tasks, challenge);
    await authorization(db, tasks, {
      userId: null, expiresInMinutes: -5, nonce: challenge.toString("base64url")
    });
    // A web sign-in nobody finished, and a person who said no.
    await authorization(db, tasks, { userId: null, expiresInMinutes: -5 });
    await authorization(db, tasks, { userId: alice, expiresInMinutes: -5, outcome: "denied" });
    // A test account signs in and approves.
    await authorization(db, tasks, { userId: tester, expiresInMinutes: -5, outcome: "completed" });
    await db.query(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '1 day')`,
      [randomUUID(), tester, randomUUID()]
    );
    const mark = (action: string) => runAuthAdminCommand(
      ["users", action, "--user", "tester@example.com", "--operation-id", randomUUID(),
        "--actor", "operator:test", "--reason", "Agent test account"],
      { db, defaultRegistrationMode: "closed" }
    );
    await expect(mark("mark-test")).resolves.toMatchObject({
      user_id: tester, test_account: true, changed: true
    });
    await expect(mark("mark-test")).resolves.toMatchObject({ changed: false });

    const report = async () => await runAuthAdminCommand(
      ["usage", "report", "--days", "30"],
      { db, defaultRegistrationMode: "closed" }
    ) as Record<string, any>;
    const marked = await report();
    expect(marked.accounts).toMatchObject({ total: 1, signed_in_in_window: 0 });
    expect(marked.consent).toMatchObject({
      started: 2, approved: 0, denied: 1, abandoned: 1, abandoned_before_sign_in: 1
    });
    expect(marked.app_pairing).toMatchObject({ started: 1 });

    await mark("unmark-test");
    const cleared = await report();
    expect(cleared.accounts).toMatchObject({ total: 2, signed_in_in_window: 1 });
    expect(cleared.consent).toMatchObject({ started: 3, approved: 1, denied: 1 });
  });

  it("counts accounts by uploaded-file bytes, split by whether their plan is Free", async () => {
    const db = await database();
    const MIB = 1024 * 1024;
    const planned = async (
      email: string,
      fileBytes: number,
      grants: Array<{ profile: string; ends?: string; revoked?: boolean }>
    ) => {
      const id = await user(db, email, 40);
      for (const grant of grants) {
        await db.query(
          `INSERT INTO account_entitlement_grants
             (id, user_id, profile_code, source, starts_at, ends_at, revoked_at)
           VALUES ($1, $2, $3, 'operator', now() - interval '40 days',
             now() + ($4::text)::interval, CASE WHEN $5 THEN now() ELSE NULL END)`,
          [randomUUID(), id, grant.profile, grant.ends ?? "100 years", grant.revoked ?? false]
        );
      }
      await db.query(
        "INSERT INTO account_file_usage (user_id, file_bytes) VALUES ($1, $2)",
        [id, fileBytes]
      );
      return id;
    };
    await planned("trial@example.com", 300 * MIB, [
      { profile: "free_v1" }, { profile: "trial_v1", ends: "5 days" }
    ]);
    // A trial that has ended, and one an operator revoked, leave Free.
    await planned("ended@example.com", 250 * MIB, [
      { profile: "free_v1" }, { profile: "trial_v1", ends: "-10 days" }
    ]);
    await planned("revoked@example.com", 20 * MIB, [
      { profile: "free_v1" }, { profile: "trial_v1", ends: "5 days", revoked: true }
    ]);
    await planned("beta@example.com", 6 * 1024 * MIB, [
      { profile: "free_v1" }, { profile: "open_beta_v1" }
    ]);
    await planned("nogrant@example.com", 0, []);
    await planned("tester@example.com", 2 * 1024 * MIB, [{ profile: "free_v1" }]);
    await runAuthAdminCommand(
      ["users", "mark-test", "--user", "tester@example.com", "--operation-id", randomUUID(),
        "--actor", "operator:test", "--reason", "Agent test account"],
      { db, defaultRegistrationMode: "closed" }
    );

    const report = await runAuthAdminCommand(
      ["usage", "report", "--days", "30"],
      { db, defaultRegistrationMode: "closed" }
    ) as Record<string, any>;
    const none = { at_least_25_mib: 0, at_least_250_mib: 0, at_least_1_gib: 0, at_least_5_gib: 0 };
    expect(report.storage).toEqual({
      trial: { ...none, accounts: 1, with_files: 1, at_least_25_mib: 1, at_least_250_mib: 1 },
      free: { ...none, accounts: 2, with_files: 2, at_least_25_mib: 1, at_least_250_mib: 1 },
      other: {
        accounts: 2, with_files: 1,
        at_least_25_mib: 1, at_least_250_mib: 1, at_least_1_gib: 1, at_least_5_gib: 1
      }
    });
  });

  it("rejects an unsupported window", async () => {
    const db = await database();
    await expect(runAuthAdminCommand(
      ["usage", "report", "--days", "366"],
      { db, defaultRegistrationMode: "closed" }
    )).rejects.toBeInstanceOf(AuthAdminUsageError);
  });
});

describe("usage retention", () => {
  it("deletes account-linked usage history only after the retention window", async () => {
    const db = await database();
    const owner = await user(db, "owner@example.com", 800);
    const app = await application(db, "dev.tasks", "v1", "Tasks", 800);
    const collection = randomUUID();
    await db.query(
      `INSERT INTO hosted_collections (id, user_id, display_name, template)
       VALUES ($1, $2, 'Hosted', 'blank')`,
      [collection, owner]
    );
    const grantId = await grant(db, owner, app, { hostedCollectionId: collection, ageDays: 800 });
    const old = `now() - interval '${USAGE_RETENTION_DAYS + 1} days'`;
    const recent = "now() - interval '1 day'";
    for (const expiry of [old, recent]) {
      await db.query(
        `INSERT INTO access_tokens (id, token_hash, grant_id, expires_at)
         VALUES ($1, $2, $3, ${expiry})`,
        [randomUUID(), randomUUID(), grantId]
      );
      await db.query(
        `INSERT INTO refresh_tokens (id, token_hash, grant_id, expires_at)
         VALUES ($1, $2, $3, ${expiry})`,
        [randomUUID(), randomUUID(), grantId]
      );
      await db.query(
        `INSERT INTO pairing_requests (id, secret_hash, connector_name, expires_at)
         VALUES ($1, $2, 'Laptop', ${expiry})`,
        [randomUUID(), randomUUID()]
      );
    }
    await authorization(db, app, { userId: owner, expiresInMinutes: -(USAGE_RETENTION_DAYS + 1) * 24 * 60 });
    await authorization(db, app, { userId: owner, expiresInMinutes: -60 });
    await authorization(db, app, {
      userId: owner,
      expiresInMinutes: -(USAGE_RETENTION_DAYS + 1) * 24 * 60,
      grantId
    });
    await db.query(
      `INSERT INTO protocol_usage_telemetry
         (user_id, surface, protocol_axis, protocol_version, sample_count, last_seen_at)
       VALUES ($1, 'relay', 'operation_transport', 3, 1, ${old}),
              ($1, 'direct', 'operation_transport', 3, 1, ${recent})`,
      [owner]
    );

    const connector = randomUUID();
    await db.query(
      `INSERT INTO connectors (id, user_id, name, token_hash)
       VALUES ($1, $2, 'Laptop', $3)`,
      [connector, owner, randomUUID()]
    );
    await db.query(
      `INSERT INTO device_activity_days (connector_id, day)
       VALUES ($1, (${old})::date), ($1, (${recent})::date)`,
      [connector]
    );

    expect(await pruneUsageHistory(db)).toEqual({
      protocol_usage_telemetry: 1,
      device_activity_days: 1,
      access_tokens: 1,
      refresh_tokens: 1,
      authorization_requests: 1,
      pairing_requests: 1,
      egress_bytes: 0
    });
    expect(await pruneUsageHistory(db)).toEqual({
      protocol_usage_telemetry: 0,
      device_activity_days: 0,
      access_tokens: 0,
      refresh_tokens: 0,
      authorization_requests: 0,
      pairing_requests: 0,
      egress_bytes: 0
    });
    const remaining = await db.query<{ count: string | number }>(
      "SELECT count(*) AS count FROM authorization_requests WHERE grant_id = $1",
      [grantId]
    );
    expect(Number(remaining.rows[0]!.count)).toBe(1);
  });
});

async function nativeDevice(
  db: DatabasePool,
  userId: string,
  kind: "desktop" | "app-runtime",
  appId?: string
): Promise<string> {
  const connector = randomUUID();
  const device = randomUUID();
  const key = Buffer.alloc(32, 1);
  await db.query(
    `INSERT INTO connectors (id, user_id, name, token_hash)
     VALUES ($1, $2, 'Device', $3)`,
    [connector, userId, randomUUID()]
  );
  await db.query(
    `INSERT INTO next_devices (id, connector_id, user_id, kind, sign_pk, kem_pk, noise_pk)
     VALUES ($1, $2, $3, $4, $5, $5, $5)`,
    [device, connector, userId, kind, key]
  );
  if (appId) {
    await db.query(
      `INSERT INTO installation_device_credentials
         (pairing_id, connector_id, device_id, installation_id, app_id, app_origin,
          kind, sign_pk, kem_pk, noise_pk, token_hash)
       VALUES ($1, $2, $3, $4, $5, 'https://app.example', $6, $7, $7, $7, $8)`,
      [randomUUID(), connector, device, randomUUID(), appId, kind, key, randomUUID()]
    );
  }
  return connector;
}

// An app installation's pairing window that expired without approval.
async function installationPairing(
  db: DatabasePool,
  appId: string,
  challenge = Buffer.alloc(32, 3)
): Promise<void> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO pairing_requests (id, secret_hash, connector_name, expires_at)
     VALUES ($1, $2, 'Tasks', now() - interval '1 minute')`,
    [id, randomUUID()]
  );
  await db.query(
    `INSERT INTO installation_device_pairings
       (pairing_id, installation_id, device_id, connector_id, app_id, app_origin, kind, challenge)
     VALUES ($1, $2, $3, $4, $5, 'https://app.example', 'app-runtime', $6)`,
    [id, randomUUID(), randomUUID(), randomUUID(), appId, challenge]
  );
}

async function nativeCollection(
  db: DatabasePool,
  ownerUserId: string,
  sync: "private" | "cloud_copy",
  id = randomUUID()
): Promise<string> {
  await db.query(
    `INSERT INTO next_collections (collection_id, owner_user_id, runtime, sync, root_key_id)
     VALUES ($1, $2, 'next', $3, $4)`,
    [id, ownerUserId, sync, Buffer.alloc(16, 2)]
  );
  return id;
}

async function database(): Promise<DatabasePool> {
  const db = await createDatabase("memory");
  resources.push(() => db.end());
  return db;
}

async function user(db: DatabasePool, email: string, ageDays: number): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO users (id, email, name, created_at)
     VALUES ($1, $2, 'Person', now() - ($3::text || ' days')::interval)`,
    [id, email, ageDays]
  );
  await db.query(
    `INSERT INTO email_identities
       (id, user_id, email, normalized_email, verified_at, is_primary)
     VALUES ($1, $2, $3, $3, now(), true)`,
    [randomUUID(), id, email]
  );
  return id;
}

async function betaRequest(
  db: DatabasePool,
  email: string,
  ageDays: number,
  invitationId?: string
): Promise<void> {
  await db.query(
    `INSERT INTO beta_access_requests
       (id, email, normalized_email, invitation_id, invited_at, requested_at)
     VALUES ($1, $2, $2, $3::uuid,
       CASE WHEN $3::uuid IS NULL THEN NULL ELSE now() END,
       now() - ($4::text || ' days')::interval)`,
    [randomUUID(), email, invitationId ?? null, ageDays]
  );
}

async function application(
  db: DatabasePool,
  declaration: string,
  version: string,
  name: string,
  updatedDaysAgo: number
): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO applications
       (id, canonical_identity, family_identity, distribution, name, homepage,
        redirect_uris, updated_at)
     VALUES ($1, $2, $3, 'portable', $4, '', '[]'::jsonb,
       now() - ($5::text || ' days')::interval)`,
    [id, `bundle:${declaration}:sha256:${version}`, `bundle:${declaration}`, name, updatedDaysAgo]
  );
  return id;
}

async function grant(
  db: DatabasePool,
  userId: string,
  applicationId: string,
  input: {
    collectionId?: string;
    hostedCollectionId?: string;
    ageDays: number;
    revokedDaysAgo?: number;
  }
): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO grants
       (id, user_id, application_id, collection_id, hosted_collection_id,
        operations, application_authorization, application_installation_id,
        created_at, revoked_at)
     VALUES ($1, $2, $3, $4, $5, '[]'::jsonb,
       '{"binding":{"protocol_version":5}}'::jsonb, $6,
       now() - ($7::text || ' days')::interval,
       CASE WHEN $8::integer IS NULL THEN NULL
         ELSE now() - ($8::text || ' days')::interval END)`,
    [
      id,
      userId,
      applicationId,
      input.collectionId ?? null,
      input.hostedCollectionId ?? null,
      randomUUID(),
      input.ageDays,
      input.revokedDaysAgo ?? null
    ]
  );
  return id;
}

async function authorization(
  db: DatabasePool,
  applicationId: string,
  input: {
    userId: string | null;
    expiresInMinutes: number;
    outcome?: "completed" | "denied";
    grantId?: string;
    installationId?: string;
    flow?: "authorization_code" | "device_code";
    nonce?: string;
  }
): Promise<void> {
  await db.query(
    `INSERT INTO authorization_requests
       (id, user_id, application_id, requested_operations,
        application_authorization, application_installation_id, grant_id,
        expires_at, completed_at, denied_at, flow)
     VALUES ($1, $2, $3, '[]'::jsonb, $9::jsonb, $4, $5,
       now() + ($6::text || ' minutes')::interval,
       CASE WHEN $7 = 'none' THEN NULL ELSE now() END,
       CASE WHEN $7 = 'denied' THEN now() ELSE NULL END, $8)`,
    [
      randomUUID(),
      input.userId,
      applicationId,
      input.installationId ?? randomUUID(),
      input.grantId ?? null,
      input.expiresInMinutes,
      input.outcome ?? "none",
      input.flow ?? "authorization_code",
      // A denial sets completed_at as well, as the server does.
      JSON.stringify({
        binding: {
          protocol_version: 5,
          ...(input.nonce ? { authorization_nonce: input.nonce } : {})
        }
      })
    ]
  );
}

async function pairing(
  db: DatabasePool,
  input: { ageMinutes: number; approved: boolean; consumed: boolean }
): Promise<void> {
  await db.query(
    `INSERT INTO pairing_requests
       (id, secret_hash, connector_name, created_at, expires_at, approved_at, consumed_at)
     VALUES ($1, $2, 'Laptop',
       now() - ($3::text || ' minutes')::interval,
       now() - ($3::text || ' minutes')::interval + interval '10 minutes',
       CASE WHEN $4 THEN now() ELSE NULL END,
       CASE WHEN $5 THEN now() ELSE NULL END)`,
    [randomUUID(), randomUUID(), input.ageMinutes, input.approved, input.consumed]
  );
}
