import { act, fireEvent, render, screen, waitFor } from "./test/locale";
import { EditorView } from "@codemirror/view";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MdbaseError } from "@mdbase-dev/sdk";
import { App } from "./App";
import { NativeEditorGateway } from "./native-gateway";
import { closeNativeFixtures, readyFixture } from "./test/native-fixture";

// jsdom has no layout for the virtual collection list.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 76,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 76, size: 76 }))
  })
}));

describe("App with the native Editor gateway", () => {
  let gateway: NativeEditorGateway;
  afterEach(() => {
    gateway?.dispose();
    closeNativeFixtures();
  });

  async function openPlan() {
    const { mdbase, connection, client } = await readyFixture({}, replica => {
      replica.seed({ path: "Notes/plan.md", frontmatter: { title: "Plan" }, body: "Plan" });
    });
    gateway = new NativeEditorGateway(mdbase, connection);
    render(<App gateway={gateway} />);
    await screen.findByRole("textbox", { name: "Note body" });
    return client;
  }

  function dropCollectionFiles(...sources: (string | File)[]) {
    const list = screen.getByRole("listbox", { name: "Collection notes and files" });
    fireEvent.drop(list, {
      dataTransfer: { types: ["Files"], files: sources.map(source => typeof source === "string" ? new File([source], source) : source) }
    });
  }

  it.each([
    ["[[Target#Details|Read more]]", "## Details"],
    ["[[Target#^decision|Read more]]", "Agreed on Friday. ^decision"],
    ["body search", "needle"]
  ])("selects and scrolls to the passage opened from %s", async (source, selected) => {
    const { mdbase, connection } = await readyFixture({
      where: (expr, record) => expr === 'file.body.lower().contains("needle")' && record.body.includes("needle")
    }, replica => {
      replica.seed({ path: "Target.md", frontmatter: { title: "Target" },
        body: "Introduction.\n".repeat(70) + "## Details\nFind the needle here.\nAgreed on Friday. ^decision" });
      replica.seed({ path: "Source.md", frontmatter: { title: "Source" }, body: "Start here.\n\n" + source });
    });
    gateway = new NativeEditorGateway(mdbase, connection);
    render(<App gateway={gateway} />);
    await screen.findByRole("textbox", { name: "Note body" }, { timeout: 10_000 });
    await userEvent.click(await screen.findByRole("option", { name: /^Source/ }));
    const scroll = vi.spyOn(EditorView, "scrollIntoView");
    if (source === "body search") {
      fireEvent.change(await screen.findByRole("combobox", { name: "Search notes and files" }), { target: { value: "needle" } });
      fireEvent.click(await screen.findByRole("option", { name: /Target.*needle/i }));
    } else {
      fireEvent.click(await screen.findByRole("link", { name: "Read more" }));
    }
    await waitFor(() => {
      const view = EditorView.findFromDOM(screen.getByRole("textbox", { name: "Note body" }))!;
      const { from, to } = view.state.selection.main;
      expect(view.state.sliceDoc(from, to)).toBe(selected);
      expect(scroll).toHaveBeenCalledWith(from, { y: "center" });
    });
    scroll.mockRestore();
  });

  it("renames the open note on the replica and in the workspace", async () => {
    const client = await openPlan();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Notes/plan.md" }));
    const path = screen.getByRole("textbox", { name: "Markdown path" });
    await user.clear(path);
    await user.type(path, "Archive/plan.md{Enter}");
    expect(await screen.findByRole("button", { name: "Archive/plan.md" })).toBeVisible();
    expect(await client.find({ path: "Notes/plan.md" })).toBeFalsy();
    expect((await client.find({ path: "Archive/plan.md" }, { include: { body: true } }))?.body).toBe("Plan");
  });

  it("deletes the open note on the replica and removes its row", async () => {
    const client = await openPlan();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More note actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("option", { name: /^Plan/ })).not.toBeInTheDocument());
    expect(await client.find({ path: "Notes/plan.md" })).toBeFalsy();
  });

  it.each([
    { entry: "picker", stalls: false }, { entry: "drop", stalls: false },
    { entry: "picker", stalls: true }, { entry: "drop", stalls: true }
  ])("reports the $entry upload outcome against the native gateway (stalls: $stalls)", async ({ entry, stalls }) => {
    const client = await openPlan();
    const deadline = new AbortController();
    const commit = vi.fn();
    const cleanup = vi.fn();
    let releaseCleanup: (() => Promise<void>) | undefined;
    try {
      const user = userEvent.setup();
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
        expect(screen.queryByRole("button", { name: "Stop waiting" })).not.toBeInTheDocument();
        expect(await gateway.listFiles()).toEqual([]);
        return;
      }
      expect(await screen.findByText("Uploaded “Attachments/refs.bib”.")).toBeVisible();
      expect(await screen.findByRole("option", { name: /^refs\.bib/ })).toBeVisible();
      expect(await gateway.listFiles()).toEqual([expect.objectContaining({ path: "Attachments/refs.bib", size: source.size })]);
    } finally {
      await releaseCleanup?.();
    }
  });

  it("stops an active transfer, keeps the confirmed file, and skips the rest of the batch", async () => {
    const client = await openPlan();
    const session = client.currentSession();
    const request = session.request.bind(session);
    let chunks = 0;
    let activeSignal: AbortSignal | undefined;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(session, "request").mockImplementation(async (method, params, options) => {
      if (method === "upload_chunk" && ++chunks === 2) {
        activeSignal = options?.signal;
        activeSignal?.addEventListener("abort", release, { once: true });
        await held;
        activeSignal?.throwIfAborted();
      }
      return request(method, params, options);
    });
    try {
      dropCollectionFiles("confirmed.txt", "sending.txt", "remaining.txt");
      await waitFor(() => expect(chunks).toBe(2));
      await userEvent.click(screen.getByRole("button", { name: "Stop upload" }));
      expect(activeSignal?.aborted).toBe(true);
      expect(screen.getByRole("option", { name: /^confirmed\.txt/ })).toBeVisible();
      dropCollectionFiles("next.txt");
      expect(await screen.findByRole("option", { name: /^next\.txt/ })).toBeVisible();
      await act(async () => { release(); });
      expect(chunks).toBe(3);
      expect((await gateway.listFiles()).map(file => file.path).sort()).toEqual([
        "Attachments/confirmed.txt", "Attachments/next.txt"
      ]);
    } finally {
      await act(async () => { release(); });
    }
  });

  it.each(["commit", "receipt"] as const)("accepts a new selection while the original %s is pending and reconciles the original bytes", async stage => {
    const client = await openPlan();
    const session = client.currentSession();
    const request = session.request.bind(session);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let commits = 0;
    const receipt = client.awaitReceipt.bind(client);
    const waitForReceipt = vi.spyOn(client, "awaitReceipt").mockImplementationOnce(async (...args) => {
      if (stage === "receipt") await held;
      return receipt(...args);
    });
    vi.spyOn(session, "request").mockImplementation(async (method, params, options) => {
      if (method === "commit_upload" && ++commits === 1 && stage === "commit") await held;
      return request(method, params, options);
    });
    const contents = stage === "commit" ? "" : "first selection";
    try {
      dropCollectionFiles(new File([contents], "first.txt"), "remaining.txt");
      await waitFor(() => expect(commits).toBe(1));
      if (stage === "receipt") await waitFor(() => expect(waitForReceipt).toHaveBeenCalled());
      const stop = screen.getByRole("button", { name: "Stop waiting" });
      expect(screen.getByText("Waiting for confirmation of “first.txt”…")).toBeVisible();
      expect(screen.queryByText(/100%/)).toBeNull();
      await userEvent.click(stop);
      dropCollectionFiles(new File(["second selection"], "first.txt"));
      if (stage === "commit") {
        // The SDK serializes outstanding commit requests. The next selection
        // already owns its progress and Stop action while it waits for that slot.
        expect(await screen.findByRole("button", { name: "Stop upload" })).toBeVisible();
        expect(commits).toBe(1);
      } else {
        expect(await screen.findByRole("option", { name: /^first \(2\)\.txt/ })).toBeVisible();
      }
      await act(async () => { release(); });
      expect(await screen.findByRole("option", { name: /^first\.txt/ })).toBeVisible();
      expect(await screen.findByRole("option", { name: /^first \(2\)\.txt/ })).toBeVisible();
      expect(commits).toBe(2);
      const readback = Object.fromEntries(await Promise.all((await gateway.listFiles()).map(async file =>
        [file.path, await (await gateway.readFile(file)).text()]
      )));
      expect(readback).toEqual({
        "Attachments/first.txt": contents,
        "Attachments/first (2).txt": "second selection"
      });
    } finally {
      await act(async () => { release(); });
    }
  });

  it.each([
    ["Upload files (asks for access)…", "declined", "Attachment access was declined."],
    ["Request attachment access", "declined", "Attachment access was declined."],
    // The SDK could not learn the answer: nothing says access was given.
    ["Request attachment access", "outcome_unknown", "Couldn’t request attachment access. Try again."]
  ] as const)(
    "offers %s on an ordinary installation and keeps the picker closed after %s", async (label, status, notice) => {
      const { mdbase, connection } = await readyFixture({}, replica => {
        replica.seed({ path: "Notes/plan.md", body: "Plan" });
      });
      vi.spyOn(connection.files, "grant", "get").mockReturnValue({ actions: ["list", "read"], scope: { kind: "collection" } });
      // Older SDKs do not type the unanswered outcome.
      const requestAccess = vi.fn(async () => ({ status, requestId: null })) as unknown as NonNullable<typeof mdbase.requestAccess>;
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
        expect(await screen.findByText(notice)).toBeVisible();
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
        expect(await screen.findByText("Uploaded “Attachments/paper.txt”.")).toBeVisible();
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
});
