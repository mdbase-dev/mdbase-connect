import { z } from "zod";

const connectionId = z.uuid().describe("Opaque connection ID returned by list_connections");
const path = z.string().min(1).max(1_024).describe("Collection-relative record path");
const revision = z.string().min(1).max(500);
const queryCursor = z.string().min(1).max(10_000).describe("Opaque hosted query cursor");
const object = z.record(z.string(), z.unknown());

// Stateless requests each get a server with their own handlers. The argument
// schemas contain no request or authorization state and can be built once.
export const toolInputs = {
  reconnect_collection: z.object({ connection_id: connectionId }),
  describe_collection: z.object({ connection_id: connectionId }),
  list_changes: z.object({
    connection_id: connectionId,
    after: z.union([z.number().int().nonnegative(), z.string().min(1).max(200)]).optional()
      .describe("Change cursor from a previous page or describe_collection"),
    limit: z.number().int().min(1).max(200).optional()
  }),
  query_records: z.object({
    connection_id: connectionId,
    types: z.array(z.string().min(1).max(200)).max(50).optional(),
    timezone: z.string().min(1).max(100).optional(),
    context: object.optional().describe("{ this: { path } } binds one record as `this` in expressions"),
    projections: object.optional().describe("Named computed values: { name: { expr } }, used as projection.name"),
    where: z.string().optional().describe("CEL expression; a record is included only when it is true"),
    select: z.array(z.union([z.string(), object])).optional()
      .describe("Result fields: a field name, file.<name> or projection.<name>, or { name, expr, label } to compute a value"),
    order_by: z.array(object).optional().describe("Sort terms: { field, direction: \"asc\" | \"desc\" }"),
    group_by: z.array(object).optional().describe("Grouping terms, in the order_by shape"),
    summary_functions: object.optional().describe("Named custom summary functions: { name: { expr } }"),
    summaries: z.array(object).optional().describe("Summaries: { field, function, name }, for example function \"count\" or \"sum\""),
    limit: z.number().int().min(1).max(1_000).optional(),
    offset: z.number().int().nonnegative().optional(),
    pagination: z.literal("cursor").optional(),
    cursor: queryCursor.optional(),
    snapshot: z.string().min(1).max(10_000).optional(),
    output: z.literal("metadata").optional(),
    include_body: z.boolean().optional(),
    frontmatter_mode: z.enum(["effective", "persisted", "both"]).optional(),
    contract: object.optional().describe("Data-contract query: { id, version, type? } from describe_collection; allows where, limit and cursor only")
  }),
  release_query_cursor: z.object({ connection_id: connectionId, cursor: queryCursor }),
  read_record: z.object({ connection_id: connectionId, path }),
  validate_collection: z.object({ connection_id: connectionId, input: object.optional() }),
  read_type: z.object({
    connection_id: connectionId,
    name: z.string().min(1).max(200).optional(),
    path: path.optional()
  }),
  create_record: z.object({
    connection_id: connectionId,
    path: path.optional(),
    type: z.string().min(1).max(200).optional(),
    frontmatter: object.optional(),
    body: z.string().max(2_000_000).optional(),
    if_revision: revision.optional(),
    mutation_id: z.uuid().optional()
  }),
  update_record: z.object({
    connection_id: connectionId,
    path,
    patch: object.optional(),
    unset: z.array(z.string().min(1).max(200)).min(1).max(200).optional()
      .describe("Frontmatter fields to remove from the record"),
    body: z.string().max(2_000_000).optional(),
    document: z.string().max(2_000_000).optional(),
    if_revision: revision.optional(),
    mutation_id: z.uuid().optional()
  }).refine(
    ({ patch, unset, body, document }) => patch !== undefined || unset !== undefined || body !== undefined || document !== undefined,
    { message: "Supply at least one of patch, unset, body, or document." }
  ),
  delete_record: z.object({
    connection_id: connectionId,
    path,
    check_backlinks: z.boolean().optional(),
    if_revision: revision.optional(),
    mutation_id: z.uuid().optional()
  }),
  rename_record: z.object({
    connection_id: connectionId,
    from: path,
    to: path,
    update_refs: z.boolean().optional(),
    if_revision: revision.optional(),
    mutation_id: z.uuid().optional()
  }),
  create_type: z.object({
    connection_id: connectionId,
    document: z.string().min(1).max(1_000_000),
    path: path.optional(),
    mutation_id: z.uuid().optional()
  }),
  update_type: z.object({
    connection_id: connectionId,
    name: z.string().min(1).max(200).optional(),
    path: path.optional(),
    document: z.string().min(1).max(1_000_000),
    if_revision: revision,
    mutation_id: z.uuid().optional()
  })
};
