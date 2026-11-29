// Golden mapping of every legacy query_records input onto the mdbase-next query.
import { describe, expect, it } from "vitest";
import type { DescribeResult, RecordValidation, RecordView } from "@mdbase-dev/sdk/thin-client";
import { changesInput, changesOutput, collectionDescription, contractQueryOutput, implementationDigests, nextQueryPlan, queryOutput, recordDocument, validationOutput } from "./next-mapping.js";

const effective = { effective: true, body: false };

describe("query_records input mapping (golden)", () => {
  it.each<[string, Record<string, unknown>, unknown]>([
    ["types", { types: ["task", "note"] }, { query: { types: ["task", "note"] }, include: effective }],
    ["timezone", { timezone: "Australia/Sydney" }, { query: { timezone: "Australia/Sydney" }, include: effective }],
    ["context", { context: { this: { path: "a.md" } } }, { query: { context: { this: { path: "a.md" } } }, include: effective }],
    ["projections", { projections: { age: { expr: "now() - created", description: "Age" } } }, { query: { projections: { age: { expr: "now() - created", description: "Age" } } }, include: effective }],
    ["where", { where: "status == 'open'" }, { query: { where: "status == 'open'" }, include: effective }],
    ["select", { select: ["title", { name: "due", expr: "due", label: "Due" }] }, { query: { select: ["title", { name: "due", expr: "due", label: "Due" }] }, include: effective }],
    ["order_by", { order_by: [{ field: "due", direction: "desc" }] }, { query: { order_by: [{ field: "due", direction: "desc" }] }, include: effective }],
    ["group_by", { group_by: ["status"] }, { query: { group_by: ["status"] }, include: effective }],
    ["summary_functions", { summary_functions: { total: { expr: "values.sum()" } } }, { query: { summary_functions: { total: { expr: "values.sum()" } } }, include: effective }],
    ["summaries", { summaries: [{ field: "estimate", function: "sum" }] }, { query: { summaries: [{ field: "estimate", function: "sum" }] }, include: effective }],
    ["limit", { limit: 25 }, { query: { limit: 25 }, include: effective }],
    ["offset", { offset: 50 }, { query: { offset: 50 }, include: effective }],
    ["cursor", { cursor: "c1" }, { query: { cursor: "c1" }, include: effective }],
    ["pagination (dropped: cursors are returned whenever rows remain)", { pagination: "cursor", limit: 10 }, { query: { limit: 10 }, include: effective }],
    ["snapshot (dropped: next cursors are snapshot bound)", { snapshot: "s1", cursor: "c2" }, { query: { cursor: "c2" }, include: effective }],
    ["include_body", { include_body: true }, { query: {}, include: { effective: true, body: true } }],
    ["frontmatter_mode effective (default)", { frontmatter_mode: "effective" }, { query: {}, include: effective, mode: "effective" }],
    ["frontmatter_mode persisted", { frontmatter_mode: "persisted" }, { query: {}, include: { effective: false, body: false }, mode: "persisted" }],
    ["frontmatter_mode both", { frontmatter_mode: "both" }, { query: {}, include: effective, mode: "both" }],
    ["output metadata", { output: "metadata", select: ["title"] }, { query: { select: ["title"] }, include: { effective: false, body: false }, output: "metadata" }]
  ])("%s", (_name, input, expected) => {
    expect(nextQueryPlan(input)).toMatchObject({ kind: "query", ...(expected as object) });
    expect((nextQueryPlan(input) as { query: object }).query).toEqual((expected as { query: object }).query);
  });

  it("contract selects the contract query with where, limit (capped at 128) and cursor", () => {
    expect(nextQueryPlan({ contract: { id: "dev.tasks/task", version: "1.0.0", type: "task" }, where: "done == false", limit: 500, cursor: "c" })).toEqual({
      kind: "contract", contract: { id: "dev.tasks/task", version: "1.0.0", type: "task" }, where: "done == false", pageSize: 128, cursor: "c", includeBody: false
    });
    expect(() => nextQueryPlan({ contract: { id: "x", version: "1" }, order_by: ["due"] })).toThrow(/contract query accepts/);
    expect(() => nextQueryPlan({ contract: { id: "x" } })).toThrow(/id and version/);
  });

  it("refuses what the legacy authority refused, and unknown members", () => {
    expect(() => nextQueryPlan({ output: "metadata", include_body: true })).toThrow(/Metadata output/);
    expect(() => nextQueryPlan({ frontmatter_mode: "raw" })).toThrow(/frontmatter_mode/);
    expect(() => nextQueryPlan({ properties: {} })).toThrow(/Unknown query member/);
  });
});

