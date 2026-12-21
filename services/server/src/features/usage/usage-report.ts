import { MAX_AUTHORIZATION_LIFETIME_MS } from "../../application-authorization.js";
import type { DatabasePool } from "../../db.js";
import { FREE_ENTITLEMENT_PROFILE, TRIAL_ENTITLEMENT_PROFILE } from "../account/entitlements.js";
import {
  isoTimestamp,
  reportWindowDays
} from "../instance-admin/auth-admin-compatibility.js";
import { invitationStatus } from "../instance-admin/instance-admin-invitations.js";
import { EGRESS_RETENTION_DAYS, egressReport } from "./egress.js";

// Operator-only product usage report. Every figure is derived from control-plane
// rows: no collection content, path, query, or per-operation record is read.
// docs/usage-report.md defines each figure.

interface UsageReportContext {
  db: DatabasePool;
}

type Timestamp = Date | string;

const DAY_MS = 24 * 60 * 60 * 1_000;
const MAX_RETENTION_COHORTS = 52;
// Release canaries and test fixtures register real applications and start real
// requests. They are listed in `applications`, flagged, and left out of totals.
const SYNTHETIC_FAMILY = /^bundle:dev\.mdbase\.(release-canary|test)(\.|$)/;
const MIB = 1024 * 1024;
// Cumulative, so each figure reads on its own: 250 MiB is the Free plan's
// storage and 5 GiB the first-month trial's.
const FILE_BYTES_AT_LEAST = {
  at_least_25_mib: 25 * MIB,
  at_least_250_mib: 250 * MIB,
  at_least_1_gib: 1024 * MIB,
  at_least_5_gib: 5 * 1024 * MIB
} as const;

interface GrantRow {
  id: string;
  user_id: string;
  application_id: string;
  hosted_collection_id: string | null;
  next_collection_id: string | null;
  created_at: Timestamp;
  activated_at: Timestamp | null;
  revoked_at: Timestamp | null;
}

interface ApplicationUsage {
  name: string;
  distribution: string;
  synthetic: boolean;
  named_at: number;
  active_grants: number;
  local_active_grants: number;
  hosted_active_grants: number;
  native_active_grants: number;
  users_with_active_grant: Set<string>;
  users_with_installation: Set<string>;
  active_users_in_window: Set<string>;
  approved_in_window: number;
  revoked_in_window: number;
  consent: ConsentSummary;
  pairing: ReturnType<typeof emptyPairing>;
}

type ConsentSummary = ReturnType<typeof emptyConsentSummary>;

