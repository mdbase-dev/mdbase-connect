// What the gateway's tool results mean to the view. The shapes are the gateway's own
// (src/next-mapping.ts and src/mcp.ts); anything else is shown as unsupported, never guessed at.

export type Json = Record<string, unknown>;

/** A record as read_record and the record write tools return it. */
export interface RecordDocument {
  readonly path: string;
  readonly revision: string;
  readonly types: readonly string[];
  readonly frontmatter: Json;
  readonly body: string;
  readonly name: string;
}

export interface Row {
  readonly path: string;
  /** The revision a change to the row is made against; absent when the result did not carry one. */
  readonly revision: string | undefined;
  readonly name: string;
  readonly types: readonly string[];
  /** What each column shows for the row, by column key. */
  readonly cells: Json;
  /** All the row's own frontmatter, for describing columns. Empty for metadata output. */
  readonly frontmatter: Json;
}

export interface Column {
  readonly key: string;
  readonly label: string;
  /** Whether the column is a frontmatter field, so that it can be sorted by and changed, not a computed value. */
  readonly field: boolean;
}

/** What a write the model made changed in the record it returned, for the card to point out. */
export interface Changes {
  /** Fields set or changed. */
  readonly set: readonly string[];
  /** Fields removed. */
  readonly removed: readonly string[];
  readonly body: boolean;
}

/** A query's ordering by one column. */
export interface Sort {
  readonly field: string;
  readonly direction: "asc" | "desc";
}

export interface Records {
  readonly kind: "records";
  readonly rows: readonly Row[];
  readonly columns: readonly Column[];
  readonly cursor: string | undefined;
  readonly total: number | undefined;
}

export interface Groups {
  readonly kind: "groups";
  readonly columns: readonly Column[];
  readonly groups: readonly { readonly values: Json; readonly count: number; readonly summaries: Json }[];
}

/** A tool call that did not answer. */
export interface Failure {
  readonly kind: "error";
  readonly code: string;
  readonly message: string;
  /** The page that approves the collection again, when its access lapsed. */
  readonly link: string | undefined;
}

export type Shown =
  | { readonly kind: "record"; readonly record: RecordDocument; readonly renamedFrom: string | undefined }
  | Records
  | Groups
  | Failure
  | { readonly kind: "unsupported" };

/** The most columns a table shows when the query did not choose them. */
const IMPLICIT_COLUMNS = 6;

/**
 * What a tool result shows. `args` are the arguments the tool was called with: a query's `select`
 * names its columns.
 */
export function shownResult(result: { structuredContent?: unknown; isError?: boolean }, args: Json = {}): Shown {
  const content = isObject(result.structuredContent) ? result.structuredContent : undefined;
  if (!content) return { kind: "unsupported" };
  if (result.isError || isObject(content.error)) return errorOf(content.error);
  // Writes wrap the record in a receipt; a delete's outcome is not a record.
  const value = isObject(content.mutation_receipt) ? content.outcome : content;
  if (!isObject(value)) return { kind: "unsupported" };
  const record = recordDocument(value);
  if (record) return { kind: "record", record, renamedFrom: typeof value.from === "string" && value.from !== record.path ? value.from : undefined };
  if (Array.isArray(value.results) && isObject(value.meta)) return queryResult(value.results, value.meta, args);
  return { kind: "unsupported" };
}

export function recordDocument(value: Json): RecordDocument | undefined {
  if (typeof value.path !== "string" || typeof value.revision !== "string" || !isObject(value.frontmatter)) return undefined;
  return {
    path: value.path,
    revision: value.revision,
    types: stringList(value.types),
    frontmatter: value.frontmatter,
    body: typeof value.body === "string" ? value.body : "",
    name: fileName(value),
  };
}

/** The next page's rows after `page`, with `page`'s columns kept and any new ones added. */
export function appendPage(shown: Records, page: Records): Records {
  const keys = new Set(shown.columns.map((column) => column.key));
  return {
    ...page,
    rows: [...shown.rows, ...page.rows],
    columns: [...shown.columns, ...page.columns.filter((column) => !keys.has(column.key))],
  };
}

/**
 * What an update_record call changed, by its arguments; nothing for any other call. A host need
 * not say which tool ran (`tool` is then undefined): update_record is the one that takes patch,
 * unset or document.
 */
export function changesOf(tool: string | undefined, args: Json): Changes | undefined {
  const update = tool === undefined ? "patch" in args || "unset" in args || "document" in args : tool === "update_record" || tool === "mdbase_update_record";
  if (!update) return undefined;
  const changes = {
    set: isObject(args.patch) ? Object.keys(args.patch) : [],
    removed: stringList(args.unset),
    body: typeof args.body === "string" || typeof args.document === "string",
  };
  return changes.set.length || changes.removed.length || changes.body ? changes : undefined;
}

/** The column a query is ordered by first, when it is ordered by a field. */
export function sortOf(args: Json): Sort | undefined {
  const first = Array.isArray(args.order_by) ? args.order_by[0] : undefined;
  if (!isObject(first) || typeof first.field !== "string") return undefined;
  return { field: first.field, direction: first.direction === "desc" ? "desc" : "asc" };
}

/** A query's arguments ordered by `field`: ascending first, then the other way on the next click, from the first page. */
export function sortedBy(args: Json, field: string): Json {
  const current = sortOf(args);
  const direction = current?.field === field && current.direction === "asc" ? "desc" : "asc";
  const { cursor: _cursor, offset: _offset, ...rest } = args;
  return { ...rest, order_by: [{ field, direction }] };
}

