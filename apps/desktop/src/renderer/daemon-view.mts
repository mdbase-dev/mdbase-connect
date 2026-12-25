import { t, plural } from "@lingui/core/macro";
import { i18n } from "@mdbase-dev/ui/i18n";
import type { StatusGlyphState } from "@mdbase/connect-ui/status-glyph";
function missingOpenReason() { return t(i18n)`It failed to open.`; }
// Presentation of the mdbase daemon's status, collections and app access. Pure, so
// the wording and grouping are testable without a renderer.

export type ConnectionDotState = "connected" | "connecting" | "paused" | "danger" | "idle";

interface StatusLike {
  collections?: CollectionLike[];
  account: { signed_in: boolean; online: boolean; pairing?: string; last_error?: string };
}

export interface ConnectionPresentation {
  label: string;
  settingsLabel: string;
  dot: ConnectionDotState;
  /** What the account problem is, in plain words, when there is one. */
  detail?: string;
}

// The daemon reports account problems as reason codes.
export function accountProblemText(reason: string | null | undefined): string | undefined {
  if (!reason) return undefined;
  switch (reason) {
    case "system_clock_wrong": return t(i18n)`This computer's system clock looks wrong. Check its date and time to reconnect.`;
    case "sign_in_failed": return t(i18n)({ message: "Sign-in did not finish. Try again." });
    case "sign_in_expired": return t(i18n)({ message: "The sign-in request expired. Start again." });
    case "sign_in_cancelled": return t(i18n)({ message: "Sign-in was cancelled. Start again." });
    case "sign_in_required": return t(i18n)({ message: "Sign in to mdbase on this computer again." });
    case "authentication_required": return t(i18n)({ message: "mdbase no longer accepts this computer's sign-in. Sign out and sign in again." });
    case "device_registration_failed": return t(i18n)({ message: "mdbase could not register this computer yet. It keeps trying while mdbase is running." });
    case "incompatible_version": return t(i18n)({ message: "This version of mdbase is too old for the service. Update mdbase." });
    case "credential_store_unavailable": return t(i18n)({ message: "mdbase cannot reach this computer's secure storage. Unlock your keychain or restart mdbase." });
    case "account_state": return t(i18n)({ message: "mdbase could not save this computer's account settings. Check that there is free disk space, then restart mdbase." });
    case "account_cleanup_failed": return t(i18n)({ message: "Signing out did not finish. Try signing out again." });
    default: return t(i18n)({ message: "mdbase could not connect this computer to your account. It keeps trying while mdbase is running." });
  }
}

export interface CloudSetting {
  /** Signed in to an mdbase account. */
  configured: boolean;
  serverUrl: string | null;
  syncVersions?: { daemon: string; minimum: string };
  online: boolean;
  /** A sign-in waiting for browser approval: the page to open. */
  pairing: string | null;
  lastError: string | null;
  /** This computer's name in the account. */
  computerName: string | null;
}

/** The account part of the daemon's `status`, as sign-in and Settings show it. */
export function cloudSetting(status: { readiness?: { binary_version: string }; account: StatusLike["account"] & { server?: string; computer_name?: string; sync_minimum_version?: string } }): CloudSetting {
  const account = status.account;
  return {
    configured: account.signed_in,
    serverUrl: account.server ?? null,
    ...(status.readiness && account.sync_minimum_version && { syncVersions: { daemon: status.readiness.binary_version, minimum: account.sync_minimum_version } }),
    online: account.online,
    pairing: account.pairing ?? null,
    lastError: account.last_error ?? null,
    computerName: account.computer_name ?? null
  };
}

