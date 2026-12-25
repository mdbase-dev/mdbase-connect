// @vitest-environment jsdom
import { i18n } from "@mdbase-dev/ui/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nProvider } from "@lingui/react";
import { useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { appHost, type Host } from "./host";
import type { Json, Records, Row, Shown } from "./model";
import { NewRecord } from "./NewRecord";
import { View } from "./View";
import { RecordsTable } from "./RecordsTable";

beforeAll(() => {
  i18n.load("en", {});
  i18n.activate("en");
  // jsdom has no modal dialogs or animations.
  Element.prototype.getAnimations = () => [];
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
});
afterEach(cleanup);

let connection = "";
let tests = 0;
beforeEach(() => { connection = `0191bbbb-0000-7000-8000-${String(++tests).padStart(12, "0")}`; });

const row = (path: string, revision: string, cells: Json): Row => ({ path, revision, name: path.slice(6, -3), types: ["task"], cells, frontmatter: { title: path, ...cells } });
const results: Records = {
  kind: "records",
  rows: [row("tasks/a.md", "r1", { owner: "Sam", done: false, overdue: true }), row("tasks/b.md", "r5", { owner: "Alex", done: true, overdue: false })],
  columns: [{ key: "owner", label: "owner", field: true }, { key: "done", label: "done", field: true }, { key: "overdue", label: "Overdue", field: false }],
  cursor: undefined,
  total: undefined
};
const describeResult = {
  display_name: "Personal tasks",
  operations: ["describe", "read", "update", "create"],
  types: [{ name: "task", schema: { required: ["status"], properties: { title: { type: "string" }, status: { type: "string" }, owner: { type: "string" }, done: { type: "boolean" } } } }]
};

function host(show: Host["show"], operations = describeResult.operations) {
  return { show, read: vi.fn(async () => ({ ...describeResult, operations })), openLink: vi.fn(), tell: vi.fn<Host["tell"]>(), display: vi.fn() } satisfies Host;
}

function Table({ view, args, onSort = vi.fn(async () => undefined), onCreate = vi.fn() }: { view: Host; args: Json; onSort?: (field: string) => Promise<undefined>; onCreate?: (type: string) => void }) {
  const [shown, setShown] = useState(results);
  return <I18nProvider i18n={i18n}><RecordsTable
    host={view} connectionId={connection} args={args} shown={shown}
    onOpen={vi.fn()} onMore={vi.fn(async () => undefined)} onSort={onSort} onCreate={onCreate}
    onRow={(changed) => setShown((current) => ({ ...current, rows: current.rows.map((each) => each.path === changed.path ? changed : each) }))}
  /></I18nProvider>;
}

/** Types into a field as a person does, then presses Enter to commit it. */
async function commit(field: HTMLInputElement, text: string) {
  act(() => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
}

const savedRow = (path: string, revision: string, frontmatter: Json): Shown => ({ kind: "record", renamedFrom: undefined, record: { path, revision, types: ["task"], name: path, body: "", frontmatter } });

function queryView(view: Host, shown: Shown, full = false) {
  return <I18nProvider i18n={i18n}><View host={view} first={{ id: 0, connectionId: connection, args: {}, shown }} display={{ full, canFill: true }} /></I18nProvider>;
}

describe("inline query disclosure", () => {
  it.each(["", "mdbase_"])("opens a record through the host with prefix '%s' and returns to expanded results", async (prefix) => {
    const callServerTool = vi.fn(async ({ name }: { name: string }) => {
      if (name === prefix + "describe_collection") return { structuredContent: describeResult };
      if (name === prefix + "list_connections") return { structuredContent: { connections: [] } };
      if (name === prefix + "read_record") return { structuredContent: { path: "tasks/a.md", revision: "r1", frontmatter: { title: "Opened task" } } };
      throw new Error("This app cannot call that tool.");
    });
    const view = appHost({
      getHostContext: () => ({ toolInfo: { tool: { name: prefix + "query_records" } } }),
      callServerTool,
    } as unknown as Parameters<typeof appHost>[0]);
    render(queryView(view, { ...results, total: 8 }));
    const summary = await screen.findByRole("button", { name: /Personal tasks.*2 of 8 records/ });
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("table")).toBeNull();
    fireEvent.click(summary);
    fireEvent.click(await screen.findByTitle("tasks/a.md"));
    await screen.findByText("Opened task");
    expect(callServerTool).toHaveBeenCalledWith({ name: prefix + "read_record", arguments: { connection_id: connection, path: "tasks/a.md" } });
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("table")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /2 of 8 records/ }));
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows grouped results in full screen and restores the inline disclosure", async () => {
    const view = host(vi.fn());
    const groups: Shown = { kind: "groups", groups: [{ values: {}, count: 2, summaries: {} }], columns: [] };
    const { rerender } = render(queryView(view, groups));
    await screen.findByRole("button", { name: /1 group/ });
    expect(screen.queryByRole("table")).toBeNull();
    rerender(queryView(view, groups, true));
    expect(screen.getByRole("table")).toBeTruthy();
    rerender(queryView(view, groups));
    expect(screen.queryByRole("table")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /1 group/ }));
    expect(screen.getByRole("table")).toBeTruthy();
  });

  it("keeps a failed edit visible when the user folds the table before the save completes", async () => {
    let refuse!: (result: Shown) => void;
    const save = new Promise<Shown>((resolve) => { refuse = resolve; });
    render(queryView(host(() => save), results));
    const summary = await screen.findByRole("button", { name: /Personal tasks.*2 records/ });
    fireEvent.click(summary);
    fireEvent.click((await screen.findAllByRole("switch", { name: "done" }))[0]!);
    fireEvent.click(summary);
    refuse({ kind: "error", code: "revision_conflict", message: "Record changed.", link: undefined });
    expect((await screen.findByRole("alert")).textContent).toBe("Record changed.");
    expect(screen.queryByRole("table")).toBeNull();
    fireEvent.click(summary);
    expect(screen.getAllByRole("switch", { name: "done" })[0]!.getAttribute("aria-checked")).toBe("false");
  });

  it("keeps the rows shown when the next page or another order does not come, and says so where it was asked for", async () => {
    const refusal = (message: string): Shown => ({ kind: "error", code: "device_offline", message, link: undefined });
    const show = vi.fn<Host["show"]>()
      .mockResolvedValueOnce(refusal("No answer for the page."))
      .mockResolvedValueOnce(refusal("No answer for the order."))
      .mockResolvedValueOnce({ ...results, rows: [row("tasks/c.md", "r9", { owner: "Kim" })] });
    render(queryView(host(show), { ...results, cursor: "c1" }, true));
    await act(async () => undefined);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more" })));
    const said = screen.getByRole("alert");
    expect(said.textContent).toBe("No answer for the page.");
    expect(said.nextElementSibling!.contains(screen.getByRole("button", { name: "Load more" }))).toBe(true);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Name" })));
    expect(screen.getByText("No answer for the order.")).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: /Name/u }).hasAttribute("aria-sort")).toBe(false);
    expect(screen.getAllByRole("rowheader")).toHaveLength(2);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more" })));
    expect(screen.getAllByRole("rowheader")).toHaveLength(3);
    expect(show).toHaveBeenLastCalledWith("query_records", { cursor: "c1" });
    expect(screen.queryByText("No answer for the page.")).toBeNull();
  });

  it("keeps empty results visible", async () => {
    render(queryView(host(vi.fn()), { ...results, rows: [] }));
    await screen.findByText("No records match.");
    expect(screen.queryByRole("button", { name: /0 records/ })).toBeNull();
  });
});

