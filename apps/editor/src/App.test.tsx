import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "./test/locale";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { MdbaseConnectError, normalizeCollectionChange, type CollectionChange, type DirectAccessStatus, type WatchStatus } from "./connect-types";
import { MdbaseError } from "@mdbase-dev/sdk";
import { connectProblem } from "./connect-types";
import { App } from "./App";
import { DemoCollectionGateway } from "./demo-gateway";
import { NativeEditorGateway } from "./native-gateway";
import { closeNativeFixtures, readyFixture } from "./test/native-fixture";
import type {
  CollectionGateway,
  CollectionSessionSnapshot,
  ConnectionSummary,
  MutationOperationOptions,
  NoteContentRequest,
  NoteDocument,
  NoteIndexRequest,
  NoteIndexResult,
  NoteSummary
} from "./model";

vi.mock("./CodeEditor", async () => {
  const { useEffect, useRef } = await import("react");
  type Props = { header?: ReactNode; value: string; onChange?: (value: string) => void; label: string; readOnly?: boolean; footer?: ReactNode; insertion?: { id: number; text: string } };
  return {
    // Like the real editor, apply each queued insertion once per mounted editor.
    CodeEditor: function CodeEditor({ header, value, onChange, label, readOnly, footer, insertion }: Props) {
      const applied = useRef<number>(undefined);
      useEffect(() => {
        if (readOnly || !insertion || applied.current === insertion.id) return;
        applied.current = insertion.id;
        onChange?.(value ? `${value}\n${insertion.text}` : insertion.text);
      });
      return <>{header}<textarea aria-label={label} readOnly={readOnly} value={value} onChange={(event) => onChange?.(event.target.value)} />{footer}</>;
    }
  };
});

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 76,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 76, size: 76 }))
  })
}));