export async function usageReport(
  argv: string[],
  context: UsageReportContext,
  invalid: (message: string) => never
): Promise<unknown> {
  const windowDays = reportWindowDays(argv, "Usage", invalid);
  const generatedAt = new Date();
  const now = generatedAt.getTime();
  const since = new Date(now - windowDays * DAY_MS);
  const start = since.getTime();
  const today = Math.floor(now / DAY_MS);
  const cohortCount = Math.min(MAX_RETENTION_COHORTS, Math.max(1, Math.floor(windowDays / 7)));
  const firstCohortDay = today - cohortCount * 7 + 1;
  const firstCohortDate = new Date(firstCohortDay * DAY_MS);
  const sinceDate = since.toISOString().slice(0, 10);
  const { db } = context;
  // A JavaScript Date keeps whole milliseconds, so the old row-by-row count
  // treated a request as expired once `expires_at`, truncated to the
  // millisecond, was at or before `now`. `expires_at < notExpiredFrom` is the
  // same test in PostgreSQL's microseconds.
  const notExpiredFrom = new Date(now + 1);
  // Release canaries and test fixtures are known only by family name, so the
  // aggregate queries below take the synthetic families as a parameter.
  const applications = await db.query<{
    id: string;
    canonical_identity: string;
    family_identity: string;
    name: string;
    distribution: string;
    updated_at: Timestamp;
  }>(
    `SELECT id, canonical_identity, family_identity, name, distribution, updated_at
     FROM applications`
  );
  const syntheticFamilies = [...new Set(applications.rows.map(applicationFamilyOf))]
    .filter((family) => SYNTHETIC_FAMILY.test(family));
  // Authorization requests, access tokens, device days and pairings are
  // counted in PostgreSQL, so result sizes follow accounts, applications and
  // devices, never request or token volume (#2535).
  const [
    users,
    emailIdentities,
    externalIdentities,
    betaRequests,
    invitations,
    connectors,
    localCollections,
    hostedCollections,
    nativeCollections,
    grants,
    installations,
    tokenGrants,
    activeWeeks,
    deviceUse,
    signedIn,
    transports,
    consentCounts,
    pairingCounts,
    fileUsage,
    entitlementGrants,
    egress
  ] = await Promise.all([
    db.query<{
      id: string;
      created_at: Timestamp;
      suspended_at: Timestamp | null;
      test_account: boolean;
    }>("SELECT id, created_at, suspended_at, test_account FROM users"),
    db.query<{ user_id: string; normalized_email: string }>(
      "SELECT user_id, normalized_email FROM email_identities WHERE retired_at IS NULL"
    ),
    db.query<{ user_id: string; normalized_email: string }>(
      `SELECT user_id, normalized_email FROM external_identities
       WHERE email_verified = true AND normalized_email IS NOT NULL`
    ),
    db.query<{
      normalized_email: string;
      invitation_id: string | null;
      invited_at: Timestamp | null;
      requested_at: Timestamp;
    }>(
      `SELECT normalized_email, invitation_id, invited_at, requested_at
       FROM beta_access_requests`
    ),
    db.query<{
      id: string;
      accepted_at: Timestamp | null;
      revoked_at: Timestamp | null;
      expires_at: Timestamp;
    }>("SELECT id, accepted_at, revoked_at, expires_at FROM invitations"),
    // An app installation holds a connector too, but it is not a computer.
    db.query<{ user_id: string; connector_version: string | null; revoked_at: Timestamp | null; kind: string | null }>(
      `SELECT c.user_id, c.connector_version, c.revoked_at, d.kind FROM connectors c
       LEFT JOIN next_devices d ON d.connector_id = c.id
       LEFT JOIN installation_device_credentials k ON k.connector_id = c.id
       WHERE k.connector_id IS NULL`
    ),
    db.query<{
      user_id: string;
      removed_at: Timestamp | null;
      created_at: Timestamp | null;
    }>("SELECT user_id, removed_at, created_at FROM collections"),
    db.query<{ user_id: string; created_at: Timestamp }>(
      "SELECT user_id, created_at FROM hosted_collections"
    ),
    // Current synced collections. Collections migrated from hosted keep their ID
    // and their hosted_collections row, so they also count as hosted.
    db.query<{
      owner_user_id: string;
      sync: "private" | "cloud_copy";
      created_at: Timestamp;
      migrated_id: string | null;
      active_day: number | string | null;
    }>(
      `SELECT n.owner_user_id, n.sync, n.created_at, m.collection_id AS migrated_id,
              (a.last_active_on - $1::date) AS active_day
       FROM next_collections n
       LEFT JOIN next_migration_collections m ON m.collection_id = n.collection_id
       LEFT JOIN next_collection_activity a ON a.collection_id = n.collection_id
       LEFT JOIN next_collection_deletion_facts f ON f.collection_id = n.collection_id
       WHERE n.runtime = 'next' AND n.left_sync_at IS NULL AND f.collection_id IS NULL`,
      [sinceDate]
    ),
    db.query<GrantRow>(
      `SELECT id, user_id, application_id, hosted_collection_id, next_collection_id,
              created_at, activated_at, revoked_at
       FROM grants`
    ),
    // A native app is approved by pairing its installation, which leaves a
    // device credential and no grant. Removing the device deletes the row.
    db.query<{ user_id: string; app_id: string; created_at: Timestamp }>(
      `SELECT c.user_id, k.app_id, k.created_at
       FROM installation_device_credentials k
       JOIN connectors c ON c.id = k.connector_id`
    ),
    // Access tokens last one hour, so an application using a grant through the
    // relay or a hosted collection refreshes here at least hourly.
    db.query<{ grant_id: string }>(
      "SELECT DISTINCT grant_id FROM access_tokens WHERE created_at >= $1",
      [since]
    ),
    // Weeks with activity for each account that signed up in a retention
    // cohort, counted from the first cohort. A week is whole days since that
    // date, so the epoch difference is an exact multiple of a day. Native sync
    // never touches access_tokens; a device's log-token refresh is its signal.
    db.query<{ user_id: string; week: number | string }>(
      `SELECT DISTINCT activity.user_id,
              ((extract(epoch from activity.day) - extract(epoch from $2::date))::integer / 604800) AS week
       FROM (
         SELECT g.user_id, t.created_at::date AS day
         FROM access_tokens t JOIN grants g ON g.id = t.grant_id
         WHERE t.created_at >= $1
         UNION ALL
         SELECT d.user_id, a.day
         FROM device_activity_days a
         JOIN next_devices d ON d.connector_id = a.connector_id
         WHERE a.day >= $3::date AND a.day >= $2::date
       ) activity
       JOIN users u ON u.id = activity.user_id
       WHERE u.created_at >= $1`,
      [firstCohortDate, firstCohortDate.toISOString().slice(0, 10), sinceDate]
    ),
    db.query<{
      user_id: string;
      kind: "desktop" | "cli" | "app-runtime" | "mobile";
      app_id: string | null;
    }>(
      `SELECT DISTINCT d.user_id, d.kind, k.app_id
       FROM device_activity_days a
       JOIN next_devices d ON d.connector_id = a.connector_id
       LEFT JOIN installation_device_credentials k ON k.connector_id = a.connector_id
       WHERE a.day >= $1::date`,
      [sinceDate]
    ),
    // Signing in shows a person, not use, so this stays out of activeUsers.
    db.query<{ user_id: string }>(
      "SELECT DISTINCT user_id FROM sessions WHERE last_seen_at >= $1",
      [since]
    ),
    // Direct same-computer use never refreshes; connectors report only
    // per-account protocol counts, which is the whole direct signal.
    db.query<{ user_id: string; surface: "direct" | "relay" | "hosted" }>(
      `SELECT DISTINCT user_id, surface FROM protocol_usage_telemetry
       WHERE last_seen_at >= $1`,
      [since]
    ),
    consentQuery(db, {
      since,
      notExpiredFrom,
      // A companion is made while its pairing is live, so it outlives the
      // pairing by at most its own lifetime.
      companionsFrom: new Date(start - MAX_AUTHORIZATION_LIFETIME_MS),
      syntheticFamilies
    }),
    db.query<{
      app_id: string | null;
      app_pairing: number | string;
      started: number | string;
      approved: number | string;
      completed: number | string;
      expired_unapproved: number | string;
      pending: number | string;
    }>(
      `SELECT app_id, app_pairing, COUNT(*) AS started,
              SUM(approved) AS approved, SUM(completed) AS completed,
              SUM(CASE WHEN approved = 0 AND expired = 1 THEN 1 ELSE 0 END) AS expired_unapproved,
              SUM(CASE WHEN approved = 0 AND expired = 0 THEN 1 ELSE 0 END) AS pending
       FROM (
         SELECT i.app_id,
                CASE WHEN i.pairing_id IS NULL THEN 0 ELSE 1 END AS app_pairing,
                CASE WHEN p.approved_at IS NULL THEN 0 ELSE 1 END AS approved,
                CASE WHEN p.consumed_at IS NULL THEN 0 ELSE 1 END AS completed,
                CASE WHEN p.expires_at < $2 THEN 1 ELSE 0 END AS expired
         FROM pairing_requests p
         LEFT JOIN installation_device_pairings i ON i.pairing_id = p.id
         LEFT JOIN users u ON u.id = p.user_id
         WHERE p.created_at >= $1 AND u.test_account IS NOT TRUE
       ) pairing
       GROUP BY app_id, app_pairing`,
      [since, notExpiredFrom]
    ),
    // Written by the hourly file quota pass, for accounts holding a native
    // collection: uploaded files only, not log text or snapshots.
    db.query<{ user_id: string; file_bytes: string | number }>(
      "SELECT user_id, file_bytes FROM account_file_usage"
    ),
    db.query<{ user_id: string; profile_code: string }>(
      `SELECT user_id, profile_code FROM account_entitlement_grants
       WHERE revoked_at IS NULL AND starts_at <= now()
         AND (ends_at IS NULL OR ends_at > now())`
    ),
    egressReport(db, since)
  ]);

  // Test accounts exercise production through the real apps. None of their
  // rows count; requests nobody has signed in to yet cannot be told apart.
  const testAccounts = new Set(
    users.rows.filter((user) => user.test_account).map((user) => user.id)
  );
  const withoutTestAccounts = <Row extends object>(
    result: { rows: Row[] },
    owner: (row: Row) => string | null
  ) => {
    result.rows = result.rows.filter((row) => {
      const userId = owner(row);
      return userId === null || !testAccounts.has(userId);
    });
  };
  withoutTestAccounts(users, (row) => row.id);
  withoutTestAccounts(emailIdentities, (row) => row.user_id);
  withoutTestAccounts(externalIdentities, (row) => row.user_id);
  withoutTestAccounts(connectors, (row) => row.user_id);
  withoutTestAccounts(localCollections, (row) => row.user_id);
  withoutTestAccounts(hostedCollections, (row) => row.user_id);
  withoutTestAccounts(nativeCollections, (row) => row.owner_user_id);
  withoutTestAccounts(grants, (row) => row.user_id);
  withoutTestAccounts(installations, (row) => row.user_id);
  withoutTestAccounts(deviceUse, (row) => row.user_id);
  withoutTestAccounts(signedIn, (row) => row.user_id);
  withoutTestAccounts(transports, (row) => row.user_id);
  withoutTestAccounts(fileUsage, (row) => row.user_id);

  // Pre-native Desktop releases (including beta.126) have no next_devices row.
  // Count each still-paired connector once, including offline computers.
  const desktopVersions = new Map<string, number>();
  for (const { connector_version: reported, revoked_at, kind } of connectors.rows) {
    if (revoked_at || (kind !== null && kind !== "desktop")) continue;
    // Relay hello is self-reported. Only numeric Desktop release labels leave the server.
    const version = reported && reported !== "0.0.0" && /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-beta\.\d{1,9})?$/u.test(reported) ? reported : "unknown";
    desktopVersions.set(version, (desktopVersions.get(version) ?? 0) + 1);
  }
  const pairedUsers = new Set(connectors.rows.map((row) => row.user_id));
  const collectionUsers = new Set([
    ...localCollections.rows.map((row) => row.user_id),
    ...hostedCollections.rows.map((row) => row.user_id),
    ...nativeCollections.rows.map((row) => row.owner_user_id)
  ]);
  const grantsById = new Map(grants.rows.map((grant) => [grant.id, grant]));
  const approvedUsers = new Set([
    ...grants.rows.filter((grant) => grant.activated_at).map((grant) => grant.user_id),
    ...installations.rows.map((row) => row.user_id)
  ]);
  const activeUsers = new Set([
    ...transports.rows.map((row) => row.user_id),
    ...deviceUse.rows.map((row) => row.user_id)
  ]);
  for (const { grant_id } of tokenGrants.rows) {
    const grant = grantsById.get(grant_id);
    if (grant) activeUsers.add(grant.user_id);
  }
  const activation = (userIds: string[]) => ({
    accounts: userIds.length,
    paired_computer: userIds.filter((id) => pairedUsers.has(id)).length,
    collection: userIds.filter((id) => collectionUsers.has(id)).length,
    grant: userIds.filter((id) => approvedUsers.has(id)).length,
    active_in_window: userIds.filter((id) => activeUsers.has(id)).length
  });
  const userCreatedAt = new Map(
    users.rows.map((user) => [user.id, instant(user.created_at)])
  );
  const recentUserIds = users.rows
    .filter((user) => instant(user.created_at) >= start)
    .map((user) => user.id);

  const userByEmail = new Map<string, string>();
  for (const identity of [...emailIdentities.rows, ...externalIdentities.rows]) {
    if (!userByEmail.has(identity.normalized_email)) {
      userByEmail.set(identity.normalized_email, identity.user_id);
    }
  }
  const invitationsById = new Map(invitations.rows.map((row) => [row.id, row]));
  const invitationCounts = { active: 0, accepted: 0, revoked: 0, expired: 0, missing: 0 };
  const betaSignupIds = new Set<string>();
  const invitedSignupIds = new Set<string>();
  let invitedRequests = 0;
  let preexistingAccounts = 0;
  for (const request of betaRequests.rows) {
    if (request.invited_at) invitedRequests += 1;
    const invitation = request.invitation_id
      ? invitationsById.get(request.invitation_id)
      : undefined;
    if (invitation) invitationCounts[invitationStatus(invitation)] += 1;
    else if (request.invited_at) invitationCounts.missing += 1;
    const userId = userByEmail.get(request.normalized_email);
    if (!userId) continue;
    if (userCreatedAt.get(userId)! >= instant(request.requested_at)) {
      betaSignupIds.add(userId);
      if (request.invited_at) invitedSignupIds.add(userId);
    } else {
      preexistingAccounts += 1;
    }
  }

  const applicationFamily = new Map<string, string>();
  const usage = new Map<string, ApplicationUsage>();
  for (const application of applications.rows) {
    const family = applicationFamilyOf(application);
    applicationFamily.set(application.id, family);
    const namedAt = instant(application.updated_at);
    const existing = usage.get(family);
    if (!existing) {
      usage.set(family, {
        name: application.name,
        distribution: application.distribution,
        synthetic: SYNTHETIC_FAMILY.test(family),
        named_at: namedAt,
        active_grants: 0,
        local_active_grants: 0,
        hosted_active_grants: 0,
        native_active_grants: 0,
        users_with_active_grant: new Set(),
        users_with_installation: new Set(),
        active_users_in_window: new Set(),
        approved_in_window: 0,
        revoked_in_window: 0,
        consent: emptyConsentSummary(),
        pairing: emptyPairing()
      });
    } else if (namedAt > existing.named_at) {
      existing.name = application.name;
      existing.distribution = application.distribution;
      existing.named_at = namedAt;
    }
  }
  const usageFor = (applicationId: string) =>
    usage.get(applicationFamily.get(applicationId)!)!;
  // Installation rows name their application by ID without a foreign key.
  const installedApplication = (applicationId: string | null) =>
    applicationId !== null && applicationFamily.has(applicationId)
      ? usageFor(applicationId)
      : undefined;
  for (const grant of grants.rows) {
    if (!grant.activated_at) continue;
    const entry = usageFor(grant.application_id);
    if (instant(grant.created_at) >= start) entry.approved_in_window += 1;
    if (grant.revoked_at) {
      if (instant(grant.revoked_at) >= start) entry.revoked_in_window += 1;
      continue;
    }
    entry.active_grants += 1;
    entry.users_with_active_grant.add(grant.user_id);
    if (grant.hosted_collection_id) entry.hosted_active_grants += 1;
    else if (grant.next_collection_id) entry.native_active_grants += 1;
    else entry.local_active_grants += 1;
  }
  for (const installation of installations.rows) {
    const entry = installedApplication(installation.app_id);
    if (!entry) continue;
    entry.users_with_installation.add(installation.user_id);
    if (instant(installation.created_at) >= start) entry.approved_in_window += 1;
  }
  for (const { grant_id } of tokenGrants.rows) {
    const grant = grantsById.get(grant_id);
    if (grant) usageFor(grant.application_id).active_users_in_window.add(grant.user_id);
  }
  // Desktops and the CLI serve every app, so only installations name one.
  for (const { app_id: appId, user_id: userId } of deviceUse.rows) {
    installedApplication(appId)?.active_users_in_window.add(userId);
  }
  // Synthetic families count under their application only, not in the totals.
  let consentTotals = emptyConsentSummary();
  const consentByFlow = new Map<string, ConsentSummary>();
  for (const { scope, key, ...counts } of consentCounts) {
    if (scope === "total") consentTotals = counts;
    else if (scope === "flow") consentByFlow.set(key, counts);
    else {
      const entry = usage.get(key);
      if (entry) entry.consent = counts;
    }
  }

  const betaSignups = [...betaSignupIds];
  const pairing = emptyPairing();
  const appPairing = emptyPairing();
  for (const row of pairingCounts.rows) {
    const entry = installedApplication(row.app_id);
    const recorded = entry ? [entry.pairing] : [];
    if (!entry?.synthetic) recorded.push(Number(row.app_pairing) ? appPairing : pairing);
    for (const counts of recorded) {
      counts.started += Number(row.started);
      counts.completed += Number(row.completed);
      counts.approved += Number(row.approved);
      counts.expired_unapproved += Number(row.expired_unapproved);
      counts.pending += Number(row.pending);
    }
  }

  const activeLocal = localCollections.rows.filter((row) => !row.removed_at);
  const surfaceUsers = (surface: string) => new Set(
    transports.rows.filter((row) => row.surface === surface).map((row) => row.user_id)
  ).size;
  const deviceUsers = (kind: string) => new Set(
    deviceUse.rows.filter((row) => row.kind === kind).map((row) => row.user_id)
  ).size;
  const activeWeeksByUser = new Map<string, Set<number>>();
  for (const row of activeWeeks.rows) {
    const weeks = activeWeeksByUser.get(row.user_id) ?? new Set<number>();
    weeks.add(Number(row.week));
    activeWeeksByUser.set(row.user_id, weeks);
  }
  const cohorts = Array.from({ length: cohortCount }, (_, cohort) => ({
    starts_on: new Date((firstCohortDay + cohort * 7) * DAY_MS).toISOString().slice(0, 10),
    accounts: 0,
    active_by_week: Array.from({ length: cohortCount - cohort }, () => 0)
  }));
  for (const user of users.rows) {
    const signupOffset = Math.floor(instant(user.created_at) / DAY_MS) - firstCohortDay;
    if (signupOffset < 0) continue;
    const cohort = Math.floor(signupOffset / 7);
    const entry = cohorts[cohort]!;
    entry.accounts += 1;
    const weeks = activeWeeksByUser.get(user.id);
    if (!weeks) continue;
    entry.active_by_week.forEach((_, week) => {
      if (weeks.has(cohort + week)) entry.active_by_week[week]! += 1;
    });
  }

  const activeProfiles = new Map<string, Set<string>>();
  for (const row of entitlementGrants.rows) {
    const codes = activeProfiles.get(row.user_id) ?? new Set<string>();
    codes.add(row.profile_code);
    activeProfiles.set(row.user_id, codes);
  }
  // `trial` and `free` hold Free and nothing above it, so their storage drops,
  // or has dropped, to Free's; `other` is every other plan (beta, Plus, operator).
  const storageSegment = (userId: string): "trial" | "free" | "other" => {
    const codes = [...activeProfiles.get(userId) ?? []];
    if (codes.length === 0 || codes.some((code) =>
      code !== FREE_ENTITLEMENT_PROFILE && code !== TRIAL_ENTITLEMENT_PROFILE
    )) return "other";
    return codes.includes(TRIAL_ENTITLEMENT_PROFILE) ? "trial" : "free";
  };
  const emptyStorage = () => ({
    accounts: 0,
    with_files: 0,
    ...Object.fromEntries(Object.keys(FILE_BYTES_AT_LEAST).map((key) => [key, 0])) as
      Record<keyof typeof FILE_BYTES_AT_LEAST, number>
  });
  const storage = { trial: emptyStorage(), free: emptyStorage(), other: emptyStorage() };
  for (const row of fileUsage.rows) {
    const bytes = Number(row.file_bytes);
    const counts = storage[storageSegment(row.user_id)];
    counts.accounts += 1;
    if (bytes > 0) counts.with_files += 1;
    for (const [key, threshold] of Object.entries(FILE_BYTES_AT_LEAST)) {
      if (bytes >= threshold) counts[key as keyof typeof FILE_BYTES_AT_LEAST] += 1;
    }
  }

  const recentSignups = betaSignups
    .filter((userId) => userCreatedAt.get(userId)! >= start)
    .sort((left, right) => userCreatedAt.get(right)! - userCreatedAt.get(left)!);

  return {
    schema_version: 1,
    generated_at: generatedAt.toISOString(),
    desktop_devices_by_version: Object.fromEntries([...desktopVersions].sort(([a], [b]) => a.localeCompare(b))),
    window: { days: windowDays, starts_at: since.toISOString() },
    accounts: {
      total: users.rows.length,
      suspended: users.rows.filter((user) => user.suspended_at).length,
      created_in_window: recentUserIds.length,
      signed_in_in_window: signedIn.rows.length
    },
    activation: {
      all_accounts: activation(users.rows.map((user) => user.id)),
      created_in_window: activation(recentUserIds)
    },
    beta: {
      requests: {
        total: betaRequests.rows.length,
        pending: betaRequests.rows.length - invitedRequests,
        invited: invitedRequests
      },
      invitations: invitationCounts,
      accounts: {
        created_from_beta: betaSignups.length,
        created_in_window: recentSignups.length,
        preexisting: preexistingAccounts,
        request_to_signup_percent: percentage(betaSignups.length, betaRequests.rows.length),
        invited_to_signup_percent: percentage(invitedSignupIds.size, invitedRequests)
      },
      activation: activation(betaSignups),
      recent_signups: recentSignups.map((userId) => ({
        created_at: new Date(userCreatedAt.get(userId)!).toISOString(),
        paired_computer: pairedUsers.has(userId),
        collection: collectionUsers.has(userId),
        grant: approvedUsers.has(userId),
        active_in_window: activeUsers.has(userId)
      }))
    },
    pairing,
    app_pairing: appPairing,
    consent: consentTotals,
    consent_by_flow: Object.fromEntries(
      [...consentByFlow.entries()].sort(([left], [right]) => left.localeCompare(right))
    ),
    collections: {
      local: {
        registered: activeLocal.length,
        registered_in_window: activeLocal.filter((row) =>
          row.created_at !== null && instant(row.created_at) >= start
        ).length,
        registration_time_unknown: activeLocal.filter((row) => row.created_at === null).length
      },
      hosted: {
        total: hostedCollections.rows.length,
        created_in_window: hostedCollections.rows.filter((row) =>
          instant(row.created_at) >= start
        ).length
      },
      native: {
        total: nativeCollections.rows.length,
        private: nativeCollections.rows.filter((row) => row.sync === "private").length,
        cloud_copy: nativeCollections.rows.filter((row) => row.sync === "cloud_copy").length,
        migrated_from_hosted: nativeCollections.rows.filter((row) => row.migrated_id).length,
        created_in_window: nativeCollections.rows.filter((row) =>
          !row.migrated_id && instant(row.created_at) >= start
        ).length,
        active_in_window: nativeCollections.rows.filter((row) =>
          row.active_day !== null && Number(row.active_day) >= 0
        ).length
      }
    },
    storage,
    transport_users_in_window: {
      direct: surfaceUsers("direct"),
      relay: surfaceUsers("relay"),
      hosted: null,
      native: {
        desktop: deviceUsers("desktop"),
        cli: deviceUsers("cli"),
        app_runtime: deviceUsers("app-runtime"),
        mobile: deviceUsers("mobile")
      }
    },
    egress,
    retention: { cohorts },
    applications: [...usage.entries()]
      .filter(([, entry]) =>
        entry.active_grants > 0
        || entry.active_users_in_window.size > 0
        || entry.approved_in_window > 0
        || entry.revoked_in_window > 0
        || entry.consent.started > 0
        || entry.users_with_installation.size > 0
        || entry.pairing.started > 0
      )
      .map(([family, entry]) => ({
        family,
        name: entry.name,
        distribution: entry.distribution,
        synthetic: entry.synthetic,
        active_users_in_window: entry.active_users_in_window.size,
        users_with_active_grant: entry.users_with_active_grant.size,
        users_with_installation: entry.users_with_installation.size,
        active_grants: entry.active_grants,
        local_active_grants: entry.local_active_grants,
        hosted_active_grants: entry.hosted_active_grants,
        native_active_grants: entry.native_active_grants,
        approved_in_window: entry.approved_in_window,
        revoked_in_window: entry.revoked_in_window,
        consent: entry.consent,
        pairing: entry.pairing
      }))
      .sort((left, right) =>
        right.active_users_in_window - left.active_users_in_window
        || right.users_with_active_grant - left.users_with_active_grant
        || left.name.localeCompare(right.name)
      )
  };
}

