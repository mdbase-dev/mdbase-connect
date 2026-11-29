// MCP tool inputs/outputs <-> mdbase-next replica API. The tool surface (names,
// input schemas, output shapes) stays the legacy authority's; this module is the
// only place the two vocabularies meet. Pure functions: golden-tested per input.
import type { ContractQueryResult, DescribeResult, Include, QueryResult, RecordView, RecordValidation, wire } from "@mdbase-dev/sdk/thin-client";
import { GatewayOperationError } from "./errors.js";

type ChangesResult = wire.ChangesResult;
type ResourceView = wire.ResourceView;

type Json = Record<string, unknown>;

/** Spec 11 members the replica parses natively, passed through unchanged. */
const QUERY_PASSTHROUGH = [
  "types", "timezone", "context", "projections", "where", "select", "order_by",
  "group_by", "summary_functions", "summaries", "limit", "offset", "cursor"
] as const;
/** Legacy members with no native counterpart: hosted cursors are already snapshot
 * bound, and the replica returns a cursor whenever more rows remain. */
const QUERY_DROPPED = ["pagination", "snapshot"] as const;
/** Members that select the output shape rather than the query. */
const QUERY_SHAPE = ["output", "include_body", "frontmatter_mode", "contract"] as const;
const KNOWN_QUERY_MEMBERS: ReadonlySet<string> = new Set([...QUERY_PASSTHROUGH, ...QUERY_DROPPED, ...QUERY_SHAPE]);

type FrontmatterMode = "effective" | "persisted" | "both";
interface ContractSelector { id: string; version: string; type?: string }

type NextQueryPlan =
  | { kind: "query"; query: Json; include: Include; output?: "metadata"; mode: FrontmatterMode }
  | { kind: "contract"; contract: ContractSelector; pageSize?: number; cursor?: string; where?: string; includeBody: false };

export function nextQueryPlan(input: Json): NextQueryPlan {
  for (const key of Object.keys(input)) if (!KNOWN_QUERY_MEMBERS.has(key)) throw invalid(`Unknown query member ${key}.`);
  if (input.output !== undefined && input.output !== "metadata") throw invalid("output must be metadata.");
  if (input.output === "metadata" && input.include_body === true) throw invalid("Metadata output cannot include body hydration.");
  const mode = (input.frontmatter_mode ?? "effective") as FrontmatterMode;
  if (!["effective", "persisted", "both"].includes(mode)) throw invalid("frontmatter_mode must be effective, persisted or both.");
  if (input.contract !== undefined) {
    const contract = input.contract as ContractSelector;
    if (!contract || typeof contract !== "object" || typeof contract.id !== "string" || typeof contract.version !== "string") {
      throw invalid("contract needs id and version.");
    }
    const extra = Object.keys(input).filter((key) => input[key] !== undefined && !["contract", "where", "limit", "cursor", "pagination", "snapshot", "frontmatter_mode"].includes(key));
    if (extra.length) throw invalid(`A contract query accepts where, limit and cursor only (not ${extra.join(", ")}).`);
    if (input.where !== undefined && typeof input.where !== "string") throw invalid("where is a CEL string.");
    const limit = input.limit as number | undefined;
    return {
      kind: "contract", contract, includeBody: false,
      ...(limit === undefined ? {} : { pageSize: Math.min(limit, 128) }),
      ...(typeof input.cursor === "string" ? { cursor: input.cursor } : {}),
      ...(typeof input.where === "string" ? { where: input.where } : {})
    };
  }
  const query: Json = {};
  for (const key of QUERY_PASSTHROUGH) if (input[key] !== undefined) query[key] = input[key];
  const metadata = input.output === "metadata";
  return {
    kind: "query", query, mode,
    include: metadata ? { effective: false, body: false } : { effective: mode !== "persisted", body: input.include_body === true },
    ...(metadata ? { output: "metadata" as const } : {})
  };
}

