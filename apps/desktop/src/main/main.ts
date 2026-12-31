import { createNativeLocale } from "./i18n";
import { isLocale, type I18nRuntime } from "@mdbase-dev/i18n";
import { t, msg } from "@lingui/core/macro";
import { i18n } from "@mdbase-dev/ui/i18n";
import {
  app,
  autoUpdater,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  shell,
  Tray
} from "electron";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hostname } from "node:os";
import { launchUrl, linuxDefaultBrowser, openApp, startDetached, type DefaultBrowser } from "./app-launcher";
import { checkApprovalUrl, startBrowserSignIn } from "./approval-url";
import { BootGate } from "./boot-gate";
import { DaemonCli, type DaemonProfile } from "./daemon-cli";
import { DaemonControlError } from "./daemon-client";
import { resolveDaemonRuntime, type DaemonRuntime } from "./daemon-runtime";
import { DaemonSession, healthLabel } from "./daemon-session";
import { DirectDaemon } from "./direct-daemon";
import { routeForDeepLink, shouldRegisterDeepLinks } from "./deep-link";
import { buildEditorUrl } from "./editor-url";
import { guardDesktopProcessOutput } from "./process-output";
import { isTrustedSender } from "./ipc-trust";
import { PendingDevicePoll } from "./pending-device-poll";
import { createTrayImage } from "./tray-image";
import { bloodPreview } from "./release-source";
import { appUpdateBackend, type ElectronUpdateBackend } from "./electron-update-backend";
import { ensureBundledDaemon } from "./next-daemon";
import { UpdateCoordinator } from "./update-coordinator";
import { updateActions } from "./update-actions";
import { REPORTED_PHASES, reportUpdates } from "./update-report";
import { removeOldRuntimeCopies, UpdateStateStore } from "./update-state";
import { registerUpdateTimer } from "./background-update";
import { UPDATE_SWITCH } from "./display-platform";

guardDesktopProcessOutput();

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let nativeLocale: I18nRuntime;
let bootGate: BootGate;
let startupFailed = false;
let runtime: DaemonRuntime | null = null;
let profile: DaemonProfile | null = null;
let session: DaemonSession | null = null;
let directDaemon: DirectDaemon | null = null;
let stoppingDirectDaemon = false;
let cli: DaemonCli | null = null;
let quitting = false;
let updateStore: UpdateStateStore;
let updater: UpdateCoordinator;
let updateBackend: ElectronUpdateBackend;
/** The background update timer is registered (`background-update.ts`). */
let backgroundUpdates = false;
let reportedStatus: { phase?: string; checkedAt?: string } = {};

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) app.quit();

autoUpdater.on("before-quit-for-update", () => {
  quitting = true;
});

async function openLocalPath(path: string): Promise<void> {
  const error = await shell.openPath(path);
  if (error) throw new Error(t(i18n)`The folder or file could not be opened. ${error}`);
}

async function registeredCollectionPath(collectionId: unknown): Promise<string> {
  if (typeof collectionId !== "string") throw new Error("Invalid collection ID.");
  const collection = (await requestReadyAgent<Array<{ id: string; root: string }>>(
    "collection.list"
  )).find((candidate) => candidate.id === collectionId);
  if (!collection) throw new Error("That collection is not registered.");
  return collection.root;
}

function daemonCli(): DaemonCli {
  if (!cli) throw new Error("mdbase has not been initialized.");
  return cli;
}

interface AccountInfo {
  signed_in: boolean;
  pairing?: string;
  server?: string;
  environment?: string;
}

async function account(): Promise<AccountInfo> {
  return (await requestReadyAgent<{ account: AccountInfo }>("status")).account;
}

/** Pages are opened only on the control plane this daemon was built for. */
function approvalPolicy(current: AccountInfo) {
  return {
    environment: current.environment,
    allowLoopback: !app.isPackaged && runtime?.isolatedStateDir != null
  };
}

/** The control plane this computer is signed in to, for the account page. */
async function signedInServer(): Promise<string> {
  const current = await account();
  if (!current.signed_in || !current.server) throw new Error(t(i18n)({ message: "Sign in to mdbase on this computer first.", context: "Desktop application" }));
  return checkApprovalUrl(current.server, approvalPolicy(current));
}

/** Only the daemon's own approval page is opened, exactly as it was issued. */
async function openSignInPage(uri: unknown): Promise<string> {
  const href = checkApprovalUrl(uri, approvalPolicy(await account()));
  await shell.openExternal(href);
  return href;
}

