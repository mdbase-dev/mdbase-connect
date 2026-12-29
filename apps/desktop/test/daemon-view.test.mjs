import assert from "node:assert/strict";
import test from "node:test";
import { accountProblemText, createCapabilityFormatter, cloudSetting, describeActivity, groupAccess, presentCollection, presentConnection } from "../src/renderer/daemon-view.mts";

test("connection: unknown, stopped, signed out, signing in and online are distinct", () => {
  assert.equal(presentConnection(null, false).dot, "connecting");
  assert.equal(presentConnection(null, true).label, "mdbase is not running");
  assert.equal(presentConnection({ account: { signed_in: false, online: false } }, true).label, "Not signed in");
  assert.equal(presentConnection({ account: { signed_in: false, online: false, pairing: "https://x" } }, true).label, "Waiting for sign-in approval");
  assert.equal(presentConnection({ account: { signed_in: true, online: true } }, true).dot, "connected");
});

test("connection: an account problem is explained in plain words, never as a code", () => {
  const failing = presentConnection({ account: { signed_in: true, online: false, last_error: "device_registration_failed" } }, true);
  assert.equal(failing.dot, "danger");
  assert.match(failing.detail, /keeps trying/);
  const online = presentConnection({ account: { signed_in: true, online: true, last_error: "device_registration_failed" } }, true);
  assert.equal(online.dot, "connected");
  assert.match(online.detail, /could not register this computer/);
  assert.equal(presentConnection({ account: { signed_in: true, online: true } }, true).detail, undefined);
  assert.doesNotMatch(accountProblemText("some_new_reason"), /_/);
  assert.equal(accountProblemText(null), undefined);
});

test("collection status does not present unfamiliar daemon reason codes as copy", () => {
  assert.equal(presentCollection({ mode: "local", state: "unavailable", reason: "unmapped_reason" }).detail, undefined);
  const sync = { pending: 0, holds: 0, unresolved: 0, connection: "offline", last_error: "transport_reset" };
  assert.equal(presentCollection({ mode: "synced", state: "ready", sync }).detail, "Sync needs attention.");
});

test("account: sign-in and Settings read the account from the same status response", () => {
  assert.deepEqual(cloudSetting({ account: { signed_in: true, online: true, server: "https://connect.example", computer_name: "Desk" } }), {
    configured: true, serverUrl: "https://connect.example", online: true, pairing: null, lastError: null, computerName: "Desk"
  });
  assert.deepEqual(cloudSetting({ readiness: { binary_version: "0.2.1" }, account: { signed_in: true, online: true, sync_minimum_version: "0.2.2" } }).syncVersions, { daemon: "0.2.1", minimum: "0.2.2" });
  assert.deepEqual(cloudSetting({ account: { signed_in: false, online: false, pairing: "https://connect.example/pair", last_error: "sign_in_expired" } }), {
    configured: false, serverUrl: null, online: false, pairing: "https://connect.example/pair", lastError: "sign_in_expired", computerName: null
  });
});

test("collections: sync is offered only for a ready local collection; waiting work is never shown as up to date", () => {
  const local = presentCollection({ mode: "local", state: "ready" });
  assert.deepEqual([local.canEnableSync, local.status], [true, "Ready"]);
  assert.equal("canDisableSync" in local, false);
  assert.equal(presentCollection({ mode: "local", state: "opening" }).canEnableSync, false);
  const busy = presentCollection({ mode: "synced_e2e", state: "ready", sync: { pending: 2, holds: 1, unresolved: 0, connection: "online" } });
  assert.equal(busy.status, "Syncing…");
  assert.match(busy.detail, /2 changes to sync · 1 file waiting/);
  assert.equal(busy.canEnableSync, false);
  assert.match(presentCollection({ mode: "local", state: "failed", reason: "folder_missing" }).detail, /files are untouched/);
  assert.match(presentCollection({ mode: "local", state: "unavailable", reason: "old_connector_running" }).detail, /old mdbase Connect is running/);
  const turningOn = presentCollection({ mode: "local", state: "paused", reason: "private_sync_pending" });
  assert.equal(turningOn.status, "Turning on Private sync…");
  assert.match(turningOn.detail, /finishes this on its own; your files are untouched/);
  assert.equal(presentCollection({ mode: "local", state: "paused" }).status, "Paused");
});

