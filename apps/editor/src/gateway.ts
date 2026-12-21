import { t } from "@lingui/core/macro";
import { isMdbaseError, MdbaseError } from "@mdbase-dev/sdk";
import { MdbaseConnectError, type QueryResult } from "./connect-types";
import type { CollectionFile, ConnectionSummary } from "./model";

export const CORE_CAPABILITIES: readonly string[] = [
  "collection.inspect", "records.watch", "records.read", "records.query",
  "records.validate", "records.update", "records.rename", "files.list", "files.read",
  "collection.read"
];

export function missingCoreCapabilities(connection: ConnectionSummary | null): string[] {
  return connection?.missingCapabilities?.filter((capability) =>
    CORE_CAPABILITIES.includes(capability)
  ) ?? [];
}

export function editorPermissions(connection: ConnectionSummary | null) {
  const permits = (operation: string) => Boolean(connection?.operations.some((allowed) => allowed === "all" || allowed === operation));
  return {
    canCreateNotes: permits("create"),
    canEditNotes: permits("update"),
    canRenameNotes: permits("rename"),
    canDeleteNotes: permits("delete"),
    canManageTypes: permits("create_type") && permits("update_type"),
    canInstallTypes: permits("apply_type_pack"),
    canAttachFiles: Boolean(connection?.fileActions?.includes("add"))
  };
}

/** Problems constructed by Editor already carry a translated, operation-specific message. */
export class EditorGatewayError extends MdbaseError {}

/** Only the create itself was refused for its filename. */
export class OccupiedCreatePath extends MdbaseError {}

/** The replica took the write, but its resulting source could not be established. */
export class WriteResultUnavailable extends Error {}

export function isSessionBudgetRefusal(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "invalid_request"
    && "reason" in error && error.reason === "record_session_budget";
}

/** The foreground wait expired. The original operation can still confirm the exact file. */
export class UnconfirmedFileUpload extends EditorGatewayError {
  constructor(mutationId: string, cause: unknown, readonly confirmation: Promise<CollectionFile>) {
    super({ code: "outcome_unknown", recovery: "resolve_outcome", message: t`The file upload outcome is unknown.` },
      { mutationId, cause });
  }
}

export function gatewayError(error: unknown): string {
  if (isSessionBudgetRefusal(error)) return t`This note is too large or too many notes are open.`;
  if (error instanceof MdbaseConnectError) {
    if (error.problem.code === "connector_offline") return t`The computer holding this collection is offline.`;
    if (error.problem.recovery === "reauthorize") {
      return t`This collection needs authorization again. Choose the collection to continue.`;
    }
    const diagnostics = formatDiagnosticIssues(connectDiagnostics(error.problem.details));
    if (diagnostics) return diagnostics;
  }
  if (error instanceof EditorGatewayError) return error.message;
  if (isMdbaseError(error)) {
    if (error.reason === "native_protection_resolution_required") return t`Resolve this note's protected edit before changing it.`;
    if (error.recovery === "reauthorize") {
      return t`This collection needs authorization again. Choose the collection to continue.`;
    }
    const issues = formatDiagnosticIssues(error.issues);
    if (issues) return issues;
    switch (error.code) {
      case "unavailable": return t`The collection could not be reached.`;
      case "not_found": return t`This item no longer exists.`;
      case "conflict": return t`This item changed elsewhere. Review the latest version before trying again.`;
      case "outcome_unknown": return t`Check whether this change went through before trying again.`;
      case "unauthenticated":
      case "forbidden": return t`This application does not have permission to make that change.`;
      case "invalid_record":
      case "invalid_request": return t`Some information is invalid. Check it and try again.`;
      case "rate_limited": return t`Wait a moment before trying again.`;
      case "quota_exceeded": return t`The collection is out of storage space.`;
      case "too_large": return t`This item exceeds the size limit.`;
      case "upgrade_required": return t`Update mdbase before trying again.`;
      case "collection_invalid": return t`The collection needs repair.`;
      case "cancelled": return t`The operation was cancelled.`;
      case "internal": return t`The operation could not be completed.`;
    }
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return t`The collection could not be reached.`;
}

interface DiagnosticIssueLike {
  readonly severity?: string;
  readonly message?: string;
  readonly location?: string;
  readonly details?: unknown;
}

function connectDiagnostics(details: unknown): readonly DiagnosticIssueLike[] | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const diagnostics = (details as Record<string, unknown>).diagnostics;
  return Array.isArray(diagnostics) ? diagnostics as DiagnosticIssueLike[] : undefined;
}

function issueFieldLabel(issue: DiagnosticIssueLike): string | undefined {
  const raw = typeof issue.location === "string"
    ? issue.location
    : issue.details && typeof issue.details === "object" && !Array.isArray(issue.details)
      && typeof (issue.details as Record<string, unknown>).location === "string"
      ? (issue.details as Record<string, unknown>).location as string
      : undefined;
  if (!raw) return undefined;
  const trimmed = raw.startsWith("/") ? raw.slice(1) : raw;
  if (!trimmed) return undefined;
  return trimmed
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"))
    .join(".");
}

function formatDiagnosticIssues(issues: readonly DiagnosticIssueLike[] | undefined): string | undefined {
  if (!issues?.length) return undefined;
  const errors = issues.filter((issue) => issue.severity === "error" && typeof issue.message === "string" && issue.message.trim());
  const source = errors.length ? errors : issues.filter((issue) => typeof issue.message === "string" && issue.message.trim());
  if (!source.length) return undefined;
  const formatted: string[] = [];
  for (const issue of source) {
    const message = issue.message!.trim();
    const field = issueFieldLabel(issue);
    const entry = field && !message.includes(field) ? `${field}: ${message}` : message;
    if (!formatted.includes(entry)) formatted.push(entry);
    if (formatted.length >= 3) break;
  }
  return formatted.length ? formatted.join("; ") : undefined;
}

export type { QueryResult };
