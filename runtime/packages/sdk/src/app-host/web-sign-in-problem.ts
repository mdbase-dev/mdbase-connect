import {isTimedRequestError} from "./request-timeout.js";
/** Public diagnostic vocabulary only. Never inspect messages, stacks, causes,
 * response details or arbitrary name/reason properties on adapter exceptions.
 * The one cause read is the SDK's own device-open refusal, and only through
 * this same classifier. */
import { MdbaseError, isErrorCode } from "../errors.js";
import { AppInstallationSignInError } from "./installation-sign-in.js";
import { AppCloudCopyHostError, type AppCloudCopyHostStage } from "./cloud-copy-host.js";
import { AppCloudCopyBootstrapError } from "./cloud-copy-bootstrap.js";
import { AppCollectionSetupError } from "./collection-setup-journal.js";
import { AppCollectionControlError } from "./collection-control.js";
import { AppCollectionJoinError } from "./collection-join-ledger.js";
import { AppCpAuthorityError } from "./cp-authority.js";
import { AppHttpLogError } from "./http-log.js";
import { AppPrivateBootstrapError } from "./private-bootstrap.js";
import { AppAccountKeyUnlockError } from "./account-key-host.js";
import { AppReplicaOwnerError } from "./owner.js";
import { AppDeviceCustodyError } from "./device-custody-error.js";
import { sanitizeAppServerProblem, type AppServerProblem } from "./cp-problem.js";
import type { RegistrationRefusal } from "../application/registration-refusal.js";
import type { RelayCloseDiagnostic } from "../transport/relay-close.js";

export interface AppWebSignInProblemDetail {
  readonly requestDeadline?: true;
  readonly name: string;
  readonly code: string | null;
  /** Sanitized server refusal (status, problem code/reason, retry, update URL). */
  readonly server?: AppServerProblem;
  /** A refused app registration's typed code and manifest paths. */
  readonly registration?: RegistrationRefusal;
  /** Bounded socket observation only; never raw close text or admission evidence. */
  readonly relay?: RelayCloseDiagnostic;
  /** The host step that refused `unavailable` or `sync_stalled`. */
  readonly stage?: AppCloudCopyHostStage;
  /** The error class and typed code under a `device_open` refusal. */
  readonly cause?: Readonly<{name: string; code: string | null}>;
}
const reasons = new Set(["binding", "fenced", "busy", "open_in_another_tab", "account_confirmation_required", "recovery_account_mismatch", "outcome_unknown", "response", "refused", "expired", "recovery_required", "unavailable", "collection_migrating", "collection_not_yet_migrated", "account_suspended", "update_required", "private_device_limit", "private_device_not_allowed"]);
const domCodes = new Set(["AbortError", "ConstraintError", "DataCloneError", "InvalidStateError", "NotAllowedError", "NotFoundError", "NotReadableError", "OperationError", "QuotaExceededError", "SecurityError", "TimeoutError", "TransactionInactiveError", "UnknownError", "VersionError"]);
const stages = new Set<AppCloudCopyHostStage>(["device_open", "push_nonce", "local_read_without_log", "read_connect", "read_catch_up", "read_query", "key_wait_offline", "close_fence"]);
type Extra = Pick<AppWebSignInProblemDetail, "server" | "stage" | "cause" | "requestDeadline">;
const result = (problem: string, name: string, code: string | null, extra: Extra = {}) => Object.freeze({problem, detail: Object.freeze({name, code, ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined))})});
/** A host refusal's own bounded stage, and for `device_open` the class of what failed. */
function hostExtra(error: AppCloudCopyHostError): Pick<Extra, "stage" | "cause"> {
  const stage = stages.has(error.stage as AppCloudCopyHostStage) ? error.stage : undefined;
  if (stage !== "device_open" || error.cause instanceof AppCloudCopyHostError) return {stage};
  const {name, code} = webSignInProblem(error.cause).detail;
  return {stage, cause: Object.freeze({name, code})};
}

export function webSignInProblem(error: unknown): Readonly<{problem: string; detail: AppWebSignInProblemDetail}> {
  try {
    for (const [type, name] of [
      [AppInstallationSignInError, "AppInstallationSignInError"],
      [AppCloudCopyHostError, "AppCloudCopyHostError"],
      [AppCloudCopyBootstrapError, "AppCloudCopyBootstrapError"],
      [AppCollectionSetupError, "AppCollectionSetupError"],
      [AppCollectionControlError, "AppCollectionControlError"],
      [AppCollectionJoinError, "AppCollectionJoinError"],
      [AppCpAuthorityError, "AppCpAuthorityError"],
      [AppHttpLogError, "AppHttpLogError"],
      [AppPrivateBootstrapError, "AppPrivateBootstrapError"],
      // Reaches here only when its adapter was no longer current.
      [AppAccountKeyUnlockError, "AppAccountKeyUnlockError"],
    ] as const) {
      if (error instanceof type) {
        const code = error.reason;
        // An SDK error class does not prove its server detail: re-validate it.
        const server = ("server" in error ? sanitizeAppServerProblem(error.server) : null) ?? undefined;
        // A cold catch-up stall is diagnostic detail, not a new app-facing
        // problem/copy key or permission to retry any other refusal.
        const extra: Extra = {...(isTimedRequestError(error) || (error instanceof AppCloudCopyHostError && isTimedRequestError(error.cause)) ? {requestDeadline:true} : {}), server, ...(error instanceof AppCloudCopyHostError ? hostExtra(error) : {})};
        if (code === "sync_stalled") return result("unavailable", name, code, extra);
        return reasons.has(code) ? result(code, name, code, extra) : result("open_failed", name, null, extra);
      }
    }
    if (error instanceof AppDeviceCustodyError) return result(error.reason, "AppDeviceCustodyError", error.reason);
    // Another tab of this app owns the collection's replica (Web Lock held).
    if (error instanceof AppReplicaOwnerError && error.reason === "busy") return result("open_in_another_tab", "AppReplicaOwnerError", "busy");
    if (error instanceof MdbaseError) {
      const code = isErrorCode(error.code) ? error.code : null;
      return result(code === "outcome_unknown" ? code : "open_failed", "MdbaseError", code);
    }
    if (typeof DOMException !== "undefined" && error instanceof DOMException) {
      const code = domCodes.has(error.name) ? error.name : null;
      return result("open_failed", "DOMException", code);
    }
    for (const [type, name] of [[TypeError, "TypeError"], [RangeError, "RangeError"], [SyntaxError, "SyntaxError"], [ReferenceError, "ReferenceError"], [URIError, "URIError"], [EvalError, "EvalError"], [Error, "Error"]] as const) {
      if (error instanceof type) return result("open_failed", name, null);
    }
  } catch { /* Hostile getters/proxies cannot replace the original rejection. */ }
  return result("open_failed", "UnknownError", null);
}
