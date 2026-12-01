import { act, fireEvent, render, screen, waitFor } from "./test/locale";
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
        expect(screen.queryByRole("progressbar", { name: "Attachment progress for refs.bib" })).not.toBeInTheDocument();
        expect(await gateway.listFiles()).toEqual([]);
        return;
      }
      expect(await screen.findByText("Uploaded “refs.bib”.")).toBeVisible();
      expect(await screen.findByRole("option", { name: /^refs\.bib/ })).toBeVisible();
      expect(await gateway.listFiles()).toEqual([expect.objectContaining({ path: "Attachments/refs.bib", size: source.size })]);
    } finally {
      await releaseCleanup?.();
    }
  });
});
