import { randomUUID } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { rowReferenceUsageReport } from "../../../test/usage-report-row-reference.js";
import { createDatabase, type DatabasePool } from "../../db.js";
import { OPS_METRICS_WINDOWS, opsMetricsSnapshot } from "./ops-metrics-push.js";
import { usageReport } from "./usage-report.js";

// #2535: the usage report used to load every authorization request, access
// token, device day and pairing in its window and count them in JavaScript.
// These tests check that the aggregate queries produce the same report as that
// row-by-row version, and that the report's heap no longer grows with rows.

const testUrl = process.env.MDBASE_CONNECT_TEST_DATABASE_URL;
const approved = process.env.MDBASE_CONNECT_DESTRUCTIVE_TEST_APPROVAL === "I APPROVE MDBASE CONNECT DESTRUCTIVE POSTGRES TESTS";
const describePg = testUrl && approved ? describe : describe.skip;

type Report = (argv: string[], context: { db: DatabasePool }, invalid: (message: string) => never) => Promise<unknown>;
const invalid = (message: string): never => { throw new Error(message); };
const MIB = 1024 * 1024;

describePg("usage report aggregates on PostgreSQL", () => {
  let db: DatabasePool;
  let admin: pg.Pool;
  let schema: string;

  beforeAll(async () => {
    const url = new URL(testUrl!);
    if (!["localhost", "127.0.0.1", "::1"].includes(url.hostname) || !/test/i.test(url.pathname)) throw new Error("dedicated local test Postgres only");
    schema = `usage_report_${randomUUID().replaceAll("-", "")}`;
    admin = new pg.Pool({ connectionString: url.toString(), max: 2 });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    url.searchParams.set("options", `-csearch_path=${schema}`);
    db = await createDatabase(url.toString());
    await seedAccounts(db);
  }, 120_000);
  afterEach(() => {
    vi.useRealTimers();
  });
  afterAll(async () => {
    await db?.end();
    if (admin && schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin?.end();
  });

  it("builds the same report and pushed snapshot as the row-by-row report", async () => {
    await seedActivity(db, 1, 6_000);
    // Both reports read the same instant, so expiry and window edges agree.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    for (const days of OPS_METRICS_WINDOWS) {
      const argv = ["--days", String(days)];
      const expected = await rowReferenceUsageReport(argv, { db }, invalid);
      const actual = await usageReport(argv, { db }, invalid);
      expect(actual).toEqual(expected);
      expect(JSON.stringify(opsMetricsSnapshot(actual))).toBe(JSON.stringify(opsMetricsSnapshot(expected)));
    }
    // The fixture reaches every figure the aggregate queries produce.
    const report = await usageReport(["--days", "90"], { db }, invalid) as Record<string, any>;
    expect(report.consent.started).toBeGreaterThan(1_000);
    expect(report.consent.installations_abandoned_only).toBeGreaterThan(0);
    expect(report.consent.abandoned_from_installations_that_approved).toBeGreaterThan(0);
    expect(Object.keys(report.consent_by_flow).sort()).toEqual(["authorization_code", "device_code"]);
    expect(report.pairing.started).toBeGreaterThan(0);
    expect(report.app_pairing.expired_unapproved).toBeGreaterThan(0);
    expect(report.applications.some((entry: { synthetic: boolean; consent: { started: number } }) =>
      entry.synthetic && entry.consent.started > 0)).toBe(true);
    expect(report.retention.cohorts.some((cohort: { active_by_week: number[] }) =>
      cohort.active_by_week.some((count) => count > 0))).toBe(true);
    expect(report.transport_users_in_window.native.app_runtime).toBeGreaterThan(0);
  }, 120_000);

  it("keeps the report's heap flat as request and token rows grow tenfold", async () => {
    const collect = exposeGc();
    // The previous test seeded 6,000 rows of each kind; bring it to 10,000.
    await seedActivity(db, 6_001, 10_000);
    const small = { current: await peakHeapDelta(db, usageReport, collect), rows: await heldHeapDelta(db, rowReferenceUsageReport, collect) };
    await seedActivity(db, 10_001, 100_000);
    const large = { current: await peakHeapDelta(db, usageReport, collect), rows: await heldHeapDelta(db, rowReferenceUsageReport, collect) };
    console.info("usage report heap delta (MiB), 10k -> 100k rows", {
      aggregate_peak: [small.current / MIB, large.current / MIB].map((value) => Math.round(value * 10) / 10),
      row_by_row_held: [small.rows / MIB, large.rows / MIB].map((value) => Math.round(value * 10) / 10)
    });
    // The row-by-row report shows the measurement sees row growth at all. A
    // peak also counts whatever garbage is waiting to be collected, which moves
    // by tens of MiB between runs, so this compares the rows it holds.
    expect(large.rows - small.rows).toBeGreaterThan(40 * MIB);
    expect(large.current - small.current).toBeLessThan(8 * MIB);
    expect(large.current).toBeLessThan(16 * MIB);
  }, 300_000);
});