describe("the way back", () => {
  const opened = (frontmatter: Json, revision = "r1", path = "tasks/a.md"): Shown => ({ kind: "record", renamedFrom: undefined, record: { path, revision, types: ["task"], name: path, body: "Notes", frontmatter } });

  it("returns to the row a record was opened from", async () => {
    render(queryView(host(vi.fn(async () => opened({ title: "Opened task" }))), results, true));
    await act(async () => undefined);
    const table = screen.getByRole("table");
    const name = screen.getByTitle("tasks/b.md");
    await act(async () => fireEvent.click(name));
    expect(screen.queryByRole("table")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Back" })));
    expect(screen.getByRole("table")).toBe(table);
    expect(document.activeElement).toBe(name);
  });

  it("returns to a record as it was last saved, so that its next change is made against that revision", async () => {
    const linked = opened({ title: "First", owner: "Sam", next: "[[tasks/b.md]]" });
    const show = vi.fn<Host["show"]>()
      .mockResolvedValueOnce(opened({ title: "First", owner: "Kim", next: "[[tasks/b.md]]" }, "r2"))
      .mockResolvedValueOnce(opened({ title: "Second" }, "r5", "tasks/b.md"))
      .mockResolvedValueOnce(opened({ title: "First", owner: "Alex", next: "[[tasks/b.md]]" }, "r3"));
    render(queryView(host(show), linked, true));
    await act(async () => undefined);
    await commit(screen.getByLabelText("owner"), "Kim");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /^b(\.md)?$/u })));
    expect(screen.getByRole("heading", { name: "Second" })).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Back" })));
    expect((screen.getByLabelText("owner") as HTMLInputElement).value).toBe("Kim");
    await commit(screen.getByLabelText("owner"), "Alex");
    expect(show).toHaveBeenLastCalledWith("update_record", { connection_id: connection, path: "tasks/a.md", if_revision: "r2", patch: { owner: "Alex" } });
  });

  it("shows a record saved in another card afresh, wherever it is open", async () => {
    const loop = { title: "First", owner: "Sam", next: "[[tasks/a.md]]" };
    const show = vi.fn<Host["show"]>()
      .mockResolvedValueOnce(opened(loop))
      .mockResolvedValueOnce(opened({ ...loop, owner: "Kim" }, "r2"));
    render(queryView(host(show), opened(loop), true));
    await act(async () => undefined);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /^a(\.md)?$/u })));
    const fields = screen.getAllByLabelText("owner");
    await commit(fields[fields.length - 1] as HTMLInputElement, "Kim");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Back" })));
    expect((screen.getByLabelText("owner") as HTMLInputElement).value).toBe("Kim");
  });

  it("asks before it discards a new record that has something in it", async () => {
    render(queryView(host(vi.fn()), results, true));
    await act(async () => undefined);
    fireEvent.click(screen.getByRole("button", { name: "New task" }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("table")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "New task" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Call the bank" } });
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Call the bank");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Discard changes" })));
    expect(screen.getByRole("table")).toBeTruthy();
  });
});