async function defaultBrowser(): Promise<DefaultBrowser | null> {
  if (process.platform === "linux") return linuxDefaultBrowser();
  const info = await app.getApplicationInfoForProtocol("https://");
  return { name: info.name, path: info.path };
}

/** An app in its own browser window where the default browser supports it. */
function openAppWindow(url: string): Promise<void> {
  return openApp(url, {
    platform: process.platform,
    defaultBrowser,
    start: startDetached,
    openExternal: (href) => shell.openExternal(href)
  });
}

function daemonSession(): DaemonSession {
  if (!session) throw new Error("mdbase has not been initialized.");
  return session;
}

async function initializeDaemon(): Promise<void> {
  runtime = await resolveDaemonRuntime({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    platform: process.platform,
    env: process.env
  });
  profile = await DaemonCli.discover(runtime.binary, runtime.isolatedStateDir);
  if (quitting) return;
  if (process.platform === "linux" && profile.target === "installed_service") {
    directDaemon = new DirectDaemon(profile.control);
  }
  cli = new DaemonCli(() => runtime!.binary, profile.target, profile.stateDir);
  session = new DaemonSession({
    profile,
    bundled: runtime,
    cli,
    ensureInstalled: () => ensureInstalledDaemon(runtime!, profile!)
  });
  let oldRuntimeCopiesRemoved = false;
  let previousHealth: string | undefined;
  session.subscribe((state) => {
    if (state.phase === "ready" && !oldRuntimeCopiesRemoved) {
      oldRuntimeCopiesRemoved = true;
      removeOldRuntimeCopies(app.getPath("userData"))
        .catch((error) => console.warn("Could not remove the old connector's runtime copies:", error));
    }
    const health = healthLabel(state);
    if (health !== previousHealth) {
      previousHealth = health;
      refreshTrayMenu();
    }
  });
}

/**
 * The installed service runs the daemon this app bundles (the app update delivers
 * it). A bundled version that does not become ready is rolled back to the previous
 * copy and held back until a later app update brings another version.
 */
async function ensureInstalledDaemon(bundled: DaemonRuntime, current: DaemonProfile): Promise<void> {
  const direct = directDaemon;
  const { result, holding } = await ensureBundledDaemon(updateStore, bundled, current.stateDir,
    direct ? (binary, version) => direct.start(binary, version) : undefined);
  updater.setDaemonNotice(holding
    ? msg`mdbase ${bundled.version} did not start on this computer, so mdbase ${result.version} keeps running. The next app update tries again.`
    : null);
}

async function requestReadyAgent<T>(
  method: string,
  params?: unknown,
  timeoutMs = 5_000
): Promise<T> {
  return bootGate.request(() => daemonSession().request<T>(method, params ?? {}, timeoutMs));
}

const RENDERER_FILE = join(__dirname, "../renderer/index.html");
const RENDERER_URL = pathToFileURL(RENDERER_FILE).href;

function trustedIpc(event: Electron.IpcMainInvokeEvent): void {
  if (!isTrustedSender(event, mainWindow, RENDERER_URL)) {
    throw new Error("Untrusted renderer attempted to use the connector API.");
  }
}

async function chooseFolder(title = t(i18n)({ message: "Choose a collection folder", context: "Desktop application" })): Promise<string | null> {
  const options: Electron.OpenDialogOptions = {
    title,
    properties: ["openDirectory", "createDirectory"]
  };
  const result = mainWindow
    ? await dialog.showOpenDialog(mainWindow, options)
    : await dialog.showOpenDialog(options);
  return result.canceled ? null : result.filePaths[0] ?? null;
}

// The folder's mdbase.yaml names an mdbase Connect identity that no Connect on this
// computer manages (a copied folder, or one removed from Connect).
async function confirmLegacyIdentityRemoval(folder?: string): Promise<boolean> {
  const options: Electron.MessageBoxOptions = {
    type: "question",
    buttons: [
      t(i18n)({ message: "Remove and add", context: "Desktop application" }),
      t(i18n)`Cancel`
    ],
    defaultId: 1,
    cancelId: 1,
    message: t(i18n)({ message: "This folder has an old mdbase Connect identity", context: "Desktop application" }),
    detail: folder ? t(i18n)`Reconnect ${folder} as a local collection? This removes its old collection ID from mdbase.yaml. Your notes and attachments stay where they are.` : t(i18n)({
      message: "Its mdbase.yaml has an x-mdbase-connect entry that no mdbase Connect on this computer manages, for example because the folder was copied or removed from Connect. Adding the folder removes that entry and leaves the rest of the file unchanged.",
      context: "Desktop application"
    })
  };
  const result = mainWindow
    ? await dialog.showMessageBox(mainWindow, options)
    : await dialog.showMessageBox(options);
  return result.response === 0;
}

