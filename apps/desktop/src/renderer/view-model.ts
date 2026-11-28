import { t } from "@lingui/core/macro";
import { i18n } from "@mdbase-dev/ui/i18n";
export type Route = "overview" | "collections" | "access" | "activity" | "settings";

export function host(value: string) { try { return new URL(value).host; } catch { return value; } }
function rawMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method '[^']+': (?:(?:Error|AgentControlError|DaemonControlError): )?/, "");
}
/** Transport output can be a bare reason code or a code embedded in a diagnostic. */
function isDiagnostic(detail: string): boolean {
  return /\b(?:[a-z]+(?:_[a-z0-9]+)+|E(?:CONN\w+|PIPE|TIMEDOUT|NOENT|ACCES)|exit \d+|unknown method)\b/i.test(detail)
    || /^(?:internal|invalid|conflict|unavailable|forbidden|unauthorized|timeout)[.!]?$/i.test(detail.trim());
}

export function message(error: unknown): string {
  const detail = rawMessage(error);
  if (/failed to fetch|networkerror|network request failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT/i.test(detail)) {
    return t(i18n)({ message: "mdbase connect could not reach the service. Check your connection and try again." });
  }
  if (/pair with an authenticated account|account_identity_missing/i.test(detail)) {
    return t(i18n)({ message: "Sign in to mdbase on this computer before adding a collection." });
  }
  if (/unsupported.+protocol|up-to-date connector|no longer compatible/i.test(detail)) {
    return t(i18n)({ message: "This version of mdbase connect needs to be updated before it can continue." });
  }
  if (!detail.trim() || isDiagnostic(detail)) {
    return t(i18n)`mdbase connect could not complete the action. Try again. If it keeps failing, restart mdbase connect.`;
  }
  return detail;
}
/** Why turning on sync failed, in plain words (the daemon's text is technical). */
export function syncEnableMessage(error: unknown): string {
  const detail = rawMessage(error);
  const unchanged = t(i18n)({ message: "The folder and its files are unchanged." });
  if (/source_capture_incomplete|source capture did not complete/i.test(detail)) {
    return t(i18n)`Sync setup stopped, and the collection is paused. Close this window, then choose Resume before trying again. ${unchanged}`;
  }
  if (/no authenticated trust|trust_missing|cannot sync yet/i.test(detail)) {
    return t(i18n)`This version of mdbase can't turn on sync. Update mdbase, then try again. ${unchanged}`;
  }
  if (/sign this computer in|not_signed_in|sign in to mdbase/i.test(detail)) {
    return t(i18n)`Sign in to mdbase on this computer, then try again. ${unchanged}`;
  }
  if (/old mdbase connect|old_connector_running/i.test(detail)) {
    return t(i18n)`The old mdbase Connect is still running on this computer. Quit it, then try again. ${unchanged}`;
  }
  if (/could not reach|unreachable|timed out|network/i.test(detail)) {
    return t(i18n)`mdbase could not reach the sync service. Check your connection and try again. ${unchanged}`;
  }
  if (/sync settings could not be verified|sync_config_invalid/i.test(detail)) {
    return t(i18n)`mdbase could not verify the sync service for this computer. Update mdbase or contact support@mdbase.dev. ${unchanged}`;
  }
  if (!detail.trim() || isDiagnostic(detail)) {
    return t(i18n)`Sync could not be turned on. Try again. ${unchanged}`;
  }
  const sentence = detail.charAt(0).toUpperCase() + detail.slice(1);
  return t(i18n)`Sync could not be turned on: ${/[.!?]$/.test(sentence) ? sentence : `${sentence}.`} ${unchanged}`;
}

let formatter: Intl.RelativeTimeFormat | undefined;
let formatterLocale: string | undefined;

export function relativeTime(value: string | number) {
  const timestamp = typeof value === "number" ? value : Date.parse(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
  const seconds = Math.round((timestamp - Date.now()) / 1_000);
  const locale = i18n.locale === "pt" ? "pt-BR" : i18n.locale === "zh" ? "zh-CN" : i18n.locale;
  if (!formatter || locale !== formatterLocale) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    formatterLocale = locale;
  }
  if (Math.abs(seconds) < 60) return formatter.format(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return formatter.format(hours, "hour");
  return formatter.format(Math.round(hours / 24), "day");
}