describe("query results", () => {
  it("orders the query by a field column or the name, and says which way it is ordered", async () => {
    const onSort = vi.fn(async () => undefined);
    render(<Table view={host(vi.fn())} args={{ types: ["task"], order_by: [{ field: "owner", direction: "desc" }] }} onSort={onSort} />);
    await act(async () => undefined);
    expect(screen.getByRole("columnheader", { name: /owner/u }).getAttribute("aria-sort")).toBe("descending");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "done" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Name" })));
    expect(onSort.mock.calls).toEqual([["done"], ["file.name"]]);
    // A computed column is not a field: it can be neither sorted by nor changed.
    expect(screen.queryByRole("button", { name: "Overdue" })).toBeNull();
  });

  it("changes a value in place against the row's latest revision, and tells the model", async () => {
    const show = vi.fn<Host["show"]>()
      .mockResolvedValueOnce(savedRow("tasks/a.md", "r2", { title: "tasks/a.md", owner: "Kim", done: false }))
      .mockResolvedValueOnce(savedRow("tasks/a.md", "r3", { title: "tasks/a.md", owner: "Kim", done: true }));
    const view = host(show);
    render(<Table view={view} args={{ types: ["task"] }} />);
    await act(async () => undefined);
    await commit(screen.getAllByLabelText("owner")[0] as HTMLInputElement, "Kim");
    await act(async () => fireEvent.click(screen.getAllByRole("switch", { name: "done" })[0]!));
    expect(show.mock.calls.map(([, args]) => args)).toEqual([
      { connection_id: connection, path: "tasks/a.md", if_revision: "r1", patch: { owner: "Kim" } },
      { connection_id: connection, path: "tasks/a.md", if_revision: "r2", patch: { done: true } }
    ]);
    expect((screen.getAllByLabelText("owner")[0] as HTMLInputElement).value).toBe("Kim");
    expect(screen.getAllByRole("switch", { name: "done" })[0]!.getAttribute("aria-checked")).toBe("true");
    expect(view.tell).toHaveBeenLastCalledWith('In the mdbase view the user set "done" on tasks/a.md to true; its revision is now r3.');
  });

  it("puts back a value whose change was refused and says why", async () => {
    render(<Table view={host(vi.fn(async (): Promise<Shown> => ({ kind: "error", code: "revision_conflict", message: "The record changed since you read it.", link: undefined })))} args={{}} />);
    await act(async () => undefined);
    await act(async () => fireEvent.click(screen.getAllByRole("switch", { name: "done" })[1]!));
    expect(screen.getByRole("alert").textContent).toBe("The record changed since you read it.");
    expect(screen.getAllByRole("switch", { name: "done" })[1]!.getAttribute("aria-checked")).toBe("true");
  });

  it("shows field and computed values as text on a read-only connection", async () => {
    render(<Table view={host(vi.fn(), ["describe", "read"])} args={{}} />);
    await act(async () => undefined);
    const rows = screen.getAllByRole("row");
    expect(rows.slice(1).map((row) => Array.from(row.querySelectorAll("td"), (cell) => cell.textContent))).toEqual([
      ["Sam", "no", "yes"], ["Alex", "yes", "no"],
    ]);
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("offers a new record of the one type the results show, when the connection may create records", async () => {
    const onCreate = vi.fn();
    render(<Table view={host(vi.fn())} args={{}} onCreate={onCreate} />);
    await act(async () => undefined);
    fireEvent.click(screen.getByRole("button", { name: "New task" }));
    expect(onCreate).toHaveBeenCalledWith("task");
    cleanup();
    connection = `${connection.slice(0, -1)}f`;
    render(<Table view={host(vi.fn(), ["describe", "read", "update"])} args={{}} />);
    await act(async () => undefined);
    expect(screen.queryByRole("button", { name: "New task" })).toBeNull();
    expect(screen.queryAllByRole("switch", { name: "done" })).toHaveLength(2);
  });
});

describe("a new record", () => {
  it("is made with its title and properties as one create_record of its type", async () => {
    const show = vi.fn<Host["show"]>().mockResolvedValueOnce(savedRow("tasks/call-the-bank.md", "r1", { title: "Call the bank", status: "open" }));
    const view = host(show);
    const onCreated = vi.fn();
    render(<I18nProvider i18n={i18n}><NewRecord host={view} connectionId={connection} type="task" onCreated={onCreated} onCancel={vi.fn()} /></I18nProvider>);
    await act(async () => undefined);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: " Call the bank " } });
    await commit(screen.getByLabelText("status"), "open");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create" })));
    expect(show).toHaveBeenCalledWith("create_record", { connection_id: connection, type: "task", frontmatter: { status: "open", title: "Call the bank" } });
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ path: "tasks/call-the-bank.md" }));
    expect(view.tell).toHaveBeenCalledWith("In the mdbase view the user created tasks/call-the-bank.md, a task; its revision is r1.");
  });
  it("points out the required fields a refused record leaves empty", async () => {
    const view = host(vi.fn(async (): Promise<Shown> => ({ kind: "error", code: "invalid_record", message: "Some fields aren't valid.", link: undefined })));
    render(<I18nProvider i18n={i18n}><NewRecord host={view} connectionId={connection} type="task" onCreated={vi.fn()} onCancel={vi.fn()} /></I18nProvider>);
    await act(async () => undefined);
    expect(screen.queryByText("Required")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create" })));
    expect(document.querySelector('[data-field="status"]')!.textContent).toContain("Required");
    await commit(screen.getByLabelText("status"), "open");
    expect(screen.queryByText("Required")).toBeNull();
  });
});