function registerIpc(): void {
  ipcMain.handle("connect:locale:get", (event) => {
    trustedIpc(event);
    return i18n.locale;
  });
  ipcMain.handle("connect:locale:set", async (event, locale: unknown) => {
    trustedIpc(event);
    if (!isLocale(locale)) throw new Error("Unsupported locale.");
    await nativeLocale.selectLocale(locale);
    refreshTrayMenu();
    mainWindow?.webContents.send("connect:update-status", updater.status());
  });
  ipcMain.handle("connect:status", async (event) => {
    trustedIpc(event);
    return requestReadyAgent("status");
  });
  ipcMain.handle("connect:updates:status", (event) => {
    trustedIpc(event);
    return updater.status();
  });
  ipcMain.handle("connect:updates:check", async (event) => {
    trustedIpc(event);
    return bootGate.check(() => updater.check(true));
  });
  let previewUrl: string | null = null;
  ipcMain.handle("connect:updates:blood-preview", async (event) => {
    trustedIpc(event);
    if (!updater.status().early_access || !app.isPackaged) return false;
    previewUrl = await bloodPreview(updateBackend.platformKey).catch(() => null);
    return updater.status().early_access && previewUrl !== null;
  });
  ipcMain.handle("connect:updates:open-blood-preview", async (event) => {
    trustedIpc(event);
    if (updater.status().early_access && previewUrl) await shell.openExternal(previewUrl);
  });
  ipcMain.handle("connect:updates:early-access", async (event, enabled: unknown) => {
    trustedIpc(event);
    if (typeof enabled !== "boolean") throw new Error("Invalid early access setting.");
    const status = await updater.setEarlyAccess(enabled);
    // A release in its early stage can be taken now rather than at the next timer.
    if (enabled) void bootGate.check(() => updater.check()).catch(() => undefined);
    return status;
  });
  ipcMain.handle("connect:updates:install", async (event) => {
    trustedIpc(event);
    return bootGate.install(() => updater.install());
  });
  ipcMain.handle("connect:legacy-folders", async (event) => {
    trustedIpc(event);
    try {
      return await requestReadyAgent("collection.legacy_folders");
    } catch (error) {
      // A held-back daemon can predate folder recovery.
      if (error instanceof DaemonControlError && error.reason === "unknown_method") return { phase: "none" };
      throw error;
    }
  });
  ipcMain.handle("connect:reconnect-folder", async (event, input: unknown, epoch: unknown) => {
    trustedIpc(event);
    const folder = asObject(input, "Invalid folder.");
    if (typeof folder.path !== "string" || !folder.path || typeof folder.id !== "string" || !Number.isSafeInteger(epoch)) {
      throw new Error("Invalid folder.");
    }
    if (!await confirmLegacyIdentityRemoval(folder.path)) return false;
    await requestReadyAgent("collection.recover_legacy_folder", { folder: { path: folder.path, id: folder.id }, epoch }, 60_000);
    return true;
  });
  ipcMain.handle("connect:collections:add", async (event) => {
    trustedIpc(event);
    const path = await chooseFolder(t(i18n)({ message: "Choose a folder to add", context: "Desktop application" }));
    if (!path) return null;
    try {
      return await requestReadyAgent("collection.add", { path }, 60_000);
    } catch (error) {
      if (!(error instanceof DaemonControlError) || error.reason !== "orphaned_legacy_identity") throw error;
      if (!await confirmLegacyIdentityRemoval()) return null;
      return requestReadyAgent("collection.add", { path, remove_legacy_identity: true }, 60_000);
    }
  });
  ipcMain.handle("connect:collections:choose-create", async (event) => {
    trustedIpc(event);
    return chooseFolder(t(i18n)({ message: "Choose where to create the collection folder", context: "Desktop application" }));
  });
  // A new collection is a new, empty folder registered as a local collection.
  ipcMain.handle("connect:collections:create", async (event, input: unknown) => {
    trustedIpc(event);
    const value = asObject(input, "Invalid collection input.");
    const name = collectionName(value.name);
    if (typeof value.parent !== "string" || !value.parent) throw new Error(t(i18n)({ message: "Choose where to create the folder.", context: "Desktop application" }));
    const folder = join(resolve(value.parent), folderName(name));
    try {
      await mkdir(folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(t(i18n)`A folder named "${folderName(name)}" already exists there. Choose another name or use Add existing.`);
      }
      throw error;
    }
    try {
      return await requestReadyAgent("collection.add", { path: folder, name, initialize: true }, 60_000);
    } catch (error) {
      await rm(folder, { recursive: false }).catch(() => undefined);
      throw error;
    }
  });
  ipcMain.handle("connect:collections:remove", async (event, collectionId: unknown) => {
    trustedIpc(event);
    return requestReadyAgent("collection.remove", { collection: collectionIdOf(collectionId) }, 30_000);
  });
  ipcMain.handle("connect:collections:set-enabled", async (event, input: unknown) => {
    trustedIpc(event);
    const value = asObject(input, "Invalid collection input.");
    if (typeof value.enabled !== "boolean") throw new Error("Invalid collection input.");
    return requestReadyAgent(value.enabled ? "collection.resume" : "collection.pause",
      { collection: collectionIdOf(value.collectionId) }, 30_000);
  });
  ipcMain.handle("connect:collections:update", async (event, input: unknown) => {
    trustedIpc(event);
    const value = asObject(input, "Invalid collection input.");
    const params: Record<string, string> = { collection: collectionIdOf(value.collectionId) };
    for (const key of ["name", "description"] as const) {
      if (value[key] === undefined) continue;
      if (typeof value[key] !== "string") throw new Error("Invalid collection input.");
      params[key] = value[key] as string;
    }
    return requestReadyAgent("collection.update", params);
  });
  ipcMain.handle("connect:collections:timezone", async (event, collectionId: unknown, timezone: unknown) => {
    trustedIpc(event);
    if (timezone !== undefined && (typeof timezone !== "string" || timezone.length > 100)) {
      throw new Error("Invalid collection time zone input.");
    }
    return requestReadyAgent("collection.timezone", { collection: collectionIdOf(collectionId), timezone }, 25_000);
  });
  // Privileged (it moves the log to mdbase): through the CLI.
  ipcMain.handle("connect:collections:sync-enable", async (event, input: unknown) => {
    trustedIpc(event);
    const value = asObject(input, "Invalid sync input.");
    const mode = value.mode;
    if (mode !== "private" && mode !== "cloud-copy") throw new Error(t(i18n)({ message: "Choose how to sync.", context: "Desktop application" }));
    return bootGate.request(() => daemonCli().run([
      "sync", "enable", collectionIdOf(value.collectionId), "--mode", mode
    ], 600_000));
  });
  ipcMain.handle("connect:collections:mode-status", async (event, collectionId: unknown) => {
    trustedIpc(event);
    return bootGate.request(() => daemonCli().run(["sync", "mode-status", collectionIdOf(collectionId)]));
  });
  ipcMain.handle("connect:collections:mode-change", async (event, input: unknown) => {
    trustedIpc(event);
    const value = asObject(input, "Invalid mode input.");
    const options = value.options === undefined ? {} : asObject(value.options, "Invalid mode options.");
    const cancel = options.cancel === true;
    const targetMode = value.targetMode;
    if (
      (options.cancel !== undefined && typeof options.cancel !== "boolean")
      || (targetMode !== undefined && targetMode !== "private" && targetMode !== "cloud_copy")
      || (!cancel && targetMode === undefined)
    ) throw new Error("Invalid mode input.");
    const args = ["sync", "mode", collectionIdOf(value.collectionId)];
    if (targetMode !== undefined) args.push(targetMode === "private" ? "private" : "cloud-copy");
    if (cancel) args.push("--cancel");
    // Outlasts the CLI's own bound: the on-screen confirmation, then the switch's requests.
    return bootGate.request(() => daemonCli().run(args, 300_000));
  });
  ipcMain.handle("connect:collections:sync-files", async (event, collectionId: unknown) => {
    trustedIpc(event);
    return requestReadyAgent("sync.files", { collection: collectionIdOf(collectionId) }, 15_000);
  });
  // Privileged (it changes what every device syncs): through the CLI.
  ipcMain.handle("connect:collections:sync-files-set", async (event, input: unknown) => {
    trustedIpc(event);
    const value = asObject(input, "Invalid file settings.");
    const include = value.include;
    const exclude = value.exclude;
    const maxSize = value.max_size;
    if (!Array.isArray(include) || !include.every((c) => typeof c === "string" && FILE_CLASSES.has(c))
      || !Array.isArray(exclude) || !exclude.every((f) => typeof f === "string" && f.trim() !== "")
      || (maxSize !== undefined && (!Number.isSafeInteger(maxSize) || (maxSize as number) <= 0))) {
      throw new Error("Invalid file settings.");
    }
    return bootGate.request(() => daemonCli().run([
      "sync", "files", collectionIdOf(value.collectionId), "--set", `--types=${include.join(",")}`,
      ...exclude.map((folder) => `--exclude=${folder}`),
      ...(maxSize === undefined ? [] : [`--max-size=${maxSize}`])
    ], 120_000));
  });
  ipcMain.handle("connect:collections:holds", async (event, collectionId: unknown) => {
    trustedIpc(event);
    return requestReadyAgent("collection.holds", { collection: collectionIdOf(collectionId) }, 15_000);
  });
  ipcMain.handle("connect:collections:resolve-hold", async (event, input: unknown) => {
    trustedIpc(event);
    const value = asObject(input, "Invalid hold input.");
    if (typeof value.id !== "string" || !["keep_mine", "take_theirs", "keep_both", "delete"].includes(value.how as string)) {
      throw new Error("Invalid hold input.");
    }
    if (typeof value.revision !== "string" || !/^[0-9a-f]{64}$/.test(value.revision)) {
      throw new Error("Reload the file list with an updated mdbase daemon before choosing.");
    }
    return requestReadyAgent("collection.resolve_hold",
      { collection: collectionIdOf(value.collectionId), id: value.id, how: value.how, if_revision: value.revision }, 30_000);
  });
  ipcMain.handle("connect:collections:open-folder", async (event, collectionId: unknown) => {
    trustedIpc(event);
    return openLocalPath(await registeredCollectionPath(collectionId));
  });
  ipcMain.handle("connect:editor:open", async (event, collectionId: unknown) => {
    trustedIpc(event);
    return openAppWindow(buildEditorUrl(collectionId));
  });
  ipcMain.handle("connect:apps:list", async (event) => {
    trustedIpc(event);
    return requestReadyAgent("account.applications", {}, 20_000);
  });
  ipcMain.handle("connect:apps:open", async (event, url: unknown) => {
    trustedIpc(event);
    return openAppWindow(launchUrl(url, !app.isPackaged));
  });
  ipcMain.handle("connect:startup:get", async (event) => {
    trustedIpc(event);
    return getLaunchAtLogin();
  });
  ipcMain.handle("connect:startup:set", async (event, enabled: unknown) => {
    trustedIpc(event);
    if (typeof enabled !== "boolean") throw new Error("Invalid startup setting.");
    return setLaunchAtLogin(enabled);
  });
  ipcMain.handle("connect:account:open", async (event) => {
    trustedIpc(event);
    await shell.openExternal(new URL("/account", await signedInServer()).href);
  });
  // `account.sign_in` is privileged, so it runs through the CLI; with --json it
  // returns the approval page without opening it, and the app opens it here.
  ipcMain.handle("connect:account:sign-in", async (event) => {
    trustedIpc(event);
    return startBrowserSignIn(
      () => bootGate.request(() => daemonCli().run(["account", "sign-in"], 30_000)),
      openSignInPage
    );
  });
  ipcMain.handle("connect:account:reopen-sign-in", async (event) => {
    trustedIpc(event);
    await openSignInPage((await account()).pairing);
  });
  ipcMain.handle("connect:account:sign-out", async (event) => {
    trustedIpc(event);
    await bootGate.request(() => daemonCli().run(["account", "sign-out"], 30_000));
  });
  ipcMain.handle("connect:account:rename", async (event, name: unknown) => {
    trustedIpc(event);
    if (typeof name !== "string") throw new Error(t(i18n)({ message: "Enter a name for this computer.", context: "Desktop application" }));
    return requestReadyAgent("account.rename", { name }, 30_000);
  });
  ipcMain.handle("connect:activity:list", async (event) => {
    trustedIpc(event);
    return requestReadyAgent("activity.list", { limit: 100 });
  });
  ipcMain.handle("connect:access:list", async (event) => {
    trustedIpc(event);
    return requestReadyAgent("access.list");
  });
  // Approve and acknowledge are privileged: the CLI authenticates them, and the
  // daemon still asks on this computer's screen before approving. `--yes` only
  // skips the CLI's terminal prompt, which an app cannot answer.
  ipcMain.handle("connect:access:approve", async (event, grant: unknown) => {
    trustedIpc(event);
    return bootGate.request(() => daemonCli().run(["--yes", "access", "approve", grantIdOf(grant)], 180_000));
  });
  ipcMain.handle("connect:access:ack", async (event, grant: unknown) => {
    trustedIpc(event);
    return bootGate.request(() => daemonCli().run(["access", "ack", grantIdOf(grant)], 30_000));
  });
  ipcMain.handle("connect:access:deny", async (event, grant: unknown) => {
    trustedIpc(event);
    return requestReadyAgent("access.deny", { grant: grantIdOf(grant) }, 10_000);
  });
  ipcMain.handle("connect:access:revoke", async (event, grant: unknown) => {
    trustedIpc(event);
    return requestReadyAgent("access.revoke", { grant: grantIdOf(grant) }, 10_000);
  });
  // Other computers asking to open a Private collection. Allowing hands over the
  // collection key, so listing and allowing are privileged and go through the
  // CLI; denying only narrows access. Allowing answers once the other computer
  // has answered and holds the key (up to a few minutes).
  ipcMain.handle("connect:devices:pending", async (event) => {
    trustedIpc(event);
    return pendingDevices.read();
  });
  ipcMain.handle("connect:devices:approve", async (event, input: unknown) => {
    trustedIpc(event);
    const value = asObject(input, "Invalid approval.");
    const sas = value.sas;
    if (typeof sas !== "string" || !/^[0-9]{6}$/u.test(sas)) throw new Error(t(i18n)`Check the verification code before allowing.`);
    return bootGate.request(() => daemonCli().run([
      "device", "approve", deviceIdOf(value.device), collectionIdOf(value.collectionId),
      "--checked-code", sas
    ], 250_000)).finally(() => pendingDevices.invalidate());
  });
  ipcMain.handle("connect:devices:ask-again", async (event, id: unknown) => {
    trustedIpc(event);
    const collection = collectionIdOf(id);
    return bootGate.request(() => daemonCli().run(["device", "ask-again", collection], 30_000));
  });
  ipcMain.handle("connect:devices:reject", async (event, input: unknown) => {
    trustedIpc(event);
    const value = asObject(input, "Invalid request.");
    return requestReadyAgent("device.reject", {
      collection: collectionIdOf(value.collectionId),
      device: deviceIdOf(value.device)
    }, 30_000).finally(() => pendingDevices.invalidate());
  });
  ipcMain.handle("connect:settings:get", async (event) => {
    trustedIpc(event);
    return requestReadyAgent("settings.get");
  });
  ipcMain.handle("connect:settings:require-approval", async (event, on: unknown) => {
    trustedIpc(event);
    if (typeof on !== "boolean") throw new Error("Invalid setting.");
    return bootGate.request(() => daemonCli().run(
      ["--yes", "settings", "--require-approval", on ? "on" : "off"], 180_000
    ));
  });
}