test("collections: up to date means nothing is left to do, and unfinished setup is not shown as synced", () => {
  const online = { pending: 0, holds: 0, unresolved: 0, connection: "online" };
  const synced = (sync, rest) => presentCollection({ mode: "synced", state: "ready", sync: { ...online, ...sync }, ...rest });
  const summary = ({ status, glyph, attention }) => [status, glyph, attention];
  assert.deepEqual(summary(synced({})), ["Up to date", undefined, false]);
  const behind = { confirmed_through: 10, head_known: 12 };
  assert.deepEqual(summary(synced(behind)), ["Catching up…", "connecting", false]);
  assert.equal(synced({ ...behind, pending: 2 }).detail, "2 changes to sync");
  assert.deepEqual(summary(synced({ ...behind, connection: "offline" })), ["Offline", "offline", false]);
  assert.equal(synced({ ...behind, confirmed_through: 12 }).status, "Up to date");
  assert.deepEqual(summary(synced({ holds: 2 })), ["Needs review", "attention", true]);
  assert.deepEqual(summary(synced({ last_error: "quota_exceeded" })), ["Needs attention", "attention", true]);
  assert.deepEqual(summary(synced({ resyncing: true })), ["Catching up…", "connecting", false]);
  assert.deepEqual(summary(synced({ resyncing: true, connection: "offline" })), ["Offline", "offline", false]);
  const adopting = synced({ pending: 868, resyncing: true }, { state: "opening", reason: "adopting" });
  assert.deepEqual(summary(adopting), ["Turning on sync…", "connecting", false]);
  assert.equal(adopting.mode, undefined, "not called Synced before sync is on");
  assert.match(adopting.detail, /^868 changes to sync · Uploading the files in the folder\. Apps can use this collection when it finishes\.$/);
  const waiting = { state: "opening", sync: { ...online, last_error: "waiting_for_key" } };
  assert.equal(presentCollection({ mode: "synced_e2e", ...waiting }).status, "Waiting for approval");
  assert.equal(presentCollection({ mode: "synced_e2e", ...waiting, approval_loading: true }).status, "Opening…");
  assert.deepEqual(summary(presentCollection({ mode: "synced", state: "unavailable", reason: "sync_unreachable" })), ["Unavailable", "offline", false]);
  assert.equal(presentCollection({ mode: "local", state: "unavailable", reason: "folder_missing" }).attention, true);
});

test("collections: nothing is claimed about a collection while mdbase is not running", () => {
  const view = presentCollection({ mode: "synced", state: "paused", sync: { pending: 0, holds: 2, unresolved: 0, connection: "online" } }, false);
  assert.deepEqual([view.status, view.detail, view.canResume, view.canEnableSync, view.holds, view.attention], ["Not running", undefined, false, false, 0, false]);
});

test("collections: a paused local source offers an explicit file recheck, not sync", () => {
  const paused = presentCollection({ mode: "local", state: "paused" });
  assert.equal(paused.canResume, true);
  assert.equal(paused.canEnableSync, false);
  assert.equal(paused.detail, "Apps cannot use it until you resume it.");
  const refused = presentCollection({ mode: "local", state: "paused", notices: [{ code: "resource_ingest_deferred", message: "Awaiting resource ingestion." }] });
  assert.equal(refused.detail, "Resume this collection to check its files before turning on sync.");
  assert.equal(presentCollection({ mode: "local", state: "ready" }).canResume, false);
  assert.equal(presentCollection({ mode: "synced", state: "paused" }).canResume, true);
});