const view = (over: Partial<RecordView> = {}): RecordView => ({
  id: "0190aaaa-0000-7000-8000-000000000001", path: "notes/a.md", revision: "rev1",
  frontmatter: { title: "Persisted" },
  effective: { title: "Persisted", status: "open" },
  body: "Body", types: ["note"], state: { pending: false } as never, mtime: Date.UTC(2026, 9, 1), ...over
});

describe("query_records output mapping", () => {
  const result = { records: [view({ values: { title: "Persisted" } })], cursor: "next", complete: true, asOf: 7, totalCount: 3, hasMore: true };
  it("keeps the legacy row and meta shape per frontmatter_mode", () => {
    const plan = nextQueryPlan({ frontmatter_mode: "both" }) as Extract<ReturnType<typeof nextQueryPlan>, { kind: "query" }>;
    expect(queryOutput(plan, result)).toEqual({
      results: [{
        path: "notes/a.md", revision: "rev1", frontmatter: { title: "Persisted" }, effective_frontmatter: { title: "Persisted", status: "open" },
        body: "Body", types: ["note"], file: { path: "notes/a.md", name: "a", folder: "notes", mtime: "2026-10-01T00:00:00.000Z" }, values: { title: "Persisted" }
      }],
      meta: { total_count: 3, has_more: true, cursor: "next" }
    });
    const defaults = queryOutput(nextQueryPlan({}) as never, result) as { results: Array<Record<string, unknown>> };
    expect(defaults.results[0].frontmatter).toEqual({ title: "Persisted", status: "open" });
    expect(defaults.results[0]).not.toHaveProperty("effective_frontmatter");
  });

  it("metadata output returns path, types, revision and values only", () => {
    expect(queryOutput(nextQueryPlan({ output: "metadata" }) as never, result)).toEqual({
      output: "metadata",
      results: [{ path: "notes/a.md", types: ["note"], revision: "rev1", values: { title: "Persisted" } }],
      meta: { total_count: 3, has_more: true, cursor: "next" }
    });
  });

  it("preserves fallback continuation metadata without inventing a cursor", () => {
    for (const hasMore of [true, false]) {
      const { cursor: _cursor, ...fallback } = result;
      for (const input of [{}, { output: "metadata" }]) {
        const mapped = queryOutput(nextQueryPlan(input) as never, { ...fallback, hasMore }) as { meta: unknown };
        expect(mapped.meta).toEqual({ total_count: 3, has_more: hasMore });
      }
    }
  });

  it("read returns a legacy RecordDocument", () => {
    expect(recordDocument(view({ document: "---\ntitle: Persisted\n---\nBody" }))).toMatchObject({
      path: "notes/a.md", revision: "rev1", types: ["note"], frontmatter: { title: "Persisted" },
      effective_frontmatter: { title: "Persisted", status: "open" }, body: "Body", document: "---\ntitle: Persisted\n---\nBody"
    });
  });
});