const FILE_CLASSES = new Set(["image", "audio", "video", "pdf", "other"]);

function collectionIdOf(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f-]{32,36}$/iu.test(value)) throw new Error("Invalid collection ID.");
  return value;
}

function deviceIdOf(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9A-Za-z_-]{1,128}$/u.test(value)) throw new Error("Invalid device ID.");
  return value;
}

interface PendingDeviceEntry { collection: string; collection_name: string; device: string; name?: string; kind: string }

// Each read spawns the CLI and may take longer than several renderer ticks.
const pendingDevices = new PendingDevicePoll(async () => {
  try {
    return await bootGate.request(() => daemonCli().run<PendingDeviceEntry[]>(["device", "pending"], 30_000));
  } catch (error) {
    // A daemon without device approval yet has nothing to show.
    if (error instanceof DaemonControlError && error.reason === "not_implemented") return [];
    throw error;
  }
}, 20_000);

function grantIdOf(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f-]{32,36}$/iu.test(value)) throw new Error("Invalid grant ID.");
  return value;
}

function collectionName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || [...name].length > 100) throw new Error(t(i18n)({ message: "Collection name must be between 1 and 100 characters.", context: "Desktop application" }));
  return name;
}

/** A portable folder name from a collection name. */
function folderName(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, " ").replace(/\s+/gu, " ").trim().replace(/[. ]+$/u, "");
  return cleaned || "Collection";
}