test("collections: automatic Private sync setup and deleted collections do not offer Resume", () => {
  for (const reason of ["private_sync_pending", "collection_deleted"]) {
    assert.equal(presentCollection({ mode: "local", state: "paused", reason }).canResume, false);
  }
});

test("collections: only a sync consistency stop or a storage fault offers Resume among failed collections", () => {
  assert.equal(presentCollection({ mode: "synced", state: "failed", reason: "sync_integrity" }).canResume, true);
  assert.equal(presentCollection({ mode: "synced", state: "failed", reason: "storage_fault" }).canResume, true);
  for (const reason of ["sync_revoked", "collection_deleted", "upgrade_required", "open_failed"]) {
    assert.equal(presentCollection({ mode: "synced", state: "failed", reason }).canResume, false);
  }
});

test("connection follows collection outages even while the account relay is online", () => {
  const account = { signed_in: true, online: true };
  const collection = { mode: "synced", state: "opening", sync: { pending: 1, holds: 0, unresolved: 0, connection: "offline" } };
  assert.equal(presentConnection({ account, collections: [collection] }, true).label, "Offline");
  assert.equal(presentConnection({ account, collections: [{ ...collection, sync: { ...collection.sync, connection: "connecting" } }] }, true).dot, "connecting");
  assert.equal(presentConnection({ account, collections: [{ ...collection, state: "paused" }] }, true).dot, "connected");
  assert.equal(presentConnection({ account, collections: [{ ...collection, mode: "local" }] }, true).dot, "connected");
  assert.equal(presentConnection({ account, collections: [{ ...collection, state: "failed" }] }, true).dot, "connected");
  assert.equal(presentConnection({ account, collections: [{ ...collection, sync: { ...collection.sync, connection: "online" } }] }, true).dot, "connected");
  assert.equal(presentConnection({ account, collections: [{ ...collection, state: "syncing" }] }, true).label, "Offline");
});

test("a daemon-reported syncing collection shows its transfer, never up to date (#1122)", () => {
  const syncing = presentCollection({ mode: "synced", state: "syncing", sync: { pending: 1, holds: 0, unresolved: 0, connection: "online" } });
  assert.deepEqual([syncing.status, syncing.canEnableSync, syncing.paused], ["Syncing…", false, false]);
  assert.match(syncing.detail, /1 change to sync/);
});

test("clock problems have an actionable explanation", () => {
  const status = { account: { signed_in: true, online: false, last_error: "system_clock_wrong" }, collections: [{ mode: "local", state: "ready" }] };
  assert.match(presentConnection(status, true).detail, /system clock looks wrong/);
  assert.equal(presentCollection(status.collections[0]).detail, undefined);
});

test("access: pending, served-by-app and refused are separated; badge counts decisions and new notices", () => {
  const entry = (grant, app, state, acknowledged = true) => ({ grant, collection: "c", app_id: app, app_name: app, state, acknowledged });
  const groups = groupAccess([
    entry("1", "Reader", "active", false), entry("2", "Reader", "active"), entry("3", "Planner", "pending_approval"),
    entry("4", "Old", "revoked_locally"), entry("5", "Tasks", "active")
  ]);
  assert.deepEqual(groups.pending.map((e) => e.grant), ["3"]);
  assert.deepEqual(groups.apps.map((a) => [a.appName, a.grants.length]), [["Reader", 2], ["Tasks", 1]]);
  assert.deepEqual(groups.refused.map((e) => e.grant), ["4"]);
  assert.equal(groups.attention, 2);
});