function emptyPairing() {
  return { started: 0, approved: 0, completed: 0, expired_unapproved: 0, pending: 0 };
}

function emptyConsentSummary() {
  return {
    started: 0,
    approved: 0,
    denied: 0,
    abandoned: 0,
    abandoned_before_sign_in: 0,
    pending: 0,
    installations: 0,
    installations_approved: 0,
    installations_abandoned_only: 0,
    abandoned_from_installations_that_approved: 0
  };
}

function applicationFamilyOf(application: { family_identity: string; canonical_identity: string }): string {
  return application.family_identity || application.canonical_identity;
}

// Consent outcomes, counted in PostgreSQL for each application family, each
// flow and in total; the last two leave out synthetic families. A denial also
// sets completed_at, so it is checked first. Authorization lifetimes are
// capped at 15 minutes, so expiry dates a request closely enough for a
// reporting window.
//
// An app pairing prepares a Native companion authorization, bound to the
// pairing's challenge, in case the person picks a Private collection. It is
// part of that pairing, not a consent of its own, and its nonce is the
// challenge in unpadded base64url. Test accounts' requests are left out;
// requests nobody has signed in to yet cannot be told apart.
//
// Installation IDs derive from a per-browser application signing key, so they
// separate one browser retrying from many browsers giving up. They are counted,
// never returned.
async function consentQuery(
  db: DatabasePool,
  options: {
    since: Date;
    notExpiredFrom: Date;
    companionsFrom: Date;
    syntheticFamilies: string[];
  }
): Promise<Array<{ scope: "application" | "flow" | "total"; key: string } & ConsentSummary>> {
  type Count = number | string;
  const result = await db.query<{
    scope: "application" | "flow" | "total";
    key: string;
    started: Count;
    approved: Count;
    denied: Count;
    abandoned: Count;
    abandoned_before_sign_in: Count;
    pending: Count;
    installations: Count;
    installations_approved: Count;
    installations_abandoned_only: Count;
    abandoned_from_installations_that_approved: Count;
  }>(
    // translate() turns PostgreSQL's base64 (76-column lines, '=' padding)
    // into Node's unpadded base64url; the third character of its first
    // argument is a newline.
    `WITH requests AS (
       SELECT CASE WHEN a.family_identity IS NULL OR a.family_identity = ''
                   THEN a.canonical_identity ELSE a.family_identity END AS family,
              r.flow, r.application_installation_id AS installation,
              CASE WHEN r.user_id IS NULL THEN 1 ELSE 0 END AS before_sign_in,
              CASE WHEN r.denied_at IS NOT NULL THEN 'denied'
                   WHEN r.completed_at IS NOT NULL THEN 'approved'
                   WHEN r.expires_at < $2 THEN 'abandoned'
                   ELSE 'pending' END AS outcome
       FROM authorization_requests r
       JOIN applications a ON a.id = r.application_id
       LEFT JOIN users u ON u.id = r.user_id
       LEFT JOIN (
         SELECT DISTINCT translate(encode(i.challenge, 'base64'), '+/=\n', '-_') AS nonce
         FROM installation_device_pairings i
         JOIN pairing_requests p ON p.id = i.pairing_id
         WHERE p.expires_at >= $3
       ) companion
         ON companion.nonce = r.application_authorization->'binding'->>'authorization_nonce'
       WHERE r.expires_at >= $1 AND u.test_account IS NOT TRUE AND companion.nonce IS NULL
     ),
     scoped AS (
       SELECT 'application' AS scope, family AS key, installation, before_sign_in, outcome
       FROM requests
       UNION ALL
       SELECT 'flow' AS scope, flow AS key, installation, before_sign_in, outcome
       FROM requests WHERE NOT (family = ANY($4::text[]))
       UNION ALL
       SELECT 'total' AS scope, '' AS key, installation, before_sign_in, outcome
       FROM requests WHERE NOT (family = ANY($4::text[]))
     ),
     by_installation AS (
       SELECT scope, key, installation, COUNT(*) AS started,
              SUM(CASE WHEN outcome = 'approved' THEN 1 ELSE 0 END) AS approved,
              SUM(CASE WHEN outcome = 'denied' THEN 1 ELSE 0 END) AS denied,
              SUM(CASE WHEN outcome = 'abandoned' THEN 1 ELSE 0 END) AS abandoned,
              SUM(CASE WHEN outcome = 'abandoned' THEN before_sign_in ELSE 0 END) AS abandoned_before_sign_in,
              SUM(CASE WHEN outcome = 'pending' THEN 1 ELSE 0 END) AS pending
       FROM scoped GROUP BY scope, key, installation
     )
     SELECT scope, key, SUM(started) AS started, SUM(approved) AS approved,
            SUM(denied) AS denied, SUM(abandoned) AS abandoned,
            SUM(abandoned_before_sign_in) AS abandoned_before_sign_in,
            SUM(pending) AS pending, COUNT(*) AS installations,
            SUM(CASE WHEN approved > 0 THEN 1 ELSE 0 END) AS installations_approved,
            SUM(CASE WHEN approved = 0 AND abandoned > 0 THEN 1 ELSE 0 END) AS installations_abandoned_only,
            SUM(CASE WHEN approved > 0 THEN abandoned ELSE 0 END) AS abandoned_from_installations_that_approved
     FROM by_installation GROUP BY scope, key`,
    [options.since, options.notExpiredFrom, options.companionsFrom, options.syntheticFamilies]
  );
  return result.rows.map((row) => ({
    scope: row.scope,
    key: row.key,
    started: Number(row.started),
    approved: Number(row.approved),
    denied: Number(row.denied),
    abandoned: Number(row.abandoned),
    abandoned_before_sign_in: Number(row.abandoned_before_sign_in),
    pending: Number(row.pending),
    installations: Number(row.installations),
    installations_approved: Number(row.installations_approved),
    installations_abandoned_only: Number(row.installations_abandoned_only),
    abandoned_from_installations_that_approved: Number(row.abandoned_from_installations_that_approved)
  }));
}