export function presentConnection(status: StatusLike | null, checked: boolean): ConnectionPresentation {
  if (!status) {
    return checked
      ? { label: t(i18n)({ message: "mdbase is not running", context: "Local connection status" }), settingsLabel: t(i18n)({ message: "Not running", context: "Local connection status" }), dot: "danger" }
      : { label: t(i18n)({ message: "Checking connection…", context: "Local connection status" }), settingsLabel: t(i18n)({ message: "Checking", context: "Local connection status" }), dot: "connecting" };
  }
  const account = status.account;
  if (account.pairing) return { label: t(i18n)({ message: "Waiting for sign-in approval" }), settingsLabel: t(i18n)({ message: "Signing in", context: "Local connection status" }), dot: "connecting" };
  if (!account.signed_in) return { label: t(i18n)({ message: "Not signed in", context: "Local connection status" }), settingsLabel: t(i18n)({ message: "Not signed in", context: "Local connection status" }), dot: "idle" };
  const detail = accountProblemText(account.last_error);
  const syncs = status.collections?.filter((c) => c.mode !== "local" && (["ready", "syncing", "opening", "moving"].includes(c.state) || c.reason === "sync_unreachable")) ?? [];
  const offline = syncs.some((c) => c.sync?.connection === "offline" || c.reason === "sync_unreachable");
  const connecting = syncs.some((c) => c.sync?.connection === "connecting");
  if (offline) return { label: t(i18n)({ message: "Offline", context: "Local connection status" }), settingsLabel: t(i18n)({ message: "Offline", context: "Local connection status" }), dot: "danger", ...(detail ? { detail } : {}) };
  if (account.online && !connecting) return { label: t(i18n)({ message: "Connected securely", context: "Local connection status" }), settingsLabel: t(i18n)({ message: "Connected", context: "Local connection status" }), dot: "connected", ...(detail ? { detail } : {}) };
  return {
    label: detail ? t(i18n)({ message: "Account connection needs attention" }) : t(i18n)({ message: "Connecting securely…", context: "Local connection status" }),
    settingsLabel: detail ? t(i18n)({ message: "Needs attention", context: "Local connection status" }) : t(i18n)({ message: "Connecting", context: "Local connection status" }),
    dot: detail ? "danger" : "connecting",
    ...(detail ? { detail } : {})
  };
}

interface CollectionLike {
  mode: "local" | "synced" | "synced_e2e" | string;
  state: string;
  reason?: string;
  sync?: { pending: number; holds: number; unresolved: number; connection: string; resyncing?: boolean; last_error?: string };
  other_devices_online?: number;
  approval_loading?: boolean;
  notices?: ReadonlyArray<{ code: string; message: string }>;
}

export interface CollectionPresentation {
  /** Absent while sync is being turned on: the collection is not synced yet. */
  mode?: string;
  status: string;
  /** Drawn beside the status when the collection is anything but simply available. Work in
   *  progress uses the moving mark: the daemon reports what is left, not a share of the whole. */
  glyph?: StatusGlyphState;
  /** Someone has to do something before this collection works normally again. */
  attention: boolean;
  detail?: string;
  canEnableSync: boolean;
  canResume: boolean;
  paused: boolean;
  holds: number;
}

const MODES: Record<string, string> = {
  get local() { return t(i18n)({ message: "On this computer only", context: "Local connection status" }); },
  get synced() { return t(i18n)({ message: "Synced", context: "Local connection status" }); },
  get synced_e2e() { return t(i18n)({ message: "Private sync (end-to-end encrypted)" }); }
};

const REASONS: Record<string, string> = {
  get folder_missing() { return t(i18n)({ message: "The folder is missing. Reconnect the drive or restore the folder." }); },
  get runtime_pending() { return t(i18n)({ message: "Waiting to open.", context: "Local connection status" }); },
  get account_identity_missing() { return t(i18n)({ message: "Sign in to serve this collection." }); },
  get collection_account_mismatch() { return t(i18n)({ message: "This collection belongs to a different mdbase account." }); },
  get collection_policy_required() { return t(i18n)({ message: "Waiting for the collection's access policy from mdbase." }); },
  get collection_membership_missing() { return t(i18n)({ message: "This computer is not a member of this collection yet." }); },
  get old_connector_running() { return t(i18n)({ message: "The old mdbase Connect is running on this computer. Quit it or update it; mdbase resumes on its own." }); },
  get hosted_elsewhere() { return t(i18n)({ message: "Another app, such as Obsidian, is using this folder right now. mdbase opens it when that app lets go." }); },
  get sync_not_configured() { return t(i18n)({ message: "Sign in to sync this collection." }); },
  get sync_not_eligible() { return t(i18n)({ message: "Your mdbase account cannot sync this collection. Check your plan or the collection's owner." }); },
  get sync_unreachable() { return t(i18n)({ message: "mdbase cannot reach the sync service. It opens the collection when you are back online." }); },
  get trust_missing() { return t(i18n)({ message: "This build of mdbase cannot sync yet. Update mdbase." }); },
  get sync_config_invalid() { return t(i18n)({ message: "This collection's sync settings could not be verified. Turn sync off and on again, or contact support." }); },
  get not_joined() { return t(i18n)({ message: "This computer has not joined this collection yet." }); },
  get joining_sync() { return t(i18n)({ message: "Joining this collection…", context: "Local connection status" }); },
  get detached_sync() { return t(i18n)({ message: "This copy stopped following the collection. Join it again to keep it in sync." }); },
  get adopt_failed() { return t(i18n)({ message: "Turning on sync did not finish. Choose Turn on sync again to continue." }); },
  get sync_upgrade_required() { return t(i18n)`Update mdbase to resume sync.`; },
  get adopting() { return t(i18n)({ message: "Uploading the files in the folder. Apps can use this collection when it finishes." }); },
  get sync_integrity() { return t(i18n)({ message: "Sync stopped after a consistency check. mdbase tries again a few times on its own. Choose Resume to try now." }); },
  get storage_fault() { return t(i18n)({ message: "Sync stopped because storage on this computer kept failing. Check the disk, free space and keychain, then choose Resume." }); },
  get private_sync_pending() { return t(i18n)({ message: "Turning on Private sync so apps that used this collection keep working. mdbase finishes this on its own; your files are untouched." }); }
};