function asObject(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}



function registerDeepLinks(): void {
  // The Store package declares the protocol in its manifest.
  if (process.windowsStore || !shouldRegisterDeepLinks()) return;
  if (process.defaultApp && process.argv[1]) {
    app.setAsDefaultProtocolClient("mdbase-connect", process.execPath, [resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient("mdbase-connect");
  }
}

function handleDeepLink(value: string | undefined): void {
  const route = routeForDeepLink(value);
  if (route) showRoute(route);
}

function showRoute(route: string): void {
  mainWindow?.show();
  mainWindow?.focus();
  const send = () => mainWindow?.webContents.send("connect:navigate", route);
  if (mainWindow?.webContents.isLoading()) mainWindow.webContents.once("did-finish-load", send);
  else send();
}

async function getLaunchAtLogin(): Promise<{ enabled: boolean; available: boolean }> {
  // A registry login item would point at a versioned WindowsApps path.
  if (!app.isPackaged || process.windowsStore) return { enabled: false, available: false };
  if (process.platform === "linux") {
    const path = join(app.getPath("appData"), "autostart", "mdbase-connect.desktop");
    try {
      await stat(path);
      return { enabled: true, available: true };
    } catch {
      return { enabled: false, available: true };
    }
  }
  return { enabled: app.getLoginItemSettings().openAtLogin, available: true };
}

async function setLaunchAtLogin(enabled: boolean): Promise<{ enabled: boolean; available: boolean }> {
  if (!app.isPackaged || process.windowsStore) return { enabled: false, available: false };
  if (process.platform === "linux") {
    const directory = join(app.getPath("appData"), "autostart");
    const path = join(directory, "mdbase-connect.desktop");
    if (enabled) {
      await mkdir(directory, { recursive: true });
      const executable = app.getPath("exe").replaceAll('"', '\\"');
      await writeFile(
        path,
        `[Desktop Entry]\nType=Application\nName=mdbase connect\nExec="${executable}" --hidden\nX-GNOME-Autostart-enabled=true\n`,
        { mode: 0o600 }
      );
    } else {
      await rm(path, { force: true });
    }
  } else {
    app.setLoginItemSettings({ openAtLogin: enabled, args: ["--hidden"] });
  }
  return getLaunchAtLogin();
}

function createWindow(): void {
  const startHidden = process.argv.includes("--hidden");
  mainWindow = new BrowserWindow({
    width: 1060,
    height: 720,
    minWidth: 820,
    minHeight: 580,
    show: false,
    // Started at login: the page must see itself hidden so it does not poll until
    // shown. Painting first would report it visible (and fire ready-to-show).
    paintWhenInitiallyHidden: !startHidden,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c1e24" : "#fcfcfd",
    title: "mdbase connect",
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event, target) => {
    if (target !== mainWindow?.webContents.getURL()) event.preventDefault();
  });
  mainWindow.loadFile(RENDERER_FILE);
  mainWindow.once("ready-to-show", () => {
    if (!startHidden) mainWindow?.show();
  });
  mainWindow.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
}

function createTray(): void {
  const image = createTrayImage();
  tray = new Tray(image);
  tray.setToolTip("mdbase connect");
  refreshTrayMenu();
  tray.on("double-click", () => mainWindow?.show());
}

function refreshTrayMenu(): void {
  if (!tray) return;
  const update = updater?.status();
  const actions = updateActions(update ?? { can_check: false, can_install: false });
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: t(i18n)({ message: "Show mdbase connect", context: "Desktop application" }), click: () => mainWindow?.show() },
      { type: "separator" },
      { label: startupFailed ? t(i18n)`mdbase needs attention` : healthLabel(session?.current ?? { phase: "starting" }), enabled: false },
      ...actions.map((option) => ({
        label: option.action === "install"
          ? update?.install_labels?.tray
          : t(i18n)({ message: "Check for updates", context: "Desktop application" }),
        enabled: option.enabled,
        click: () => {
          if (option.action === "install") {
            void bootGate.install(() => updater.install()).catch((error) => {
              dialog.showErrorBox(
                t(i18n)({ message: "mdbase connect could not install the update", context: "Desktop application" }),
                error instanceof Error ? error.message : String(error)
              );
            });
          } else {
            void bootGate.check(() => updater.check(true))
              .catch((error) => dialog.showErrorBox(t(i18n)({ message: "Could not check for updates", context: "Desktop application" }), String(error)));
          }
        }
      })),
      { type: "separator" },
      {
        label: t(i18n)({ message: "Quit mdbase connect", context: "Desktop application" }),
        click: () => {
          quitting = true;
          app.quit();
        }
      }
    ])
  );
}

