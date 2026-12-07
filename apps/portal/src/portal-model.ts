import { t } from "@lingui/core/macro";
import { i18n } from "@mdbase-dev/ui/i18n";
import { managedAppOrigins } from "../../../scripts/lib/managed-app-origins.mjs";
import { isDiagnosticMessage } from "./request-error.mjs";
import type {
  ApplicationFileAction,
  AvailableCollection,
  ContractRequirement,
  PendingAuthorization,
  TypePackProvision
} from "./api";

const FILE_ACTION_LABELS: Record<ApplicationFileAction, string> = {
  get list() { return t(i18n)({ message: "List file names and metadata" }); },
  get read() { return t(i18n)({ message: "Read file contents", context: "Application access approval" }); },
  get add() { return t(i18n)({ message: "Add new files", context: "Application access approval" }); },
  get replace() { return t(i18n)({ message: "Replace existing files", context: "Application access approval" }); },
  get move() { return t(i18n)({ message: "Move and rename files", context: "Application access approval" }); },
  get delete() { return t(i18n)({ message: "Delete files", context: "Application access approval" }); }
};

/** Standalone permission labels also used by the exact-file consent screen. */
export function fileActionLabel(action: string): string {
  return Object.hasOwn(FILE_ACTION_LABELS, action) ? FILE_ACTION_LABELS[action as ApplicationFileAction] : action;
}

/** This portal's managed environment origins, or undefined on a custom server. */
export function managedOriginsFor(origin: string = location.origin) {
  return Object.values(managedAppOrigins).find((origins) => origins.connectOrigin === origin);
}

export function installationAccountLabel(pairing: {
  account_selection_confirmed?: boolean;
  account_email?: string | null; account_provider?: string | null; account_login?: string | null;
  signed_in_account_email?: string | null; signed_in_account_provider?: string | null; signed_in_account_login?: string | null;
}): string | null {
  const confirmed = pairing.account_selection_confirmed;
  const email = confirmed ? pairing.account_email : pairing.signed_in_account_email;
  const provider = confirmed ? pairing.account_provider : pairing.signed_in_account_provider;
  const login = confirmed ? pairing.account_login : pairing.signed_in_account_login;
  return email || (provider === "github" && login ? t(i18n)`GitHub account @${login}` : null);
}

/** Where a denied pairing leaves this window. An app's sign-in or consent
 * window ends here: the app reads the denial as a cancelled outcome, so the
 * window closes (the app opened it) and otherwise shows "Sign-in cancelled" in
 * place. It never navigates into another app, such as the Editor. Only the
 * legacy computer pairing returns to the portal home. */
export function finishDeniedPairing(
  pairing: { installation_device?: boolean },
  target: { close(): void; location: { href: string } }
): "cancelled" | "home" {
  if (!pairing.installation_device) {
    target.location.href = "/";
    return "home";
  }
  try { target.close(); } catch { /* A window the browser keeps open shows the cancelled page. */ }
  return "cancelled";
}

export const NEW_COLLECTION = "new-collection";

/** Default collection name suggested when a new account creates its first
 * collection during app sign-in. Apps declare their own display name, and the
 * mdbase family registers with a product prefix ("mdbase writer", "mdbase
 * Reader"), so the prefix is ignored when matching. */
export function suggestedCollectionName(applicationName: string): string {
  const normalized = applicationName.trim().toLocaleLowerCase().replace(/^mdbase\s+/, "");
  if (normalized === "tasknotes") return t(i18n)({ message: "Tasks", context: "Suggested collection name" });
  if (normalized === "journal") return t(i18n)({ message: "Journal", context: "Suggested collection name" });
  if (normalized === "writer") return t(i18n)({ message: "Writing", context: "Suggested collection name" });
  if (normalized === "reader") return t(i18n)({ message: "Reading", context: "Suggested collection name" });
  return t(i18n)({ message: "Notes", context: "Suggested collection name" });
}

export function pairingInspectionPath(pairingId: string, search: string): string {
  const incoming = new URLSearchParams(search), query = new URLSearchParams();
  for (const key of ["collection_hint", "return_url"]) {
    const value = incoming.get(key);
    if (value) query.set(key, value);
  }
  const encoded = query.toString();
  return `/v1/pairing-requests/${pairingId}${encoded ? `?${encoded}` : ""}`;
}

/** Optional portal navigation/ranking hint, never app consent. */
export function readRememberedCollection(): string | null {
  try { return localStorage.getItem(`mdbase-connect:last-collection:${location.origin}`); } catch { return null; }
}

/** The person's own pick on one approval page, kept while an app sends them
 * away and opens the same page again (tasknotes-app#492). Never app consent:
 * the person still confirms it on the page. */