function reasonText(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  return Object.hasOwn(REASONS, reason) ? REASONS[reason] : undefined;
}

/** Reasons that clear without the user: mdbase or another app finishes first. */
const WAITING_REASONS = new Set(["runtime_pending", "joining_sync", "collection_policy_required", "hosted_elsewhere"]);

/** Notices about the last failed sync setup; the folder needs a recheck before another attempt. */
export function isSyncSetupNotice(notice: { code: string }): boolean {
  return notice.code === "resource_ingest_deferred" || notice.code === "resource_ingest_paths_omitted";
}

/** `running` is false when the daemon does not answer, so its last snapshot says nothing about now. */
export function presentCollection(collection: CollectionLike, running = true): CollectionPresentation {
  const holds = collection.sync?.holds ?? 0;
  if (!running) {
    return {
      mode: MODES[collection.mode] ?? collection.mode,
      status: t(i18n)({ message: "Not running", context: "Local connection status" }),
      attention: false, canEnableSync: false, canResume: false, paused: collection.state === "paused", holds: 0
    };
  }
  const base = {
    attention: false,
    mode: MODES[collection.mode] ?? collection.mode,
    canEnableSync: collection.mode === "local" && collection.state === "ready",
    // A collection stopped by a sync consistency check reopens on its own; Resume retries it now.
    // One left stopped by a repeating storage fault reopens only when resumed.
    canResume: (collection.state === "paused" && collection.reason !== "private_sync_pending" && collection.reason !== "collection_deleted")
      || (collection.state === "failed" && (collection.reason === "sync_integrity" || collection.reason === "storage_fault")),
    paused: collection.state === "paused",
    holds
  };
  if (collection.reason === "collection_deleted") {
    return { ...base, mode: t(i18n)`Sync stopped`, status: t(i18n)`Collection deleted`, glyph: "attention", attention: true, detail: t(i18n)`This collection was deleted by its owner. Your local files are untouched. Choose Remove to remove its local registration.`, canEnableSync: false };
  }
  const pendingText = collection.sync && collection.sync.pending > 0 ? t(i18n)`${plural(collection.sync.pending, { one: "# change to sync", other: "# changes to sync" })}` : undefined;
  switch (collection.state) {
    case "paused":
      // Taken over from mdbase Connect: an interrupted turn-on of Private sync, retried automatically.
      if (collection.reason === "private_sync_pending") {
        return { ...base, status: t(i18n)`Turning on Private sync…`, glyph: "connecting", detail: reasonText(collection.reason) };
      }
      return { ...base, status: t(i18n)`Paused`, glyph: "paused", detail: collection.mode !== "local"
        ? t(i18n)`It does not sync, and apps cannot use it, until you resume it.`
        : collection.notices?.some(isSyncSetupNotice)
          ? t(i18n)`Resume this collection to check its files before turning on sync.`
          : t(i18n)`Apps cannot use it until you resume it.` };
    case "opening":
      if (collection.reason === "adopting") {
        return { ...base, mode: undefined, status: t(i18n)({ message: "Turning on sync…", context: "Local connection status" }), glyph: "connecting", detail: [pendingText, reasonText(collection.reason)].filter(Boolean).join(" · ") };
      }
      if (collection.sync?.last_error === "waiting_for_key" && !collection.approval_loading) {
        return { ...base, status: t(i18n)({ message: "Waiting for approval", context: "Local connection status" }), glyph: "attention", attention: true };
      }
      return { ...base, status: t(i18n)`Opening…`, glyph: "connecting", detail: pendingText ?? reasonText(collection.reason) };
    case "moving":
      return { ...base, status: t(i18n)`Changing sync…`, glyph: "connecting", detail: t(i18n)`Apps keep working while the change finishes.` };
    case "unavailable": {
      const offline = collection.reason === "sync_unreachable";
      const waiting = WAITING_REASONS.has(collection.reason ?? "");
      return { ...base, status: t(i18n)`Unavailable`, glyph: offline ? "offline" : waiting ? "idle" : "attention", attention: !offline && !waiting, detail: reasonText(collection.reason) };
    }
    case "failed": {
      // The daemon owns the recovery instructions, including the manual rejoin
      // boundary. Keep its notice intact through the existing status projection.
      const recovery = collection.reason === "adopt_failed" || collection.reason === "sync_revoked"
        ? collection.notices?.find((notice) => notice.code === collection.reason)?.message
        : undefined;
      return { ...base, status: t(i18n)`Stopped`, glyph: "attention", attention: true, detail: t(i18n)`${recovery ?? reasonText(collection.reason) ?? missingOpenReason()} Your files are untouched.` };
    }
    default:
      break;
  }
  const sync = collection.sync;
  if (collection.mode === "local" || !sync) {
    return { ...base, ...(holds > 0
      ? { status: t(i18n)({ message: "Needs review", context: "Local connection status" }), glyph: "attention" as const, attention: true }
      : { status: t(i18n)({ message: "Ready", context: "Local connection status" }) }), detail: holds > 0 ? t(i18n)`${plural(holds, { one: "# file is waiting for you", other: "# files are waiting for you" })}` : undefined };
  }
  const waiting: string[] = [];
  if (pendingText) waiting.push(pendingText);
  if (holds > 0) waiting.push(t(i18n)`${plural(holds, { one: "# file waiting for you", other: "# files waiting for you" })}`);
  if (sync.unresolved > 0) waiting.push(t(i18n)`${plural(sync.unresolved, { one: "# unresolved conflict", other: "# unresolved conflicts" })}`);
  if (sync.last_error) waiting.push(reasonText(sync.last_error) ?? t(i18n)`Sync needs attention.`);
  const review = holds > 0 || sync.unresolved > 0;
  const attention = review || Boolean(sync.last_error);
  // Work in progress and a lost connection come first; "Up to date" only when nothing is left to do.
  const [status, glyph]: [string, StatusGlyphState | undefined] = sync.connection === "connecting" ? [t(i18n)({ message: "Connecting…", context: "Local connection status" }), "connecting"]
    : sync.connection !== "online" ? [t(i18n)({ message: "Offline", context: "Local connection status" }), "offline"]
      : sync.resyncing ? [t(i18n)({ message: "Catching up…", context: "Local connection status" }), "connecting"]
        : sync.pending > 0 ? [t(i18n)({ message: "Syncing…", context: "Local connection status" }), "connecting"]
          : review ? [t(i18n)({ message: "Needs review", context: "Local connection status" }), "attention"]
            : sync.last_error ? [t(i18n)({ message: "Needs attention", context: "Local connection status" }), "attention"]
              : [t(i18n)({ message: "Up to date", context: "Local connection status" }), undefined];
  return { ...base, status, ...(glyph && { glyph }), attention, detail: waiting.join(" · ") || undefined };
}