describe("contract query output", () => {
  it("names the contract and implementation digests of each valid projection", () => {
    const plan = nextQueryPlan({ contract: { id: "dev.tasks/task", version: "1.0.0" } }) as Extract<ReturnType<typeof nextQueryPlan>, { kind: "contract" }>;
    const digests = implementationDigests(plan.contract, { types: [
      { name: "task", path: "_types/task.md", implements: [{ contract: "dev.tasks/task", version: "1.0.0", fields: {}, digest: "impl-digest" }] },
      { name: "note", path: "_types/note.md", implements: [] }
    ] } as never);
    const record = view({ types: ["task"] });
    const output = contractQueryOutput(plan, {
      version: 1, contractDigest: "contract-digest", page: { records: [record], complete: true, asOf: 1 },
      records: [{ id: record.id, implementations: [{ typeName: "task", fields: { title: "Persisted" }, issues: [] }] }]
    } as never, digests) as { results: Array<Record<string, unknown>> };
    expect(output.results[0]).toMatchObject({
      path: "notes/a.md", frontmatter: { title: "Persisted" },
      contract: { id: "dev.tasks/task", version: "1.0.0", digest: "contract-digest", type: "task", implementation_digest: "impl-digest" }
    });
  });
});

describe("list_changes reset", () => {
  it("states the reset and that records must be re-read", () => {
    expect(changesOutput({ changes: [], cursor: "10:3", reset: true }, 100)).toMatchObject({
      events: [], cursor: "10:3", has_more: false, reset: true, reset_reason: expect.stringMatching(/re-read/)
    });
  });
});

describe("list_changes mapping", () => {
  it("passes opaque cursors with the legacy default page size; no after asks only for the current cursor", () => {
    expect(changesInput({})).toEqual({ limit: 100 });
    expect(changesInput({ after: "12:40", limit: 5 })).toEqual({ cursor: "12:40", limit: 5 });
    expect(changesInput({ after: 2 })).toEqual({ cursor: "2", limit: 100 });
  });

  it("maps changes to legacy events with typed kinds", () => {
    const page = changesOutput({ changes: [
      { id: "i1", path: "a.md", kind: "put", version: 4, entity: "record" },
      { id: "i2", path: "b.md", kind: "remove", version: 5 },
      { id: "i3", path: "c.pdf", kind: "put", version: 6, entity: "file" }
    ], cursor: "9:6", reset: false }, 3);
    expect(page).toEqual({
      events: [
        { cursor: 4, type: "mdbase.record.modified", occurred_at: null, payload: { path: "a.md" } },
        { cursor: 5, type: "mdbase.record.deleted", occurred_at: null, payload: { path: "b.md" } },
        { cursor: 6, type: "mdbase.file.put", occurred_at: null, payload: { path: "c.pdf" } }
      ],
      cursor: "9:6", has_more: true, reset: false
    });
  });
});