function exposeGc(): () => void {
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc") as () => void;
}

// The highest heap seen while one 90-day report runs, above the heap before it.
// It is sampled every millisecond and after every query resolves, which is
// when a result set is held.
async function peakHeapDelta(db: DatabasePool, report: Report, collect: () => void): Promise<number> {
  collect();
  const base = process.memoryUsage().heapUsed;
  let peak = base;
  const sample = () => {
    peak = Math.max(peak, process.memoryUsage().heapUsed);
  };
  const timer = setInterval(sample, 1);
  try {
    await runReport(db, report, sample);
    sample();
  } finally {
    clearInterval(timer);
  }
  return peak - base;
}

// The most memory the report still holds after any query resolves: the same
// samples with garbage collected first, so never more than the peak.
async function heldHeapDelta(db: DatabasePool, report: Report, collect: () => void): Promise<number> {
  collect();
  const base = process.memoryUsage().heapUsed;
  let held = base;
  await runReport(db, report, () => {
    collect();
    held = Math.max(held, process.memoryUsage().heapUsed);
  });
  return held - base;
}

async function runReport(db: DatabasePool, report: Report, afterQuery: () => void): Promise<void> {
  const observed = new Proxy(db, {
    get(target, property) {
      if (property === "query") {
        return async (...args: Parameters<DatabasePool["query"]>) => {
          const result = await (target.query as (...values: unknown[]) => Promise<unknown>)(...args);
          afterQuery();
          return result;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  expect(await report(["--days", "90"], { db: observed }, invalid)).toBeTruthy();
}

// Deterministic pseudo-random integer in [0, n) for row i and a salt.
const pick = (i: string, salt: string, n: string | number) =>
  `(abs(('x' || substr(md5(${i}::text || '${salt}'), 1, 8))::bit(32)::int) % ${n})`;
const userId = (n: string) => `md5('user' || (${n}))::uuid`;
const applicationId = (n: string) => `md5('app' || (${n}))::uuid`;
const challenge = (n: string) => `decode(md5('challenge' || (${n})) || md5('challenge2' || (${n})), 'hex')`;
const USERS = 300;
const APPLICATIONS = 6;
const GRANTS = 600;
const DEVICES = 80;

// Accounts, applications, grants and devices: the account-sized tables.
async function seedAccounts(db: DatabasePool): Promise<void> {
  await db.query(
    `INSERT INTO users (id, email, name, created_at, test_account)
     SELECT ${userId("i")}, 'u' || i || '@example.com', 'Person',
            now() - (${pick("i", "created", 130 * 24 * 60)} || ' minutes')::interval,
            ${pick("i", "test", 15)} = 0
     FROM generate_series(1, ${USERS}) i`
  );
  await db.query(
    `INSERT INTO email_identities (id, user_id, email, normalized_email, verified_at, is_primary)
     SELECT md5('email' || i)::uuid, ${userId("i")}, 'u' || i || '@example.com', 'u' || i || '@example.com', now(), true
     FROM generate_series(1, ${USERS}) i`
  );
  await db.query(
    `INSERT INTO beta_access_requests (id, email, normalized_email, invited_at, requested_at)
     SELECT md5('beta' || i)::uuid, 'u' || (i * 2) || '@example.com', 'u' || (i * 2) || '@example.com',
            CASE WHEN ${pick("i", "invited", 3)} = 0 THEN now() ELSE NULL END,
            now() - (${pick("i", "requested", 140 * 24 * 60)} || ' minutes')::interval
     FROM generate_series(1, 170) i`
  );
  await db.query(
    `INSERT INTO applications
       (id, canonical_identity, family_identity, distribution, name, homepage, redirect_uris, updated_at)
     VALUES
       (${applicationId("1")}, 'bundle:dev.tasks:sha256:v1', 'bundle:dev.tasks', 'portable', 'Tasks', '', '[]', now() - interval '30 days'),
       (${applicationId("2")}, 'bundle:dev.tasks:sha256:v2', 'bundle:dev.tasks', 'portable', 'TaskNotes', '', '[]', now() - interval '1 day'),
       (${applicationId("3")}, 'bundle:dev.reader:sha256:v1', 'bundle:dev.reader', 'portable', 'Reader', '', '[]', now() - interval '3 days'),
       (${applicationId("4")}, 'bundle:dev.mdbase.release-canary:sha256:v1', 'bundle:dev.mdbase.release-canary', 'portable', 'Canary', '', '[]', now()),
       (${applicationId("5")}, 'bundle:dev.mdbase.test.app:sha256:v1', 'bundle:dev.mdbase.test.app', 'portable', 'Fixture', '', '[]', now()),
       (${applicationId("6")}, 'https://legacy.example', '', 'web', 'Legacy', '', '[]', now() - interval '90 days')`
  );
  await db.query(
    `INSERT INTO hosted_collections (id, user_id, display_name, template)
     SELECT md5('hosted' || i)::uuid, ${userId("i")}, 'Hosted', 'blank'
     FROM generate_series(1, ${USERS}) i`
  );
  await db.query(
    `INSERT INTO grants
       (id, user_id, hosted_collection_id, application_id, operations, application_authorization,
        application_installation_id, created_at, activated_at, revoked_at)
     SELECT md5('grant' || i)::uuid, ${userId(`1 + ${pick("i", "grant-user", USERS)}`)},
            md5('hosted' || (1 + ${pick("i", "grant-user", USERS)}))::uuid,
            ${applicationId(`1 + ${pick("i", "grant-app", APPLICATIONS)}`)}, '[]'::jsonb,
            '{"binding":{"protocol_version":5}}'::jsonb, md5('grant-installation' || i),
            now() - (${pick("i", "grant-created", 120 * 24 * 60)} || ' minutes')::interval,
            CASE WHEN ${pick("i", "grant-pending", 10)} = 0 THEN NULL ELSE now() END,
            CASE WHEN ${pick("i", "grant-revoked", 5)} = 0
              THEN now() - (${pick("i", "grant-revoked-at", 60 * 24 * 60)} || ' minutes')::interval END
     FROM generate_series(1, ${GRANTS}) i`
  );
  await db.query(
    `INSERT INTO connectors (id, user_id, name, token_hash, connector_version)
     SELECT md5('connector' || i)::uuid, ${userId(`1 + ${pick("i", "device-user", USERS)}`)}, 'Device', md5('connector-token' || i),
            (ARRAY['0.1.0-beta.126', '0.2.12', NULL])[1 + ${pick("i", "version", 3)}]
     FROM generate_series(1, ${DEVICES}) i`
  );
  await db.query(
    `INSERT INTO next_devices (id, connector_id, user_id, kind, sign_pk, kem_pk, noise_pk)
     SELECT md5('device' || c.i)::uuid, md5('connector' || c.i)::uuid, k.user_id,
            (ARRAY['desktop', 'cli', 'app-runtime', 'mobile'])[1 + ${pick("c.i", "kind", 4)}],
            decode(repeat('01', 32), 'hex'), decode(repeat('01', 32), 'hex'), decode(repeat('01', 32), 'hex')
     FROM generate_series(1, ${DEVICES}) c(i)
     JOIN connectors k ON k.id = md5('connector' || c.i)::uuid`
  );
  await db.query(
    `INSERT INTO installation_device_credentials
       (pairing_id, connector_id, device_id, installation_id, app_id, app_origin,
        kind, sign_pk, kem_pk, noise_pk, token_hash)
     SELECT md5('credential-pairing' || d.id)::uuid, d.connector_id, d.id, md5('credential-installation' || d.id)::uuid,
            ${applicationId(`1 + ${pick("d.id", "credential-app", APPLICATIONS)}`)}::text, 'https://app.example', d.kind,
            decode(repeat('01', 32), 'hex'), decode(repeat('01', 32), 'hex'), decode(repeat('01', 32), 'hex'),
            md5('credential-token' || d.id)
     FROM next_devices d WHERE d.kind IN ('app-runtime', 'mobile')`
  );
  await db.query(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, last_seen_at)
     SELECT md5('session' || i)::uuid, ${userId(`1 + ${pick("i", "session-user", USERS)}`)}, md5('session-token' || i),
            now() + interval '1 day', now() - (${pick("i", "session-seen", 100 * 24 * 60)} || ' minutes')::interval
     FROM generate_series(1, 200) i`
  );
  await db.query(
    `INSERT INTO protocol_usage_telemetry (user_id, surface, protocol_axis, protocol_version, sample_count, last_seen_at)
     SELECT ${userId(`1 + ${pick("i", "telemetry-user", USERS)}`)}, (ARRAY['direct', 'relay'])[1 + ${pick("i", "surface", 2)}],
            'operation_transport', 1 + ${pick("i", "telemetry-version", 3)}, 1,
            now() - (${pick("i", "telemetry-seen", 100 * 24 * 60)} || ' minutes')::interval
     FROM generate_series(1, 400) i
     ON CONFLICT DO NOTHING`
  );
}

// Rows `from`..`to` of the tables that grow with use: authorization requests,
// access tokens, device days and pairings (a tenth as many).
async function seedActivity(db: DatabasePool, from: number, to: number): Promise<void> {
  const installations = 2_000;
  await db.query(
    `INSERT INTO pairing_requests (id, secret_hash, connector_name, user_id, created_at, expires_at, approved_at, consumed_at)
     SELECT md5('pairing' || i)::uuid, md5('pairing-secret' || i), 'Device',
            CASE WHEN ${pick("i", "pairing-anonymous", 3)} = 0 THEN NULL ELSE ${userId(`1 + ${pick("i", "pairing-user", USERS)}`)} END,
            created, created + interval '10 minutes',
            CASE WHEN ${pick("i", "pairing-approved", 3)} = 0 THEN created + interval '1 minute' END,
            CASE WHEN ${pick("i", "pairing-approved", 3)} = 0 AND ${pick("i", "pairing-consumed", 2)} = 0
              THEN created + interval '2 minutes' END
     FROM (SELECT i, now() - (${pick("i", "pairing-created", 100 * 24 * 60)} || ' minutes')::interval AS created
           FROM generate_series(${Math.ceil(from / 10)}, ${Math.floor(to / 10)}) i) p`
  );
  await db.query(
    `INSERT INTO installation_device_pairings
       (pairing_id, installation_id, device_id, connector_id, app_id, app_origin, kind, challenge)
     SELECT md5('pairing' || i)::uuid, md5('pairing-installation' || i)::uuid, md5('pairing-device' || i)::uuid,
            md5('pairing-connector' || i)::uuid,
            CASE WHEN ${pick("i", "pairing-app", APPLICATIONS + 1)} = 0 THEN 'not-an-application'
              ELSE ${applicationId(`${pick("i", "pairing-app", APPLICATIONS + 1)}`)}::text END,
            'https://app.example', 'app-runtime', ${challenge("i")}
     FROM generate_series(${Math.ceil(from / 10)}, ${Math.floor(to / 10)}) i
     WHERE ${pick("i", "pairing-installation", 2)} = 0`
  );
  // Some requests are Native companions of a pairing above; their nonce is the
  // challenge in unpadded base64url.
  await db.query(
    `INSERT INTO authorization_requests
       (id, user_id, application_id, requested_operations, application_authorization,
        application_installation_id, expires_at, completed_at, denied_at, flow)
     SELECT md5('authorization' || i)::uuid,
            CASE WHEN ${pick("i", "authorization-anonymous", 4)} = 0 THEN NULL
              ELSE ${userId(`1 + ${pick("i", "authorization-user", USERS)}`)} END,
            ${applicationId(`1 + ${pick("i", "authorization-app", APPLICATIONS)}`)}, '[]'::jsonb,
            CASE WHEN ${pick("i", "companion", 20)} = 0
              THEN jsonb_build_object('binding', jsonb_build_object('protocol_version', 5, 'authorization_nonce',
                translate(encode(${challenge(`1 + ${pick("i", "companion-pairing", Math.max(1, Math.floor(to / 10)))}`)}, 'base64'), '+/=', '-_')))
              ELSE '{"binding":{"protocol_version":5}}'::jsonb END,
            'installation-' || ${pick("i", "authorization-installation", installations)},
            expires,
            CASE WHEN outcome < 3 THEN expires - interval '5 minutes' END,
            CASE WHEN outcome = 0 THEN expires - interval '5 minutes' END,
            (ARRAY['authorization_code', 'device_code'])[1 + ${pick("i", "flow", 2)}]
     FROM (SELECT i, ${pick("i", "outcome", 7)} AS outcome,
                  now() + ((10 - ${pick("i", "authorization-expires", 100 * 24 * 60)}) || ' minutes')::interval AS expires
           FROM generate_series(${from}, ${to}) i) r`
  );
  await db.query(
    `INSERT INTO access_tokens (id, token_hash, grant_id, created_at, expires_at)
     SELECT md5('token' || i)::uuid, md5('token-hash' || i), md5('grant' || (1 + ${pick("i", "token-grant", GRANTS)}))::uuid,
            created, created + interval '1 hour'
     FROM (SELECT i, now() - (${pick("i", "token-created", 100 * 24 * 60)} || ' minutes')::interval AS created
           FROM generate_series(${from}, ${to}) i) t`
  );
  await db.query(
    `INSERT INTO device_activity_days (connector_id, day)
     SELECT md5('connector' || (1 + ${pick("i", "day-device", DEVICES)}))::uuid,
            CURRENT_DATE - ${pick("i", "day", 100)}
     FROM generate_series(${from}, ${to}) i
     ON CONFLICT DO NOTHING`
  );
}