export const pendingPairingChoice = {
  key: (pairingId: string) => `mdbase-connect:pairing-choice:${pairingId}`,
  read(pairingId: string): string | null {
    try { return localStorage.getItem(this.key(pairingId)); } catch { return null; }
  },
  write(pairingId: string, collectionId: string): void {
    try { if (collectionId) localStorage.setItem(this.key(pairingId), collectionId); else localStorage.removeItem(this.key(pairingId)); } catch { /* Storage is optional. */ }
  },
  clear(pairingId: string): void {
    try { localStorage.removeItem(this.key(pairingId)); } catch { /* Storage is optional. */ }
  },
};

export function rememberCollection(collectionId: string): void {
  try { localStorage.setItem(`mdbase-connect:last-collection:${location.origin}`, collectionId); } catch { /* Storage is optional. */ }
}

export function initials(value: string) { return value.split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase(); }

export function message(value: unknown) {
  if (value instanceof Error && "status" in value && typeof value.status === "number" && value.status >= 500) return t(i18n)`Something went wrong on mdbase. Try again.`;
  let detail = value instanceof Error ? value.message : String(value);
  if (value && typeof value === "object" && "details" in value) {
    const diagnostics = (value.details as { diagnostics?: unknown } | undefined)?.diagnostics;
    const first = Array.isArray(diagnostics) ? diagnostics[0] : undefined;
    if (first && typeof first === "object") {
      const diagnostic = first as { message?: unknown; path?: unknown };
      if (typeof diagnostic.message === "string" && !isDiagnosticMessage(diagnostic.message)) {
        detail = typeof diagnostic.path === "string"
          ? `${diagnostic.message} (${diagnostic.path})`
          : diagnostic.message;
      }
    }
  }
  if (/failed to fetch|networkerror|network request failed/i.test(detail)) {
    return t(i18n)({ message: "mdbase Connect could not reach the service. Check your connection and try again." });
  }
  if (/authorization.+(?:expired|not found)|request.+(?:expired|not found)/i.test(detail)) {
    return t(i18n)({ message: "This app request has expired. Return to the app and start again." });
  }
  if (/unsupported.+protocol|up-to-date connector|no longer compatible/i.test(detail)) {
    return t(i18n)({ message: "The mdbase Connect app on this computer needs to be updated before you can continue." });
  }
  return detail;
}
/** A device sign-in step the portal refused. `cancel` marks refusals that no
 * retry in this window can fix: the portal cancels the window so the app stops
 * waiting and can offer sign-in again. Everything else stays retryable here. */
export function installationRefusal(reason: unknown, app: string): { heading: string | null; message: string; cancel: boolean } {
  const code = reason && typeof reason === "object" && "code" in reason ? (reason as { code?: unknown }).code : undefined;
  if (code === "installation_legacy_backend") {
    const details = (reason as { details?: unknown }).details;
    const upgrade = details && typeof details === "object" ? (details as { upgrade?: unknown }).upgrade : undefined;
    // Mid-upgrade the same window works once it finishes, so keep it open.
    if (upgrade === "in_progress")
      return { heading: t(i18n)({ message: "Account upgrade in progress" }), cancel: false, message: t(i18n)({ message: "Your mdbase account is being upgraded. This usually takes a few minutes. Try again shortly." }) };
    // Rolled back: nothing is upgrading the account now, so stop the app waiting.
    if (upgrade === "postponed")
      return { heading: t(i18n)({ message: "Account upgrade paused", context: "Connect interface" }), cancel: true, message: t(i18n)`Your mdbase account's upgrade was paused, so ${app} can't use it yet. Your account and collections still work with your current mdbase apps. Email support@mdbase.dev if you need help.` };
    if (upgrade === "scheduled")
      return { heading: t(i18n)({ message: "Account upgrade scheduled" }), cancel: true, message: t(i18n)`Your mdbase account will be upgraded soon, so ${app} can't use it yet. Sign in again from ${app} once it is.` };
    return { heading: t(i18n)({ message: "Account upgrade needed", context: "Connect interface" }), cancel: true, message: t(i18n)`Your mdbase account hasn't been upgraded yet, so ${app} can't use it. Email support@mdbase.dev and we'll upgrade it, or go back to ${app} to sign in with a different account.` };
  }
  if (code === "strict_device_approval")
    return { heading: t(i18n)({ message: "Desktop approval needed", context: "Connect interface" }), cancel: true, message: t(i18n)`This account approves new devices from the mdbase desktop app. Add this device from the desktop app, then sign in again in ${app}.` };
  return { heading: null, cancel: false, message: message(reason) };
}
export function host(value: string) { try { return new URL(value).host; } catch { return value; } }
export function formatDeviceCode(value: string) {
  const canonical = value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  return canonical.length > 4
    ? `${canonical.slice(0, 4)}-${canonical.slice(4)}`
    : canonical;
}
export function neededProvisions(
  request: Pick<PendingAuthorization, "requirements" | "provisions">,
  _collection: Pick<AvailableCollection, "contracts">
): TypePackProvision[] {
  return request.provisions.type_packs;
}

