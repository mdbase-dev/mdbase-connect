import { applicationFileRequest, capabilityOperationsForContractVersion, permitsFreshApplicationAuthorization } from "@mdbase-dev/connect-protocol";
import type { ApplicationRequirements as V2ApplicationRequirements, ApplicationFileRequest } from "@mdbase-dev/connect-protocol";
import type { LegacyApplicationRequirements } from "@mdbase-dev/connect-protocol/manifest";

import { RequestValidationError } from "../../platform/http-errors.js";

/** Server-only declaration union. Never translate predecessor intent into groups. */
export type ApplicationRequirements = LegacyApplicationRequirements | V2ApplicationRequirements;

export function requirementContractVersion(requirements: ApplicationRequirements | null | undefined): 1 | 2 {
  const version = requirements?.capabilities?.contract_version ?? 1;
  if (version !== 1 && version !== 2) throw new Error("Unsupported semantic capability contract version.");
  return version;
}

/** Fresh authority only; retained policy readers and exact replay must not call this. */
export function assertFreshApplicationAuthorization(requirements: ApplicationRequirements): void {
  const version = requirementContractVersion(requirements);
  if (!permitsFreshApplicationAuthorization(version)) {
    throw new RequestValidationError(
      `Fresh application authorization issuance is disabled for semantic capability contract version ${version}.`
    );
  }
}

export function legacyOperationSelectionAllowed(
  requirements: ApplicationRequirements | null | undefined,
  operations: readonly string[]
): boolean {
  const declared = requirements?.capabilities;
  if (!declared) return true;
  if (declared.contract_version !== 1) return false;
  const expansions = [...declared.required, ...(declared.optional ?? [])].map(
    (capability) => capabilityOperationsForContractVersion(1, capability)
  );
  if (expansions.some((expansion) => expansion === undefined)) return false;
  const allowed = new Set<string>(expansions.flatMap((expansion) => expansion ?? []));
  return operations.every((operation) => allowed.has(operation));
}

export function fileRequestForRequirements(requirements: ApplicationRequirements): ApplicationFileRequest | undefined {
  const files = requirements.files;
  if (!files) return undefined;
  if (requirementContractVersion(requirements) === 1) {
    if (!("actions" in files) || "required" in files || "optional" in files) {
      throw new Error("Semantic v1 requires files.actions.");
    }
    return { actions: [...files.actions], scope: structuredClone(files.scope) };
  }
  if ("actions" in files) throw new Error("Semantic v2 requires required/optional file actions.");
  return applicationFileRequest(files);
}

/**
 * The file request an application may sign: its declaration in declared order,
 * narrowed to the optional actions it actually requested. Semantic v1 has no
 * optional actions, so only the exact declaration is permitted. When `signed`
 * omits a required action, the full declaration is returned and the exact proof
 * comparison refuses it; this never widens beyond the declaration.
 */
export function signedFileRequestForRequirements(
  requirements: ApplicationRequirements,
  signed: ApplicationFileRequest | undefined
): ApplicationFileRequest | undefined {
  const declared = fileRequestForRequirements(requirements);
  const files = requirements.files;
  if (!declared || !signed || !files || "actions" in files) return declared;
  const actions = declared.actions.filter((action) => signed.actions.includes(action));
  return files.required.every((action) => actions.includes(action))
    ? { actions, scope: declared.scope }
    : declared;
}

/** The registered manifest's optional file actions, never caller metadata. */
export function declaredOptionalFileActions(requirements: unknown): Set<string> {
  const files = requirements && typeof requirements === "object" ? (requirements as {files?: unknown}).files : undefined;
  const optional = files && typeof files === "object" ? (files as {optional?: unknown}).optional : undefined;
  return new Set(Array.isArray(optional) ? optional.filter((value): value is string => typeof value === "string") : []);
}