app.whenReady().then(async () => {
  nativeLocale = createNativeLocale(app.getPath("userData"), app.getPreferredSystemLanguages());
  try { await nativeLocale.initialize(); }
  catch (error) { dialog.showErrorBox(t(i18n)`The language could not be loaded. Choose it again in Settings.`, String(error)); }
  if (quitting) return;
  app.on("web-contents-created", (_event, contents) => {
    contents.session.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false);
    });
  });
  registerDeepLinks();
  // The updater works even when the daemon does not: an app update is how a broken
  // daemon gets fixed.
  updateStore = new UpdateStateStore(join(app.getPath("userData"), "updates", "state.json"));
  updateBackend = appUpdateBackend("relaunch");
  updater = new UpdateCoordinator(updateStore, updateBackend);
  if (updateBackend.linuxAppDirectory) {
    registerUpdateTimer(process.execPath, app.getPath("appData"))
      .then(() => { backgroundUpdates = true; })
      .catch((error) => console.warn("Could not register background updates:", error));
  }
  updater.subscribe((status) => {
    mainWindow?.webContents.send("connect:update-status", status);
    refreshTrayMenu();
    // What a finished check found, failures included, for `mdbase doctor`.
    const reached = status.phase !== reportedStatus.phase || status.checked_at !== reportedStatus.checkedAt;
    reportedStatus = { phase: status.phase, checkedAt: status.checked_at };
    if (profile && reached && REPORTED_PHASES.includes(status.phase)) {
      reportUpdates(profile.stateDir, status, backgroundUpdates)
        .catch((error) => console.warn("Could not record the update check for mdbase doctor:", error));
    }
  });
  // The window opens while the daemon's CLI is still being found: its
  // daemon-backed requests wait in the boot gate, so it shows "Checking connection".
  const daemonInitialization = initializeDaemon();
  bootGate = new BootGate({
    initialize: async () => { await updater.initialize(); },
    start: async () => {
      await daemonInitialization;
      if (quitting) return;
      // Attach after ensuring the daemon for this profile is running.
      await daemonSession().start();
    },
    blockedReason: () => quitting ? "Desktop is quitting." : null
  });
  // Update checks need only the boot gate's initialization, not the daemon: the
  // first one is due 30 seconds after launch however long daemon startup takes.
  const initialUpdateCheck = setTimeout(() => void scheduledUpdate(), 30_000);
  initialUpdateCheck.unref();
  const updateChecks = setInterval(() => void scheduledUpdate(), 6 * 60 * 60 * 1000);
  updateChecks.unref();
  registerIpc();
  createWindow();
  createTray();
  handleDeepLink(process.argv.find((value) => value.startsWith("mdbase-connect://")));
  try {
    await daemonInitialization;
  } catch (error) {
    if (quitting) return;
    dialog.showErrorBox(
      t(i18n)({ message: "mdbase connect could not initialize", context: "Desktop application" }),
      error instanceof Error ? error.message : String(error)
    );
    app.quit();
    return;
  }
  try {
    await bootGate.ready();
  } catch (error) {
    if (quitting) return;
    startupFailed = true;
    refreshTrayMenu();
    dialog.showErrorBox(
      t(i18n)({ message: "mdbase connect could not start", context: "Desktop application" }),
      error instanceof Error ? error.message : String(error)
    );
  }
});