function file(view: RecordView): Json {
  const { path } = view;
  const slash = path.lastIndexOf("/");
  const result: Json = {
    path,
    name: path.slice(slash + 1, path.endsWith(".md") ? -3 : undefined),
    folder: slash < 0 ? "" : path.slice(0, slash)
  };
  if (view.mtime !== undefined) result.mtime = new Date(view.mtime).toISOString();
  return result;
}

/** Legacy `QueryRecord`. Insert optional members in tool-text order. */
function queryRecord(view: RecordView, mode: FrontmatterMode): Json {
  const row: Json = {
    path: view.path,
    revision: view.revision,
    frontmatter: mode === "effective" ? view.effective ?? view.frontmatter : view.frontmatter
  };
  if (mode === "both") row.effective_frontmatter = view.effective ?? view.frontmatter;
  if (view.body !== undefined) row.body = view.body;
  row.types = view.types;
  row.file = file(view);
  if (view.values) row.values = view.values;
  return row;
}

/** Legacy `RecordDocument` (read, create, update, rename). */
export function recordDocument(view: RecordView): Json {
  return {
    path: view.path, revision: view.revision, types: view.types,
    frontmatter: view.frontmatter, effective_frontmatter: view.effective ?? view.frontmatter,
    ...(view.body === undefined ? {} : { body: view.body }),
    ...(view.document === undefined ? {} : { document: view.document }),
    file: file(view)
  };
}

function meta(result: QueryResult): Json {
  return {
    ...(result.totalCount === undefined ? {} : { total_count: result.totalCount }),
    has_more: result.hasMore ?? result.cursor !== undefined,
    ...(result.cursor ? { cursor: result.cursor } : {}),
    ...(result.columns ? { columns: result.columns } : {}),
    ...(result.groups ? { groups: result.groups.map((group) => ({ values: group.values, count: group.count, ...(group.summaries ? { summaries: group.summaries } : {}) })) } : {}),
    ...(result.complete ? {} : { complete: false })
  };
}

export function queryOutput(plan: Extract<NextQueryPlan, { kind: "query" }>, result: QueryResult): Json {
  if (plan.output === "metadata") {
    return {
      output: "metadata",
      results: result.records.map((view) => ({ path: view.path, types: view.types, revision: view.revision, values: view.values ?? {} })),
      meta: meta(result)
    };
  }
  return { results: result.records.map((view) => queryRecord(view, plan.mode)), meta: meta(result) };
}

/** Implementation digests by implementing type name for one contract, from describe. */
export function implementationDigests(contract: ContractSelector, description: DescribeResult): Map<string, string> {
  const digests = new Map<string, string>();
  for (const type of description.types) {
    const implementation = type.implements.find((candidate) => candidate.contract === contract.id && candidate.version === contract.version);
    if (implementation?.digest) digests.set(type.name, implementation.digest);
  }
  return digests;
}

export function contractQueryOutput(plan: Extract<NextQueryPlan, { kind: "contract" }>, result: ContractQueryResult, digests: ReadonlyMap<string, string>): Json {
  const projections = new Map(result.records.map((record) => [record.id, record.implementations]));
  return {
    results: result.page.records.flatMap((view) => {
      const projection = (projections.get(view.id) ?? []).find((candidate) => candidate.issues.length === 0 && (!plan.contract.type || candidate.typeName === plan.contract.type));
      if (!projection) return [];
      return [{
        path: view.path, revision: view.revision, types: view.types, file: file(view),
        frontmatter: projection.fields,
        contract: {
          id: plan.contract.id, version: plan.contract.version, digest: result.contractDigest, type: projection.typeName,
          ...(digests.has(projection.typeName) ? { implementation_digest: digests.get(projection.typeName) } : {})
        }
      }];
    }),
    meta: meta(result.page)
  };
}

