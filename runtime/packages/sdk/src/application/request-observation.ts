import pkg from "../../package.json" with { type: "json" };
import { isMdbaseError } from "../errors.js";
import { appReleaseTrust } from "./packaged-trust.js";

export type OperationClass = "connect" | "read" | "write" | "receipt" | "upload" | "setup" | "consent" | "control";

/** Keep free-form client names, build metadata and prerelease labels out of diagnostics. */
const VERSION = /^(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})(?:-(?:alpha|beta|rc)\.(?:0|[1-9][0-9]{0,5}))?$/;
export const diagnosticVersion = (value: unknown): string | null =>
  typeof value === "string" && VERSION.test(value) ? value : null;

export interface RequestObservation {
  operation: OperationClass;
  appVersion?: string;
  bytesMoved?: number;
  progressing?: boolean;
}

export const isUncertain = (error: unknown): boolean =>
  isMdbaseError(error) && (error.code === "outcome_unknown" || error.reason === "upload_stalled" ||
    error.reason === "grant_activation_timeout" || error.reason === "authorization_timed_out");

// The packager supplies this environment only after verifying the SDK release.
function markName(): string {
  try {
    if (appReleaseTrust().environment === "production") return "mdbase:sdk:diagnostic:production";
  } catch { /* source-only builds have no release metadata */ }
  return "mdbase:sdk:diagnostic";
}
export const observationStart = (): number => globalThis.performance?.now?.() ?? 0;

/** Deliver to active User Timing observers only. Never retain a timeline of
 * these events in ordinary sessions, and never perform network I/O here. */
export function emitRequestObservation(start: number, observation: RequestObservation): void {
  try {
    const clock = globalThis.performance;
    const name = markName();
    clock.mark(name, { detail: {
      operation: observation.operation, elapsed_ms: Math.min(600_000, Math.max(0, Math.round(clock.now() - start))),
      progressing: observation.progressing ?? false,
      bytes_moved: Math.min(2 ** 40, Math.max(0, Math.floor(observation.bytesMoved ?? 0))),
      app_version: diagnosticVersion(observation.appVersion), sdk_version: diagnosticVersion(pkg.version),
    } });
    clock.clearMarks(name);
  } catch { /* diagnostic availability never changes a request result */ }
}