export function hasContract(contracts: ContractRequirement[], required: ContractRequirement) { return contracts.some((contract) => sameContract(contract, required)); }
function sameContract(left: ContractRequirement, right: ContractRequirement) { return left.id === right.id && left.version === right.version && left.digest === right.digest; }
export function provisionNames(provisions: TypePackProvision[]) {
  return new Intl.ListFormat(i18n.locale, { type: "conjunction" }).format(
    provisions.map((provision) => provision.manifest.name ?? provision.manifest.id)
  );
}
type ReturnLocation = Pick<Location, "origin" | "search">;

function validatedReturnTarget(currentLocation: ReturnLocation): URL | null {
  const requested = new URLSearchParams(currentLocation.search).get("return_to");
  if (!requested) return null;
  try {
    const target = new URL(requested, currentLocation.origin);
    return target.origin === currentLocation.origin ? target : null;
  } catch {
    return null;
  }
}

export function returnTarget(currentLocation: ReturnLocation = location) {
  return validatedReturnTarget(currentLocation)?.href ?? "/";
}

export function signInUrl(currentLocation: ReturnLocation = location): string {
  const target = validatedReturnTarget(currentLocation);
  if (!target) return "/login";
  const login = new URL("/login", currentLocation.origin);
  login.searchParams.set("return_to", target.href);
  return `${login.pathname}${login.search}`;
}

// Portal fragments carry one-time secrets (account invitation, verification,
// reset, unsubscribe and reauthentication tokens) that must never reach a
// server-visible URL. `return_to` is a query value, so sign-in keeps only the
// fragment keys listed here. A collection invitation is listed because the
// invitee accepts it after signing in or signing up.
const signInFragmentKeys = new Set(["collection-invitation"]);

function signInReturnTarget(currentHref: string): string {
  const target = new URL(currentHref);
  const fragment = new URLSearchParams(target.hash.slice(1));
  target.hash = new URLSearchParams([...fragment].filter(([key]) => signInFragmentKeys.has(key))).toString();
  return target.href;
}

export function signInRedirectUrl(baseUrl: string, hadSession: boolean, currentHref: string = location.href): string {
  const login = new URL("/login", baseUrl);
  if (hadSession) login.searchParams.set("reason", "session-expired");
  login.searchParams.set("return_to", signInReturnTarget(currentHref));
  return login.href;
}
export type PortalBootstrapSecrets = Readonly<{
  invitationToken: string;
  verificationToken: string;
  resetToken: string;
  unsubscribeToken: string;
}>;

export function capturePortalBootstrapSecrets(
  currentLocation: Pick<Location, "hash" | "pathname" | "search"> = location,
  currentHistory: Pick<History, "replaceState" | "state"> = history
): PortalBootstrapSecrets {
  const parameters = new URLSearchParams(currentLocation.hash.slice(1));
  const secrets = Object.freeze({
    invitationToken: parameters.get("invitation")?.trim() ?? "",
    verificationToken: parameters.get("verification")?.trim() ?? "",
    resetToken: parameters.get("reset")?.trim() ?? "",
    unsubscribeToken: parameters.get("unsubscribe")?.trim() ?? ""
  });
  if (
    secrets.invitationToken
    || secrets.verificationToken
    || secrets.resetToken
    || secrets.unsubscribeToken
  ) {
    currentHistory.replaceState(
      currentHistory.state,
      "",
      `${currentLocation.pathname}${currentLocation.search}`
    );
  }
  return secrets;
}
export function isAuthorizationReturnTarget() {
  const pathname = validatedReturnTarget(location)?.pathname;
  return Boolean(pathname?.startsWith("/authorize/") || pathname?.startsWith("/pair/"));
}
export function relativeTime(value: string) {
  const seconds = Math.round((new Date(value).getTime() - Date.now()) / 1_000);
  const format = new Intl.RelativeTimeFormat(i18n.locale === "pt" ? "pt-BR" : i18n.locale === "zh" ? "zh-CN" : i18n.locale, { numeric: "auto" });
  if (Math.abs(seconds) < 60) return format.format(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return format.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return format.format(hours, "hour");
  return format.format(Math.round(hours / 24), "day");
}

export const MAX_TIMEOUT_MS = 2_147_483_647;

/** Schedule a callback at an absolute timestamp without overflowing 32-bit
 * timer delays (~24.85 days). */
export function scheduleAtDeadline(deadlineMs: number, callback: () => void): (() => void) | undefined {
  if (!Number.isFinite(deadlineMs)) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    const remaining = deadlineMs - Date.now();
    timer = remaining > MAX_TIMEOUT_MS
      ? globalThis.setTimeout(schedule, MAX_TIMEOUT_MS)
      : globalThis.setTimeout(callback, Math.max(0, remaining));
  };
  schedule();
  return () => {
    if (timer !== undefined) globalThis.clearTimeout(timer);
  };
}
