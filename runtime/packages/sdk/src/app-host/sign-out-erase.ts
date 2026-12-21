/** UX-011 sign-out erasure: this browser's local data for ONE installation of
 * one app. Every name is derived from the known scope (CP origin, local slot
 * owner, appId, account, connector, device, installation, collections), the
 * same derivations the stores use; nothing outside that scope is touched. */
import { LOG_TOKEN_DATABASE, eraseAppLogTokens } from "./log-token-cache.js";
import { uuidToBytes } from "../codec.js";
import { RECORD_DRAFTS_DATABASE } from "../records/checkpoint.js";

export interface AppSignOutEraseScope {
  readonly cpOrigin: string;
  readonly appId: string;
  /** Local slot owner (installation-store `owner`); absent for unlabelled slots. */
  readonly owner?: string;
  readonly storageNamespace?: string;
  /** Null when the ledger never reached that step (no account confirmed yet). */
  readonly accountId: string | null;
  readonly connectorId: string | null;
  readonly installationId: string | null;
  readonly deviceId: string | null;
  /** Collections this installation knew (approved or listed). */
  readonly collectionIds: readonly string[];
  /** App-scoped databases its collections use (join ledger, setup journal). */
  readonly databases: readonly string[];
  /** Fresh single-collection recovery actors cannot erase an earlier/global
   * slot, shared journals or other installations' token cache. */
  readonly isolated?: boolean;
}
export interface AppSignOutEraseResult {
  /** The installation ledger is gone: a reload starts signed out. */
  readonly ledger: boolean;
  /** Every other store was removed too. False leaves a leftover (a store in
   * use or a browser refusal); it is a diagnostic, never a reason to stay signed in. */
  readonly complete: boolean;
}

/** Bound for each deletion. A blocked IndexedDB delete stays queued in the
 * browser and completes when the last connection closes; sign-out only stops
 * waiting for it and reports it as incomplete. */
export const SIGN_OUT_ERASE_TIMEOUT_MS = 5_000;

const hex = (id: string) => Array.from(uuidToBytes(id), b => b.toString(16).padStart(2, "0")).join("");
const lower = (id: string) => { uuidToBytes(id); return id.toLowerCase(); };

function bounded<T>(work: Promise<T>, fallback: T, ms = SIGN_OUT_ERASE_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work.catch(() => fallback), new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), ms); })])
    .finally(() => clearTimeout(timer));
}

/** True once deleted (or never existed). Every SDK store closes its own
 * connection on `versionchange`, so a delete is only blocked by a connection
 * that did not close (another tab of an older build): bounded, then false. */
function deleteDatabase(name: string): Promise<boolean> {
  return bounded(new Promise<boolean>(resolve => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve(true);
    request.onerror = () => resolve(false);
    // onblocked: keep waiting (the delete stays queued) until the bound.
  }), false);
}

/** The original device custody of one installation: its key encryption key,
 * device keys and Noise vault, named as their stores name them. */
function deviceCustodyDatabaseNames(scope: AppDeviceCustodyScope): readonly string[] {
  const { accountId, connectorId, deviceId, installationId } = scope;
  const keyIds = [accountId, connectorId, deviceId, installationId].map(hex).join(".");
  return [
    `mdbase.app.device-key-kek.v1.${keyIds}`,
    `mdbase.app.device-keys.v1.${keyIds}`,
    `mdbase.app.noise.v1.${lower(installationId)}.${lower(connectorId)}.${lower(deviceId)}`,
  ];
}
export interface AppDeviceCustodyScope {
  readonly accountId: string;
  readonly connectorId: string;
  readonly deviceId: string;
  readonly installationId: string;
}
/** Remove whatever an earlier, unfinished device creation left for this
 * installation, before creating it afresh. Only for an installation whose
 * device was never attested: nothing of it has left this browser. True once
 * all three stores are gone (or never existed). Never throws. */