interface EntryLike {
  grant: string;
  collection: string;
  app_id: string;
  app_name: string;
  state: "active" | "pending_approval" | "denied" | "revoked_locally";
  acknowledged: boolean;
}

export interface AccessGroups<T extends EntryLike> {
  /** Waiting for this computer's approval (the "require approval" setting). */
  pending: T[];
  /** Served apps, grouped by app, newest notice first. */
  apps: Array<{ appId: string; appName: string; grants: T[]; unacknowledged: number }>;
  /** Declined or revoked on this computer; they stay refused. */
  refused: T[];
  /** Badge count: decisions plus new-access notices. */
  attention: number;
}

export function groupAccess<T extends EntryLike>(entries: T[]): AccessGroups<T> {
  const pending = entries.filter((entry) => entry.state === "pending_approval");
  const refused = entries.filter((entry) => entry.state === "denied" || entry.state === "revoked_locally");
  const byApp = new Map<string, { appId: string; appName: string; grants: T[]; unacknowledged: number }>();
  for (const entry of entries.filter((candidate) => candidate.state === "active")) {
    const group = byApp.get(entry.app_id) ?? { appId: entry.app_id, appName: entry.app_name, grants: [], unacknowledged: 0 };
    group.grants.push(entry);
    if (!entry.acknowledged) group.unacknowledged += 1;
    byApp.set(entry.app_id, group);
  }
  const apps = [...byApp.values()].sort((a, b) =>
    (b.unacknowledged > 0 ? 1 : 0) - (a.unacknowledged > 0 ? 1 : 0) || a.appName.localeCompare(b.appName));
  return {
    pending,
    apps,
    refused,
    attention: pending.length + apps.reduce((count, app) => count + app.unacknowledged, 0)
  };
}