describe("describe_collection output", () => {
  const context = { collectionId: "📚", displayName: "Bibliothèque", operations: ["describe"], changeCursor: "fin" };
  const empty: DescribeResult = { types: [], contracts: [], issues: [], settings: null, inclusion: { include: [] }, specVersion: "0.2" };
  const header = {
    authority_capabilities: ["query-metadata-v1", "query-record-revisions-v1"], protocol_version: 1,
    collection_id: "📚", display_name: "Bibliothèque", spec_version: "0.2", operations: ["describe"], change_cursor: "fin",
  };

  it("keeps the empty description and omits absent configuration", () => {
    expect(collectionDescription(context, empty)).toStrictEqual({ ...header, types: [], contracts: [] });
  });

  it("preserves declaration order, version matches, optional fields and pretty-printed tool text", () => {
    const contract = (id: string, version: string) => ({
      id, version, path: "contracts/著作.md", contractType: "data", digest: "d", implementedBy: [],
    });
    const c1 = contract("作品/a", "b/c");
    const c2 = contract("作品/a/b", "c");
    const c3 = contract("作品/a", "v2");
    const impl = (c: typeof c1, title: string, digest?: string) => ({
      contract: c.id, version: c.version, fields: { title }, digest,
    });
    const one = { name: "préface", path: "_types/é.md", implements: [impl(c3, "x"), impl(c1, "a", "dé"), impl(c1, "b", "")] };
    const two = { name: "本", path: "_types/本.md", version: 0, revision: "", definition: null, schema: null,
      implements: [impl(c2, "作品"), impl(c1, "c"), impl(contract("missing", "1"), "x")] };
    const actual = collectionDescription(context, {
      ...empty, settings: false, types: [one, two], contracts: [c2, c1, { ...c3, schemas: { record_schema: null } }, c1, contract("unused", "1")],
    });
    const a = { type_name: one.name, type_version: 1, type_path: one.path };
    const b = { type_name: two.name, type_version: 0, type_path: two.path };
    const first = [{ ...a, digest: "dé", fields: { title: "a" } }, { ...a, fields: { title: "b" } }, { ...b, fields: { title: "c" } }];
    const expected = {
      ...header, types: [
        { name: one.name, path: one.path, schema: {}, extensions: {} },
        { name: two.name, path: two.path, version: 0, revision: "", definition: null, schema: null, extensions: {} },
      ], contracts: [
        { contract_type: "data", id: c2.id, version: c2.version, digest: "d", schema: {}, implementations: [{ ...b, fields: { title: "作品" } }] },
        { contract_type: "data", id: c1.id, version: c1.version, digest: "d", schema: {}, implementations: first },
        { contract_type: "data", id: c3.id, version: c3.version, digest: "d", schema: null, implementations: [{ ...a, fields: { title: "x" } }] },
        { contract_type: "data", id: c1.id, version: c1.version, digest: "d", schema: {}, implementations: first },
        { contract_type: "data", id: "unused", version: "1", digest: "d", schema: {}, implementations: [] },
      ], configuration: false,
    };
    expect(actual).toStrictEqual(expected);
    expect(JSON.stringify(actual, null, 2)).toBe(JSON.stringify(expected, null, 2));
  });

  it("retains every matching type in a large description", () => {
    const types = Array.from({ length: 10_000 }, (_, i) => ({
      name: String(i), path: `_types/${i}.md`, implements: [{ contract: "c", version: "1", fields: {} }],
    }));
    const actual = collectionDescription(context, {
      ...empty, types, contracts: [{ id: "c", version: "1", path: "c.md", digest: "d", contractType: "data", implementedBy: [] }],
    });
    expect(actual.contracts).toStrictEqual([{
      contract_type: "data", id: "c", version: "1", digest: "d", schema: {},
      implementations: types.map(({ name, path }) => ({ type_name: name, type_version: 1, type_path: path, fields: {} })),
    }]);
  });
});

describe("validate_collection output", () => {
  const warning = { code: "unused", severity: "warning", message: '«état»\n"旧"', tier: "single_record" } as const;
  const error = { ...warning, severity: "error", location: "état", typeName: "文書" } as const;
  const record = (path: string, issues: RecordValidation["issues"]) => ({ path, issues, id: path, revision: "r1" });

  it("counts clean records and treats warnings alone as valid", () => {
    expect(validationOutput([])).toStrictEqual({ valid: true, records_checked: 0, issues: [] });
    const clean = Array.from({ length: 10_000 }, (_, i) => record(`資料/${i}.md`, []));
    expect(validationOutput(clean)).toStrictEqual({ valid: true, records_checked: 10_000, issues: [] });
    expect(validationOutput([record("a.md", [warning])])).toHaveProperty("valid", true);
  });

  it("keeps record and issue order, optional fields and pretty-printed tool text", () => {
    const path = "資料/📚.md";
    const input = [record(path, [error, { ...warning, typeName: "", location: "" }]), record("clean", []),
      record("b.md", [{ ...warning, location: "a" }, { ...warning, typeName: "b" }])];
    const issue = { code: warning.code, severity: warning.severity, message: warning.message };
    const expected = { valid: false, records_checked: 3, issues: [
      { path, ...issue, severity: "error", location: "état", type: "文書" },
      { path, ...issue },
      { path: "b.md", ...issue, location: "a" },
      { path: "b.md", ...issue, type: "b" },
    ] };
    const output = validationOutput(input);
    expect(output).toStrictEqual(expected);
    expect(JSON.stringify(output, null, 2)).toBe(JSON.stringify(expected, null, 2));
  });
});