export async function eraseUnattestedDeviceCustody(scope: AppDeviceCustodyScope): Promise<boolean> {
  try {
    if (!globalThis.indexedDB) return false;
    return (await Promise.all(deviceCustodyDatabaseNames(scope).map(deleteDatabase))).every(Boolean);
  } catch { return false; }
}

type RecordDraftsScope = Readonly<{account: string; installation: string; collection: string}>;
/** Record drafts of one collection of one installation: the client store of a
 * cloud copy and of a Private collection's grant alike. */
export function appRecordDraftsDatabase(scope: RecordDraftsScope): string {
  return `${draftsPrefix(scope.account, scope.installation)}${lower(scope.collection)}`;
}
/** Forget one collection's record drafts. False when the browser still holds them. */
export async function eraseAppRecordDrafts(scope: RecordDraftsScope): Promise<boolean> {
  return !globalThis.indexedDB || deleteDatabase(appRecordDraftsDatabase(scope));
}
const draftsPrefix = (account: string, installation: string) => `mdbase.app.record-drafts.v1.${lower(account)}.${lower(installation)}.`;

/** installation-store database names: [current slot, unlabelled v1 slot]. */
function ledgerNames(scope: AppSignOutEraseScope): readonly [string, string] {
  const cp = encodeURIComponent(scope.cpOrigin), unlabelled = `mdbase.app.installation.v1.${cp}.${scope.appId}`;
  return [scope.owner === undefined ? unlabelled : `mdbase.app.installation.v2.${cp}.${encodeURIComponent(scope.owner)}.${scope.appId}`, unlabelled];
}
type InstallationStores = Pick<AppSignOutEraseScope, "cpOrigin" | "accountId" | "connectorId" | "deviceId" | "installationId" | "collectionIds">;

/** Include collection stores no longer listed when the browser can enumerate
 * them, using the full account/connector/device/installation prefix. */
async function installationDatabaseNames(scope: InstallationStores): Promise<string[]> {
  const others = new Set<string>();
  const { accountId: account, connectorId: connector, deviceId: device, installationId: installation } = scope;
  const scoped: string[] = [];
  if (account && installation) {
    scoped.push(draftsPrefix(account, installation));
    for (const collection of scope.collectionIds) others.add(appRecordDraftsDatabase({account, installation, collection}));
  }
  if (account && connector && device && installation) {
    for (const name of deviceCustodyDatabaseNames({ accountId: account, connectorId: connector, deviceId: device, installationId: installation })) others.add(name);
    const prefix = [account, connector, device, installation].map(lower).join(".");
    const outcome = `mdbase.app.cloud-copy-outcome.v1.${prefix}.`, bootstrap = `mdbase.app.private-bootstrap.v1.${prefix}.`;
    scoped.push(outcome, bootstrap);
    for (const collection of scope.collectionIds) {
      const id = lower(collection);
      for (const purpose of ["create", "join"]) others.add(`${outcome}${id}.${purpose}`);
      for (const purpose of ["create", "enrol"]) others.add(`${bootstrap}${id}.${purpose}`);
    }
  }
  const list = (indexedDB as { databases?: () => Promise<readonly { name?: string }[]> }).databases;
  if (scoped.length && typeof list === "function") {
    const found = await bounded(list.call(indexedDB), [] as readonly { name?: string }[]);
    for (const { name } of found) if (name && scoped.some(p => name.startsWith(p))) others.add(name);
  }
  return [...others];
}

interface OpfsDirectory {
  keys(): AsyncIterable<string>;
  removeEntry(name: string, options: { recursive: true }): Promise<void>;
}
/** OPFS replica pools `.mdbase-app-<account>-<installation>-<collection>`
 * (app-storage `appPoolNames`). Their SQLite handles close with the native host. */
async function removeReplicas(account: string, installation: string): Promise<boolean> {
  const storage = (globalThis.navigator as { storage?: { getDirectory?: () => Promise<unknown> } } | undefined)?.storage;
  if (typeof storage?.getDirectory !== "function") return true; // no OPFS: nothing was stored there
  return bounded((async () => {
    const root = await storage.getDirectory!() as OpfsDirectory;
    const prefix = `.mdbase-app-${lower(account)}-${lower(installation)}-`, names: string[] = [];
    for await (const name of root.keys()) if (name.startsWith(prefix)) names.push(name);
    let ok = true;
    for (const name of names) { try { await root.removeEntry(name, { recursive: true }); } catch { ok = false; } }
    return ok;
  })(), false);
}