/** Translate the shared capability vocabulary once per locale revision of the Apps view. */
export function createCapabilityFormatter() {
  const phrases: Record<string, string> = {
    read: t(i18n)({ message: "read records", context: "Local connection status" }),
    write: t(i18n)({ message: "create and edit records", context: "Local connection status" }),
    delete: t(i18n)({ message: "delete records", context: "Local connection status" }),
    schema: t(i18n)({ message: "change record types", context: "Local connection status" }),
    views: t(i18n)({ message: "save views", context: "Local connection status" }),
    files: t(i18n)({ message: "read and add files", context: "Local connection status" }),
    timers: t(i18n)({ message: "set reminders", context: "Local connection status" })
  };
  return (capabilities: readonly string[]): string => {
    const parts = capabilities.map((capability) => phrases[capability] ?? capability.replaceAll("_", " "));
    if (parts.length === 0) return t(i18n)({ message: "do nothing yet", context: "Local connection status" });
    return parts.length === 1 ? parts[0] : t(i18n)`${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  };
}

/** A device kind (`desktop`, `mobile`, ...) as people say it. */
export function deviceLabel(kind: string): string {
  return kind === "desktop" ? "computer" : kind === "mobile" ? "phone" : "device";
}

/** A six-digit approval code in two groups, preserving leading zeros. */
export function groupedApprovalCode(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

/** A key fingerprint in groups of four, for comparing by eye. */
export function groupedFingerprint(fingerprint: string): string {
  return fingerprint.replace(/(.{4})(?=.)/gu, "$1 ");
}

interface ActivityLike {
  kind: string;
  collection_name?: string;
  app_name?: string;
  detail?: string;
}

/** One activity entry as a sentence. Unknown kinds are shown as they are. */
export function describeActivity(entry: ActivityLike): string {
  const collection = entry.collection_name ?? t(i18n)({ message: "a collection", context: "Local connection status" });
  const app = entry.app_name ?? t(i18n)({ message: "An app", context: "Local connection status" });
  switch (entry.kind) {
    case "collection_added": return t(i18n)`${collection} was added`;
    case "collection_removed": return t(i18n)`${collection} was removed (its files were not touched)`;
    case "collection_updated": return t(i18n)`${collection} was renamed or described`;
    case "collection_paused": return t(i18n)`${collection} was paused`;
    case "collection_resumed": return t(i18n)`${collection} was resumed`;
    case "collection_joined": return t(i18n)`${collection} was joined from your account`;
    case "collection_taken_over": return t(i18n)`${collection} moved here from mdbase Connect (its files were not touched)`;
    case "sync_enabled": return t(i18n)`${collection} now syncs${entry.detail === "synced_e2e" ? " privately" : ""}`;
    case "app_connected": return t(i18n)`${app} can now use ${collection}`;
    case "app_requested": return t(i18n)`${app} asked to use ${collection}`;
    case "app_approved": return t(i18n)`You approved ${app} for ${collection}`;
    case "app_declined": return t(i18n)`You declined ${app} for ${collection}`;
    case "app_revoked": return t(i18n)`You revoked ${app} on ${collection}`;
    case "app_revoked_in_account": return t(i18n)`${app} lost access to ${collection} in your account`;
    case "signed_in": return t(i18n)`This computer signed in`;
    case "signed_out": return t(i18n)`This computer signed out`;
    case "computer_renamed": return t(i18n)`This computer is now called ${entry.detail ?? "something new"}`;
    default: return entry.kind.replaceAll("_", " ");
  }
}