/**
 * The update check at launch, every six hours and when the background timer
 * finds the app running. A ready release installs now unless the window is
 * open: an app that lives in the tray is never restarted by hand, and a staged
 * release stops further checks, so waiting for the user left it on that
 * release indefinitely. With the window open it waits for Restart and update
 * or the next scheduled check.
 */
async function scheduledUpdate(): Promise<void> {
  try {
    const status = await bootGate.check(() => updater.check(false));
    if (status.phase !== "ready" || mainWindow?.isVisible()) return;
    await bootGate.install(() => updater.install(true));
  } catch (error) {
    // The update status shows the failure; the next scheduled check tries again.
    console.warn("The scheduled update did not finish:", error);
  }
}

app.on("second-instance", (_event, argv) => {
  // The background update found the app running: the app owns its folder while it
  // runs, so it updates itself.
  if (argv.includes(UPDATE_SWITCH)) {
    if (bootGate) void scheduledUpdate();
    return;
  }
  mainWindow?.show();
  mainWindow?.focus();
  handleDeepLink(argv.find((value) => value.startsWith("mdbase-connect://")));
});

app.on("open-url", (event, url) => {
  event.preventDefault();
  handleDeepLink(url);
});

app.on("activate", () => {
  if (!mainWindow) createWindow();
  mainWindow?.show();
});

app.on("before-quit", (event) => {
  quitting = true;
  session?.stop();
  if (stoppingDirectDaemon) {
    event.preventDefault();
    return;
  }
  const stopped = directDaemon?.stop();
  if (stopped) {
    event.preventDefault();
    stoppingDirectDaemon = true;
    void stopped.catch((error) => {
      console.warn("Could not stop the Desktop-owned daemon:", error);
    }).finally(() => {
      stoppingDirectDaemon = false;
      app.quit();
    });
  }
});