/** Forget one retired hosted scope's replica keys/data, record drafts and bootstrap outcomes.
 * The original installation signing custody, other scopes, shared journals and
 * token cache remain untouched. Call only after that scope's native/SQL stop. */
export async function eraseAppCollectionAccess(scope: AppSignOutEraseScope, collectionId: string): Promise<boolean> {
  try {
    if (!globalThis.indexedDB || !scope.accountId || !scope.connectorId || !scope.deviceId || !scope.installationId) return false;
    const collection = lower(collectionId), prefix = [scope.accountId, scope.connectorId, scope.deviceId, scope.installationId].map(lower).join(".");
    const names = ["create", "join"].map(purpose => `mdbase.app.cloud-copy-outcome.v1.${prefix}.${collection}.${purpose}`);
    names.push(...["create", "enrol"].map(purpose => `mdbase.app.private-bootstrap.v1.${prefix}.${collection}.${purpose}`));
    names.push(appRecordDraftsDatabase({account: scope.accountId, installation: scope.installationId, collection}));
    const results = await Promise.all(names.map(deleteDatabase));
    const storage = (globalThis.navigator as {storage?: {getDirectory?: () => Promise<unknown>}} | undefined)?.storage;
    if (typeof storage?.getDirectory === "function") {
      const root = await storage.getDirectory() as OpfsDirectory;
      try { await root.removeEntry(`.mdbase-app-${lower(scope.accountId)}-${lower(scope.installationId)}-${collection}`, {recursive: true}); }
      catch (error) {if (!(error instanceof DOMException && error.name === "NotFoundError")) return false;}
    }
    return results.every(Boolean);
  } catch {return false;}
}

/** Run only after every connection/handle of this installation was closed and
 * the server sign-out was attempted. Never throws. */
export async function eraseAppInstallationData(scope: AppSignOutEraseScope): Promise<AppSignOutEraseResult> {
  if (!globalThis.indexedDB) return Object.freeze({ ledger: false, complete: false });
  const [current, unlabelled] = ledgerNames(scope);
  // The ledger first: it alone decides whether a reload restores the session.
  const ledger = await deleteDatabase(current);
  const others = new Set<string>(scope.isolated ? [] : scope.databases);
  if (!scope.isolated && scope.storageNamespace === undefined) others.add(unlabelled);
  others.delete(current);
  // Preserve legacy default erasure. Namespace callers share the cache DB,
  // so they remove only their CP/connector/device records below.
  if (!scope.isolated && scope.storageNamespace === undefined) others.add(LOG_TOKEN_DATABASE);
  // Drafts that builds before per-installation stores kept in the browser's shared store.
  if (!scope.isolated && scope.storageNamespace === undefined) others.add(RECORD_DRAFTS_DATABASE);
  const [results, complete] = await Promise.all([
    Promise.all([...others].map(deleteDatabase)),
    eraseInstallationStores(scope, scope.storageNamespace !== undefined),
  ]);
  return Object.freeze({ ledger, complete: ledger && complete && results.every(Boolean) });
}

/** Erase the exact installation while its protected ledger still records it. */
export async function eraseInstallationStores(scope: InstallationStores, scopedTokens = true): Promise<boolean> {
  if (!globalThis.indexedDB) return false;
  const databases = installationDatabaseNames(scope)
    .then(names => Promise.all(names.map(deleteDatabase)))
    .then(results => results.every(Boolean), () => false);
  const tokens = scopedTokens ? bounded(eraseAppLogTokens(scope), false) : true;
  const replicas = scope.accountId && scope.installationId ? removeReplicas(scope.accountId, scope.installationId).catch(() => false) : true;
  return (await Promise.all([databases, tokens, replicas])).every(Boolean);
}