/** A row after a change to its record: what its field columns show now, from the record saved. */
export function rowAfter(row: Row, columns: readonly Column[], record: RecordDocument): Row {
  const cells = { ...row.cells };
  for (const column of columns) if (column.field) cells[column.key] = record.frontmatter[column.key];
  return { ...row, revision: record.revision, frontmatter: record.frontmatter, cells };
}

/** A row for a record made here, to sit at the top of the results it was made from. */
export function rowOf(record: RecordDocument, columns: readonly Column[]): Row {
  return rowAfter({ path: record.path, revision: record.revision, name: record.name, types: record.types, cells: {}, frontmatter: record.frontmatter }, columns, record);
}

/** The type a new record in these results would be: the one type the query asked for, or that every row has. */
export function typeOfResults(args: Json, rows: readonly Row[]): string | undefined {
  const asked = stringList(args.types);
  if (asked.length) return asked.length === 1 ? asked[0] : undefined;
  const first = rows[0]?.types[0];
  return rows.every((row) => row.types.length === 1 && row.types[0] === first) ? first : undefined;
}

/** A task line's text, without its bullet and box. */
export function taskText(line: string): string {
  return line.replace(/^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s*/u, "").trim();
}

/** A title for a record: the `title` property when it has one, else its file name. */
export function recordTitle(record: { readonly frontmatter: Json; readonly name: string }): string {
  const title = record.frontmatter.title;
  return typeof title === "string" && title.trim() ? title.trim() : record.name;
}

function queryResult(results: unknown[], meta: Json, args: Json): Records | Groups {
  const selected = selectedColumns(args.select);
  if (!results.length && Array.isArray(meta.groups) && meta.groups.length) {
    return groupedResult(meta.groups);
  }
  // Define every selected key once, including own data properties such as "__proto__".
  const cellTemplate = selected && Object.fromEntries(selected.map(({ key }) => [key, undefined]));
  const rows: Row[] = [];
  const implicit = new Set<string>();
  for (const result of results) {
    if (!isObject(result) || typeof result.path !== "string") continue;
    const frontmatter = isObject(result.frontmatter) ? result.frontmatter : {};
    const values = isObject(result.values) ? result.values : {};
    if (!selected && implicit.size < IMPLICIT_COLUMNS) {
      for (const key of Object.keys(frontmatter)) {
        if (key !== "title") implicit.add(key);
        if (implicit.size === IMPLICIT_COLUMNS) break;
      }
    }
    const cells: Json = cellTemplate ? { ...cellTemplate } : frontmatter;
    if (selected) {
      for (const { key } of selected) cells[key] = values[key] ?? frontmatter[key];
    }
    rows.push({
      path: result.path,
      revision: typeof result.revision === "string" ? result.revision : undefined,
      name: fileName(result),
      types: stringList(result.types),
      frontmatter,
      cells,
    });
  }
  const columns = selected ?? Array.from(implicit, (key) => ({ key, label: key, field: true }));
  return {
    kind: "records",
    rows,
    columns,
    cursor: meta.has_more === true && typeof meta.cursor === "string" ? meta.cursor : undefined,
    total: typeof meta.total_count === "number" ? meta.total_count : undefined,
  };
}

function groupedResult(input: unknown[]): Groups {
  const groups = [];
  const keys = new Set<string>();
  for (const group of input) {
    if (!isObject(group)) continue;
    const values = isObject(group.values) ? group.values : {};
    const summaries = isObject(group.summaries) ? group.summaries : {};
    for (const key of Object.keys(values)) keys.add(key);
    for (const key of Object.keys(summaries)) keys.add(key);
    groups.push({ values, count: typeof group.count === "number" ? group.count : 0, summaries });
  }
  return { kind: "groups", groups, columns: Array.from(keys, (key) => ({ key, label: key, field: false })) };
}

/** A query's `select`, as columns: a field name, or `{ name, label }` for a computed one. */
function selectedColumns(select: unknown): Column[] | undefined {
  if (!Array.isArray(select) || !select.length) return undefined;
  return select.flatMap((entry): Column[] => {
    if (typeof entry === "string") return [{ key: entry, label: entry, field: !entry.includes(".") }];
    if (isObject(entry) && typeof entry.name === "string") {
      return [{ key: entry.name, label: typeof entry.label === "string" && entry.label ? entry.label : entry.name, field: false }];
    }
    return [];
  }).filter((column) => column.key !== "title" && column.key !== "file.name" && column.key !== "file.path");
}

/** Why a call that should have shown records did not. */
export function failureOf(shown: Shown): Failure {
  return shown.kind === "error" ? shown : { kind: "error", code: "unexpected_result", message: "", link: undefined };
}

function errorOf(error: unknown): Failure {
  const value = isObject(error) ? error : {};
  const details = isObject(value.details) ? value.details : {};
  return {
    kind: "error",
    code: typeof value.code === "string" ? value.code : "operation_failed",
    message: typeof value.message === "string" ? value.message : "",
    link: typeof details.authorization_url === "string" ? details.authorization_url : undefined,
  };
}

function fileName(value: Json): string {
  const file = isObject(value.file) ? value.file : {};
  if (typeof file.name === "string" && file.name) return file.name;
  const path = typeof value.path === "string" ? value.path : "";
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/u, "");
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function isObject(value: unknown): value is Json {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
