import { describe, expect, it } from "vitest";
import { editorRecordLink } from "./collection";
import { appendPage, changesOf, recordTitle, rowAfter, shownResult, sortedBy, sortOf, taskText, typeOfResults, type Records, type Row } from "./model";

const record = {
  path: "tasks/renew-passport.md", revision: "r2", types: ["task"],
  frontmatter: { title: "Renew passport", status: "open" }, effective_frontmatter: { title: "Renew passport", status: "open", priority: "normal" },
  body: "Book an appointment.", file: { path: "tasks/renew-passport.md", name: "renew-passport", folder: "tasks" }
};

describe("what a tool result shows", () => {
  it("shows a read record as a record, by its persisted frontmatter", () => {
    expect(shownResult({ structuredContent: record })).toEqual({
      kind: "record",
      renamedFrom: undefined,
      record: { path: record.path, revision: "r2", types: ["task"], frontmatter: record.frontmatter, body: "Book an appointment.", name: "renew-passport" }
    });
  });

  it("shows the record a write saved, and where a rename moved it from", () => {
    const receipt = { request_id: "q", retry: "Reuse this request_id." };
    expect(shownResult({ structuredContent: { mutation_receipt: receipt, outcome: record } })).toMatchObject({ kind: "record", record: { revision: "r2" } });
    expect(shownResult({ structuredContent: { mutation_receipt: receipt, outcome: { ...record, from: "inbox/passport.md", to: record.path } } }))
      .toMatchObject({ kind: "record", renamedFrom: "inbox/passport.md" });
    expect(shownResult({ structuredContent: { mutation_receipt: receipt, outcome: { path: record.path, deleted: true } } })).toEqual({ kind: "unsupported" });
  });

  it("shows query results as rows, with columns from what the records hold unless the query selected them", () => {
    const shown = shownResult({
      structuredContent: {
        results: [record, { ...record, path: "tasks/b.md", file: { name: "b" }, frontmatter: { status: "done", due: "2026-12-01" } }],
        meta: { has_more: true, cursor: "c1", total_count: 9 }
      }
    });
    expect(shown).toMatchObject({
      kind: "records",
      columns: [{ key: "status", label: "status", field: true }, { key: "due", label: "due", field: true }],
      cursor: "c1",
      total: 9
    });
    expect((shown as Records).rows.map((row) => [row.name, row.cells.status])).toEqual([["renew-passport", "open"], ["b", "done"]]);
  });

  it("keeps the first six distinct implicit fields across valid rows", () => {
    const rows = [
      null, { frontmatter: { ignored: true } },
      { path: "one.md", frontmatter: { title: "One", a: 1, b: 2 } },
      { path: "two.md", frontmatter: { b: 3, c: 4, d: 5, e: 6, f: 7, g: 8 } },
      { path: "three.md", frontmatter: { h: 9 } }
    ];
    const shown = shownResult({ structuredContent: { results: rows, meta: {} } }) as Records;
    expect(shown.rows.map(row => row.path)).toEqual(["one.md", "two.md", "three.md"]);
    expect(shown.columns.map(column => column.key)).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it("takes selected columns' values from the query's values, labelled as the query labels them", () => {
    const shown = shownResult({
      structuredContent: {
        output: "metadata",
        results: [{ path: "tasks/a.md", types: ["task"], revision: "r1", values: { status: "open", overdue: true } }],
        meta: { has_more: false }
      }
    }, { select: ["file.name", "status", { name: "overdue", expr: "due < today()", label: "Overdue" }] }) as Records;
    expect(shown.columns).toEqual([{ key: "status", label: "status", field: true }, { key: "overdue", label: "Overdue", field: false }]);
    expect(shown.rows[0]).toMatchObject({ name: "a", cells: { status: "open", overdue: true } });
    expect(shown.cursor).toBeUndefined();
  });

  it("keeps each row's selected cells independent, including unusual field names and null fallbacks", () => {
    const first = {
      path: "one.md", values: { ["__proto__"]: "own value", score: 0, status: null },
      frontmatter: { score: 4, status: "open", hidden: true },
    };
    const second = { path: "two.md", values: { ["__proto__"]: "second", score: false } };
    const shown = shownResult({ structuredContent: { results: [first, second], meta: {} } }, {
      select: ["__proto__", "score", "status", "missing", "score"],
    }) as Records;
    expect(shown.rows.map((row) => row.cells)).toStrictEqual([
      { ["__proto__"]: "own value", score: 0, status: "open", missing: undefined },
      { ["__proto__"]: "second", score: false, status: undefined, missing: undefined },
    ]);
    expect(Object.getPrototypeOf(shown.rows[0]!.cells)).toBe(Object.prototype);
  });

  it("shows grouped results that carry no records as their groups", () => {
    expect(shownResult({
      structuredContent: { results: [], meta: { has_more: false, groups: [{ values: { status: "open" }, count: 3, summaries: { hours: 5 } }] } }
    })).toEqual({
      kind: "groups",
      columns: [{ key: "status", label: "status", field: false }, { key: "hours", label: "hours", field: false }],
      groups: [{ values: { status: "open" }, count: 3, summaries: { hours: 5 } }]
    });
  });

  it("collects grouped columns in first-seen order across values and summaries", () => {
    const values = { ["__proto__"]: "team" };
    const groups = [
      null, { values, count: 0, summaries: { total: 2 } },
      { values: { total: 5, late: false }, summaries: { last: null } }, { values: [], summaries: null }
    ];
    expect(shownResult({ structuredContent: { results: [], meta: { groups } } })).toStrictEqual({
      kind: "groups",
      groups: [
        groups[1], { values: { total: 5, late: false }, count: 0, summaries: { last: null } },
        { values: {}, count: 0, summaries: {} }
      ],
      columns: ["__proto__", "total", "late", "last"].map((key) => ({ key, label: key, field: false }))
    });
  });

  it("shows a refusal with its re-approval link, and anything else as unsupported", () => {
    expect(shownResult({
      isError: true,
      structuredContent: { error: { code: "reconnect_required", message: "Approve Notes again.", details: { authorization_url: "https://mcp.example/connections/new?ticket=t" } } }
    })).toEqual({ kind: "error", code: "reconnect_required", message: "Approve Notes again.", link: "https://mcp.example/connections/new?ticket=t" });
    expect(shownResult({ structuredContent: { connections: [] } })).toEqual({ kind: "unsupported" });
    expect(shownResult({})).toEqual({ kind: "unsupported" });
  });
});

describe("the next page of results", () => {
  it("adds its rows after the ones shown, keeps their columns, and takes its cursor", () => {
    const first = shownResult({ structuredContent: { results: [record], meta: { has_more: true, cursor: "c1" } } }) as Records;
    const next = shownResult({ structuredContent: { results: [{ ...record, path: "tasks/c.md", frontmatter: { owner: "Sam" } }], meta: { has_more: false } } });
    const merged = appendPage(first, next)!;
    expect(merged.rows.map((row) => row.path)).toEqual(["tasks/renew-passport.md", "tasks/c.md"]);
    expect(merged.columns.map((column) => column.key)).toEqual(["status", "owner"]);
    expect(merged.cursor).toBeUndefined();
    expect(appendPage(first, { kind: "error", code: "cursor_expired", message: "", link: undefined })).toBeUndefined();
  });
});

describe("a record's title", () => {
  it("is its title property, or else its file name", () => {
    expect(recordTitle({ frontmatter: { title: "  Renew passport " }, name: "renew-passport" })).toBe("Renew passport");
    expect(recordTitle({ frontmatter: { title: 3 }, name: "renew-passport" })).toBe("renew-passport");
  });
});

describe("what the model's update changed", () => {
  it("is the fields it set and removed and whether it rewrote the text, by update_record's arguments", () => {
    expect(changesOf("update_record", { path: "a.md", patch: { owner: "Sam" }, unset: ["due"] })).toEqual({ set: ["owner"], removed: ["due"], body: false });
    expect(changesOf("update_record", { path: "a.md", document: "---\n---\n" })).toEqual({ set: [], removed: [], body: true });
    expect(changesOf("mdbase_update_record", { body: "Revised" })).toMatchObject({ body: true });
    expect(changesOf("create_record", { body: "x", frontmatter: { owner: "Sam" } })).toBeUndefined();
    expect(changesOf("read_record", { path: "a.md" })).toBeUndefined();
    // A host that does not say which tool ran: update_record is the one taking patch, unset or document.
    expect(changesOf(undefined, { path: "a.md", patch: { owner: "Sam" } })).toMatchObject({ set: ["owner"] });
    expect(changesOf(undefined, { path: "a.md", body: "x" })).toBeUndefined();
  });
});

describe("ordering results", () => {
  it("orders by a field ascending, then the other way, from the first page", () => {
    const args = { types: ["task"], limit: 20, cursor: "c2", offset: 40 };
    expect(sortOf(args)).toBeUndefined();
    const once = sortedBy(args, "due");
    expect(once).toEqual({ types: ["task"], limit: 20, order_by: [{ field: "due", direction: "asc" }] });
    expect(sortOf(sortedBy(once, "due"))).toEqual({ field: "due", direction: "desc" });
    expect(sortOf(sortedBy(sortedBy(once, "due"), "due"))).toEqual({ field: "due", direction: "asc" });
    expect(sortOf(sortedBy(once, "owner"))).toEqual({ field: "owner", direction: "asc" });
  });
});

describe("a row after its record changed", () => {
  it("shows the saved values in its field columns and keeps computed ones", () => {
    const row: Row = { path: "tasks/a.md", revision: "r1", name: "a", types: ["task"], cells: { owner: "Sam", overdue: true }, frontmatter: { owner: "Sam" } };
    const columns = [{ key: "owner", label: "owner", field: true }, { key: "overdue", label: "Overdue", field: false }];
    expect(rowAfter(row, columns, { path: "tasks/a.md", revision: "r2", types: ["task"], name: "a", body: "", frontmatter: { title: "A" } })).toEqual({
      ...row, revision: "r2", frontmatter: { title: "A" }, cells: { owner: undefined, overdue: true }
    });
  });
});

describe("the type a new record in the results would be", () => {
  const row = (types: string[]): Row => ({ path: "a.md", revision: "r1", name: "a", types, cells: {}, frontmatter: {} });
  it("is the one type the query asked for, or that every row has", () => {
    expect(typeOfResults({ types: ["task"] }, [])).toBe("task");
    expect(typeOfResults({ types: ["task", "note"] }, [row(["task"])])).toBeUndefined();
    expect(typeOfResults({}, [row(["task"]), row(["task"])])).toBe("task");
    expect(typeOfResults({}, [row(["task"]), row(["task", "event"])])).toBeUndefined();
    expect(typeOfResults({}, [])).toBeUndefined();
  });
});

describe("a task's text", () => {
  it("leaves out its bullet and box", () => {
    expect(taskText("  - [x] Book an appointment ")).toBe("Book an appointment");
    expect(taskText("1. [ ] Take photos")).toBe("Take photos");
  });
});

describe("a link to a record in the Editor", () => {
  it("names the record in the fragment of the collection's link, where no server sees it", () => {
    expect(editorRecordLink("https://editor.example/?server=https%3A%2F%2Fconnect.example&collection=c1", "tasks/renew passport.md"))
      .toBe("https://editor.example/?server=https%3A%2F%2Fconnect.example&collection=c1#note=tasks%2Frenew+passport.md");
  });

  it.each([
    "javascript:void(0)",
    "https://user:example@editor.example/",
    "mailto:editor@example.com",
    "http://editor.example/"
  ])("omits a record link for an unsupported collection URL (%s)", (url) => {
    expect(editorRecordLink(url, "tasks/renew passport.md")).toBeNull();
  });
});