function instant(value: Timestamp): number {
  return Date.parse(isoTimestamp(value));
}

function percentage(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : Math.round((numerator * 1000) / denominator) / 10;
}

// Rows the usage report reads are linked to an account. They are kept for a
// bounded window after they stop mattering to authorization, then deleted.
// Account deletion still cascades immediately.
export const USAGE_RETENTION_DAYS = 395;

interface UsageRetentionResult {
  protocol_usage_telemetry: number;
  device_activity_days: number;
  access_tokens: number;
  refresh_tokens: number;
  authorization_requests: number;
  pairing_requests: number;
  egress_bytes: number;
}

export async function pruneUsageHistory(
  db: DatabasePool,
  now = new Date()
): Promise<UsageRetentionResult> {
  const cutoff = new Date(now.getTime() - USAGE_RETENTION_DAYS * DAY_MS);
  const deleted = async (sql: string) =>
    (await db.query(sql, [cutoff])).rowCount ?? 0;
  return {
    protocol_usage_telemetry: await deleted(
      "DELETE FROM protocol_usage_telemetry WHERE last_seen_at < $1"
    ),
    device_activity_days: await deleted(
      "DELETE FROM device_activity_days WHERE day < $1::date"
    ),
    access_tokens: await deleted(
      "DELETE FROM access_tokens WHERE expires_at < $1"
    ),
    refresh_tokens: await deleted(
      "DELETE FROM refresh_tokens WHERE expires_at < $1"
    ),
    // A request that produced a grant stays with that grant.
    authorization_requests: await deleted(
      "DELETE FROM authorization_requests WHERE expires_at < $1 AND grant_id IS NULL"
    ),
    pairing_requests: await deleted(
      `DELETE FROM pairing_requests WHERE expires_at < $1
         AND (consumed_at IS NULL OR id NOT IN (
           SELECT pairing_id FROM installation_device_pairings
         ))`
    ),
    // Byte counts hold no account; they are kept for the longest report window.
    egress_bytes: (await db.query(
      "DELETE FROM egress_bytes WHERE hour < $1",
      [new Date(now.getTime() - EGRESS_RETENTION_DAYS * DAY_MS)]
    )).rowCount ?? 0
  };
}

export class UsageRetentionWorker {
  private timer: NodeJS.Timeout | undefined;
  private pruning: Promise<unknown> | null = null;

  constructor(
    private readonly db: DatabasePool,
    private readonly onError: (error: unknown) => void,
    private readonly intervalMs = DAY_MS
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.pruneOnce(), this.intervalMs);
    this.timer.unref();
    this.pruneOnce();
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.pruning;
  }

  private pruneOnce(): void {
    if (this.pruning) return;
    this.pruning = pruneUsageHistory(this.db)
      .catch(this.onError)
      .finally(() => {
        this.pruning = null;
      });
  }
}