/** Group implementations by the exact (contract id, version) pair in declaration order. */
function describeContracts(result: DescribeResult): Json[] {
  if (result.contracts.length === 0) return [];
  const byId = new Map<string, Map<string, Json[]>>();
  const contracts = result.contracts.map((contract) => {
    let versions = byId.get(contract.id);
    if (!versions) {
      versions = new Map();
      byId.set(contract.id, versions);
    }
    let implementations = versions.get(contract.version);
    if (!implementations) {
      implementations = [];
      versions.set(contract.version, implementations);
    }
    return {
      contract_type: contract.contractType, id: contract.id, version: contract.version, digest: contract.digest,
      schema: contract.schemas?.record_schema === undefined ? {} : contract.schemas.record_schema,
      implementations
    };
  });
  for (const type of result.types) {
    const { name: type_name, path: type_path } = type;
    const type_version = type.version ?? 1;
    for (const { contract, version, digest, fields } of type.implements) {
      const matches = byId.get(contract)?.get(version);
      if (matches) matches.push(digest
        ? { type_name, type_version, type_path, digest, fields }
        : { type_name, type_version, type_path, fields });
    }
  }
  return contracts;
}

/** Legacy `CollectionDescription`. */
export function collectionDescription(input: { collectionId: string; displayName: string; operations: string[]; changeCursor: string }, result: DescribeResult): Json {
  return {
    authority_capabilities: ["query-metadata-v1", "query-record-revisions-v1"],
    protocol_version: 1,
    collection_id: input.collectionId,
    display_name: input.displayName,
    spec_version: result.specVersion,
    operations: input.operations,
    change_cursor: input.changeCursor,
    types: result.types.map(({ name, path, version, revision, definition, schema = {} }) => {
      // describe requests definitions. Build the full shape directly when the replica supplies it.
      if (version !== undefined && revision !== undefined && definition !== undefined) {
        return { name, path, version, revision, definition, schema, extensions: {} };
      }
      const entry: Json = { name, path };
      if (version !== undefined) entry.version = version;
      if (revision !== undefined) entry.revision = revision;
      if (definition !== undefined) entry.definition = definition;
      entry.schema = schema;
      entry.extensions = {};
      return entry;
    }),
    contracts: describeContracts(result),
    ...(result.settings === null || result.settings === undefined ? {} : { configuration: result.settings })
  };
}

/** Legacy changes page. As on the legacy authorities, no `after` answers no events
 * and the current cursor, and pages default to 100 events. `after` was an integer
 * cursor; next cursors are opaque replica view versions, so an integer `after`
 * answers `reset: true`. */
const CHANGES_DEFAULT_LIMIT = 100;
export function changesInput(input: { after?: number | string; limit?: number }): { cursor?: string; limit: number } {
  return {
    ...(input.after === undefined ? {} : { cursor: String(input.after) }),
    limit: input.limit ?? CHANGES_DEFAULT_LIMIT
  };
}

export function changesOutput(result: ChangesResult, limit: number): Json {
  return {
    events: result.changes.map((change) => ({
      cursor: change.version,
      type: change.entity === "file"
        ? (change.kind === "put" ? "mdbase.file.put" : "mdbase.file.remove")
        : (change.kind === "put" ? "mdbase.record.modified" : "mdbase.record.deleted"),
      occurred_at: null,
      payload: { path: change.path }
    })),
    cursor: result.cursor,
    // The replica does not report more; a full page may be followed by an empty one.
    has_more: result.changes.length >= limit,
    reset: result.reset,
    ...(result.reset ? { reset_reason: "The change cursor is no longer valid (the collection restarted or the cursor is too old). Changes may have been missed: re-read the records you rely on, then continue from cursor." } : {})
  };
}

export function validationOutput(results: RecordValidation[]): Json {
  const issues: Json[] = [];
  let valid = true;
  for (const { path, issues: diagnostics } of results) {
    for (const { code, severity, message, location, typeName } of diagnostics) {
      if (location && typeName) {
        issues.push({ path, code, severity, message, location, type: typeName });
      } else {
        const entry: Json = { path, code, severity, message };
        if (location) entry.location = location;
        if (typeName) entry.type = typeName;
        issues.push(entry);
      }
      if (severity === "error") valid = false;
    }
  }
  return { valid, records_checked: results.length, issues };
}

export function typeDocument(name: string, resource: ResourceView): Json {
  return { name, path: resource.path, revision: resource.revision, document: resource.text ?? "" };
}

function invalid(message: string): GatewayOperationError {
  return new GatewayOperationError("invalid_request", message);
}