describe("mdbase editor", () => {
  it.each(["r", "{F2}"])("explains unavailable rename with %s and hides its help entry", async (key) => {
    class ViewerGateway extends DemoCollectionGateway {
      protected currentConnection(): ConnectionSummary {
        return { collectionId: "demo", role: "viewer", operations: ["describe", "changes", "read", "query", "validate", "read_type"], fileActions: ["list", "read"] };
      }
    }
    const gateway = new ViewerGateway(3);
    const rename = vi.spyOn(gateway, "rename");
    const user = userEvent.setup();
    render(<App gateway={gateway} />);
    await screen.findByRole("textbox", { name: "Note body" });
    const list = screen.getByRole("listbox", { name: "Collection notes and files" });
    list.focus();
    await user.keyboard(key);
    expect(await screen.findByText("This application does not have permission to make that change.")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Markdown path" })).not.toBeInTheDocument();
    expect(rename).not.toHaveBeenCalled();
    await user.keyboard("?");
    expect(within(screen.getByRole("dialog", { name: "Shortcuts" })).queryByText("Rename", { selector: "dt" })).not.toBeInTheDocument();
  });

  it("uses shared menu groups without making separators keyboard stops", async () => {
    render(<App gateway={new DemoCollectionGateway(3)} />);
    await screen.findByRole("textbox", { name: "Note body" });
    const trigger = screen.getByRole("button", { name: "More note actions" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "More note actions" });
    expect(within(menu).getAllByRole("separator")).toHaveLength(3);
    const items = within(menu).getAllByRole("menuitem").filter(item => !(item as HTMLButtonElement).disabled);
    await waitFor(() => expect(items[0]).toHaveFocus());
    for (const item of items.slice(1)) {
      fireEvent.keyDown(menu, { key: "ArrowDown" });
      expect(item).toHaveFocus();
    }
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(trigger).toHaveFocus();
  });

  it("opens a v2 viewer grant for reading without writable controls", async () => {
    class ViewerGateway extends DemoCollectionGateway {
      protected currentConnection(): ConnectionSummary {
        return { collectionId: "demo", role: "viewer", operations: ["describe", "changes", "read", "query", "list_views", "execute_view", "read_view_source", "validate", "read_type"],
          fileActions: ["list", "read"], missingCapabilities: ["records.create", "records.edit", "records.delete", "definitions.manage", "files.add"] };
      }
    }
    const gateway = new ViewerGateway(3);
    const create = vi.spyOn(gateway, "create");
    const update = vi.spyOn(gateway, "updateDocument");
    const user = userEvent.setup();
    render(<App gateway={gateway} />);
    const body = await screen.findByRole("textbox", { name: "Note body" });
    expect(body).toHaveAttribute("readonly");
    expect(screen.getByText("Read only")).toBeInTheDocument();
    expect(screen.getByText("You have view access, so changes can't be saved.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New note" })).not.toBeInTheDocument();
    expect(screen.getByTitle("Rename Markdown path")).toBeDisabled();
    await user.keyboard("{Control>}n{/Control}");
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Types (1)" }));
    expect(await screen.findByRole("heading", { name: "Types" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New type" })).not.toBeInTheDocument();
  });

  it("reserves a docked inspector track without letting desktop panes overlap", async () => {
    vi.stubGlobal("innerWidth", 1_150);
    localStorage.setItem("mdbase-editor:layout", JSON.stringify({
      collectionWidth: 176,
      listWidth: 520,
      inspectorWidth: 340,
      collectionCollapsed: false,
      listCollapsed: false
    }));
    const gateway = new DemoCollectionGateway(12);
    const describe = gateway.describe.bind(gateway);
    gateway.describe = async () => ({
      ...await describe(),
      displayName: "A collection title that is far too long to fit in the notes sidebar"
    });
    const user = userEvent.setup();
    const { container } = render(<App gateway={gateway} />);

    await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" });
    await screen.findByRole("textbox", { name: "Note body" });
    expect(container.querySelector<HTMLElement>(".app-shell")?.style.getPropertyValue("--list-track")).toBe("520px");

    await user.click(screen.getByRole("button", { name: "Note properties" }));
    await waitFor(() => expect(container.querySelector<HTMLElement>(".app-shell")?.style.getPropertyValue("--list-track")).toBe("314px"));
    expect(container.querySelector(".inspector-dock")).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Note properties" })).not.toBeInTheDocument();
    const resizeHandle = screen.getByRole("separator", { name: "Resize notes sidebar" });
    expect(resizeHandle).toHaveAttribute("aria-valuenow", "314");
    resizeHandle.focus();
    await user.keyboard("{ArrowLeft}");
    expect(container.querySelector<HTMLElement>(".app-shell")?.style.getPropertyValue("--list-track")).toBe("306px");
  });

  it("collapses, restores, and resizes both navigation sidebars", async () => {
    const user = userEvent.setup();
    render(<App gateway={new DemoCollectionGateway(12)} />);

    await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" });
    const collectionRail = screen.getByRole("complementary", { name: "Collection navigation" });
    expect(within(collectionRail).getByRole("status", { name: "Collection connected" })).toHaveTextContent("Connected");
    await user.click(screen.getByRole("button", { name: "Hide collections sidebar" }));
    expect(screen.queryByRole("complementary", { name: "Collection navigation" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show collections sidebar" }));
    expect(screen.getByRole("complementary", { name: "Collection navigation" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Hide notes sidebar" }));
    expect(screen.queryByRole("region", { name: "Notes and files" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show notes sidebar" }));
    expect(screen.getByRole("region", { name: "Notes and files" })).toBeInTheDocument();

    const collectionResize = screen.getByRole("separator", { name: "Resize collections sidebar" });
    collectionResize.focus();
    await user.keyboard("{ArrowRight}");
    expect(collectionResize).toHaveAttribute("aria-valuenow", "184");
    expect(JSON.parse(localStorage.getItem("mdbase-editor:layout") ?? "null")).toMatchObject({
      collectionWidth: 184,
      collectionCollapsed: false,
      listCollapsed: false
    });

    const folderButtons = [...collectionRail.querySelectorAll<HTMLButtonElement>("[data-folder-path]")];
    expect(folderButtons.length).toBeGreaterThan(0);
    for (const button of folderButtons) {
      expect(button).toHaveAttribute("title", button.dataset.folderPath);
    }
    expect(collectionRail.querySelector<HTMLButtonElement>('[data-folder-path="_mdbase"]')).toHaveAttribute("title", "_mdbase");

    await user.click(within(screen.getByRole("complementary", { name: "Collection navigation" })).getByRole("button", { name: "Settings" }));
    await user.click(screen.getByRole("button", { name: "Forget from this browser" }));
    expect(screen.getByRole("alertdialog", { name: "Forget “Writing” from this browser?" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus());
  });

  it("requests browser permission before using mdbase on this computer", async () => {
    const gateway = new DirectAccessGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" });
    const allow = await screen.findByRole("button", { name: "Use this computer" });
    expect(gateway.checkCalls).toBe(1);
    await user.click(allow);

    await waitFor(() => expect(gateway.requestCalls).toBe(1));
    expect(screen.queryByRole("button", { name: "Use this computer" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getByText("Available")).toBeInTheDocument();
    expect(screen.getByText("Connected directly", { selector: ".fact-row strong" })).toBeInTheDocument();
  });

  it("opens a collection, selects a note, and autosaves body changes", async () => {
    const gateway = new DemoCollectionGateway(12);
    const seeded = (await gateway.list()).notes[0]!;
    const original = await gateway.read(seeded.path);
    await gateway.updateProperties(original.path, { status: "draft" }, original.revision);
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    expect(await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" })).toBeInTheDocument();
    const body = await screen.findByRole("textbox", { name: "Note body" });
    const row = screen.getByRole("option", { name: /The shape of useful tools/, selected: true });
    const timestamp = row.querySelector("time")!.textContent;
    await user.type(body, "\nA saved sentence.");
    expect(row.querySelector("time")).toHaveTextContent(timestamp!);
    expect(row).not.toHaveTextContent("Unsaved");
    await waitFor(async () => expect((await gateway.read(seeded.path)).body).toContain("A saved sentence."), { timeout: 2_000 });
    expect(screen.queryByText("Saved")).not.toBeInTheDocument();

    const first = (await gateway.list()).notes[0];
    const saved = await gateway.read(first.path);
    expect(saved.body).toContain("A saved sentence.");
    await user.click(screen.getByRole("button", { name: "Note properties" }));
    expect(await screen.findByRole("textbox", { name: "status" })).toHaveValue("draft");

    await user.click(screen.getByRole("option", { name: /Garden notes 2/ }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2"));
    expect(screen.getByRole("complementary", { name: "Note properties" })).toBeInTheDocument();
    expect(screen.getByTitle("Rename Markdown path")).toHaveTextContent("Journal/garden-notes-2.md");
  });

  it("uploads attachments into a note-local folder and reconciles the file browser", async () => {
    const gateway = new DemoCollectionGateway(2);
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await screen.findByRole("textbox", { name: "Note body" });
    await user.click(screen.getByRole("button", { name: "More note actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Attach file…" }));
    const input = document.querySelector<HTMLInputElement>(".attachment-input");
    expect(input).not.toBeNull();
    await user.upload(input!, new File(["pixels"], "cover.png", { type: "image/png" }));

    expect(await screen.findByText(/Uploaded “cover\.png”/)).toBeInTheDocument();
    const files = await gateway.listFiles();
    expect(files.some((file) => file.path === "Notes/Attachments/cover.png" && file.mediaType === "image/png")).toBe(true);
    expect(await screen.findByRole("option", { name: /^cover\.png/ })).toBeInTheDocument();
  });

  it.each(["Upload files (asks for access)…", "Request attachment access"])(
    "offers %s on an ordinary installation and keeps the picker closed after a refusal", async label => {
      const { mdbase, connection } = await readyFixture({}, replica => {
        replica.seed({ path: "Notes/plan.md", body: "Plan" });
      });
      vi.spyOn(connection.files, "grant", "get").mockReturnValue({ actions: ["list", "read"], scope: { kind: "collection" } });
      const requestAccess = vi.fn(async () => ({ status: "declined" as const }));
      const reauthorize = vi.fn(mdbase.reauthorize);
      const gateway = new NativeEditorGateway({ ...mdbase, requestAccess, reauthorize }, connection);
      try {
        const picker = vi.spyOn(HTMLInputElement.prototype, "click");
        const upload = vi.spyOn(gateway, "uploadFile");
        const user = userEvent.setup();
        render(<App gateway={gateway} />);
        await screen.findByRole("textbox", { name: "Note body" });
        await user.click(screen.getByRole("button", { name: label.startsWith("Upload") ? "New menu" : "More note actions" }));
        await user.click(screen.getByRole("menuitem", { name: label }));
        expect(await screen.findByText("Attachment access was declined.")).toBeVisible();
        expect(requestAccess).toHaveBeenCalledOnce();
        expect(reauthorize).not.toHaveBeenCalled();
        expect(picker).not.toHaveBeenCalled();
        expect(upload).not.toHaveBeenCalled();
      } finally {
        gateway.dispose();
        closeNativeFixtures();
      }
    }
  );

  it.each([
    { entry: "picker", stalls: false }, { entry: "drop", stalls: false },
    { entry: "picker", stalls: true }, { entry: "drop", stalls: true }
  ])("reports the $entry upload outcome against the native gateway (stalls: $stalls)", async ({ entry, stalls }) => {
    const { mdbase, connection, client } = await readyFixture({}, (replica) => {
      replica.seed({ path: "Notes/plan.md", frontmatter: { title: "Plan" }, body: "Plan" });
    });
    const gateway = new NativeEditorGateway(mdbase, connection);
    const deadline = new AbortController();
    const commit = vi.fn();
    const cleanup = vi.fn();
    let releaseCleanup: (() => Promise<void>) | undefined;
    try {
      const user = userEvent.setup();
      render(<App gateway={gateway} />);
      await screen.findByRole("textbox", { name: "Note body" });
      if (stalls) {
        const upload = gateway.uploadFile.bind(gateway);
        vi.spyOn(gateway, "uploadFile").mockImplementationOnce((path, source, options) =>
          upload(path, source, { ...options, signal: deadline.signal }));
        // A connected hosted transport can leave the commit unanswered. The SDK
        // then awaits abort_upload without the caller's deadline before it rejects.
        const session = client.currentSession();
        const request = session.request.bind(session);
        vi.spyOn(session, "request").mockImplementation((method, params, options) => {
          if (method === "commit_upload") {
            commit();
            return new Promise((_, reject) => options!.signal!.addEventListener("abort", () => {
              reject(new MdbaseError({ code: "cancelled", recovery: "none", message: "Request cancelled" }));
            }, { once: true }));
          }
          if (method === "abort_upload") {
            cleanup();
            return new Promise(resolve => {
              releaseCleanup = async () => { resolve(await request(method, params, options)); };
            });
          }
          return request(method, params, options);
        });
      }
      const source = new File(["@misc{plan}"], "refs.bib");
      if (entry === "picker") {
        const click = vi.spyOn(HTMLInputElement.prototype, "click");
        await user.click(screen.getByRole("button", { name: "New menu" }));
        await user.click(screen.getByRole("menuitem", { name: "Upload files…" }));
        const picker = click.mock.instances.find((input): input is HTMLInputElement => input instanceof HTMLInputElement && input.type === "file");
        expect(picker).toBeDefined();
        await user.upload(picker!, source);
      } else {
        const list = screen.getByRole("listbox", { name: "Collection notes and files" });
        fireEvent.drop(list, { dataTransfer: { types: ["Files"], files: [source] } });
      }
      if (stalls) {
        await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
        await act(async () => { deadline.abort(new DOMException("Upload took too long", "TimeoutError")); });
        await waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
        expect(await screen.findByText("Couldn’t confirm whether refs.bib was uploaded. Check the collection’s files before uploading again.", {}, { timeout: 800 })).toBeVisible();
        expect(screen.queryByRole("progressbar", { name: "Attachment progress for refs.bib" })).not.toBeInTheDocument();
        expect(await gateway.listFiles()).toEqual([]);
        return;
      }
      expect(await screen.findByText("Uploaded “refs.bib”.")).toBeVisible();
      expect(await screen.findByRole("option", { name: /^refs\.bib/ })).toBeVisible();
      expect(await gateway.listFiles()).toEqual([expect.objectContaining({ path: "Attachments/refs.bib", size: source.size })]);
    } finally {
      await releaseCleanup?.();
      gateway.dispose();
      closeNativeFixtures();
    }
  });

  it("inserts an attachment link only into the note it was uploaded for", async () => {
    const gateway = new DemoCollectionGateway(3);
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await screen.findByRole("textbox", { name: "Note body" });
    await user.click(screen.getByRole("button", { name: "More note actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Attach file…" }));
    await user.upload(document.querySelector<HTMLInputElement>(".attachment-input")!, new File(["text"], "readme.txt", { type: "text/plain" }));
    const body = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Note body" }).value;
    await waitFor(() => expect(body()).toContain("[readme.txt](<Attachments/readme.txt>)"));

    await user.click(screen.getAllByRole("option").find((option) => !/shape of useful|readme|\.svg/iu.test(option.textContent ?? ""))!);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).not.toHaveValue("The shape of useful tools"));
    expect(body()).not.toContain("readme.txt");

    await user.click(screen.getByRole("button", { name: "New note" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue(""));
    await user.type(screen.getByRole("textbox", { name: "Note title" }), "Fresh");
    await user.tab();
    await waitFor(async () => expect((await gateway.read("Fresh.md")).path).toBe("Fresh.md"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(body()).toBe("");
    expect((await gateway.read("Fresh.md")).body).not.toContain("readme.txt");
  });

  it("does not reload the collection index after saving one note", async () => {
    const gateway = new SaveCountingGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    const body = await screen.findByRole("textbox", { name: "Note body" });
    await gateway.watchStarted;
    expect(gateway.listCalls).toBe(1);
    await user.type(body, "\nA local update.");
    await waitFor(async () => expect((await gateway.read("Notes/the-shape-of-useful-tools.md")).body).toContain("A local update."), { timeout: 2_000 });
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(gateway.listCalls).toBe(1);
  });

  it("refreshes an open note when it changes through the connector", async () => {
    const gateway = new RemoteChangeGateway();
    render(<App gateway={gateway} />);

    expect(await screen.findByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");
    await gateway.watchStarted;
    await gateway.modifyRemotely();

    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Changed on another device"));
    expect(screen.getByRole("textbox", { name: "Note body" })).toHaveValue("The remote version is current.\n");
  });

  it("preserves local edits when a remote change arrives", async () => {
    const gateway = new RemoteChangeGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    const body = await screen.findByRole("textbox", { name: "Note body" });
    await gateway.watchStarted;
    await user.type(body, "\nA local sentence.");
    await gateway.modifyRemotely();

    expect(await screen.findByRole("alert")).toHaveTextContent("changed elsewhere");
    expect((body as HTMLTextAreaElement).value).toContain("A local sentence.");
    expect(screen.getByText("Needs attention")).toBeInTheDocument();
    await user.click(screen.getByText("Review differences"));
    const diff = screen.getByRole("table", { name: "Body differences" });
    expect(within(diff).getByText(/A local sentence/)).toBeInTheDocument();
    expect(within(diff).getByText("The remote version is current.")).toBeInTheDocument();
    expect(screen.getAllByText("Changed on another device")).toHaveLength(2); // remote index title and conflict preview
    await new Promise((resolve) => setTimeout(resolve, 750));
    expect(gateway.updateCalls).toBe(0);

    await user.click(screen.getByRole("button", { name: "Keep my edits" }));
    await waitFor(() => expect(gateway.updateCalls).toBe(1));
    expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");
    expect((body as HTMLTextAreaElement).value).toContain("A local sentence.");
  });

  it("names a new folder in the rail and opens its first note", async () => {
    const gateway = new DemoCollectionGateway(2);
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" });
    const folderNavigation = screen.getByRole("group", { name: "Folders" });
    await user.click(within(folderNavigation).getByRole("button", { name: "New folder" }));
    await user.keyboard("{Escape}");
    expect(within(folderNavigation).queryByRole("textbox")).not.toBeInTheDocument();

    await user.click(within(folderNavigation).getByRole("button", { name: "New folder" }));
    const name = within(folderNavigation).getByRole("textbox", { name: "Name of the new folder" });
    expect(name).toHaveFocus();
    expect(name).toHaveAccessibleDescription("Opens a new note in the folder.");
    await user.type(name, "Research{Enter}");
    expect(within(folderNavigation).queryByRole("textbox")).not.toBeInTheDocument();

    const title = screen.getByRole("textbox", { name: "Note title" });
    await waitFor(() => expect(title).toHaveFocus());
    expect(document.querySelector(".note-path-pending")).toHaveAttribute("title", "Research/Untitled.md");
    await user.type(title, "Reading list");
    await user.tab();
    expect(await screen.findByRole("button", { name: "Research/Reading list.md" })).toBeInTheDocument();
    expect(await gateway.read("Research/Reading list.md")).toBeDefined();
    expect(within(folderNavigation).getByRole("button", { name: /^Show notes in Research,/ })).toBeInTheDocument();
  });

  it("reveals nested folders on demand and remembers their disclosure state", async () => {
    const gateway = new DemoCollectionGateway(2);
    await gateway.create({
      title: "Nested plan",
      body: "",
      path: "Projects/Alpha/Nested plan.md",
      properties: {}
    });
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" });
    const folders = screen.getByRole("group", { name: "Folders" });
    await waitFor(() => expect(folders).toHaveAttribute("aria-busy", "false"));
    expect(within(folders).queryByRole("button", { name: /^Show notes in Projects\/Alpha,/ })).not.toBeInTheDocument();
    const disclosure = within(folders).getByRole("button", { name: "Expand Projects" });
    await user.click(disclosure);

    const nestedFolder = within(folders).getByRole("button", { name: /^Show notes in Projects\/Alpha,/ });
    await user.click(nestedFolder);
    expect(screen.getByRole("heading", { name: "Projects/Alpha" })).toBeInTheDocument();
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem("mdbase-editor:expanded-folders:00000000-0000-4000-8000-000000000001") ?? "[]")).toContain("Projects");
  });

  it("creates a nested folder from a folder context menu", async () => {
    const gateway = new DemoCollectionGateway(4);
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" });
    const folders = screen.getByRole("group", { name: "Folders" });
    fireEvent.contextMenu(await within(folders).findByRole("button", { name: /^Show notes in Projects,/ }), {
      clientX: 60,
      clientY: 120
    });
    const menu = await screen.findByRole("menu", { name: "Projects folder actions" });
    expect(within(menu).getByRole("menuitem", { name: "New note here" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "Copy path" })).toBeInTheDocument();
    await user.click(within(menu).getByRole("menuitem", { name: "New subfolder" }));

    await user.type(await within(folders).findByRole("textbox", { name: "Name of the new folder in Projects" }), "Roadmap{Enter}");
    await waitFor(() => expect(document.querySelector(".note-path-pending")).toHaveAttribute("title", "Projects/Roadmap/Untitled.md"));
    await user.type(screen.getByRole("textbox", { name: "Note title" }), "Index");
    await user.tab();
    await waitFor(async () => expect(await gateway.read("Projects/Roadmap/Index.md")).toBeDefined());
  });

  it("seeds new notes from the active search filter", async () => {
    const gateway = new DemoCollectionGateway(12);
    const user = userEvent.setup();
    render(<App gateway={gateway} />);
    const search = await screen.findByRole("combobox", { name: "Search notes and files" });
    await user.type(search, "#ideas{Enter}");
    expect(screen.getByRole("heading", { name: "#ideas" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "New note" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue(""));
    await user.type(screen.getByRole("textbox", { name: "Note title" }), "Tagged from filter");
    await user.tab();
    await waitFor(async () => expect((await gateway.read("Tagged from filter.md")).frontmatter.tags).toEqual(["ideas"]));
    await user.type(screen.getByRole("combobox", { name: "Search notes and files" }), "type:note{Enter}");
    await user.click(screen.getByRole("button", { name: "New note" }));
    // The type the list is filtered to is the new note's type, and its folder is where the note goes.
    await waitFor(() => expect(document.querySelector(".note-path-pending")).toHaveAttribute("title", "Notes/Untitled.md"));
    expect(screen.getByRole("textbox", { name: "Note title" })).toHaveAttribute("placeholder", "Title");
  });

  it("finds a note whose only tag is inline by #tag and tag:, though its listed record has no tags", async () => {
    const gateway = new TaglessRecordViewsGateway(1);
    await gateway.create({ path: "Inline.md", title: "Inline only", body: "Inline #inlinemarker here.", properties: {} });
    const searchTag = vi.spyOn(gateway, "searchTag");
    const user = userEvent.setup();
    render(<App gateway={gateway} />);
    const list = await screen.findByRole("region", { name: "Notes and files" });
    expect(await within(list).findByRole("option", { name: /Inline only/ })).toBeInTheDocument();
    const search = screen.getByRole("combobox", { name: "Search notes and files" });
    for (const query of ["#inlinemarker", "tag:inlinemarker"]) {
      await user.clear(search);
      await user.type(search, `${query}{Enter}`);
      await waitFor(() => expect(within(list).getAllByRole("option").map((option) => option.textContent)).toEqual([expect.stringContaining("Inline only")]));
    }
    expect(searchTag).toHaveBeenCalledWith("inlinemarker", expect.anything());
  });

  it("filters collection folders and facets and follows backlinks", async () => {
    const user = userEvent.setup();
    render(<App gateway={new DemoCollectionGateway(12)} />);

    await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" });
    const folders = screen.getByRole("group", { name: "Folders" });
    expect(within(folders).queryByRole("button", { name: "Folders" })).not.toBeInTheDocument();
    expect(within(folders).getByRole("button", { name: "New folder" })).toBeInTheDocument();
    await user.click(await within(folders).findByRole("button", { name: /^Show notes in Archive,/ }));
    expect(screen.getByRole("heading", { name: "Archive" })).toBeInTheDocument();
    expect(screen.getAllByRole("option")).toHaveLength(2);

    expect(screen.queryByRole("group", { name: "Tags" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Search filters" }));
    await user.click(within(screen.getByRole("listbox", { name: "Search filters" })).getByRole("option", { name: /^#ideas/ }));
    expect(screen.getByRole("heading", { name: "#ideas" })).toBeInTheDocument();
    // Tag filters are the runtime's answers.
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(4));

    expect(screen.queryByRole("group", { name: "By type" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Search filters" }));
    await user.click(within(screen.getByRole("listbox", { name: "Search filters" })).getByRole("option", { name: /^type:note/ }));
    expect(screen.getByRole("heading", { name: "note" })).toBeInTheDocument();
    expect(screen.getAllByRole("option")).toHaveLength(3);

    const collection = screen.getByRole("complementary", { name: "Collection navigation" });
    await user.click(within(collection).getByRole("button", { name: /^All notes, / }));
    await user.click(screen.getByText("The shape of useful tools", { selector: ".note-title" }));
    const backlinks = screen.getByRole("region", { name: "Linked from" });
    const linkedNotes = within(backlinks.querySelector<HTMLElement>(".backlink-list")!);
    await waitFor(() => expect(linkedNotes.getAllByRole("button")).toHaveLength(1));
    await user.click(linkedNotes.getByRole("button", { name: /Garden notes 2/ }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2"));
    expect(screen.getByRole("region", { name: "Linked from" })).toBeInTheDocument();
  });

  it("sorts the note list, preserves relevance during search, and clears the active scope", async () => {
    const user = userEvent.setup();
    render(<App gateway={new DemoCollectionGateway(4)} />);

    await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" });
    await screen.findByText("5 notes · 2 files");
    const noteList = screen.getByRole("listbox", { name: "Collection notes and files" });
    await within(noteList).findByText("The shape of useful tools", { selector: ".note-title" });
    expect(within(noteList).getAllByRole("option")[0]).toHaveAccessibleName(/The shape of useful tools/);

    await user.click(screen.getByRole("button", { name: "View options" }));
    const menu = screen.getByRole("menu", { name: "Note view options" });
    expect(within(menu).getByRole("menuitemradio", { name: "Modified" })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).getByRole("menuitemradio", { name: "Newest first" })).toHaveAttribute("aria-checked", "true");
    await user.click(within(menu).getByRole("menuitemradio", { name: "Title" }));

    expect(within(noteList).getAllByRole("option")[0]).toHaveAccessibleName(/A quiet interface 3/);
    expect(screen.getByText("5 notes · 2 files · Title: A–Z")).toBeInTheDocument();

    const search = screen.getByRole("combobox", { name: "Search notes and files" });
    await user.type(search, "quiet interface");
    expect(await screen.findByText("1 found · relevance")).toBeInTheDocument();
    await user.clear(search);

    const folders = screen.getByRole("group", { name: "Folders" });
    await user.click(within(folders).getByRole("button", { name: /^Show notes in Notes,/ }));
    expect(screen.getByRole("heading", { name: "Notes" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Remove folder filter Notes" }));

    expect(screen.getByRole("heading", { name: "All notes" })).toBeInTheDocument();
    expect(within(noteList).getAllByRole("option")).toHaveLength(7);
    expect(within(noteList).getAllByRole("option")[0]).toHaveAccessibleName(/A quiet interface 3/);
  });

  it("edits existing types and creates new ones with a compatibility warning", async () => {
    const gateway = new DemoCollectionGateway(4);
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" });
    const collection = screen.getByRole("complementary", { name: "Collection navigation" });
    await user.click(within(collection).getByRole("button", { name: "Types (1)" }));

    const description = await screen.findByRole("textbox", { name: "Description" });
    expect(screen.queryByText(/Saving affects every/)).not.toBeInTheDocument();
    await user.clear(description);
    await user.type(description, "A durable general note.");
    expect(screen.getByText(/Saving affects every/)).toHaveTextContent("Saving affects every note of type note");
    await user.click(screen.getByRole("button", { name: "Add field" }));
    const addedField = screen.getByDisplayValue("field").closest<HTMLElement>(".visual-field-row")!;
    await user.click(within(addedField).getByRole("checkbox", { name: "Required" }));
    await user.click(screen.getByRole("button", { name: "Review changes" }));
    expect(screen.getByRole("heading", { name: "Review type changes" })).toBeInTheDocument();
    expect(screen.getByText(/1 note is missing required field/)).toHaveTextContent("field");
    await user.click(screen.getByRole("button", { name: "Confirm update" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Review changes" })).toBeDisabled());
    expect(screen.queryByText("Saved", { selector: ".type-inspector-bar .mdbase-save-notice" })).not.toBeInTheDocument();
    expect((await gateway.readType("note")).document).toContain("A durable general note.");

    await user.click(screen.getByRole("button", { name: "YAML" }));
    expect((await screen.findByRole("textbox", { name: "note type YAML" }) as HTMLTextAreaElement).value).toContain("kind: mdbase.type");

    await user.click(screen.getByRole("button", { name: /Add a type/ }));
    await user.click(await screen.findByRole("button", { name: "New type" }));
    const newTypeName = await screen.findByRole("textbox", { name: "Name" });
    await user.clear(newTypeName);
    await user.type(newTypeName, "project");
    await user.click(screen.getByRole("button", { name: "Review changes" }));
    await user.click(screen.getByRole("button", { name: "Create type" }));

    expect(await screen.findByRole("heading", { name: "project" })).toBeInTheDocument();
    expect((await gateway.describe()).types.map((type) => type.name)).toContain("project");
  }, 15_000);

  it("keeps the note frame stable while a note is loading", async () => {
    const gateway = new SlowReadGateway();
    render(<App gateway={gateway} />);

    const loading = await screen.findByLabelText("Loading note");
    expect(loading).toHaveAttribute("aria-busy", "true");
    gateway.releaseRead();
    expect(await screen.findByRole(
      "textbox",
      { name: "Note title" },
      { timeout: 10_000 }
    )).toHaveValue("The shape of useful tools");
    expect(screen.queryByLabelText("Loading note")).not.toBeInTheDocument();
  }, 15_000);

  it("shows an explicit opening state without previewing unstable sidebars", async () => {
    const gateway = new SlowDescriptionGateway();
    render(<App gateway={gateway} />);

    const opening = await screen.findByLabelText("Opening collection");
    expect(opening).toHaveAttribute("aria-busy", "true");
    expect(opening).toHaveAttribute("data-loading-state", "opening");
    expect(screen.getByText("Reading notes and files")).toBeInTheDocument();
    expect(opening.querySelector(".opening-rail, .opening-list")).toBeNull();
    gateway.releaseDescription();
    expect(await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" })).toBeInTheDocument();
  });

  it("opens the first note after the first page while the remaining index loads", async () => {
    const gateway = new ProgressiveListGateway(12);
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    expect(await screen.findByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");
    expect(screen.getByText("1 of 13 notes · 2 files")).toBeInTheDocument();
    const folderNavigation = screen.getByRole("group", { name: "Folders" });
    expect(folderNavigation).toHaveAttribute("aria-busy", "true");
    expect(within(folderNavigation).getByRole("status")).toHaveTextContent("Loading");
    expect(within(folderNavigation).getByRole("button", { name: "Show notes in Notes, 1 note · 0 files so far" })).toHaveTextContent("1+");
    expect(gateway.listCalls).toBe(1);

    gateway.releaseStructure();
    expect(await screen.findByText("13 notes · 2 files")).toBeInTheDocument();
    expect(folderNavigation).toHaveAttribute("aria-busy", "false");
    expect(within(folderNavigation).queryByRole("status")).not.toBeInTheDocument();
    expect(within(folderNavigation).getByRole("button", { name: "Show notes in Notes, 3 notes · 0 files" })).toHaveTextContent("3");

    await user.type(screen.getByRole("combobox", { name: "Search notes and files" }), "Record 3 remains");
    // Body matches come from the collection: no note text is loaded for them,
    // so a title taken from that text is not shown yet.
    expect(await screen.findByRole("option", { name: /a-quiet-interface-3/ })).toBeInTheDocument();
    await user.clear(screen.getByRole("combobox", { name: "Search notes and files" }));
    expect(await screen.findByText("13 notes · 2 files")).toBeInTheDocument();
    expect(gateway.listCalls).toBe(1);
  });

  it("asks the collection for body matches and reads text only for their excerpts", async () => {
    const gateway = new DemandContentGateway();
    render(<App gateway={gateway} />);

    expect(await screen.findByText("4 notes · 2 files")).toBeInTheDocument();
    const search = screen.getByRole("combobox", { name: "Search notes and files" });
    const query = "Remains lightweight";
    // Deliver each input in the same event-loop turn so only the final debounce can fire.
    for (let length = 1; length <= query.length; length++) {
      fireEvent.change(search, { target: { value: query.slice(0, length) } });
    }
    expect(gateway.searched).toEqual([]);
    await waitFor(() => expect(gateway.searched).toEqual(["remains", "lightweight"]));
    expect(screen.getAllByText("Searching").length).toBeGreaterThan(0);
    expect(screen.queryByRole("option", { name: /a-quiet-interface-3/ })).not.toBeInTheDocument();
    gateway.releaseSearch();

    const match = await screen.findByRole("option", { name: /a-quiet-interface-3/ });
    expect(screen.getByText("1 found · relevance")).toBeInTheDocument();
    await waitFor(() => expect(match).toHaveTextContent("Record 3 remains lightweight"));
    expect(gateway.hydrateCalls).toBe(0);
    expect(gateway.searched).toHaveLength(2);
  });

  it("lists backlinks without loading note text and keeps failed lookups actionable", async () => {
    const gateway = new RetryingContentGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);
    await screen.findByText("4 notes · 2 files");
    await screen.findByRole("textbox", { name: "Note body" });
    const region = screen.getByRole("region", { name: "Linked from" });
    const linked = () => within(region.querySelector<HTMLElement>(".backlink-list")!).queryAllByRole("button");
    await user.click(await within(region).findByRole("button", { name: "Retry backlinks" }));
    expect(region).not.toHaveTextContent("The backlinks lookup failed.");
    await waitFor(() => expect(linked()).toHaveLength(1));
    expect(gateway.backlinksCalls).toBe(2);
    expect(gateway.hydrateCalls).toBe(0);

    // Unlinked mentions still read note text, on demand.
    await user.click(within(region).getByText(/Unlinked mentions/));
    const retry = await within(region).findByRole("button", { name: "Retry" });
    expect(region).toHaveTextContent("The full-text index could not be read.");
    await user.click(retry);
    await waitFor(() => expect(region).not.toHaveTextContent("The full-text index could not be read."));
    expect(gateway.hydrateCalls).toBe(2);
    expect(linked()).toHaveLength(1);
  });

  it("keeps a failed body search actionable and retries it", async () => {
    const gateway = new RetryingContentGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await screen.findByText("4 notes · 2 files");
    fireEvent.change(screen.getByRole("combobox", { name: "Search notes and files" }), { target: { value: "Record 3 remains" } });
    const retry = await screen.findByRole("button", { name: "Retry search" });
    expect(retry).toHaveAttribute("title", "The body search failed.");
    expect(screen.getByText(/found so far · incomplete/)).toBeInTheDocument();
    await user.click(retry);

    expect(await screen.findByRole("option", { name: /a-quiet-interface-3/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry search" })).not.toBeInTheDocument();
    expect(gateway.hydrateCalls).toBe(0);
  });

  it("uses the create response for editing and targeted reconciliation without re-listing", async () => {
    const gateway = new CountingGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" });
    await screen.findByRole("textbox", { name: "Note title" });
    const listCalls = gateway.listCalls;
    const readCalls = gateway.readCalls;
    await user.click(screen.getByRole("button", { name: "New note" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue(""));
    await user.type(screen.getByRole("textbox", { name: "Note title" }), "Fast note");
    await user.tab();

    expect(await screen.findByRole("button", { name: "Fast note.md" })).toBeInTheDocument();
    expect(gateway.createCalls).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(gateway.listCalls).toBe(listCalls);
    // The legacy demo authority emulates the scoped membership query with one
    // point lookup. This is not another editing-session refresh; qualified real
    // authorities use metadata and avoid the document reread (SDK regression test).
    expect(gateway.readCalls).toBe(readCalls + 1);

    await user.click(screen.getByRole("button", { name: "Fast note.md" }));
    const path = screen.getByRole("textbox", { name: "Markdown path" });
    await user.clear(path);
    await user.type(path, "Adversarial/Fast note.md{Enter}");
    expect(await screen.findByRole("button", { name: "Adversarial/Fast note.md" })).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(gateway.listCalls).toBe(listCalls);

    await user.click(screen.getByLabelText("More note actions"));
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    await waitFor(() => expect(gateway.deleteCalls).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(gateway.listCalls).toBe(listCalls);
  });

  it("searches note text through the collection without re-listing or another watcher", async () => {
    const gateway = new CountingGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" });
    const listCalls = gateway.listCalls;
    await user.type(screen.getByRole("combobox", { name: "Search notes and files" }), "Record 3 remains");

    expect(await screen.findByRole("option", { name: /A quiet interface 3/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Garden notes 2/ })).not.toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(gateway.listCalls).toBe(listCalls);
    expect(gateway.watchCalls).toBe(1);
  });

  it.each(["ctrlKey", "metaKey"] as const)("uses P everywhere and opens Commands with K outside the note body (%s)", async (modifier) => {
    render(<App gateway={new DemoCollectionGateway(4)} />);
    const body = await screen.findByRole("textbox", { name: "Note body" });
    const search = screen.getByRole("combobox", { name: "Search notes and files" });
    expect(screen.getByRole("button", { name: /^Commands / }).title).toContain("K");
    const title = screen.getByRole("textbox", { name: "Note title" });
    for (const target of [title, search, body, screen.getByRole("button", { name: "Note properties" })]) {
      target.focus();
      // The mocked writer lacks CodeMirror's key target. Its link chord is covered in Chromium.
      if (target !== body) {
        expect(fireEvent.keyDown(target, { key: "k", [modifier]: true })).toBe(false);
        expect(screen.getByRole("dialog", { name: "Quick open" })).toBeInTheDocument();
        fireEvent.keyDown(window, { key: "Escape" });
      }
      fireEvent.keyDown(target, { key: "p", [modifier]: true });
      expect(screen.getByRole("dialog", { name: "Quick open" })).toBeInTheDocument();
      fireEvent.keyDown(window, { key: "Escape" });
    }
  });

  it("fuzzy-searches titles and paths and quick-opens recent notes", async () => {
    const gateway = new DemoCollectionGateway(12);
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    const search = await screen.findByRole("combobox", { name: "Search notes and files" });
    await user.type(search, "shp usfl");
    expect((await screen.findAllByRole("option", { name: /The shape of useful tools/ })).length).toBeGreaterThan(0);
    expect(screen.queryByRole("option", { name: /Garden notes 2/ })).not.toBeInTheDocument();
    await user.clear(search);
    await user.click(screen.getByRole("option", { name: /Garden notes 2/ }));

    fireEvent.keyDown(window, { key: "p", ctrlKey: true });
    const quickOpen = await screen.findByRole("dialog", { name: "Quick open" });
    expect(within(quickOpen).getByText("Notes", { selector: '[role="presentation"]' })).toBeInTheDocument();
    const finder = within(quickOpen).getByRole("combobox", { name: "Find a note or action" });
    await user.type(finder, "qstn kpng");
    expect(within(quickOpen).getByRole("option", { name: /Questions worth keeping 7/ })).toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("textbox", { name: "Note title" })).toHaveValue("Questions worth keeping 7");
  });

  it("navigates notes and reveals keyboard help without leaving the editor", async () => {
    const user = userEvent.setup();
    const gateway = new DemoCollectionGateway(4);
    const read = vi.spyOn(gateway, "read");
    render(<App gateway={gateway} />);

    expect(await screen.findByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");
    fireEvent.keyDown(window, { key: "j", altKey: true });
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2"));
    expect(read).toHaveBeenCalledWith("Journal/garden-notes-2.md");
    fireEvent.keyDown(window, { key: "k", altKey: true });
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools"));

    fireEvent.keyDown(window, { key: "?" });
    const help = screen.getByRole("dialog", { name: "Shortcuts" });
    expect(help).toHaveTextContent("Quick open");
    expect(help).toHaveTextContent("Find in note");
    expect(help).toHaveTextContent("Bold");
    expect(help).toHaveTextContent("Markdown commands");
    expect(help).toHaveTextContent("Next note in the list");
    await user.click(within(help).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Shortcuts" })).not.toBeInTheDocument();
  });

  it("opens other notes while the current note saves in the background", async () => {
    const gateway = new SlowUpdateGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    const body = await screen.findByRole("textbox", { name: "Note body" });
    gateway.readPaths.length = 0;
    await user.type(body, "\nPending change.");
    await gateway.updateStarted;

    const first = screen.getByRole("option", { name: /The shape of useful tools/ });
    const second = screen.getByRole("option", { name: /Garden notes 2/ });
    await user.click(second);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2"));
    expect(first).toHaveAttribute("aria-busy", "true");
    expect(first.querySelector("time")).toBeInTheDocument();
    expect(first).not.toHaveTextContent("Saving");

    const third = screen.getByRole("option", { name: /A quiet interface 3/ });
    await user.click(third);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("A quiet interface 3"));

    gateway.releaseUpdate();
    await waitFor(() => expect(first).not.toHaveAttribute("aria-busy"));
    expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("A quiet interface 3");
    expect(gateway.readPaths).toContain("Journal/garden-notes-2.md");
    expect(gateway.readPaths.at(-1)).toBe("Projects/a-quiet-interface-3.md");
    expect((await gateway.read("Notes/the-shape-of-useful-tools.md")).body).toContain("Pending change.");
  });

  it("saves a second note while the first note is still saving", async () => {
    const gateway = new SlowUpdateGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await user.type(await screen.findByRole("textbox", { name: "Note body" }), "\nFirst note change.");
    await gateway.updateStarted;
    await user.click(screen.getByRole("option", { name: /Garden notes 2/ }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2"));
    await user.type(screen.getByRole("textbox", { name: "Note body" }), "\nSecond note change.");

    await waitFor(async () => {
      expect((await gateway.read("Journal/garden-notes-2.md")).body).toContain("Second note change.");
    }, { timeout: 2_000 });
    expect((await gateway.read("Notes/the-shape-of-useful-tools.md")).body).not.toContain("First note change.");

    gateway.releaseUpdate();
    await waitFor(async () => {
      expect((await gateway.read("Notes/the-shape-of-useful-tools.md")).body).toContain("First note change.");
    });
  });

  it("reopens the cached draft while its background save is still running", async () => {
    const gateway = new SlowUpdateGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    const body = await screen.findByRole("textbox", { name: "Note body" });
    await user.type(body, "\nStill here.");
    await gateway.updateStarted;
    const readsBeforeNavigation = gateway.readPaths.length;
    await user.click(screen.getByRole("option", { name: /Garden notes 2/ }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2"));
    await user.click(screen.getByRole("option", { name: /The shape of useful tools/ }));

    expect((screen.getByRole("textbox", { name: "Note body" }) as HTMLTextAreaElement).value).toContain("Still here.");
    expect(gateway.readPaths.length).toBe(readsBeforeNavigation + 1);
    gateway.releaseUpdate();
    await waitFor(async () => expect((await gateway.read("Notes/the-shape-of-useful-tools.md")).body).toContain("Still here."));
    expect((screen.getByRole("textbox", { name: "Note body" }) as HTMLTextAreaElement).value).toContain("Still here.");
  });

  it("keeps a background save failure attached to its note", async () => {
    const gateway = new FailingUpdateGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await user.type(await screen.findByRole("textbox", { name: "Note body" }), "\nUnsaved sentence.");
    await gateway.updateStarted;
    await user.click(screen.getByRole("option", { name: /Garden notes 2/ }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2"));
    gateway.failUpdate();

    expect(await screen.findByText(/Couldn’t save “The shape of useful tools”/)).toBeInTheDocument();
    const failed = screen.getByRole("option", { name: /The shape of useful tools.*Save failed/ });
    await user.click(failed);
    expect((screen.getByRole("textbox", { name: "Note body" }) as HTMLTextAreaElement).value).toContain("Unsaved sentence.");
    expect(screen.getByText("Needs attention")).toBeInTheDocument();
    const recoveredGateway: DemoCollectionGateway = gateway;
    recoveredGateway.update = DemoCollectionGateway.prototype.update.bind(gateway);
    await user.click(screen.getByRole("button", { name: "Retry save" }));
    await waitFor(async () => expect((await gateway.read("Notes/the-shape-of-useful-tools.md")).body).toContain("Unsaved sentence."));
    await waitFor(() => expect(screen.queryByText("Needs attention")).not.toBeInTheDocument());
  });

  it("shows the specific refusal reason in the editor notice without logging note contents", async () => {
    const gateway = new DemoCollectionGateway(3);
    const secretBody = "PRIVATE-BODY-SENTINEL-1838";
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnLog = vi.spyOn(console, "warn").mockImplementation(() => {});
    const infoLog = vi.spyOn(console, "info").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const realUpdate = gateway.update.bind(gateway);
    let rejectWrites = true;
    let markRejected!: () => void;
    const updateRejected = new Promise<void>((resolve) => { markRejected = resolve; });
    let markSaved!: () => void;
    const updateSaved = new Promise<void>((resolve) => { markSaved = resolve; });
    gateway.update = async (base, change) => {
      if (rejectWrites) {
        markRejected();
        throw new MdbaseError({
          code: "invalid_record",
          recovery: "fix_request",
          message: `\`${base.path}\` would not be valid`,
          issues: [
            {
              code: "schema_required",
              severity: "error",
              message: "required property `dateCreated` is missing",
              details: { location: "/dateCreated", type: "task" }
            }
          ]
        });
      }
      const saved = await realUpdate(base, change);
      markSaved();
      return saved;
    };

    try {
      const user = userEvent.setup();
      render(<App gateway={gateway} />);

      const body = await screen.findByRole("textbox", { name: "Note body" });
      fireEvent.change(body, { target: { value: `${(body as HTMLTextAreaElement).value}\n${secretBody}` } });
      await updateRejected;

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("required property `dateCreated` is missing");
      expect(screen.getByText("Needs attention")).toBeInTheDocument();
      expect((body as HTMLTextAreaElement).value).toContain(secretBody);

      for (const spy of [errorLog, warnLog, infoLog, logSpy]) {
        expect(JSON.stringify(spy.mock.calls)).not.toContain(secretBody);
      }

      rejectWrites = false;
      await user.click(screen.getByRole("button", { name: "Retry save" }));
      await updateSaved;
      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
      expect((await gateway.read("Notes/the-shape-of-useful-tools.md")).body).toContain(secretBody);
    } finally {
      errorLog.mockRestore();
      warnLog.mockRestore();
      infoLog.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("orders property updates behind a note save without blocking navigation", async () => {
    const gateway = new SlowUpdateGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await user.type(await screen.findByRole("textbox", { name: "Note body" }), "\nBefore properties.");
    await gateway.updateStarted;
    await user.click(screen.getByRole("button", { name: "Note properties" }));
    await user.click(await screen.findByRole("button", { name: "Add property" }));
    await user.keyboard("status{Enter}");
    await user.type(screen.getByRole("textbox", { name: "status" }), "draft{Enter}");
    expect(screen.queryByText("Changes save automatically")).not.toBeInTheDocument();

    await user.click(screen.getByRole("option", { name: /Garden notes 2/ }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2"));
    expect(gateway.events).not.toContain("properties");
    gateway.releaseUpdate();

    await waitFor(() => expect(gateway.events).toContain("properties"));
    expect(gateway.events.indexOf("save:end")).toBeLessThan(gateway.events.indexOf("properties"));
    expect((await gateway.read("Notes/the-shape-of-useful-tools.md")).frontmatter.status).toBe("draft");
    expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");
  });

  it("orders rename preflight and mutation behind an active note save", async () => {
    const gateway = new SlowUpdateGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await user.type(await screen.findByRole("textbox", { name: "Note body" }), "\nBefore rename.");
    await gateway.updateStarted;
    await user.click(screen.getByRole("button", { name: "Notes/the-shape-of-useful-tools.md" }));
    const path = screen.getByRole("textbox", { name: "Markdown path" });
    await user.clear(path);
    await user.type(path, "Notes/renamed-in-background.md{Enter}");
    expect(gateway.events).not.toContain("preflight:rename");
    gateway.releaseUpdate();
    await user.click(await screen.findByRole("button", { name: "Rename and update links" }));
    await user.click(screen.getByRole("option", { name: /Garden notes 2/ }));

    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2"));
    await waitFor(() => expect(gateway.events).toContain("rename"));
    expect(gateway.events.indexOf("save:end")).toBeLessThan(gateway.events.indexOf("preflight:rename"));
    expect(gateway.events.indexOf("preflight:rename")).toBeLessThan(gateway.events.indexOf("rename"));
    expect(gateway.events.indexOf("save:end")).toBeLessThan(gateway.events.indexOf("rename"));
    expect((await gateway.list()).notes.some((note) => note.path === "Notes/renamed-in-background.md")).toBe(true);
    expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");
  });

  it("shows long-running link updates beside the open note", async () => {
    const gateway = new SlowRenameGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await user.click(await screen.findByRole("button", { name: "Notes/the-shape-of-useful-tools.md" }));
    const path = screen.getByRole("textbox", { name: "Markdown path" });
    await user.clear(path);
    await user.type(path, "Notes/renamed-with-links.md{Enter}");
    await user.click(await screen.findByRole("button", { name: "Rename and update links" }));
    await gateway.renameStarted;

    expect(screen.getAllByText("Updating 1 linked note", { exact: true })).toHaveLength(2);
    gateway.releaseRename();
    await waitFor(() => expect(screen.getByTitle("Rename Markdown path")).toHaveTextContent("renamed-with-links.md"));
    expect(screen.queryByText("Saved", { exact: true })).not.toBeInTheDocument();
  });

  it("cancels a resumable rename without losing its recovery action", async () => {
    const gateway = new CancellableRenameGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await user.click(await screen.findByRole("button", { name: "Notes/the-shape-of-useful-tools.md" }));
    const path = screen.getByRole("textbox", { name: "Markdown path" });
    await user.clear(path);
    await user.type(path, "Notes/resumable-rename.md{Enter}");
    await user.click(await screen.findByRole("button", { name: "Rename and update links" }));
    await gateway.renameStarted;

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect((await screen.findAllByText(/authoritative result/)).length).toBeGreaterThan(0);
    expect(screen.getByRole("textbox", { name: "Markdown path" })).toHaveValue("Notes/resumable-rename.md");

    await user.click(screen.getByRole("button", { name: "Resume rename" }));
    await waitFor(() => expect(gateway.recoveryCalls).toBe(1));
    expect(gateway.renameCalls).toBe(1);
    expect(await screen.findByRole("button", { name: "Notes/resumable-rename.md" })).toBeInTheDocument();
  });

  it("preflights linked renames and rewrites links in both directions on Undo", async () => {
    const gateway = new DemoCollectionGateway(3);
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await user.click(await screen.findByRole("button", { name: "Notes/the-shape-of-useful-tools.md" }));
    const path = screen.getByRole("textbox", { name: "Markdown path" });
    await user.clear(path);
    await user.type(path, "Archive/useful-tools.md{Enter}");

    expect(await screen.findByRole("alert")).toHaveTextContent("1 note contains links that will change");
    await user.click(screen.getByRole("button", { name: "Rename and update links" }));
    expect(await screen.findByRole("button", { name: "Archive/useful-tools.md" })).toBeInTheDocument();
    expect((await gateway.read("Journal/garden-notes-2.md")).body).toContain("Archive/useful-tools");

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByRole("button", { name: "Notes/the-shape-of-useful-tools.md" })).toBeInTheDocument();
    expect((await gateway.read("Journal/garden-notes-2.md")).body).toContain("Notes/the-shape-of-useful-tools");
  });

  it("orders validation behind a note save without blocking navigation", async () => {
    const gateway = new SlowUpdateGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await user.type(await screen.findByRole("textbox", { name: "Note body" }), "\nBefore validation.");
    await gateway.updateStarted;
    await user.click(screen.getByRole("button", { name: "More note actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Check note" }));
    await user.click(screen.getByRole("option", { name: /Garden notes 2/ }));

    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2"));
    expect(gateway.events).not.toContain("validate");
    gateway.releaseUpdate();
    await waitFor(() => expect(gateway.events).toContain("validate"));
    expect(gateway.events.indexOf("save:end")).toBeLessThan(gateway.events.indexOf("validate"));
    expect(screen.queryByText("No validation issues.")).not.toBeInTheDocument();
  });

  it("deletes a note immediately after its active save without confirmation", async () => {
    const gateway = new SlowUpdateGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await user.type(await screen.findByRole("textbox", { name: "Note body" }), "\nDiscard with note.");
    await gateway.updateStarted;
    await user.click(screen.getByRole("button", { name: "More note actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(gateway.events).not.toContain("delete");
    gateway.releaseUpdate();

    await waitFor(() => expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2"));
    await waitFor(() => expect(gateway.events).toContain("delete"));
    expect(gateway.events).not.toContain("preflight:delete");
    expect(gateway.events.indexOf("save:end")).toBeLessThan(gateway.events.indexOf("delete"));
    await waitFor(() => expect(screen.queryByRole("option", { name: /The shape of useful tools/ })).not.toBeInTheDocument());
    expect((await gateway.list()).notes.some((note) => note.path === "Notes/the-shape-of-useful-tools.md")).toBe(false);
  });

  it.each(["upload", "delete"] as const)("settles a native %s when the collection chooser drains and stays here", async action => {
    const path = "notes/plan.md";
    const { mdbase, connection } = await readyFixture({}, replica => {
      replica.seed({ path, frontmatter: { title: "Plan" }, body: "# Plan\n\nOn the page\n" });
    });
    const gateway = new NativeEditorGateway(mdbase, connection);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let leave!: () => boolean | Promise<boolean>;
    const user = userEvent.setup();
    const view = render(<App gateway={gateway} collectionSwitcher={beforeLeave => {
      leave = () => beforeLeave("choose_another");
      return null;
    }} />);
    try {
      await screen.findByRole("textbox", { name: "Note body" }, { timeout: 10_000 });
      if (action === "upload") {
        const send = gateway.uploadFile.bind(gateway);
        const upload = vi.spyOn(gateway, "uploadFile").mockImplementation(async (...args) => { await gate; return send(...args); });
        fireEvent.drop(screen.getByRole("listbox", { name: "Collection notes and files" }), {
          dataTransfer: { types: ["Files"], files: [new File(["text"], "paper.txt")] }
        });
        await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
      } else {
        const remove = gateway.delete.bind(gateway);
        const deleting = vi.spyOn(gateway, "delete").mockImplementation(async (...args) => { await gate; return remove(...args); });
        await user.click(screen.getByLabelText("More note actions"));
        await user.click(screen.getByRole("menuitem", { name: "Delete" }));
        await waitFor(() => expect(deleting).toHaveBeenCalledTimes(1));
      }
      await act(async () => {
        const drained = leave();
        release();
        expect(await drained).toBe(true);
      });
      if (action === "upload") {
        expect(await screen.findByText("Uploaded “paper.txt”.")).toBeVisible();
        await user.click(screen.getByRole("button", { name: "New menu" }));
        expect(screen.getByRole("menuitem", { name: "Upload files…" })).toBeEnabled();
      } else {
        expect(await screen.findByRole("button", { name: "Undo" })).toBeVisible();
        expect(screen.queryByText(/Deleting .*…/)).toBeNull();
      }
    } finally {
      release();
      view.unmount();
      gateway.dispose();
      closeNativeFixtures();
    }
  });

  it("restores a deleted note without reloading the collection", async () => {
    const gateway = new CountingGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await screen.findByRole("textbox", { name: "Note title" });
    const listCalls = gateway.listCalls;
    await user.click(screen.getByLabelText("More note actions"));
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    await user.click(await screen.findByRole("button", { name: "Undo" }));

    expect(await screen.findByRole("option", { name: /The shape of useful tools/ })).toBeInTheDocument();
    expect((await gateway.read("Notes/the-shape-of-useful-tools.md")).body).toContain("Good tools leave room");
    expect(gateway.listCalls).toBe(listCalls);
  });

  it("acknowledges a delete at once while it confirms, then offers a 30-second Undo that restores it", async () => {
    const gateway = new SlowDeleteGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    await screen.findByRole("textbox", { name: "Note title" });
    await user.click(screen.getByLabelText("More note actions"));
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    const deleting = await screen.findByText("Deleting The shape of useful tools…");
    expect(deleting.closest('[role="status"]')).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();

    gateway.releaseDelete();
    const undo = await screen.findByRole("button", { name: "Undo" });
    expect(undo.closest('[role="status"]')).toHaveTextContent("Deleted The shape of useful tools");
    await user.click(undo);
    expect(await screen.findByRole("option", { name: /The shape of useful tools/ })).toBeInTheDocument();
    expect((await gateway.read("Notes/the-shape-of-useful-tools.md")).body).toContain("Good tools leave room");
  });

  it("renders an explicit full-access explanation before authorization", async () => {
    const gateway = new DemoCollectionGateway(1);
    const disconnected = Object.create(gateway) as CollectionGateway;
    disconnected.sessionSnapshot = () => ({ status: "unselected", connections: [] });
    render(<App gateway={disconnected} />);
    expect(await screen.findByRole("button", { name: "Choose a collection" })).toBeInTheDocument();
    expect(screen.getByText(/collection you want to write in/i)).toBeInTheDocument();
    expect(await screen.findByText(/continue to mdbase\. sign in/i)).toBeInTheDocument();
    expect(screen.getByText(/return here automatically/i)).toBeInTheDocument();
    expect(screen.getByText(/your files stay where they are/i)).toBeInTheDocument();
    await userEvent.click(screen.getByText("Collection not listed?"));
    expect(screen.getByText(/upgrade a copy, verify that copy/i)).toBeInTheDocument();
    expect(screen.getByText(/original files can stay untouched/i)).toBeInTheDocument();
  });

  it("completes an authorization callback before reading the remembered connection", async () => {
    const gateway = new DemoCollectionGateway(1);
    const callbackGateway = Object.create(gateway) as CollectionGateway;
    const events: string[] = [];
    callbackGateway.startSession = vi.fn(async () => {
      events.push("complete");
      return gateway.sessionSnapshot();
    });
    callbackGateway.sessionSnapshot = vi.fn(() => {
      events.push("snapshot");
      return gateway.sessionSnapshot();
    });
    callbackGateway.onSessionChange = vi.fn(() => () => undefined);
    callbackGateway.describe = vi.fn(async () => {
      events.push("describe");
      return gateway.describe();
    });

    render(<App gateway={callbackGateway} />);

    expect(await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" })).toBeInTheDocument();
    expect(events.indexOf("complete")).toBeLessThan(events.indexOf("describe"));
  });

  it("opens person settings after the SDK restores the authorization return URL", async () => {
    const previousUrl = location.href;
    history.replaceState(null, "", "/?code=callback&state=callback");
    const gateway = new DemoCollectionGateway(1);
    const callbackGateway = Object.create(gateway) as CollectionGateway;
    callbackGateway.onSessionChange = vi.fn(() => () => undefined);
    callbackGateway.peopleDirectory = vi.fn(async () => ({
      account: { issuer: "https://connect.example", subject: "self", name: "Me" },
      me: { status: "unlinked" as const }, people: [], invalid: [], duplicateIds: []
    }));
    callbackGateway.startSession = vi.fn(async () => {
      // Redirect callbacks initially mount at the registered root. The SDK
      // restores the stored same-origin return URL before publishing readiness.
      await Promise.resolve();
      history.replaceState(null, "", "/?collection=demo&surface=settings#your-person");
      return gateway.sessionSnapshot();
    });
    try {
      render(<App gateway={callbackGateway} />);
      expect(await screen.findByRole("heading", { name: "Your person record" })).toBeInTheDocument();
      expect(screen.getByRole("main", { name: "Editor settings" })).toBeInTheDocument();
      // The lazy panel's mount effect focuses it after its heading commits.
      await waitFor(() => expect(screen.getByRole("region", { name: "Your person record" })).toHaveFocus());
    } finally {
      history.replaceState(null, "", previousUrl);
    }
  });

  it("offers an explicit retry for startup failure", async () => {
    const gateway = new DemoCollectionGateway(1);
    const lifecycle = Object.create(gateway) as CollectionGateway;
    const failed: CollectionSessionSnapshot = {
      status: "start_failed",
      problem: { message: "Connect is temporarily unavailable.", recovery: "retry" },
      connections: [{ collectionId: "saved-notes", displayName: "Saved Notes", operations: [] }]
    };
    const unselected: CollectionSessionSnapshot = { status: "unselected", connections: [] };
    let current: CollectionSessionSnapshot = failed;
    const startSession = vi.fn()
      .mockImplementationOnce(async () => failed)
      .mockImplementationOnce(async () => { current = unselected; return unselected; });
    lifecycle.startSession = startSession;
    lifecycle.sessionSnapshot = () => current;
    lifecycle.onSessionChange = () => () => undefined;

    render(<App gateway={lifecycle} />);
    const retry = await screen.findByRole("button", { name: "Retry opening editor" });
    expect(screen.getByRole("alert")).toHaveTextContent("Connect is temporarily unavailable.");
    expect(screen.queryByText("Saved Notes")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Saved Notes/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Forget from this browser/i })).not.toBeInTheDocument();

    await userEvent.click(retry);

    await waitFor(() => expect(startSession).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("button", { name: "Choose a collection" })).toBeInTheDocument();
  });

  it("renders destroyed lifecycle as fatal without a connect action", async () => {
    const gateway = new DemoCollectionGateway(1);
    const lifecycle = Object.create(gateway) as CollectionGateway;
    const destroyed: CollectionSessionSnapshot = {
      status: "destroyed",
      connections: [{ collectionId: "saved-notes", displayName: "Saved Notes", operations: [] }]
    };
    lifecycle.startSession = vi.fn(async () => destroyed);
    lifecycle.sessionSnapshot = () => destroyed;
    lifecycle.onSessionChange = () => () => undefined;

    render(<App gateway={lifecycle} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Reload the editor");
    expect(screen.queryByRole("button", { name: /collection|editor/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Saved Notes")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Forget|Open/i })).not.toBeInTheDocument();
  });

  it("forgets one saved connection from the connection screen without implying deletion or revocation", async () => {
    const gateway = new DemoCollectionGateway(1);
    const disconnected = Object.create(gateway) as CollectionGateway;
    let connections: ConnectionSummary[] = [
      { collectionId: "current-notes", displayName: "Notes", operations: [] },
      { collectionId: "old-notes", displayName: "Old Notes", operations: [] }
    ];
    const snapshot = (): CollectionSessionSnapshot => ({ status: "unselected", connections });
    let publish: ((value: CollectionSessionSnapshot) => void) | undefined;
    const forgetConnection = vi.fn((collectionId: string) => {
      connections = connections.filter((connection) => connection.collectionId !== collectionId);
      publish?.(snapshot());
    });
    disconnected.sessionSnapshot = snapshot;
    disconnected.onSessionChange = (listener) => {
      publish = listener;
      listener(snapshot());
      return () => {
        publish = undefined;
      };
    };
    disconnected.forgetConnection = forgetConnection;
    render(<App gateway={disconnected} />);

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Collection options for Old Notes" }));
    await user.click(screen.getByRole("menuitem", { name: "Forget from this browser" }));

    const confirmation = screen.getByRole("alertdialog", { name: "Forget “Old Notes” from this browser?" });
    expect(confirmation).toHaveTextContent("does not delete the collection or its files");
    expect(confirmation).toHaveTextContent("does not revoke mdbase editor’s access");
    await user.click(within(confirmation).getByRole("button", { name: "Forget from this browser" }));

    expect(forgetConnection).toHaveBeenCalledWith("old-notes");
    await waitFor(() => expect(screen.queryByText("Old Notes")).not.toBeInTheDocument());
    expect(screen.getByText("Notes")).toBeInTheDocument();
  });

  it("starts a new authorization when choosing another collection from the connection screen", async () => {
    const gateway = new DemoCollectionGateway(1);
    const disconnected = Object.create(gateway) as CollectionGateway;
    const authorize = vi.fn(async () => undefined);
    disconnected.authorize = authorize;
    disconnected.sessionSnapshot = () => ({
      status: "unselected",
      connections: [{ collectionId: "demo", operations: [] }]
    });
    disconnected.describe = vi.fn(async () => {
      throw new Error("The current collection could not be opened.");
    });
    render(<App gateway={disconnected} />);

    await userEvent.click(await screen.findByRole("button", { name: "Connect another collection" }));

    expect(authorize).toHaveBeenCalledOnce();
    expect(authorize).toHaveBeenCalledWith("choose", { presentation: "popup" });
  });

  it("authorizes the requested collection from a portal deep link", async () => {
    const gateway = new DemoCollectionGateway(1);
    const disconnected = Object.create(gateway) as CollectionGateway;
    const authorize = vi.fn(async () => undefined);
    disconnected.authorize = authorize;
    disconnected.sessionSnapshot = () => ({
      status: "unavailable",
      collectionId: "deep-linked-collection",
      reason: "not_authorized",
      connections: [{ collectionId: "demo", operations: [] }]
    });
    disconnected.describe = vi.fn(async () => {
      throw new Error("The requested collection has not been authorized.");
    });
    render(<App gateway={disconnected} />);

    await userEvent.click(await screen.findByRole("button", { name: "Connect another collection" }));

    expect(authorize).toHaveBeenCalledOnce();
    expect(authorize).toHaveBeenCalledWith("selected", { presentation: "popup" });
  });

  it("returns to collection authorization when the SDK invalidates a stale grant", async () => {
    const gateway = new RevokedAuthorizationGateway();
    render(<App gateway={gateway} />);
    expect(await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" })).toBeInTheDocument();

    act(() => gateway.rejectAuthorization());

    expect(await screen.findByRole("button", { name: "Choose a collection" })).toBeInTheDocument();
  });

  it("explains and requests only capabilities missing from an existing connection", async () => {
    const gateway = new DemoCollectionGateway(1);
    const partial = Object.create(gateway) as CollectionGateway;
    const authorize = vi.fn(async () => undefined);
    const connection = {
      collectionId: "partial",
      operations: ["describe", "read", "query"],
      missingCapabilities: ["collection.read"]
    };
    partial.sessionSnapshot = () => ({ status: "ready", connection, connections: [connection] });
    partial.authorize = authorize;
    render(<App gateway={partial} />);

    expect(await screen.findByRole("button", { name: "Update access" })).toBeInTheDocument();
    expect(screen.getByText(/open and search notes/i)).toBeInTheDocument();
    expect(screen.getByText(/shows only what needs to be added/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Update access" }));
    expect(authorize).toHaveBeenCalledWith("selected", { presentation: "popup" });
  });

  it("keeps note editing available when only optional type access is missing", async () => {
    const gateway = new DemoCollectionGateway(1);
    const partial = Object.create(gateway) as CollectionGateway;
    const authorize = vi.fn(async () => undefined);
    const connection = {
      collectionId: "notes-only",
      operations: ["describe", "changes", "read", "query", "validate", "create", "update", "delete", "rename", "read_type"],
      missingCapabilities: ["definitions.manage"]
    };
    partial.sessionSnapshot = () => ({ status: "ready", connection, connections: [connection] });
    partial.authorize = authorize;
    render(<App gateway={partial} />);

    expect(await within(await screen.findByRole("region", { name: "Notes and files" })).findByRole("heading", { name: "All notes" })).toBeInTheDocument();
    expect(await screen.findByRole("textbox", { name: "Note body" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Types (1)" }));
    expect(await screen.findByRole("heading", { name: "Types" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New type" })).not.toBeInTheDocument();
    expect(authorize).not.toHaveBeenCalled();
  });

  it("shows a dropped connection and offers an immediate retry", async () => {
    const gateway = new ReconnectingGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    const reconnecting = await screen.findByRole("status", { name: "Collection reconnecting" });
    expect(reconnecting).toHaveAttribute("title", "The test connection dropped.");
    await user.click(screen.getByRole("button", { name: "Retry connection" }));

    expect(await screen.findByRole("status", { name: "Collection connected" }, { timeout: 2_000 })).toBeInTheDocument();
    expect(gateway.watchCalls).toBeGreaterThanOrEqual(2);
  });

  it("shows the dropped connection in the mobile note bar too, with the same retry", async () => {
    vi.stubGlobal("innerWidth", 390);
    const gateway = new ReconnectingGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);
    await screen.findByRole("textbox", { name: "Note title" });
    const bar = await waitFor(() => { const element = document.querySelector<HTMLElement>(".editor-bar"); expect(element).not.toBeNull(); return element!; });
    expect(await within(bar).findByRole("status", { name: "Collection reconnecting" })).toHaveTextContent("Reconnecting");
    await user.click(within(bar).getByRole("button", { name: "Retry connection" }));
    await waitFor(() => expect(within(bar).queryByRole("status", { name: /^Collection / })).toBeNull(), { timeout: 2_000 });
  });

  it("refreshes collection state before recovering from an expired change cursor", async () => {
    const gateway = new ResettingCursorGateway();
    render(<App gateway={gateway} />);

    expect(await screen.findByRole("status", { name: "Collection connected" })).toBeInTheDocument();
    await waitFor(() => expect(gateway.listCalls).toBe(2));
    await waitFor(() => expect(gateway.watchCalls).toBe(2));
  });

  it("keeps an index failure visible and lets the user retry it", async () => {
    const gateway = new RetryingListGateway();
    const user = userEvent.setup();
    render(<App gateway={gateway} />);

    const retry = await screen.findByRole("button", { name: "Retry notes" });
    expect(retry).toHaveAttribute("title", "The note index could not be read.");
    expect(await screen.findByRole("status", { name: "Collection stopped" })).toHaveTextContent("Sync stopped");
    expect(gateway.hydrateCalls).toBe(0);
    await user.click(retry);
    expect(await screen.findByRole("textbox", { name: "Note title" })).toBeInTheDocument();
    await waitFor(() => expect(gateway.listCalls).toBe(2));
    await screen.findByRole("status", { name: "Collection connected" });
    expect(screen.queryByRole("button", { name: "Retry notes" })).not.toBeInTheDocument();
  });
});

class RevokedAuthorizationGateway extends DemoCollectionGateway {
  private connected = true;

  override sessionSnapshot(): CollectionSessionSnapshot {
    if (this.connected) return super.sessionSnapshot();
    return {
      status: "unavailable",
      collectionId: "demo",
      reason: "authorization_lost",
      connections: []
    };
  }

  rejectAuthorization(): void {
    this.connected = false;
    this.emitSessionChange();
  }
}

class DirectAccessGateway extends DemoCollectionGateway {
  private directAccess: DirectAccessStatus = "permission_required";
  checkCalls = 0;
  requestCalls = 0;

  constructor() {
    // The permission flow needs no large collection; 240 default notes timed out on macOS Intel.
    super(12);
  }

  protected override currentConnection(): ConnectionSummary | null {
    const connection = super.currentConnection();
    return connection ? {
      ...connection,
      authorityKind: "connector",
      directAccess: this.directAccess
    } : null;
  }

  override async checkDirectAccess(): Promise<ConnectionSummary | null> {
    this.checkCalls += 1;
    return this.currentConnection();
  }

  override async requestDirectAccess(): Promise<ConnectionSummary | null> {
    this.requestCalls += 1;
    this.directAccess = "available";
    this.emitSessionChange();
    return this.currentConnection();
  }
}

class RetryingListGateway extends DemoCollectionGateway {
  listCalls = 0;
  hydrateCalls = 0;

  constructor() {
    super(3);
  }

  override async list(options: NoteIndexRequest = {}): Promise<NoteIndexResult> {
    this.listCalls += 1;
    if (this.listCalls === 1) throw new Error("The note index could not be read.");
    return super.list(options);
  }

  override async hydrateContent(options: NoteContentRequest = {}): Promise<NoteIndexResult> {
    this.hydrateCalls += 1;
    return super.hydrateContent(options);
  }
}

/** Lists notes as a native collection does: its record views carry no tags,
 * so a note's inline tag is known only to the runtime (`searchTag`). */
class TaglessRecordViewsGateway extends DemoCollectionGateway {
  override async list(options: NoteIndexRequest = {}): Promise<NoteIndexResult> {
    const result = await super.list({ ...options, onProgress: options.onProgress && ((progress) => options.onProgress!({ ...progress, notes: progress.notes.map(withoutTags) })) });
    return { ...result, notes: result.notes.map(withoutTags) };
  }

  override async hydrateContent(options: NoteContentRequest = {}): Promise<NoteIndexResult> {
    const result = await super.hydrateContent({ ...options, onProgress: options.onProgress && ((progress) => options.onProgress!({ ...progress, notes: progress.notes.map(withoutTags) })) });
    return { ...result, notes: result.notes.map(withoutTags) };
  }
}

function withoutTags(note: NoteSummary): NoteSummary {
  const { tags: _tags, ...file } = note.file;
  return { ...note, file };
}

class DemandContentGateway extends DemoCollectionGateway {
  private fullNotes: NoteSummary[] = [];
  private openSearch!: () => void;
  private readonly searchGate = new Promise<void>((resolve) => { this.openSearch = resolve; });
  readonly searched: string[] = [];
  hydrateCalls = 0;

  constructor() {
    super(3);
  }

  override async list(options: NoteIndexRequest = {}): Promise<NoteIndexResult> {
    const result = await super.list();
    this.fullNotes = (await super.hydrateContent({ snapshot: result.snapshot })).notes;
    const structure = this.fullNotes.map(({ body: _body, ...note }) => note);
    options.onProgress?.({ notes: structure, snapshot: result.snapshot, structureComplete: true, complete: true, contentComplete: false, contentLoaded: 0, total: structure.length });
    return { notes: structure, snapshot: result.snapshot };
  }

  override async hydrateContent(options: NoteContentRequest = {}): Promise<NoteIndexResult> {
    this.hydrateCalls += 1;
    return super.hydrateContent(options);
  }

  override async searchBodies(term: string): Promise<string[]> {
    this.searched.push(term);
    await this.searchGate;
    return super.searchBodies(term);
  }

  releaseSearch() {
    this.openSearch();
  }
}

class RetryingContentGateway extends DemoCollectionGateway {
  private fullNotes: NoteSummary[] = [];
  hydrateCalls = 0;
  backlinksCalls = 0;
  searchCalls = 0;

  override async searchBodies(term: string): Promise<string[]> {
    this.searchCalls += 1;
    if (this.searchCalls === 1) throw new Error("The body search failed.");
    return super.searchBodies(term);
  }

  override async backlinks(path: string): ReturnType<DemoCollectionGateway["backlinks"]> {
    this.backlinksCalls += 1;
    if (this.backlinksCalls === 1) throw new Error("The backlinks lookup failed.");
    return super.backlinks(path);
  }

  constructor() {
    super(3);
  }

  override async list(options: NoteIndexRequest = {}): Promise<NoteIndexResult> {
    const result = await super.list();
    this.fullNotes = (await super.hydrateContent({ snapshot: result.snapshot })).notes;
    const structure = this.fullNotes.map(({ body: _body, ...note }) => note);
    options.onProgress?.({ notes: structure, snapshot: result.snapshot, structureComplete: true, complete: true, contentComplete: false, contentLoaded: 0, total: structure.length });
    return { notes: structure, snapshot: result.snapshot };
  }

  override async hydrateContent(options: NoteContentRequest = {}): Promise<NoteIndexResult> {
    this.hydrateCalls += 1;
    if (this.hydrateCalls === 1) throw new Error("The full-text index could not be read.");
    options.onProgress?.({ notes: this.fullNotes, snapshot: options.snapshot, structureComplete: true, complete: true, contentComplete: true, contentLoaded: this.fullNotes.length, total: this.fullNotes.length });
    return { notes: this.fullNotes, snapshot: options.snapshot };
  }
}

class ReconnectingGateway extends DemoCollectionGateway {
  watchCalls = 0;

  constructor() {
    super(3);
  }

  override async watch(_onChange: (change?: CollectionChange) => void, signal: AbortSignal, onStatus?: (status: WatchStatus) => void): Promise<void> {
    this.watchCalls += 1;
    onStatus?.({ state: "connecting" });
    if (this.watchCalls === 1) {
      onStatus?.({ state: "reconnecting", cursor: 1, attempt: 1, retryInMs: 500, problem: connectProblem("temporarily_unavailable", "The test connection dropped.") });
    } else {
      onStatus?.({ state: "connected", cursor: 1, recovered: false });
    }
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  }
}

class ResettingCursorGateway extends DemoCollectionGateway {
  listCalls = 0;
  watchCalls = 0;

  constructor() {
    super(3);
  }

  override async list(options: NoteIndexRequest = {}): Promise<NoteIndexResult> {
    this.listCalls += 1;
    return super.list(options);
  }

  override async watch(_onChange: (change?: CollectionChange) => void, signal: AbortSignal, onStatus?: (status: WatchStatus) => void): Promise<void> {
    this.watchCalls += 1;
    onStatus?.({ state: "connecting" });
    if (this.watchCalls === 1) {
      const problem = connectProblem("change_cursor_reset", "Refresh collection state.");
      const error = new MdbaseConnectError(problem);
      onStatus?.({ state: "reset_required", cursor: 1, problem });
      throw error;
    }
    onStatus?.({ state: "connected", cursor: 2, recovered: false });
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  }
}

class RemoteChangeGateway extends DemoCollectionGateway {
  private remote?: NoteDocument;
  private listener?: (change?: CollectionChange) => void;
  private markWatching?: () => void;
  readonly watchStarted = new Promise<void>((resolve) => { this.markWatching = resolve; });
  updateCalls = 0;

  constructor() {
    super(3);
  }

  override async list(options: NoteIndexRequest = {}): Promise<NoteIndexResult> {
    if (!this.remote) return super.list(options);
    const result = await super.list();
    const notes = result.notes;
    const { revision: _revision, ...summary } = this.remote;
    const updated = notes.map((note) => note.path === summary.path
      ? structuredClone({
          ...summary,
          file: { ...summary.file, path: summary.path }
        })
      : note);
    options.onProgress?.({ notes: updated, snapshot: result.snapshot, structureComplete: true, complete: true, total: updated.length });
    return { notes: updated, snapshot: result.snapshot };
  }

  override async read(path: string): Promise<NoteDocument> {
    if (this.remote?.path === path) return structuredClone(this.remote);
    return super.read(path);
  }

  override async update(...[base, change]: Parameters<DemoCollectionGateway["update"]>): Promise<NoteDocument> {
    this.updateCalls += 1;
    if (!this.remote || this.remote.path !== base.path) return super.update(base, change);
    if (this.remote.revision !== base.revision) throw new Error("This note changed elsewhere. Reload it before saving.");
    this.remote = {
      ...this.remote,
      body: change.body ?? this.remote.body,
      revision: "remote-saved"
    };
    return structuredClone(this.remote);
  }

  override async watch(onChange: (change?: CollectionChange) => void, signal: AbortSignal): Promise<void> {
    this.listener = onChange;
    this.markWatching?.();
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    this.listener = undefined;
  }

  async modifyRemotely() {
    const current = await super.read("Notes/the-shape-of-useful-tools.md");
    this.remote = {
      ...current,
      body: "# Changed on another device\n\nThe remote version is current.\n",
      revision: "remote-2",
      file: { ...current.file, mtime: new Date().toISOString() }
    };
    this.listener?.(normalizeCollectionChange({
      cursor: 2, type: "mdbase.record.modified", occurred_at: new Date().toISOString(),
      payload: { path: current.path, types: current.types }
    }));
  }
}

class SlowReadGateway extends DemoCollectionGateway {
  private release?: () => void;

  constructor() {
    super(1);
  }

  override async read(path: string): Promise<NoteDocument> {
    await new Promise<void>((resolve) => { this.release = resolve; });
    return super.read(path);
  }

  releaseRead() {
    this.release?.();
  }
}

class SlowDescriptionGateway extends DemoCollectionGateway {
  private release?: () => void;

  constructor() {
    super(2);
  }

  override async describe() {
    await new Promise<void>((resolve) => { this.release = resolve; });
    return super.describe();
  }

  releaseDescription() {
    this.release?.();
  }
}

class ProgressiveListGateway extends DemoCollectionGateway {
  private releaseStructurePage?: () => void;
  listCalls = 0;

  override async list(options: NoteIndexRequest = {}): Promise<NoteIndexResult> {
    this.listCalls += 1;
    const result = await super.list();
    const notes = (await super.hydrateContent({ snapshot: result.snapshot })).notes;
    const structure = notes.map(({ body: _body, ...note }) => note);
    options.onProgress?.({ notes: structure.slice(0, 1), snapshot: result.snapshot, structureComplete: false, complete: false, total: notes.length });
    await new Promise<void>((resolve) => { this.releaseStructurePage = resolve; });
    options.signal?.throwIfAborted();
    options.onProgress?.({ notes: structure, snapshot: result.snapshot, structureComplete: true, complete: true, total: notes.length });
    return { notes: structure, snapshot: result.snapshot };
  }

  releaseStructure() {
    this.releaseStructurePage?.();
  }
}

class CountingGateway extends DemoCollectionGateway {
  private listener?: (change?: CollectionChange) => void;
  listCalls = 0;
  readCalls = 0;
  createCalls = 0;
  deleteCalls = 0;
  watchCalls = 0;

  constructor() {
    super(3);
  }

  override async list(options: NoteIndexRequest = {}): Promise<NoteIndexResult> {
    this.listCalls += 1;
    return super.list(options);
  }

  override async read(path: string): Promise<NoteDocument> {
    this.readCalls += 1;
    return super.read(path);
  }

  override async create(input: Parameters<DemoCollectionGateway["create"]>[0]): Promise<NoteDocument> {
    this.createCalls += 1;
    const created = await super.create(input);
    this.listener?.(normalizeCollectionChange({
      cursor: 1, type: "mdbase.record.created", occurred_at: new Date().toISOString(),
      payload: { path: created.path, types: created.types, revision: created.revision }
    }));
    return created;
  }

  override async rename(from: string, to: string, revision: string, updateRefs = true, options: MutationOperationOptions = {}): Promise<NoteDocument> {
    const renamed = await super.rename(from, to, revision, updateRefs, options);
    this.listener?.(normalizeCollectionChange({
      cursor: 2, type: "mdbase.record.renamed", occurred_at: new Date().toISOString(),
      payload: { from, to, types: renamed.types }
    }));
    return renamed;
  }

  override async delete(path: string, revision: string, options: MutationOperationOptions = {}): Promise<void> {
    await super.delete(path, revision, options);
    this.deleteCalls += 1;
    this.listener?.(normalizeCollectionChange({
      cursor: 3, type: "mdbase.record.deleted", occurred_at: new Date().toISOString(),
      payload: { path, previous_types: [] }
    }));
  }

  override async watch(onChange: (change?: CollectionChange) => void, signal: AbortSignal): Promise<void> {
    this.watchCalls += 1;
    this.listener = onChange;
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    this.listener = undefined;
  }
}

class SaveCountingGateway extends DemoCollectionGateway {
  private listener?: (change?: CollectionChange) => void;
  private markWatching?: () => void;
  readonly watchStarted = new Promise<void>((resolve) => { this.markWatching = resolve; });
  listCalls = 0;

  constructor() {
    super(3);
  }

  override async list(options: NoteIndexRequest = {}): Promise<NoteIndexResult> {
    this.listCalls += 1;
    return super.list(options);
  }

  override async update(...input: Parameters<DemoCollectionGateway["update"]>): Promise<NoteDocument> {
    const updated = await super.update(...input);
    this.listener?.(normalizeCollectionChange({
      cursor: 1, type: "mdbase.record.modified", occurred_at: new Date().toISOString(),
      payload: { path: updated.path, types: updated.types }
    }));
    return updated;
  }

  override async watch(onChange: (change?: CollectionChange) => void, signal: AbortSignal): Promise<void> {
    this.listener = onChange;
    this.markWatching?.();
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    this.listener = undefined;
  }
}

class SlowDeleteGateway extends DemoCollectionGateway {
  releaseDelete!: () => void;
  private readonly blockedDelete = new Promise<void>((resolve) => { this.releaseDelete = resolve; });

  constructor() {
    super(3);
  }

  override async delete(...input: Parameters<DemoCollectionGateway["delete"]>): Promise<void> {
    await this.blockedDelete;
    return super.delete(...input);
  }
}

class SlowUpdateGateway extends DemoCollectionGateway {
  private release?: () => void;
  private markStarted?: () => void;
  private readonly blockedUpdate = new Promise<void>((resolve) => { this.release = resolve; });
  readonly updateStarted = new Promise<void>((resolve) => { this.markStarted = resolve; });
  readPaths: string[] = [];
  events: string[] = [];

  constructor() {
    super(3);
  }

  override async read(path: string): Promise<NoteDocument> {
    this.readPaths.push(path);
    return super.read(path);
  }

  override async update(...input: Parameters<DemoCollectionGateway["update"]>): Promise<NoteDocument> {
    this.events.push("save:start");
    if (input[0].path === "Notes/the-shape-of-useful-tools.md") {
      this.markStarted?.();
      await this.blockedUpdate;
    }
    const updated = await super.update(...input);
    this.events.push("save:end");
    return updated;
  }

  override async updateDocument(path: string, document: string, revision: string): Promise<NoteDocument> {
    this.events.push("properties");
    return super.updateDocument(path, document, revision);
  }

  override async preflightRename(from: string, to: string, revision: string) {
    this.events.push("preflight:rename");
    return super.preflightRename(from, to, revision);
  }

  override async rename(from: string, to: string, revision: string, updateRefs = true, options: MutationOperationOptions = {}): Promise<NoteDocument> {
    this.events.push("rename");
    return super.rename(from, to, revision, updateRefs, options);
  }

  override async validate(): Promise<[]> {
    this.events.push("validate");
    return [];
  }

  override async preflightDelete(path: string, revision: string) {
    this.events.push("preflight:delete");
    return super.preflightDelete(path, revision);
  }

  override async delete(path: string, revision: string, options: MutationOperationOptions = {}): Promise<void> {
    this.events.push("delete");
    return super.delete(path, revision, options);
  }

  releaseUpdate() {
    this.release?.();
  }
}

class SlowRenameGateway extends DemoCollectionGateway {
  private release?: () => void;
  private markStarted?: () => void;
  private readonly blockedRename = new Promise<void>((resolve) => { this.release = resolve; });
  readonly renameStarted = new Promise<void>((resolve) => { this.markStarted = resolve; });

  constructor() {
    super(3);
  }

  override async rename(from: string, to: string, revision: string, updateRefs = true, options: MutationOperationOptions = {}): Promise<NoteDocument> {
    options.onProgress?.({
      operation: "rename",
      state: "applying",
      elapsedMs: 0,
      cancellable: false,
      resumed: false,
      completedUnits: 0,
      estimate: { affectedRecords: updateRefs ? 1 : 0, totalUnits: updateRefs ? 2 : 1, warnings: 0 }
    });
    this.markStarted?.();
    await this.blockedRename;
    return super.rename(from, to, revision, updateRefs, options);
  }

  releaseRename() {
    this.release?.();
  }
}

class CancellableRenameGateway extends DemoCollectionGateway {
  private pending?: () => Promise<NoteDocument>;
  recoveryCalls = 0;
  override async recoverNoteMutation(requestId: string): Promise<NoteDocument> {
    expect(requestId).toBe("rename-request");
    this.recoveryCalls++;
    return this.pending!();
  }
  private markStarted?: () => void;
  readonly renameStarted = new Promise<void>((resolve) => { this.markStarted = resolve; });
  renameCalls = 0;

  constructor() {
    super(3);
  }

  override async rename(from: string, to: string, revision: string, updateRefs = true, options: MutationOperationOptions = {}): Promise<NoteDocument> {
    this.renameCalls += 1;
    if (this.renameCalls === 1) {
      this.pending = () => super.rename(from, to, revision, updateRefs);
      options.onProgress?.({
        operation: "rename",
        state: "applying",
        elapsedMs: 0,
        cancellable: true,
        resumed: false,
        completedUnits: 0,
        estimate: { affectedRecords: updateRefs ? 1 : 0, totalUnits: updateRefs ? 2 : 1, warnings: 0 }
      });
      this.markStarted?.();
      await new Promise<void>((_resolve, reject) => options.signal?.addEventListener("abort", () => reject(new MdbaseConnectError(connectProblem(
        "operation_outcome_unknown",
        "Waiting was cancelled after the mutation was sent. Resume the pending mutation to recover its authoritative result.",
        { operationOutcome: "unknown", details: { request_id: "rename-request" } }
      ))), { once: true }));
    }
    return super.rename(from, to, revision, updateRefs, options);
  }
}

class FailingUpdateGateway extends DemoCollectionGateway {
  private fail?: () => void;
  private markStarted?: () => void;
  readonly updateStarted = new Promise<void>((resolve) => { this.markStarted = resolve; });

  constructor() {
    super(3);
  }

  override async update(): Promise<NoteDocument> {
    this.markStarted?.();
    await new Promise<void>((resolve) => { this.fail = resolve; });
    throw new Error("The relay could not save this note.");
  }

  failUpdate() {
    this.fail?.();
  }
}