test("capability copy uses record vocabulary without merging distinct scopes", () => {
  const capabilityPhrase = createCapabilityFormatter();
  assert.equal(capabilityPhrase(["read", "write"]), "read records and create and edit records");
  assert.equal(capabilityPhrase(["schema"]), "change record types");
  assert.equal(capabilityPhrase(["delete"]), "delete records");
  assert.equal(capabilityPhrase(["views"]), "save views");
  assert.equal(capabilityPhrase(["files"]), "read and add files");
  assert.equal(capabilityPhrase(["timers"]), "set reminders");
  assert.equal(capabilityPhrase([]), "do nothing yet");
  assert.equal(capabilityPhrase(["future_action"]), "future action");
  assert.equal(capabilityPhrase(["write", "future_action", "write"]), "create and edit records, future action and create and edit records");
});

test("activity reads as sentences and never hides an unknown kind", () => {
  assert.equal(describeActivity({ kind: "sync_enabled", collection_name: "Notes", detail: "synced_e2e" }), "Notes now syncs privately");
  assert.equal(describeActivity({ kind: "app_revoked", app_name: "Reader", collection_name: "Notes" }), "You revoked Reader on Notes");
  assert.equal(describeActivity({ kind: "collection_taken_over", collection_name: "Notes" }), "Notes moved here from mdbase Connect (its files were not touched)");
  assert.equal(describeActivity({ kind: "files_held" }), "files held");
});

test("deleted collections explain the terminal state and local removal", () => {
  const view = presentCollection({ mode: "synced", state: "failed", reason: "collection_deleted",
    sync: { pending: 3, holds: 0, unresolved: 0, connection: "offline", resyncing: true } });
  assert.equal(view.status, "Collection deleted");
  assert.equal(view.mode, "Sync stopped");
  assert.match(view.detail, /deleted by its owner/);
  assert.match(view.detail, /local files are untouched/);
  assert.match(view.detail, /Remove/);
  assert.equal(view.canEnableSync, false);
  assert.equal("canDisableSync" in view, false);
});

test("a collection left stopped by a storage fault is explained without the CLI command", () => {
  const message = "Sync stopped: this collection's storage on this computer failed the same way after 3 automatic reopens (apply_durability_unknown: store i/o: disk full). Check this computer's disk, free space and keychain, then run `mdbase collection resume c1`.";
  const view = presentCollection({ mode: "synced_e2e", state: "failed", reason: "storage_fault", notices: [{ code: "storage_fault", message }] });
  assert.equal(view.status, "Stopped");
  assert.equal(view.canResume, true);
  assert.match(view.detail, /storage on this computer kept failing\. Check the disk, free space and keychain, then choose Resume\. Your files are untouched\./);
  assert.doesNotMatch(view.detail, /mdbase collection resume/);
});

test("revoked collection shows manual recovery even with stale connecting telemetry", () => {
  const view = presentCollection({ mode: "synced", state: "failed", reason: "sync_revoked",
    notices: [{ code: "sync_revoked", message: "This computer was removed from this collection and can no longer sync it. To rejoin, use a new device identity in a separate mdbase profile (--state-dir), sign in, and join the collection into a new empty folder. Local edits held in this folder are kept for you to copy across. Keep this folder and the old profile until you have copied your edits." }],
    sync: { pending: 19, holds: 19, unresolved: 0, connection: "connecting", resyncing: true } });
  assert.equal(view.status, "Stopped");
  assert.equal(view.canEnableSync, false);
  assert.match(view.detail, /was removed from this collection and can no longer sync it/);
  assert.match(view.detail, /new empty folder/);
  assert.match(view.detail, /Local edits held in this folder are kept/);
  assert.match(view.detail, /separate mdbase profile/);
  assert.equal(view.holds, 19);
});

test("a terminal folder size notice replaces the generic adoption retry prompt", () => {
  const message = "This folder exceeds the initial snapshot reference limit.";
  const view = presentCollection({ mode: "synced", state: "failed", reason: "adopt_failed",
    notices: [{ code: "adopt_failed", message }] });
  assert.ok(view.detail.includes(message));
  assert.doesNotMatch(view.detail, /again/i);
});
