import { noteProperties, noteWriter } from "./workspace-chunks";
import { deferred } from "./test/private-grant-script";
import { NoteSession } from "./note-session";
import type { EditorCollectionSwitcher } from "./editor-collections";
import { NativeEditorGateway } from "./native-gateway";
import { App } from "./App";
import { connectServerUrl } from "./connect-endpoint";
// @vitest-environment-options {"url": "https://editor.mdbase.dev/"}
import { act, fireEvent, render, screen, waitFor, within } from "./test/locale";
import userEvent from "@testing-library/user-event";
import { StrictMode, useEffect, type ReactNode } from "react";
import { isMdbaseError, MdbaseError, type Mdbase } from "@mdbase-dev/sdk";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createEditorMdbase, SdkEditorRoot, type EditorNativeScope } from "./SdkEditorRoot";
import { AppErrorBoundary } from "./AppErrorBoundary";
import { closeNativeFixtures, readyFixture, testApp } from "./test/native-fixture";

vi.mock("./CodeEditor", () => ({
  CodeEditor: ({ header, value, onChange, onBlur, label, readOnly, footer }: { header?: ReactNode; value: string; onChange?: (value: string) => void; onBlur?: () => void; label: string; readOnly?: boolean; footer?: ReactNode }) =>
    <>{header}<textarea aria-label={label} readOnly={readOnly} onBlur={onBlur} value={value} onChange={(event) => onChange?.(event.target.value)} />{footer}</>
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 76,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 76, size: 76 }))
  })
}));

afterEach(() => { closeNativeFixtures(); vi.unstubAllGlobals(); });

it("names the unsupported LAB build before starting an SDK with no authenticated environment links", async () => {
  const worker = vi.fn();
  vi.stubGlobal("Worker", worker);
  vi.stubGlobal("MessageChannel", vi.fn());
  const sdk = createEditorMdbase({ origin: location.origin, environment: "lab" });
  const initial = sdk.getSnapshot();
  expect(initial.status).toBe("not_started");
  expect(initial.links).toBeNull();
  const view = render(<SdkEditorRoot sdk={sdk} />);
  try {
    expect(screen.getByRole("heading", { name: "This Editor build cannot open collections here" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to mdbase Connect" })).toBeInTheDocument();
    expect(sdk.getSnapshot()).toBe(initial);
    expect(worker).not.toHaveBeenCalled();
  } finally { view.unmount(); await sdk.close(); }
});

function Capture({ scope, publish }: { scope: EditorNativeScope; publish(scope: EditorNativeScope): void }) {
  useEffect(() => { publish(scope); }, [scope, publish]);
  return <p role="status">Native test consumer</p>;
}

/** Counts live subscriptions through the public front door. */
function observed(mdbase: Mdbase) {
  const subscriptions = new Set<() => void>();
  const sdk: Mdbase = { ...mdbase, subscribe(listener) {
    const stop = mdbase.subscribe(listener);
    subscriptions.add(stop);
    return () => { subscriptions.delete(stop); stop(); };
  } };
  return { sdk, subscriptions };
}

const ARCHIVE = "0190a5a0-0000-7000-8000-0000000000ab";

describe("SdkEditorRoot behind the shared collection gate", () => {
  it("offers a self-hosted connection without carrying managed URL data to the direct editor", async () => {
    const origin = "https://direct.example.org";
    vi.stubEnv("MDBASE_EDITOR_DIRECT_ORIGIN", origin);
    try {
      const fixture = await testApp({ phase: "signed_out" });
      const entry = render(<SdkEditorRoot sdk={fixture.mdbase} />);
      const link = screen.getByRole("link", { name: "Connect to your own server" });
      expect(link).toHaveAttribute("href", origin);
      expect(link).toHaveAttribute("referrerpolicy", "no-referrer");
      entry.unmount();
      const choosing = await testApp({ phase: "choosing", collections: [{ name: "Drafts" }] });
      const chooser = render(<SdkEditorRoot sdk={choosing.mdbase} />);
      await screen.findByText("Drafts");
      expect(screen.queryByText("Connect to your own server")).toBeNull();
      chooser.unmount();
      vi.stubEnv("MDBASE_EDITOR_DIRECT_ORIGIN", "");
      render(<SdkEditorRoot sdk={fixture.mdbase} />);
      expect(screen.queryByText("Connect to your own server")).toBeNull();
    } finally { vi.unstubAllEnvs(); }
  });

  it("keeps SDK binding failures inside the crash boundary", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const h = await testApp({ phase: { problem: "application_failed" } });
      render(<AppErrorBoundary><SdkEditorRoot sdk={h.mdbase} /></AppErrorBoundary>);
      expect(screen.getByRole("alert")).toHaveTextContent("mdbase editor needs to restart");
      expect(error).toHaveBeenCalled();
    } finally { error.mockRestore(); }
  });

  it("rechecks the approved connection when its readiness is missing after access is restored", async () => {
    const h = await readyFixture();
    const ready = h.mdbase.getSnapshot();
    const missing = { ...ready, status: "blocked" as const, problem: "application_readiness_unavailable",
      readiness: { ...ready.readiness, assessment: null } };
    let completeAssessment!: (value: typeof ready) => void;
    const assessment = new Promise<typeof ready>((resolve) => { completeAssessment = resolve; });
    h.controls.setHandler("assess", () => assessment);
    render(<StrictMode><AppErrorBoundary><SdkEditorRoot sdk={h.mdbase}
      renderNative={() => <p>Workspace ready</p>} /></AppErrorBoundary></StrictMode>);
    await screen.findByText("Workspace ready");

    act(() => h.controls.publishSnapshot({ ...ready, status: "blocked", problem: "installation_scope_removed", selectedCollectionId: null }));
    expect(screen.getByRole("button", { name: "Request access again" })).toBeInTheDocument();
    expect(h.calls("assess")).toHaveLength(0);

    act(() => h.controls.publishSnapshot(missing));
    expect(screen.getByText("Opening collection")).toBeInTheDocument();
    expect(screen.queryByText("Workspace ready")).not.toBeInTheDocument();
    expect(h.calls("assess")).toHaveLength(1);
    await act(async () => completeAssessment(ready));
    expect(await screen.findByText("Workspace ready")).toBeInTheDocument();
    expect(h.calls("assess")).toHaveLength(1);
    expect(h.calls("start")).toHaveLength(0);
    expect(h.calls("close")).toHaveLength(0);
  });

  it("offers the SDK's reload action if the readiness recheck still fails", async () => {
    const h = await readyFixture();
    const ready = h.mdbase.getSnapshot();
    h.controls.setHandler("assess", () => Promise.reject(new Error("Fixture readiness recheck failed")));
    render(<AppErrorBoundary><SdkEditorRoot sdk={h.mdbase} renderNative={() => <p>Workspace ready</p>} /></AppErrorBoundary>);
    act(() => h.controls.publishSnapshot({ ...ready, status: "blocked", problem: "application_readiness_unavailable" }));
    expect(await screen.findByRole("button", { name: /reload/i })).toBeInTheDocument();
    expect(screen.queryByText("mdbase editor needs to restart")).not.toBeInTheDocument();
    expect(h.calls("assess")).toHaveLength(1);
  });

  it("StrictMode unmounting releases its subscriptions and never closes the SDK", async () => {
    const h = await testApp({ phase: "signed_out" });
    const { sdk, subscriptions } = observed(h.mdbase);
    const view = render(<StrictMode><SdkEditorRoot sdk={sdk} /></StrictMode>);
    await waitFor(() => expect(subscriptions.size).toBeGreaterThan(0));
    view.unmount();
    expect(subscriptions.size).toBe(0);
    expect(h.calls("close")).toHaveLength(0);
  });

  it("signs out with signOut and never closes the shared entry", async () => {
    const h = await testApp({ collections: [{ name: "Drafts" }], phase: "choosing" });
    const native = vi.fn(() => <p>Never ready</p>);
    render(<SdkEditorRoot sdk={h.mdbase} renderNative={native} />);
    expect(await screen.findByText("Drafts")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(h.calls("signOut")).toHaveLength(1));
    expect(h.calls("close")).toHaveLength(0);
    expect(native).not.toHaveBeenCalled();
  });

  it("a refused registration logs only the developer detail", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const h = await testApp({ phase: { problem: "application_registration_refused" } });
    h.controls.publishSnapshot({ ...h.mdbase.getSnapshot(),
      problemDetail: { name: "MdbaseError", code: "forbidden", registration: { code: "invalid_application_manifest", paths: ["/homepage"] } } });
    render(<SdkEditorRoot sdk={h.mdbase} />);
    await waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("invalid manifest: /homepage")));
    expect(document.body).not.toHaveTextContent("/homepage");
    expect(screen.getByRole("link", { name: "Back to mdbase Connect" })).toBeInTheDocument();
    warn.mockRestore();
  });

  it("the gate hands the editor a gateway over the ready connection; losing readiness retires it", async () => {
    const h = await readyFixture({}, (replica) => replica.seed({ path: "notes/plan.md", frontmatter: { title: "Plan" }, body: "# Plan\n" }));
    const close = vi.spyOn(h.client, "close");
    const scopes: EditorNativeScope[] = [];
    const publish = (scope: EditorNativeScope) => scopes.push(scope);
    render(<StrictMode><SdkEditorRoot sdk={h.mdbase} renderNative={(scope) => <Capture scope={scope} publish={publish} />} /></StrictMode>);
    await screen.findByText("Native test consumer");
    const scope = scopes.at(-1);
    if (!scope) throw new Error("Missing native scope");
    expect(scope.connection.records).toBe(h.client);
    expect((await scope.gateway.read("notes/plan.md")).body).toBe("# Plan\n");
    act(() => h.set("choosing"));
    expect(screen.queryByText("Native test consumer")).toBeNull();
    await expect(scope.gateway.read("notes/plan.md")).rejects.toSatisfy((error: unknown) => isMdbaseError(error, "cancelled"));
    expect(close).not.toHaveBeenCalled();
    expect(h.metadata).not.toHaveBeenCalled();
  });

  it("offers type access to an Editor with a native grant missing definitions.manage", async () => {
    const h = await readyFixture({ capabilities: ["collection.read", "records.edit"] }, replica => {
      replica.seed({ path: "notes/plan.md", body: "# Plan\n" });
    });
    const gateway = new NativeEditorGateway(h.mdbase, h.connection, h.controls.declaration);
    onTestFinished(() => gateway.dispose());
    const snapshot = gateway.sessionSnapshot();
    expect(snapshot.status === "ready" && snapshot.connection.missingCapabilities).toContain("definitions.manage");
    render(<App gateway={gateway} />);
    await screen.findByRole("textbox", { name: "Note body" }, { timeout: 10_000 });
    fireEvent.click(screen.getByRole("button", { name: /^Types \(/ }));
    const update = await screen.findByRole("button", { name: "Update access" });
    expect(screen.getByRole("heading", { name: "Types" })).toBeVisible();
    const authorize = vi.spyOn(gateway, "authorize").mockResolvedValue();
    fireEvent.click(update);
    await waitFor(() => expect(authorize).toHaveBeenCalledWith("selected", { presentation: "popup" }));
  });

  it("resolves a generated filename without loading unrelated bodies", async () => {
    let id = "";
    const h = await readyFixture({}, replica => {
      replica.seed({ path: "a.md", body: "First" });
      id = replica.seed({ path: "e8726a7a-f87f-495e-93f5-a9d7aca214f1.md", body: "# Lantern notes" }).id;
    });
    const pages = vi.spyOn(h.client, "pages");
    const read = vi.spyOn(h.client, "readMany");
    render(<SdkEditorRoot sdk={h.mdbase} />);
    await screen.findAllByText("Lantern notes", {}, { timeout: 10_000 });
    expect(read).toHaveBeenCalledWith([id], expect.objectContaining({ include: { body: true } }));
    expect(pages.mock.calls.some(([, options]) => options?.include?.body)).toBe(false);
  });

  it("opens the editor with the shared switcher in the rail, and switching selects through the SDK", async () => {
    const h = await readyFixture({}, (replica) => replica.seed({ path: "notes/plan.md", frontmatter: { title: "Plan" }, body: "# Plan\n\nNative body\n" }),
      [{ id: ARCHIVE, name: "Archive", role: "editor" }]);
    vi.stubEnv("MDBASE_EDITOR_DIRECT_ORIGIN", "https://direct.example.org");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { container } = render(<SdkEditorRoot sdk={h.mdbase} />);
    expect(await screen.findByRole("textbox", { name: "Note body" }, { timeout: 10_000 })).toHaveValue("Native body\n");
    const trigger = container.querySelector<HTMLButtonElement>(".collection-rail .mdbase-collections-trigger");
    if (!trigger) throw new Error("No collection switcher in the rail");
    // Named by its visible text (Label in Name); the rail hides the role label with CSS.
    expect(trigger).toHaveAccessibleName(/^Notes\b/);
    fireEvent.click(trigger);
    expect(screen.queryByText("Connect to your own server")).toBeNull();
    const archive = [...document.querySelectorAll<HTMLElement>("[role=radio]")].find((row) => within(row).queryByText("Archive"));
    if (!archive) throw new Error("No Archive row in the switcher");
    fireEvent.click(archive);
    await waitFor(() => expect(h.calls("select").at(-1)).toMatchObject({ collectionId: ARCHIVE }));
  });
});

it.each([
  ["creates the second filename", false],
  ["stops after a lost reply on the second filename", true],
] as const)("after a definite refusal of the first filename, New note %s", async (_, loseReply) => {
  const { gateway, client, replica } = await opened();
  const attempts = vi.spyOn(gateway, "create");
  const open = vi.spyOn(gateway, "openNote");
  const submit = client.submit.bind(client);
  let lost: string | undefined;
  const writes: { path?: string; id: string; mutationId?: string }[] = [];
  vi.spyOn(client, "submit").mockImplementation(async (ops, options) => {
    const op = ops[0];
    if (op.kind !== "create") return submit(ops, options);
    writes.push({ path: op.path, id: op.id, mutationId: options?.mutationId });
    if (writes.length === 1) replica.seed({ path: op.path!, body: "A peer reached this path first" });
    const captured = await submit(ops, options);
    if (loseReply && writes.length === 2) {
      lost = captured.mutationId;
      throw new MdbaseError({ code: "unavailable", recovery: "retry", message: "Submit reply lost" }, { mutationId: lost });
    }
    return captured;
  });
  const awaitReceipt = client.awaitReceipt.bind(client);
  vi.spyOn(client, "awaitReceipt").mockImplementation((id, options) =>
    id === lost ? Promise.resolve({ mutation: id, state: "confirmed" }) : awaitReceipt(id, options));
  fireEvent.click(screen.getByRole("button", { name: "New note" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Note body" }), { target: { value: "My new note" } });
  if (loseReply) await screen.findByText(/original complete note source is unavailable/i);
  else await waitFor(() => expect(open).toHaveBeenCalledWith("Untitled (2).md", attempts.mock.calls[0][0].id, undefined));
  const recordId = attempts.mock.calls[0][0].id;
  expect(writes.map(w => [w.path, w.id])).toEqual([["Untitled.md", recordId], ["Untitled (2).md", recordId]]);
  expect(writes.every(w => Boolean(w.mutationId))).toBe(true);
  expect(new Set(writes.map(w => w.mutationId)).size).toBe(2);
  expect(attempts).toHaveBeenCalledTimes(2);
  expect(replica.allRecords.filter(record => record.body === "My new note")).toMatchObject([{ id: recordId, path: "Untitled (2).md" }]);
  expect(replica.allRecords.find(record => record.path === "Untitled.md")?.body).toBe("A peer reached this path first");
  expect(gateway.pendingNoteMutations()).toEqual([]);
});

it("stops a new-note command after a settled create without a write record", async () => {
  const { gateway, client, replica } = await opened();
  const create = client.create.bind(client);
  const submit = vi.spyOn(client, "submit");
  const attempts = vi.spyOn(gateway, "create");
  vi.spyOn(client, "create").mockImplementationOnce(async (...args) => {
    const captured = await create(...args);
    throw new MdbaseError({ code: "unavailable", recovery: "retry", message: "Submit reply lost" }, { mutationId: captured.mutationId });
  });
  vi.spyOn(client, "awaitReceipt").mockImplementationOnce(async mutation => ({ mutation, state: "confirmed" }));
  fireEvent.click(screen.getByRole("button", { name: "New note" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Note body" }), { target: { value: "First words" } });
  await waitFor(() => expect(replica.allRecords.find(record => record.body === "First words")?.path).toBe("Untitled.md"));
  await screen.findByText(/original complete note source is unavailable/i);
  expect(attempts).toHaveBeenCalledOnce();
  expect(gateway.pendingNoteMutations()).toEqual([]);
  expect(replica.allRecords.map(record => record.path).sort()).toEqual(["Untitled.md", "one.md"]);
  fireEvent.click(screen.getByRole("button", { name: "Retry save" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Retry save" })).toBeNull());
  await screen.findByRole("button", { name: "Untitled.md" });
  expect(attempts).toHaveBeenCalledTimes(2);
  expect(attempts.mock.calls[1]).toEqual(attempts.mock.calls[0]);
  const creates = submit.mock.calls.filter(([ops]) => ops[0].kind === "create");
  expect(creates).toHaveLength(2);
  expect(creates[1][1]?.mutationId).toBe(creates[0][1]?.mutationId);
  expect(submit.mock.calls.flatMap(([ops]) => ops.map(op => op.kind))).not.toContain("rename");
  expect(replica.allRecords.filter(r => r.body === "First words")).toMatchObject([{ id: attempts.mock.calls[0][0].id, path: "Untitled.md" }]);
});

it("keeps the new editor and its later typing when opening the created record needs a retry", async () => {
  const h = await readyFixture({}, replica => replica.seed({ path: "existing.md", body: "Already here" }));
  const gateway = new NativeEditorGateway(h.mdbase, h.connection);
  onTestFinished(() => gateway.dispose());
  render(<App gateway={gateway} />);
  await screen.findByDisplayValue("Already here");
  const create = vi.spyOn(gateway, "create");
  vi.spyOn(gateway, "openNote").mockRejectedValueOnce(new Error("Interrupted read"));
  fireEvent.click(screen.getByRole("button", { name: "New note" }));
  const body = screen.getByRole("textbox", { name: "Note body" });
  fireEvent.change(body, { target: { value: "First words" } });
  await screen.findByText("“Untitled.md” was created, but could not be opened. Interrupted read");
  const retry = await screen.findByRole("button", { name: "Retry opening note" });
  fireEvent.change(body, { target: { value: "Later typing" } });
  fireEvent.click(retry);
  await waitFor(() => expect(h.replica.allRecords.some(record => record.body === "Later typing")).toBe(true), { timeout: 3000 });
  expect(create).toHaveBeenCalledOnce();
  expect(h.replica.allRecords).toHaveLength(2);
  expect(screen.getByRole("textbox", { name: "Note body" })).toBe(body);
});

it("follows an external rename with the same editable draft", async () => {
  const from = "notes/plan.md";
  const to = "notes/final.md";
  const h = await readyFixture({}, replica => replica.seed({ path: from, body: "# Plan\n\nOriginal\n" }));
  render(<SdkEditorRoot sdk={h.mdbase} />);
  const body = await screen.findByRole("textbox", { name: "Note body" }, { timeout: 10_000 });
  fireEvent.change(body, { target: { value: "Keep this draft" } });
  history.replaceState(history.state, "", "#note=" + encodeURIComponent(from));
  h.replica.renameElsewhere(from, to);
  await waitFor(() => expect(decodeURIComponent(location.href)).toContain(to));
  expect(await screen.findByRole("button", { name: to })).toBeVisible();
  expect(body).toHaveValue("Keep this draft");
  expect(body).not.toHaveAttribute("readonly");
  await waitFor(() => expect(h.replica.allRecords.find(record => record.path === to)?.body).toContain("Keep this draft"));
});

describe("a note deleted in another app", () => {
  it("leaves the list, and its open note says it was deleted and keeps its text to copy", async () => {
    const h = await readyFixture({}, (replica) => {
      replica.seed({ path: "notes/plan.md", frontmatter: { title: "Plan" }, body: "# Plan\n\nLast words\n" });
      replica.seed({ path: "notes/other.md", frontmatter: { title: "Other" }, body: "# Other\n\nOther words\n" });
    });
    const write = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: write } });
    render(<SdkEditorRoot sdk={h.mdbase} />);
    await screen.findByDisplayValue("Other words", undefined, { timeout: 10_000 });
    const rows = () => screen.getAllByRole("option").map((row) => row.textContent ?? "");
    const planRow = screen.getAllByRole("option").find((row) => row.textContent?.includes("plan"));
    if (!planRow) throw new Error("No plan row");
    fireEvent.click(planRow);
    const body = await screen.findByDisplayValue("Last words", undefined, { timeout: 10_000 });

    h.replica.deleteElsewhere("notes/plan.md");
    await waitFor(() => expect(rows().some((row) => row.includes("plan"))).toBe(false));
    const notice = await screen.findByRole("status", { name: "Note deleted elsewhere" });
    expect(notice).toHaveTextContent("This note was deleted in another app or on another device.");
    expect(body).toHaveValue("Last words\n");
    expect(body).toHaveAttribute("readonly");
    expect(screen.queryByText("Needs attention")).toBeNull();
    expect(screen.queryByText(/no such record/)).toBeNull();
    fireEvent.click(within(notice).getByRole("button", { name: "Copy text" }));
    await waitFor(() => expect(write).toHaveBeenCalledWith("# Plan\n\nLast words\n"));
  });
});

describe("SDK-owned Private collection presentation", () => {
  it("keeps the Private editor open and selects Private switcher rows through the SDK", async () => {
    const h = await readyFixture({}, (replica) => replica.seed({ path: "notes/plan.md", frontmatter: { title: "Plan" }, body: "Private body\n" }),
      [{ id: ARCHIVE, name: "Private archive", role: "editor" }]);
    const close = vi.spyOn(h.client, "close");
    const { container, unmount } = render(<SdkEditorRoot sdk={h.mdbase} />);
    expect(await screen.findByRole("textbox", { name: "Note body" }, { timeout: 10_000 })).toHaveValue("Private body\n");
    const current = h.mdbase.getSnapshot();
    act(() => h.controls.publishSnapshot({ ...current, collections: current.collections.map((entry) => ({
      ...entry, kind: "private" as const, availability: { state: "available" as const }
    })) }));
    expect(screen.getByRole("textbox", { name: "Note body" })).toHaveValue("Private body\n");
    const trigger = container.querySelector<HTMLButtonElement>(".collection-rail .mdbase-collections-trigger");
    if (!trigger) throw new Error("No SDK Private collection switcher");
    fireEvent.click(trigger);
    const archive = [...document.querySelectorAll<HTMLElement>("[role=radio]")].find((row) => within(row).queryByText("Private archive"));
    if (!archive) throw new Error("No SDK Private archive row");
    expect(screen.queryByRole("region", { name: "Private collections" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add a Private collection" })).toBeNull();
    fireEvent.click(archive);
    await waitFor(() => expect(h.calls("select").at(-1)).toMatchObject({ collectionId: ARCHIVE }));
    unmount();
    expect(close).not.toHaveBeenCalled(); // only the SDK owns the Native client
  });
});

describe("createEditorMdbase", () => {
  it("constructs on the editor's own origin without allocating a Worker or claiming READY", () => {
    const worker = vi.fn();
    const channel = vi.fn();
    vi.stubGlobal("Worker", worker);
    vi.stubGlobal("MessageChannel", channel);
    const sdk = createEditorMdbase({ origin: location.origin, environment: "lab" });
    expect(sdk.connection("any")).toBeNull();
    expect(sdk.getSnapshot()).toMatchObject({ status: "not_started", problem: null, selection: { state: "none" }, readiness: { assessment: null } });
    expect(worker).not.toHaveBeenCalled();
    expect(channel).not.toHaveBeenCalled();
  });
});

const noDraftBackup = "Unsaved edits cannot be backed up in this browser. Keep this tab open until saving finishes.";

async function anotherEditor(f: Awaited<ReturnType<typeof readyFixture>>) {
  const client = await f.replica.client();
  const gateway = new NativeEditorGateway(f.mdbase, { ...f.connection, records: client, files: client.files });
  onTestFinished(() => { gateway.dispose(); return client.close(); });
  return gateway;
}

it("autosaves without a local backup when IndexedDB is blocked and keeps the legacy draft for a later import", async () => {
  const f = await readyFixture({}, replica => replica.seed({ path: "one.md", body: "Original" }));
  const key = "mdbase-editor:draft:v1:" + JSON.stringify([connectServerUrl(), f.connection.id, "one.md"]);
  const legacy = JSON.stringify({ body: "Older draft", baseBody: "Original", baseFrontmatter: {}, patch: {}, savedAt: Date.now() });
  localStorage.setItem(key, legacy);
  vi.spyOn(IDBIndex.prototype, "get").mockImplementationOnce(() => { throw new DOMException("Storage blocked", "SecurityError"); });
  const view = render(<SdkEditorRoot sdk={f.mdbase} />);
  const body = await screen.findByDisplayValue("Original");
  expect(body).not.toHaveAttribute("readonly");
  expect(screen.getByText(noDraftBackup)).toBeVisible();
  expect(localStorage.getItem(key)).toBe(legacy);
  fireEvent.change(body, { target: { value: "New writing" } });
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("New writing"));
  await waitFor(() => expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true));
  view.unmount();

  const gateway = await anotherEditor(f);
  const lease = await gateway.openNote("one.md");
  expect(lease.session.getSnapshot()).toMatchObject({
    body: "Older draft", remote: { body: "New writing" }, checkpoint: { needsReview: true, stored: true, problem: null }
  });
  expect(localStorage.getItem(key)).toBeNull();
});

async function openStoredDraft(pending = false, laterTyping?: string) {
  const fixture = await readyFixture({}, replica => replica.seed({ path: "one.md", body: "Original" }));
  const other = await fixture.replica.client();
  onTestFinished(() => other.close());
  const prior = new NativeEditorGateway(fixture.mdbase, { ...fixture.connection, records: other });
  const lease = await prior.openNote("one.md");
  lease.session.setBody("On device");
  if (pending) {
    fixture.replica.setOnline(false);
    for (const client of [other, fixture.client]) {
      vi.spyOn(client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
    }
    expect((await lease.session.flush()).ok).toBe(true);
    if (laterTyping !== undefined) lease.session.setBody(laterTyping);
  }
  await lease.session.keepDraft();
  prior.dispose();
  const gateway = new NativeEditorGateway(fixture.mdbase, fixture.connection);
  onTestFinished(() => gateway.dispose());
  return { ...fixture, gateway };
}

it.each(["switch", "sign_out"] as const)("allows %s with a stored draft awaiting review", async intent => {
  const { gateway, replica } = await openStoredDraft();
  let leave!: Parameters<EditorCollectionSwitcher>[0];
  const view = render(<App gateway={gateway} collectionSwitcher={callback => { leave = callback; return null; }} />);
  await screen.findByRole("status", { name: "Unsaved draft found" });
  await act(async () => { expect(await leave(intent)).toBe(true); });
  view.unmount();
  expect(replica.allRecords[0].body).toBe("Original");
});

it("keeps rename paused during review of a pending device checkpoint", async () => {
  const { gateway } = await openStoredDraft(true);
  const preflight = vi.spyOn(gateway, "preflightRename");
  render(<App gateway={gateway} />);
  await screen.findByRole("status", { name: "Unsaved draft found" });
  fireEvent.click(screen.getByRole("button", { name: "one.md" }));
  const path = await screen.findByRole("textbox", { name: "Markdown path" });
  fireEvent.change(path, { target: { value: "two.md" } });
  await act(async () => { fireEvent.submit(path.closest("form")!); });
  expect(preflight).not.toHaveBeenCalled();
});

it.each([undefined, "Edits after saving"])("settles the original pending save in the open editor (later typing: %s)", async later => {
  const { gateway, replica, client } = await openStoredDraft(true, later);
  const update = vi.spyOn(client, "update");
  render(<App gateway={gateway} />);
  const body = await screen.findByDisplayValue(later ?? "On device");
  expect(body).toHaveAttribute("readonly");
  const pending = await screen.findByRole("status", { name: "Unsaved draft found" });
  expect(within(pending).getByRole("button", { name: "Restore unsaved edits" })).toBeDisabled();
  expect(within(pending).getByRole("button", { name: "Discard recovered edits" })).toBeDisabled();

  vi.mocked(client.awaitReceipt).mockRestore();
  const receipt = client.awaitReceipt.bind(client);
  vi.spyOn(client, "awaitReceipt").mockImplementation(async (...args) => {
    const { records: _inline, ...status } = await receipt(...args);
    return status;
  });
  act(() => replica.setOnline(true));
  if (later) {
    const review = screen.getByRole("status", { name: "Unsaved draft found" });
    const restore = within(review).getByRole("button", { name: "Restore unsaved edits" });
    await waitFor(() => expect(restore).toBeEnabled());
    expect(review).toHaveTextContent(later);
    expect(review).toHaveTextContent("On device");
    const user = userEvent.setup();
    await user.click(within(review).getByText("Review recovered text"));
    await user.click(restore);
  }
  await waitFor(() => expect(body).not.toHaveAttribute("readonly"));
  expect(screen.queryByRole("status", { name: "Unsaved draft found" })).toBeNull();
  expect(update).not.toHaveBeenCalled();
  fireEvent.change(body, { target: { value: "Can continue writing" } });
  await waitFor(() => expect(replica.allRecords[0].body).toBe("Can continue writing"));
  expect(update).toHaveBeenCalledOnce();
});

it.each([
  ["stored", "Restore unsaved edits"], ["stored", "Discard recovered edits"],
  ["discarded", "Restore unsaved edits"], ["discarded", "Discard recovered edits"]
] as const)("reviews this window's displaced draft when a peer %s its copy and I choose %s", async (peerAction, choice) => {
  const f = await readyFixture({}, replica => replica.seed({ path: "one.md", body: "Original" }));
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  const local = await gateway.openNote("one.md");
  const peer = await anotherEditor(f);
  render(<App gateway={gateway} />);
  const body = await screen.findByDisplayValue("Original");
  fireEvent.change(body, { target: { value: "Earlier writing" } });
  await act(() => local.session.keepDraft());
  const other = await peer.openNote("one.md");
  const competing = peerAction === "stored";
  if (competing) {
    await other.session.reviewDraft("mine");
    other.session.setBody("Second window");
    await other.session.keepDraft();
  } else {
    await other.session.reviewDraft("theirs");
  }
  peer.dispose();

  fireEvent.change(body, { target: { value: "First window" } });
  await act(async () => { await expect(local.session.keepDraft()).rejects.toThrow(); });
  const review = await screen.findByRole("status", { name: "Unsaved draft found" });
  expect(body).toHaveAttribute("readonly");
  expect(review).toHaveTextContent("First window");
  expect(review).toHaveTextContent("Original");
  expect(f.replica.allRecords[0].body).toBe("Original");
  fireEvent.click(within(review).getByRole("button", { name: choice }));
  await waitFor(() => expect(body).not.toHaveAttribute("readonly"));
  const mine = choice === "Restore unsaved edits";
  expect(body).toHaveValue(mine ? "First window" : "Original");
  if (mine && competing) {
    expect(screen.getByText(noDraftBackup)).toBeVisible();
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
  }
  if (mine) await waitFor(() => expect(f.replica.allRecords[0].body).toBe("First window"));
  const next = await (await anotherEditor(f)).openNote("one.md");
  expect(next.session.getSnapshot()).toMatchObject({
    body: competing ? "Second window" : mine ? "First window" : "Original",
    checkpoint: { needsReview: competing }
  });
  expect(f.replica.allRecords[0].body).toBe(mine ? "First window" : "Original");
});

it("reuses and releases the reviewed note's lease when its renamed row is selected", async () => {
  const { gateway, replica } = await openStoredDraft();
  const original = gateway.openNote.bind(gateway);
  const release = vi.fn();
  const opening = vi.spyOn(gateway, "openNote").mockImplementation(async (...args) => {
    const lease = await original(...args);
    return { ...lease, release: () => { release(); lease.release(); } };
  });
  const view = render(<App gateway={gateway} />);
  await screen.findByRole("status", { name: "Unsaved draft found" });
  act(() => replica.renameElsewhere("one.md", "moved.md"));
  fireEvent.click(await screen.findByRole("option", { name: /moved/i }));
  await screen.findByRole("button", { name: "moved.md" });
  expect(screen.getByRole("status", { name: "Unsaved draft found" })).toBeVisible();
  expect(opening).toHaveBeenCalledOnce();
  view.unmount();
  expect(release).toHaveBeenCalledOnce();
});

async function typingDuringCreateOpen(isPrivate = false) {
  const f = await readyFixture({}, replica => replica.seed({ path: "existing.md", body: "Existing" }));
  if (isPrivate) {
    const snapshot = f.mdbase.getSnapshot();
    f.controls.publishSnapshot({ ...snapshot, collections: snapshot.collections.map(entry => ({ ...entry, kind: "private" })) });
  }
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  let leave!: Parameters<EditorCollectionSwitcher>[0];
  render(<App gateway={gateway} collectionSwitcher={callback => { leave = callback; return null; }} />);
  await screen.findByDisplayValue("Existing");
  let proceed!: () => void;
  const gate = new Promise<void>(resolve => { proceed = resolve; });
  const original = gateway.openNote.bind(gateway);
  const opening = vi.spyOn(gateway, "openNote").mockImplementationOnce(async (...args) => {
    await gate;
    return original(...args);
  });
  fireEvent.click(screen.getByRole("button", { name: "New note" }));
  const body = screen.getByRole("textbox", { name: "Note body" });
  fireEvent.change(body, { target: { value: "First" } });
  await waitFor(() => expect(opening).toHaveBeenCalledOnce());
  const created = f.replica.allRecords.find(record => record.path === "Untitled.md")!;
  expect(opening.mock.calls[0][1]).toBe(created.id);
  fireEvent.change(body, { target: { value: "Second typing" } });
  return { ...f, created, proceed, leave: () => leave("switch") };
}

it("reviews buffered typing against the created body when a peer edited it first", async () => {
  const { replica, created, proceed } = await typingDuringCreateOpen();
  act(() => replica.editElsewhere(created.id, { body: "Peer text" }));
  await act(async () => proceed());
  const review = await screen.findByRole("status", { name: "Unsaved draft found" });
  expect(review).toHaveTextContent("Second typing");
  expect(review).toHaveTextContent("Peer text");
  expect(replica.allRecords.find(record => record.id === created.id)?.body).toBe("Peer text");
});

it("keeps a private create buffer available to copy after a concurrent edit", async () => {
  const { replica, created, proceed } = await typingDuringCreateOpen(true);
  act(() => replica.editElsewhere(created.id, { body: "Peer text" }));
  await act(async () => proceed());
  await screen.findByText(/Copy your text before reopening it/);
  expect(screen.getByRole("textbox", { name: "Note body" })).toHaveValue("Second typing");
  expect(replica.allRecords.find(record => record.id === created.id)?.body).toBe("Peer text");
});

it("applies buffered typing to the created ID after another record takes its path", async () => {
  const { replica, created, proceed } = await typingDuringCreateOpen();
  act(() => {
    replica.renameElsewhere("Untitled.md", "Moved.md");
    replica.seed({ path: "Untitled.md", body: "A different record" });
  });
  await act(async () => proceed());
  await waitFor(() => expect(replica.allRecords.find(record => record.id === created.id)?.body).toBe("Second typing"));
  expect(replica.allRecords.find(record => record.path === "Untitled.md")?.body).toBe("A different record");
});

it("drains the new note's open and later typing before allowing a collection switch", async () => {
  const { replica, created, proceed, leave } = await typingDuringCreateOpen();
  let allowed: boolean | undefined;
  await act(async () => { void Promise.resolve(leave()).then(result => { allowed = result; }); });
  expect(allowed).toBeUndefined();
  await act(async () => proceed());
  await waitFor(() => expect(allowed).toBe(true));
  expect(replica.allRecords.find(record => record.id === created.id)?.body).toBe("Second typing");
});

it("writes Source against the revision checked before another note command delayed it", async () => {
  const f = await readyFixture({}, replica => replica.seed({ path: "one.md", body: "Base" }));
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  const validate = vi.spyOn(gateway, "validate").mockImplementation(async () => { await gate; return []; });
  const replace = vi.spyOn(gateway, "updateDocument");
  const initial = await gateway.read("one.md");
  render(<App gateway={gateway} />);
  const body = await screen.findByDisplayValue("Base");
  fireEvent.click(screen.getByRole("button", { name: "More note actions" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Check note" }));
  await waitFor(() => expect(validate).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "Note properties" }));
  fireEvent.click(await screen.findByRole("button", { name: "Property options" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Edit as source" }));
  const source = await screen.findByRole("textbox", { name: "Complete record source" });
  fireEvent.change(source, { target: { value: "Source text from earlier" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save source" })); });
  fireEvent.change(body, { target: { value: "Body typed later" } });
  await waitFor(() => expect(f.replica.allRecords[0]?.body).toBe("Body typed later"));
  expect(replace).not.toHaveBeenCalled();
  await act(async () => unblock());
  await waitFor(() => expect(replace).toHaveBeenCalledWith(expect.objectContaining({ id: initial.id, path: initial.path }), "Source text from earlier", initial.revision));
  expect(f.replica.allRecords[0].body).toBe("Body typed later");
});

it("keeps Undo for a completed rename when syncing the open note fails", async () => {
  const f = await readyFixture({}, replica => replica.seed({ path: "one.md", body: "Original" }));
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  const rename = gateway.rename.bind(gateway);
  vi.spyOn(gateway, "rename").mockImplementationOnce(async (...args) => {
    const renamed = await rename(...args);
    vi.spyOn(NoteSession.prototype, "sync").mockRejectedValueOnce(new Error("Interrupted read"));
    return renamed;
  });
  render(<App gateway={gateway} />);
  fireEvent.click(await screen.findByRole("button", { name: "one.md" }));
  const path = await screen.findByRole("textbox", { name: "Markdown path" });
  fireEvent.change(path, { target: { value: "two.md" } });
  fireEvent.submit(path.closest("form")!);
  await screen.findByText("The change was applied, but syncing the note failed. Interrupted read");
  expect(f.replica.allRecords[0].path).toBe("two.md");
  fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
  await waitFor(() => expect(f.replica.allRecords[0].path).toBe("one.md"));
});

function refuseNextAdmission() {
  vi.spyOn(NoteSession.prototype, "setBody").mockImplementationOnce(() => {
    throw new MdbaseError({ code: "invalid_request", reason: "record_session_budget", recovery: "fix_request", message: "Session admission exceeds 96 MiB" });
  });
}

it("rejects an over-budget insertion and accepts the next edit", async () => {
  const f = await readyFixture({}, replica => replica.seed({ path: "one.md", body: "Original" }));
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  render(<App gateway={gateway} />);
  const body = await screen.findByDisplayValue("Original");
  const pasted = "x".repeat(8 * 1024 * 1024 + 1);
  fireEvent.change(body, { target: { value: pasted } });
  expect(await screen.findByText("This note is too large or too many notes are open.")).toBeVisible();
  expect(body).toHaveValue("Original");
  expect(f.replica.allRecords[0].body).toBe("Original");
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
  fireEvent.change(body, { target: { value: "Shorter text" } });
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("Shorter text"));
  await waitFor(() => expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true));
});

async function opened(second = false, rooms = false) {
  await noteWriter.preload();
  const f = await readyFixture({ rooms }, r => {
    r.seed({ path: "one.md", body: "Original", frontmatter: { topic: "Old" } });
    if (second) r.seed({ path: "two.md", body: "Other" });
  });
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  const opening = vi.spyOn(gateway, "openNote");
  let leave!: Parameters<EditorCollectionSwitcher>[0];
  const view = render(<App gateway={gateway} collectionSwitcher={callback => { leave = callback; return null; }} />);
  const body = await screen.findByDisplayValue("Original");
  const { session } = await opening.mock.results[0].value;
  return { ...f, view, gateway, session, body, leave, id: f.replica.allRecords[0].id };
}

it("offers the original ID's stored draft after Delete and Undo", async () => {
  const { replica, connection, mdbase, id, gateway } = await opened();
  // Another window checkpoints after the deleting window has opened its clean lease.
  const peerClient = await replica.client();
  const peer = new NativeEditorGateway(mdbase, { ...connection, records: peerClient });
  onTestFinished(async () => { peer.dispose(); await peerClient.close(); });
  const lease = await peer.openNote("one.md");
  lease.session.setBody("Text in the other window");
  await lease.session.keepDraft();
  lease.release();
  fireEvent.click(screen.getByRole("button", { name: "More note actions" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /Delete/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
  const review = await screen.findByRole("status", { name: "Unsaved draft found" });
  expect(review).toHaveTextContent("Text in the other window");
  expect(await gateway.read("one.md")).toMatchObject({ id, body: "Original" });
});

async function sourceEditor() {
  await noteProperties.preload();
  fireEvent.click(screen.getByRole("button", { name: "Note properties" }));
  fireEvent.click(await screen.findByRole("button", { name: "Property options" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Edit as source" }));
  return screen.findByRole("textbox", { name: "Complete record source" }) as Promise<HTMLTextAreaElement>;
}

it("keeps the peer body when Source was already dirty before the peer edit arrived", async () => {
  const { replica, id, body, gateway } = await opened();
  const source = await sourceEditor();
  fireEvent.change(source, { target: { value: source.value.replace("Old", "Mine") } });
  act(() => replica.editElsewhere(id, { body: "Peer writing" }));
  await waitFor(() => expect(body).toHaveValue("Peer writing"));
  expect(source.value).toContain("Original");
  fireEvent.click(screen.getByRole("button", { name: "Save source" }));
  await screen.findByText(/This note changed after it was opened/);
  expect(source.value).toContain("Mine");
  expect((await gateway.read("one.md")).body).toBe("Peer writing");
});

it("saves just the property changed while the panel had a pending edit", async () => {
  const { replica, id, gateway, session } = await opened();
  fireEvent.click(screen.getByRole("button", { name: "Note properties" }));
  fireEvent.click(await screen.findByRole("tab", { name: "Advanced" }));
  const raw = await screen.findByRole("textbox", { name: "Raw frontmatter JSON" });
  fireEvent.change(raw, { target: { value: '{"topic":"Mine"' } });
  act(() => replica.editElsewhere(id, { frontmatter: { author: "Peer" } }));
  await waitFor(() => expect(session.getSnapshot().record.frontmatter.author).toBe("Peer"));
  fireEvent.change(raw, { target: { value: '{"topic":"Mine"}' } });
  await waitFor(async () => expect((await gateway.read("one.md")).frontmatter.topic).toBe("Mine"));
  expect((await gateway.read("one.md")).frontmatter.author).toBe("Peer");
});

it("does not replace a peer's title with a title typed before the new lease opened", async () => {
  const f = await readyFixture({}, r => r.seed({ path: "existing.md", body: "Existing" }));
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  const description = await gateway.describe();
  vi.spyOn(gateway, "describe").mockResolvedValue({ ...description, types: [{
    name: "book", extensions: {}, collection: { display: { name_field: "name" } },
    schema: { type: "object", properties: { name: { type: "string" } } }
  }] });
  render(<App gateway={gateway} />);
  await screen.findByDisplayValue("Existing");
  fireEvent.keyDown(document.body, { key: "C", code: "KeyC", shiftKey: true });
  fireEvent.click(await screen.findByRole("option", { name: /book/i }));
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const original = gateway.openNote.bind(gateway);
  const open = vi.spyOn(gateway, "openNote").mockImplementationOnce(async (...args) => { await gate; return original(...args); });
  fireEvent.change(screen.getByRole("textbox", { name: "Note body" }), { target: { value: "First paragraph" } });
  await waitFor(() => expect(open).toHaveBeenCalledOnce());
  const id = open.mock.calls[0][1]!;
  fireEvent.change(screen.getByRole("textbox", { name: "Note title" }), { target: { value: "My title" } });
  act(() => f.replica.editElsewhere(id, { frontmatter: { name: "Peer title" } }));
  await act(async () => resume());
  const review = await screen.findByRole("status", { name: "Unsaved draft found" });
  expect(review).toHaveTextContent("My title");
  expect(review).toHaveTextContent("First paragraph");
  expect((await f.client.get(id)).frontmatter.name).toBe("Peer title");
});

it("keeps typing that followed a Source blur while the first save is in flight", async () => {
  const { gateway } = await opened();
  const source = await sourceEditor();
  const first = source.value + " first";
  const later = first + " second";
  const original = gateway.updateDocument.bind(gateway);
  let resume!: () => void;
  const delay = new Promise<void>(resolve => { resume = resolve; });
  const write = vi.spyOn(gateway, "updateDocument").mockImplementationOnce(async (...args) => {
    await delay;
    return original(...args);
  });
  fireEvent.change(source, { target: { value: first } });
  fireEvent.blur(source);
  await waitFor(() => expect(write).toHaveBeenCalledOnce());
  fireEvent.change(source, { target: { value: later } });
  await act(async () => resume());
  await waitFor(() => expect(screen.getByRole("button", { name: "Save source" })).toBeEnabled());
  await waitFor(async () => expect((await gateway.read("one.md")).body).toContain("first"));
  expect(screen.getByRole("textbox", { name: "Complete record source" })).toHaveValue(later);
  fireEvent.click(screen.getByRole("button", { name: "Save source" }));
  await waitFor(async () => expect((await gateway.read("one.md")).body).toContain("first second"));
});

it("allows signing out after refusing a paste at admission", async () => {
  const f = await readyFixture({}, r => r.seed({ path: "one.md", body: "Original" }));
  const view = render(<SdkEditorRoot sdk={f.mdbase} />);
  const body = await screen.findByDisplayValue("Original");
  refuseNextAdmission();
  const pasted = "Refused input";
  fireEvent.change(body, { target: { value: pasted } });
  await screen.findByText("This note is too large or too many notes are open.");
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
  fireEvent.click(view.container.querySelector<HTMLButtonElement>(".collection-rail .mdbase-collections-trigger")!);
  const signOut = await screen.findByRole("button", { name: "Sign out" });
  await act(async () => { fireEvent.click(signOut); });
  expect(f.calls("signOut")).toHaveLength(1);
  expect(f.replica.allRecords[0].body).toBe("Original");
});

it("keeps the source of a single rename while its destination is being typed", async () => {
  const { replica, id } = await opened();
  fireEvent.click(screen.getByRole("button", {name: "one.md"}));
  const path = await screen.findByRole("textbox", {name: "Markdown path"});
  change(path, "mine.md");
  act(() => replica.renameElsewhere(id, "peer.md"));
  await screen.findByRole("option", {name: /peer/i});
  expect(path).toHaveValue("mine.md");
  fireEvent.submit(path.closest("form")!);
  expect(await screen.findByText(/This item changed elsewhere/)).toBeVisible();
  expect(replica.allRecords.find(record => record.id === id)?.path).toBe("peer.md");
});

it.each(["body", "path"] as const)("Move to pins the chosen ID and path across a peer %s change", async change => {
  const { replica, session, id } = await opened();
  act(() => { replica.seed({path: "dest/other.md", body: "Other"}); });
  fireEvent.click(await menu(/Move to/));
  const dialog = await screen.findByRole("dialog", { name: "Move note" });
  fireEvent.click(within(dialog).getByRole("combobox", { name: "Destination folder" }));
  fireEvent.click(await screen.findByRole("option", { name: "dest" }));
  act(() => {
    if (change === "body") replica.editElsewhere(id, { body: "Peer edit" });
    else replica.renameElsewhere(id, "peer.md");
  });
  await waitFor(() => expect(session.getSnapshot().record).toMatchObject(change === "body" ? {body: "Peer edit"} : {path: "peer.md"}));
  fireEvent.click(within(dialog).getByRole("button", {name: "Move"}));
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  if (change === "path") expect(await screen.findByText(/couldn’t be changed.*changed elsewhere/i)).toBeVisible();
  expect(replica.allRecords.find(r => r.id === id)).toMatchObject(change === "body"
    ? {path: "dest/one.md", body: "Peer edit"} : {path: "peer.md", body: "Original"});
});

it("never undoes a rename on a replacement record at the destination path", async () => {
  const { replica, id, gateway } = await opened();
  fireEvent.click(screen.getByRole("button", { name: "one.md" }));
  const path = await screen.findByRole("textbox", { name: "Markdown path" });
  fireEvent.change(path, { target: { value: "two.md" } });
  fireEvent.submit(path.closest("form")!);
  const undo = await screen.findByRole("button", { name: "Undo" });
  act(() => replica.renameElsewhere(id, "three.md"));
  await screen.findByRole("button", { name: "three.md" });
  const other = replica.seed({ path: "two.md", body: "Original", frontmatter: { topic: "Old" } });
  await screen.findByRole("option", { name: /two/i });
  fireEvent.click(undo);
  await screen.findByText(/couldn’t be changed.*changed elsewhere/i);
  expect((await gateway.read("three.md")).id).toBe(id);
  expect(replica.allRecords.find(note => note.id === other.id)?.path).toBe("two.md");
});

it("copies the visible session text after rejected input and peer deletion", async () => {
  const { replica, id, body } = await opened();
  userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText");
  refuseNextAdmission();
  const pasted = "Refused input";
  fireEvent.change(body, { target: { value: pasted } });
  await screen.findByText("This note is too large or too many notes are open.");
  act(() => replica.deleteElsewhere(id));
  fireEvent.click(await screen.findByRole("button", { name: "Copy text" }));
  expect(body).toHaveValue("Original");
  expect(copy).toHaveBeenCalledWith("Original");
});

it("selects the replacement row after another app deletes and recreates the active path", async () => {
  const { replica, id } = await opened();
  act(() => replica.deleteElsewhere(id));
  await screen.findByRole("status", { name: "Note deleted elsewhere" });
  act(() => { replica.seed({ path: "one.md", body: "Replacement", frontmatter: { topic: "New" } }); });
  const row = await screen.findByRole("option", { name: /one/i });
  fireEvent.click(row);
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Note body" })).toHaveValue("Replacement"), { timeout: 1000 });
});

it("handles the refused conflict choice when the replica holds the record", async () => {
  const { replica, id, body } = await opened();
  fireEvent.change(body, { target: { value: "My draft" } });
  act(() => { replica.hold(id); });
  const choose = await screen.findByRole("button", { name: "Keep my edits" });
  fireEvent.click(choose);
  expect(await screen.findByText("Resolve this note's protected edit before changing it.")).toBeVisible();
  expect(body).toHaveValue("My draft");
  expect(replica.allRecords.find(record => record.id === id)?.body).toBe("Original");
});

/**
 * Starts a save and holds it while it reads the note. The edit's automatic save
 * is the same flush on a 650 ms timer, and a flush made while it runs joins it:
 * on a slow machine it may already be past its read, so that read could never
 * be held (#2756). Letting it end first cancels the timer, so the save started
 * here is the one that reads.
 */
async function saveCheckingNote({ client, session }: Pick<Awaited<ReturnType<typeof opened>>, "client" | "session">) {
  await session.flush();
  const gate = deferred<void>();
  const read = client.get.bind(client);
  const get = vi.spyOn(client, "get").mockImplementationOnce(async (...args) => { await gate.promise; return read(...args); });
  const saving = session.flush();
  await waitFor(() => expect(get).toHaveBeenCalledOnce());
  return { gate, saving };
}

it.each(["Keep my edits", "Use latest"])("applies %s once an automatic save that is still checking the note ends", async (choice) => {
  const { replica, id, body, client, session } = await opened();
  fireEvent.change(body, { target: { value: "My draft" } });
  act(() => { replica.editElsewhere(id, { body: "Peer" }); });
  const choose = await screen.findByRole("button", { name: choice });
  const { gate, saving } = await saveCheckingNote({ client, session });
  fireEvent.click(choose);
  expect(screen.queryByText("Check whether this change went through before trying again.")).toBeNull();
  await act(async () => { gate.resolve(); await saving; });
  const expected = choice === "Keep my edits" ? "My draft" : "Peer";
  await waitFor(() => expect(replica.allRecords.find(record => record.id === id)?.body).toBe(expected));
  await waitFor(() => expect(body).toHaveValue(expected));
});

it("explains a protected edit when the choice was made during an automatic save", async () => {
  const { replica, id, body, client, session } = await opened();
  fireEvent.change(body, { target: { value: "My draft" } });
  act(() => { replica.hold(id); });
  const choose = await screen.findByRole("button", { name: "Keep my edits" });
  const { gate, saving } = await saveCheckingNote({ client, session });
  fireEvent.click(choose);
  await act(async () => { gate.resolve(); await saving; });
  expect(await screen.findByText("Resolve this note's protected edit before changing it.")).toBeVisible();
  expect(body).toHaveValue("My draft");
  expect(replica.allRecords.find(record => record.id === id)?.body).toBe("Original");
});

function delayedSource(gateway: NativeEditorGateway) {
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const original = gateway.updateDocument.bind(gateway);
  const write = vi.spyOn(gateway, "updateDocument").mockImplementationOnce(async (...args) => {
    await gate;
    return original(...args);
  });
  return { resume, write };
}

it("keeps a same-content replacement out of an in-flight Source save", async () => {
  const { replica, id, gateway } = await opened();
  const source = await sourceEditor();
  const { resume, write } = delayedSource(gateway);
  fireEvent.change(source, { target: { value: source.value.replace("Original", "For first record") } });
  fireEvent.blur(source);
  await waitFor(() => expect(write).toHaveBeenCalledOnce());
  act(() => {
    replica.renameElsewhere(id, "moved.md");
    replica.seed({ path: "one.md", body: "Original", frontmatter: { topic: "Old" } });
  });
  await act(async () => resume());
  await act(async () => { await write.mock.results[0].value.catch(() => undefined); });
  expect(replica.allRecords.find(r => r.path === "one.md")?.body).toBe("Original");
});

it("retains Source typing when switching notes before its first write finishes", async () => {
  const { gateway, replica } = await opened(true);
  const source = await sourceEditor();
  const first = source.value + " first";
  const { resume, write } = delayedSource(gateway);
  fireEvent.change(source, { target: { value: first } });
  fireEvent.blur(source);
  await waitFor(() => expect(write).toHaveBeenCalledOnce());
  fireEvent.change(source, { target: { value: first + " later" } });
  fireEvent.blur(source);
  fireEvent.click(screen.getByRole("option", { name: /two/i }));
  await act(async () => resume());
  await screen.findByDisplayValue("Other");
  await waitFor(() => expect(replica.allRecords.find(r => r.path === "one.md")?.body).toContain("first"));
  fireEvent.click(screen.getByRole("option", { name: /one/i }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Note body" })).toHaveValue("Original first later"), { timeout: 1800 });
});

it.each([false, true].flatMap(rooms => ["Use latest", "Keep my edits"].map(choice => ({ rooms, choice }))))("preserves a concurrent edit to the same property until I choose $choice (rooms: $rooms)", async ({ rooms, choice }) => {
  const { replica, id, session } = await opened(false, rooms);
  if (rooms) await waitFor(() => expect(session.getSnapshot().room?.status).toBe("live"));
  const raw = await advanced();
  fireEvent.change(raw, { target: { value: '{"topic":"Mine"}' } });
  act(() => replica.editElsewhere(id, { frontmatter: { topic: "Peer" } }));
  const resolve = await screen.findByRole("button", { name: choice });
  expect(JSON.parse((raw as HTMLTextAreaElement).value).topic).toBe("Mine");
  expect(replica.allRecords.find(r => r.id === id)?.frontmatter.get("topic")).toBe("Peer");
  fireEvent.click(resolve);
  const expected = choice === "Use latest" ? "Peer" : "Mine";
  await waitFor(() => expect(replica.allRecords.find(r => r.id === id)?.frontmatter.get("topic")).toBe(expected));
  await waitFor(() => expect(JSON.parse((raw as HTMLTextAreaElement).value).topic).toBe(expected));
});

it("can leave after an offline edit is safely queued on device", async () => {
  const f = await opened();
  f.replica.setOnline(false);
  vi.spyOn(f.client, "awaitReceipt").mockImplementation(async mutation => ({ mutation, state: "pending" }));
  fireEvent.change(f.body, { target: { value: "Offline change" } });
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("Offline change"));
  let allowed: boolean | undefined;
  await act(async () => { allowed = await f.leave("switch"); });
  expect(allowed).toBe(true);
});

it("finishes the exact Source handoff before opening Advanced on its new revision", async () => {
  const { gateway, replica } = await opened();
  const source = await sourceEditor();
  const { resume, write } = delayedSource(gateway);
  fireEvent.change(source, { target: { value: source.value + " first" } });
  fireEvent.blur(source);
  await waitFor(() => expect(write).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("tab", { name: "Advanced" }));
  await act(async () => resume());
  const raw = await screen.findByRole("textbox", { name: "Raw frontmatter JSON" });
  fireEvent.change(raw, { target: { value: '{"topic":"Second"}' } });
  await waitFor(() => expect(replica.allRecords[0].body).toContain("first"));
  await waitFor(() => expect(replica.allRecords[0].frontmatter.get("topic")).toBe("Second"));
});

it("warns before reloading with a dirty Source buffer", async () => {
  const { leave } = await opened();
  const source = await sourceEditor();
  fireEvent.change(source, { target: { value: source.value + " only here" } });
  await act(async () => { expect(await leave("switch")).toBe(false); });
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
});

it("keeps a peer's frontmatter title when shortening a refused body paste", async () => {
  await noteWriter.preload();
  const f = await readyFixture({}, r => r.seed({ path: "one.md", types: ["book"], body: "Original", frontmatter: { name: "Old title" } }));
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  const lease = await gateway.openNote("one.md");
  onTestFinished(() => lease.release());
  const description = await gateway.describe();
  vi.spyOn(gateway, "describe").mockResolvedValue({ ...description, types: [{
    name: "book", extensions: {}, collection: { display: { name_field: "name" } },
    schema: { type: "object", properties: { name: { type: "string" } } }
  }] });
  render(<App gateway={gateway} />);
  const body = await screen.findByDisplayValue("Original");
  expect(screen.getByRole("textbox", { name: "Note title" })).toHaveValue("Old title");
  refuseNextAdmission();
  fireEvent.change(body, { target: { value: "Refused paste" } });
  act(() => f.replica.editElsewhere(f.replica.allRecords[0].id, { frontmatter: { name: "Peer title" } }));
  await waitFor(() => expect(lease.session.getSnapshot().record.frontmatter.name).toBe("Peer title"));
  fireEvent.change(body, { target: { value: "Shortened" } });
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("Shortened"));
  expect((await gateway.read("one.md")).frontmatter.name).toBe("Peer title");
});

it("allows sign-out with a clean held note", async () => {
  const { replica, id, session, leave } = await opened();
  act(() => replica.hold(id));
  await waitFor(() => expect(session.getSnapshot().remote?.state.hold ?? session.getSnapshot().record.state.hold).toBeTruthy());
  let allowed: boolean | undefined;
  await act(async () => { allowed = await leave("sign_out"); });
  expect(allowed).toBe(true);
});

it("keeps a replacement out of an in-flight delete", async () => {
  const { replica, id, gateway } = await opened();
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const original = gateway.delete.bind(gateway);
  const del = vi.spyOn(gateway, "delete").mockImplementationOnce(async (...args) => { await gate; return original(...args); });
  fireEvent.click(screen.getByRole("button", { name: "More note actions" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /Delete/ }));
  await waitFor(() => expect(del).toHaveBeenCalledOnce());
  let replacement = "";
  act(() => {
    replica.renameElsewhere(id, "moved.md");
    replacement = replica.seed({ path: "one.md", body: "Original", frontmatter: { topic: "Old" } }).id;
  });
  await act(async () => resume());
  await act(async () => { await del.mock.results[0].value.catch(() => undefined); });
  expect(replica.allRecords.find(r => r.id === replacement)?.path).toBe("one.md");
});

it("switches between two existing 800 KiB notes that each open alone", async () => {
  await noteWriter.preload();
  const bytes = "An example line\n".repeat(51200);
  const f = await readyFixture({}, r => {
    r.seed({ path: "one.md", body: bytes });
    r.seed({ path: "two.md", body: "Next\n" + bytes });
  });
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  render(<App gateway={gateway} />);
  const current = () => (screen.queryByRole("textbox", { name: "Note body" }) as HTMLTextAreaElement | null)?.value;
  await waitFor(() => expect(current()?.length).toBe(bytes.length));
  fireEvent.click(screen.getByRole("option", { name: /two/i }));
  await waitFor(() => expect(current()?.startsWith("Next\n")).toBe(true), { timeout: 1500 });
});

it("can leave a deleted note after a refused paste", async () => {
  const f = await opened();
  refuseNextAdmission();
  const mine = "Refused input";
  fireEvent.change(f.body, { target: { value: mine } });
  act(() => f.replica.deleteElsewhere(f.id));
  await screen.findByRole("status", { name: "Note deleted elsewhere" });
  let allowed: boolean | undefined;
  await act(async () => { allowed = await f.leave("sign_out"); });
  expect(f.body).toHaveValue("Original");
  expect(allowed).toBe(true);
});

it.each([false, true])("compares a continuing Advanced edit with its projected field (peer reverts: %s)", async peerReverts => {
  const { client, replica, session, id } = await opened();
  const raw = await advanced();
  const wait = gate();
  const submit = client.submit.bind(client);
  const writing = vi.spyOn(client, "submit").mockImplementationOnce(async (...args) => {
    await wait.held;
    return submit(...args);
  });
  change(raw, '{"topic":"First"}');
  await waitFor(() => expect(writing).toHaveBeenCalledOnce());
  change(raw, '{"topic":"Second"');
  await act(async () => wait.resume());
  await waitFor(() => expect(session.getSnapshot().record.frontmatter.topic).toBe("First"));
  if (peerReverts) {
    act(() => replica.editElsewhere(id, { frontmatter: { topic: "Old" } }));
    await waitFor(() => expect(session.getSnapshot().frontmatter.topic).toBe("Old"));
  }
  change(raw, '{"topic":"Second"}');
  if (peerReverts) {
    const keep = await screen.findByRole("button", {name: "Keep my edits"});
    expect(writing).toHaveBeenCalledOnce();
    expect(replica.allRecords[0].frontmatter.get("topic")).toBe("Old");
    fireEvent.click(keep);
  }
  expect(screen.queryByRole("button", {name: "Keep my edits"})).toBeNull();
  await waitFor(() => expect(replica.allRecords[0].frontmatter.get("topic")).toBe("Second"));
  expect(writing).toHaveBeenCalledTimes(2);
});

it("hands focused Fields text to the deleted session and shows it for copying", async () => {
  await noteProperties.preload();
  const { replica, id, session } = await opened();
  fireEvent.click(screen.getByRole("button", { name: "Note properties" }));
  const field = await screen.findByRole("textbox", { name: "topic" });
  field.focus();
  change(field, "Last unsent words");
  act(() => replica.deleteElsewhere(id));
  await screen.findByRole("status", { name: "Note deleted elsewhere" });
  expect(session.getSnapshot()).toMatchObject({ state: "deleted", frontmatter: { topic: "Last unsent words" } });
  expect(await screen.findByText("Last unsent words")).toBeVisible();
  expect(replica.allRecords).toHaveLength(0);
});

it("an invalid form reports the discarded sibling after navigation to an uncached note", async () => {
  const f = await readyFixture({}, r=>{
    r.seedType("book", {schema:{value:{type:"object",properties:{rating:{type:"integer",maximum:5}}}}});
    r.seed({path:"two.md",body:"Next"});
    r.seed({path:"one.md",body:"Original",frontmatter:{type:"book",rating:3,topic:"Old"},types:["book"]});
  });
  const gateway=new NativeEditorGateway(f.mdbase,f.connection);
  onTestFinished(()=>gateway.dispose());
  render(<App gateway={gateway}/>);
  fireEvent.click(await screen.findByRole("option",{name:/one/i}));
  await screen.findByDisplayValue("Original");
  const raw=await advanced();
  change(raw,'{"type":"book","rating":99,"topic":"Held sibling"}');
  expect(screen.getByText("Fix invalid fields to continue saving")).toBeVisible();
  const wait=gate(), open=gateway.openNote.bind(gateway);
  const pending=vi.spyOn(gateway,"openNote").mockImplementationOnce(async (...a)=>{ await wait.held; return open(...a); });
  fireEvent.click(screen.getByRole("option",{name:/two/i}));
  await waitFor(()=>expect(pending).toHaveBeenCalled());
  expect(screen.queryByDisplayValue("Next")).toBeNull();
  await act(async()=>wait.resume());
  await screen.findByDisplayValue("Next");
  expect(screen.getByText("Invalid property edits were discarded.")).toBeVisible();
  expect(f.replica.allRecords.find(record => record.path === "one.md")?.frontmatter.get("topic")).toBe("Old");
});

it("shows the session's refusal of a handed-over field and retries the retained value", async () => {
  const { replica, session } = await opened();
  const raw = await advanced();
  replica.failNextWrite({ code: "invalid_record", recovery: "fix_request", message: "Invalid",
    issues: [{ severity: "error", code: "schema_enum", message: "Choose a declared value", details: { location: "/topic" } }] });
  change(raw, '{"topic":"Retained edit"}');
  await waitFor(() => expect(session.getSnapshot().state).toBe("error"));
  const message = await screen.findByText("topic: Choose a declared value");
  expect(message.closest('[role="alert"]')).toBeVisible();
  expect(message.closest(".editor-pane")).toHaveAttribute("data-save-reason", "invalid_record");
  expect(message.closest('[role="alert"]')?.querySelector("code")).toHaveTextContent("invalid_record");
  expect(session.getSnapshot().frontmatter.topic).toBe("Retained edit");
  expect(replica.allRecords[0].frontmatter.get("topic")).toBe("Old");
  fireEvent.click(screen.getByRole("button", { name: "Retry save" }));
  await waitFor(() => expect(replica.allRecords[0].frontmatter.get("topic")).toBe("Retained edit"));
  expect(screen.queryByText("topic: Choose a declared value")).toBeNull();
  expect(document.querySelector("[data-save-reason]")).toBeNull();
});

it("offers a held field and its peer value before writing the chosen value exactly once", async () => {
  const { replica, id, session, client } = await opened();
  const raw = await advanced();
  const submit = vi.spyOn(client, "submit");
  change(raw, '{"topic":"Mine"');
  act(() => replica.editElsewhere(id, { frontmatter: { topic: "Peer" } }));
  await waitFor(() => expect(session.getSnapshot().record.frontmatter.topic).toBe("Peer"));
  change(raw, '{"topic":"Mine"}');
  const question = await screen.findByRole("alert", { name: "Note changed elsewhere" });
  fireEvent.click(within(question).getByText("Review differences"));
  const versions = within(question).getByRole("group", { name: "topic" });
  expect(versions).toHaveTextContent("Mine");
  expect(versions).toHaveTextContent("Peer");
  expect(submit).not.toHaveBeenCalled();
  expect(replica.allRecords[0].frontmatter.get("topic")).toBe("Peer");
  fireEvent.click(within(question).getByRole("button", { name: "Keep my edits" }));
  await waitFor(() => expect(session.getSnapshot().record.frontmatter.topic).toBe("Mine"));
  expect(submit).toHaveBeenCalledOnce();
  expect(screen.queryByRole("alert", { name: "Note changed elsewhere" })).toBeNull();
  expect(screen.queryByRole("status", { name: "Unsaved draft found" })).toBeNull();
});

it.each([false, true].flatMap(rooms => ["Keep my edits", "Use latest"].map(choice => ({ rooms, choice }))))("asks once about overlapping Advanced input, then writes $choice (rooms: $rooms)", async ({ rooms, choice }) => {
  const { replica, id, session, client } = await opened(false, rooms);
  if (rooms) await waitFor(() => expect(session.getSnapshot().room?.status).toBe("live"));
  const raw = await advanced();
  const submit = vi.spyOn(client, "submit");
  change(raw, '{"topic":"Mine", "author":"Local"');
  act(() => replica.editElsewhere(id, { frontmatter: { topic: "Peer", status: "Read" } }));
  await waitFor(() => expect(session.getSnapshot().record.frontmatter.topic).toBe("Peer"));
  change(raw, '{"topic":"Mine", "author":"Local"}');
  const question = await screen.findByRole("alert");
  expect(question).toHaveTextContent("Mine");
  expect(question).toHaveTextContent("Peer");
  expect(question).not.toHaveTextContent("author");
  expect(session.getSnapshot().checkpoint?.needsReview).toBe(false);
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(within(question).getByRole("button", { name: choice }));
  const expected = choice === "Keep my edits" ? "Mine" : "Peer";
  await waitFor(() => expect(session.getSnapshot().record.frontmatter).toMatchObject({ topic: expected, author: "Local", status: "Read" }));
  expect(submit).toHaveBeenCalledOnce();
  expect(screen.queryByRole("button", { name: "Keep my edits" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Restore unsaved edits" })).toBeNull();
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
});

it("keeps unfinished Advanced JSON on cancel and discards it before sign-out", async () => {
  const { leave, replica } = await opened();
  const raw = await advanced();
  change(raw, '{"topic":');
  for (const [choice, allowed] of [["Cancel", false], ["Discard changes", true]] as const) {
    let leaving!: boolean | Promise<boolean>;
    act(() => { leaving = leave("sign_out"); });
    const prompt = await screen.findByText("Discard unsaved text");
    const dialog = prompt.closest('[role="dialog"], [role="alertdialog"]')!;
    fireEvent.click(within(dialog as HTMLElement).getByRole("button", { name: choice }));
    await expect(leaving).resolves.toBe(allowed);
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(allowed);
    if (!allowed) expect(raw).toHaveValue('{"topic":');
  }
  expect(replica.allRecords[0].frontmatter.get("topic")).toBe("Old");
});

it("retains a peer field added while Advanced JSON was temporarily invalid", async () => {
  const { replica, id, gateway, session } = await opened(true);
  fireEvent.click(screen.getByRole("button", { name: "Note properties" }));
  fireEvent.click(await screen.findByRole("tab", { name: "Advanced" }));
  const raw = await screen.findByRole("textbox", { name: "Raw frontmatter JSON" });
  fireEvent.change(raw, { target: { value: '{"topic":"Local"' } });
  act(() => replica.editElsewhere(id, { frontmatter: { author: "Peer" } }));
  await waitFor(() => expect(session.getSnapshot().record.frontmatter.author).toBe("Peer"));
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
  fireEvent.click(screen.getByRole("option", { name: /two/i }));
  const dialog = await screen.findByText("Discard unsaved text");
  fireEvent.click(within(dialog.closest('[role="dialog"], [role="alertdialog"]')!).getByRole("button", { name: "Cancel" }));
  const restored = await screen.findByDisplayValue('{"topic":"Local"') as HTMLTextAreaElement;
  fireEvent.change(restored, { target: { value: restored.value + "}" } });
  await waitFor(async () => expect((await gateway.read("one.md")).frontmatter.topic).toBe("Local"));
  expect((await gateway.read("one.md")).frontmatter.author).toBe("Peer");
});

it("clears rename recovery when the receipt settles without returning the resulting record", async () => {
  const { gateway, client, replica, body } = await opened();
  const submit = client.submit.bind(client);
  vi.spyOn(client, "submit").mockImplementation(async (...args) => {
    if (args[1]?.dryRun || args[0][0].kind !== "rename") return submit(...args);
    await submit(...args);
    throw new Error("Submit reply lost");
  });
  vi.spyOn(client, "awaitReceipt")
    .mockImplementationOnce(async mutation => ({ mutation, state: "unknown" }))
    .mockImplementationOnce(async mutation => ({ mutation, state: "confirmed" }));
  fireEvent.click(screen.getByRole("button", { name: "one.md" }));
  const path = await screen.findByRole("textbox", { name: "Markdown path" });
  change(path, "two.md");
  fireEvent.submit(path.closest("form")!);
  fireEvent.click(await screen.findByRole("button", { name: "Resume rename" }));
  await waitFor(() => expect(gateway.pendingNoteMutations()).toEqual([]));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Resume rename" })).toBeNull());
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  change(body, "Independent edit");
  await waitFor(() => expect(replica.allRecords[0].body).toBe("Independent edit"));
});

it("keeps a replacement out of a delayed forward rename", async () => {
  const { replica, id, gateway } = await opened();
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const original = gateway.rename.bind(gateway);
  const rename = vi.spyOn(gateway, "rename").mockImplementationOnce(async (...args) => { await gate; return original(...args); });
  fireEvent.click(screen.getByRole("button", { name: "one.md" }));
  const path = await screen.findByRole("textbox", { name: "Markdown path" });
  fireEvent.change(path, { target: { value: "two.md" } });
  fireEvent.submit(path.closest("form")!);
  await waitFor(() => expect(rename).toHaveBeenCalledOnce());
  let replacement = "";
  act(() => {
    replica.renameElsewhere(id, "moved.md");
    replacement = replica.seed({ path: "one.md", body: "Original", frontmatter: { topic: "Old" } }).id;
  });
  await act(async () => resume());
  await act(async () => { await rename.mock.results[0].value.catch(() => undefined); });
  expect(replica.allRecords.find(r => r.id === replacement)?.path).toBe("one.md");
});

it.each(["switch", "sign_out"] as const)("leaves a just-checkpointed edit according to the %s intent", async intent => {
  const { body, session, view, gateway, replica, leave } = await opened();
  change(body, "My checkpointed paragraph");
  await act(() => session.keepDraft());
  expect(session.getSnapshot()).toMatchObject({ state: "unsaved", checkpoint: { stored: true } });
  expect(replica.allRecords[0].body).toBe("Original");
  await act(async () => { expect(await leave(intent)).toBe(true); });
  view.unmount();
  gateway.dispose();
  await pause(750);
  expect(replica.allRecords[0].body).toBe(intent === "switch" ? "My checkpointed paragraph" : "Original");
});

it.each([false, true])("finishes a checkpointed autosave after leaving the note (restart %s)", async restart => {
  const f = await opened(true);
  fireEvent.change(f.body, { target: { value: "Queued for autosave" } });
  await act(async () => f.session.keepDraft());
  expect(f.session.getSnapshot().checkpoint?.stored).toBe(true);
  expect(f.replica.allRecords[0].body).toBe("Original");
  fireEvent.click(screen.getByRole("option", { name: /two/i }));
  await screen.findByDisplayValue("Other");
  await waitFor(() => expect(f.replica.allRecords.find(r => r.id === f.id)?.body).toBe("Queued for autosave"));
  if (restart) {
    f.view.unmount();
    f.gateway.dispose();
    await f.client.close();
    const gateway = await anotherEditor(f);
    render(<App gateway={gateway} />);
    fireEvent.click(await screen.findByRole("option", { name: /one/i }));
    await screen.findByDisplayValue("Queued for autosave");
  }
});

const pause = (ms = 150) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
function gate() {
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  return { held, resume };
}
async function menu(name: RegExp) {
  fireEvent.click(screen.getByRole("button", { name: "More note actions" }));
  return screen.findByRole("menuitem", { name });
}
async function advanced() {
  await noteProperties.preload();
  fireEvent.click(screen.getByRole("button", { name: "Note properties" }));
  fireEvent.click(await screen.findByRole("tab", { name: "Advanced" }));
  return await screen.findByRole("textbox", { name: "Raw frontmatter JSON" });
}
const change = (el: Element, value: string) => fireEvent.change(el, { target: {value} });

it("delete checks the revision the person saw before the watch caught up", async () => {
  const f = await opened();
  const del = await menu(/Delete/);
  act(() => {
    f.replica.editElsewhere(f.id, {body:"Peer wrote this before delete"});
    expect(f.body).toHaveValue("Original");
    fireEvent.click(del);
  });
  await pause(450);
  expect(f.replica.allRecords.find(r=>r.id===f.id)?.body).toBe("Peer wrote this before delete");
});

it("preserves a frontmatter title actually typed while the body paste was refused", async () => {
  await noteWriter.preload();
  const f = await readyFixture({}, r => r.seed({path:"one.md", types:["book"], body:"Original",frontmatter:{name:"Old title"}}));
  const gateway = new NativeEditorGateway(f.mdbase,f.connection);
  onTestFinished(() => gateway.dispose());
  const desc = await gateway.describe();
  vi.spyOn(gateway,"describe").mockResolvedValue({...desc,types:[{
    name:"book", extensions:{}, collection:{display:{name_field:"name"}},
    schema:{type:"object",properties:{name:{type:"string"}}}
  }]});
  render(<App gateway={gateway}/>);
  const body = await screen.findByDisplayValue("Original");
  const title = screen.getByRole("textbox",{name:"Note title"});
  refuseNextAdmission();
  change(body, "Refused paste");
  expect(body).toHaveValue("Original");
  change(title, "Typed after paste");
  expect(title).toHaveValue("Typed after paste");
  change(body,"Shortened");
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("Shortened"));
  expect((await gateway.read("one.md")).frontmatter.name).toBe("Typed after paste");
});

it("focus-held Fields typing protects reload", async () => {
  await opened();
  fireEvent.click(screen.getByRole("button", {name:"Note properties"}));
  const field = await screen.findByRole("textbox",{name:"topic"});
  field.focus();
  change(field,"Only here");
  expect(window.dispatchEvent(new Event("beforeunload",{cancelable:true}))).toBe(false);
});

it("keeps focus-held Fields typing when the peer changes the same key", async () => {
  const f = await opened();
  fireEvent.click(screen.getByRole("button",{name:"Note properties"}));
  const field = await screen.findByRole("textbox",{name:"topic"});
  field.focus();
  change(field,"Only here");
  act(() => f.replica.editElsewhere(f.id,{frontmatter:{topic:"Peer"}}));
  await pause();
  expect(field).toHaveValue("Only here");
});

it("accepting a Source write never qualifies an unseen peer edit as the base of later typing", async () => {
  const f = await opened();
  const src = await sourceEditor();
  const first = src.value + " first";
  const second = first + " later";
  const wait = gate();
  const original = f.client.replaceDocument.bind(f.client);
  const rpc = vi.spyOn(f.client,"replaceDocument").mockImplementationOnce(async (...args) => {
    const result = await original(...args);
    await wait.held;
    return result;
  });
  change(src,first);
  fireEvent.blur(src);
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("Original first"));
  change(src,second);
  act(() => f.replica.editElsewhere(f.id,{frontmatter:{peer:"Peer writing"}}));
  await act(async () => {wait.resume(); await rpc.mock.results[0].value;});
  await pause();
  fireEvent.blur(src);
  await pause(350);
  expect(f.replica.allRecords[0].frontmatter.get("peer"), JSON.stringify({shown:src.value,body:f.replica.allRecords[0].body})).toBe("Peer writing");
  expect(src.value).toBe(second);
});

it("allows leaving after closing the Advanced draft of a deleted note", async () => {
  const f = await opened(true);
  const raw = await advanced();
  change(raw,'{"topic":"copy me"}');
  act(() => f.replica.deleteElsewhere(f.id));
  await screen.findByRole("status",{name:"Note deleted elsewhere"});
  expect(JSON.parse((raw as HTMLTextAreaElement).value).topic).toBe("copy me");
  fireEvent.click(screen.getByRole("button",{name:"Close properties"}));
  fireEvent.click(screen.getByRole("option",{name:/two/i}));
  await screen.findByDisplayValue("Other");
  let allowed;
  await act(async () => {allowed = await f.leave("sign_out");});
  expect(allowed).toBe(true);
});

it("Undo may not reverse a move a peer made before rename acknowledgement", async () => {
  const f = await opened();
  const submit = f.client.submit.bind(f.client);
  const wait = gate();
  vi.spyOn(f.client,"submit").mockImplementation(async (...args) => {
    const result = await submit(...args);
    if (args[1]?.dryRun || args[0][0].kind !== "rename") return result;
    await wait.held;
    return result;
  });
  fireEvent.click(screen.getByRole("button",{name:"one.md"}));
  const path = await screen.findByRole("textbox",{name:"Markdown path"});
  change(path,"two.md"); fireEvent.submit(path.closest("form")!);
  await waitFor(() => expect(f.replica.allRecords[0].path).toBe("two.md"));
  act(() => f.replica.renameElsewhere(f.id,"peer.md"));
  await act(async () => wait.resume());
  fireEvent.click(await screen.findByRole("button",{name:"Undo"}));
  await pause(300);
  expect(f.replica.allRecords[0].path).toBe("peer.md");
});

it.each(["Use latest","Keep my edits"])("resolves a field conflict during submission with one %s choice", async (choice) => {
  const f = await opened();
  const raw = await advanced();
  const wait = gate();
  // Interpose on the submit shared by replaceDocument (main) and update (branch).
  const original = f.client.submit.bind(f.client);
  const submit = vi.spyOn(f.client,"submit").mockImplementationOnce(async (...args) => {
    await wait.held;
    return original(...args);
  });
  change(raw,'{"topic":"Mine"}');
  await waitFor(() => expect(submit).toHaveBeenCalledOnce(),{timeout:1800});
  act(() => f.replica.editElsewhere(f.id,{frontmatter:{topic:"Peer"}}));
  await act(async () => wait.resume());
  await pause(220);
  const buttons = screen.queryAllByRole("button",{name:choice});
  expect(buttons.length, JSON.stringify({shown:(raw as HTMLTextAreaElement).value, replica:f.replica.allRecords[0].frontmatter.get("topic")})).toBe(1);
  fireEvent.click(buttons[0]);
  await pause(1150);
  expect(f.replica.allRecords[0].frontmatter.get("topic")).toBe(choice === "Use latest" ? "Peer" : "Mine");
  expect(screen.queryAllByRole("button",{name:choice})).toHaveLength(0);
  expect(window.dispatchEvent(new Event("beforeunload",{cancelable:true}))).toBe(true);
});

it.each(["Duplicate","Delete"])("%s captures the last body edit when there is already a save in flight", async (command) => {
  const f = await opened();
  const wait = gate();
  const orig = f.client.update.bind(f.client);
  const write = vi.spyOn(f.client,"update").mockImplementationOnce(async (...args) => {
    await wait.held;
    return orig(...args);
  });
  change(f.body,"First");
  await waitFor(() => expect(write).toHaveBeenCalledOnce(),{timeout:1600});
  const action = await menu(new RegExp(command));
  change(f.body,"Second");
  fireEvent.click(action);
  await act(async () => wait.resume());
  if (command === "Duplicate") {
    await waitFor(() => expect(f.replica.allRecords.find(r=>r.path==="one copy.md")?.body).toBe("Second"));
  } else {
    const undo = await screen.findByRole("button",{name:"Undo"});
    await waitFor(() => expect(undo).toBeEnabled());
    fireEvent.click(undo);
    await waitFor(() => expect(f.replica.allRecords.find(r=>r.id===f.id)?.body).toBe("Second"));
  }
});

it("Undo refuses a move after the rename completed and a peer reused its destination", async () => {
  const f = await opened();
  fireEvent.click(screen.getByRole("button",{name:"one.md"}));
  const path = await screen.findByRole("textbox",{name:"Markdown path"});
  change(path,"two.md");
  fireEvent.submit(path.closest("form")!);
  const undo = await screen.findByRole("button",{name:"Undo"});
  let replacement = "";
  act(() => {
    f.replica.renameElsewhere(f.id,"peer.md");
    replacement = f.replica.seed({ path:"two.md",body:"Original",frontmatter:{topic:"Old"}}).id;
  });
  await pause();
  fireEvent.click(undo);
  await pause();
  expect(f.replica.allRecords.find(r=>r.id===f.id)?.path).toBe("peer.md");
  expect(f.replica.allRecords.find(r=>r.id===replacement)?.path).toBe("two.md");
});

it("with the same ID restored an Advanced draft remains accessible and saveable", async () => {
  const f = await opened(true);
  const raw = await advanced();
  change(raw,'{"topic":"Mine"');
  act(() => f.replica.deleteElsewhere(f.id));
  await screen.findByRole("status",{name:"Note deleted elsewhere"});
  act(() => { f.replica.seed({id:f.id,path:"one.md",body:"Original",frontmatter:{topic:"Old"}}); });
  await waitFor(() => expect(raw).not.toHaveAttribute("readonly"));
  expect(raw).toHaveValue('{"topic":"Mine"');
  change(raw,'{"topic":"Mine"}');
  await waitFor(() => expect(f.replica.allRecords.find(r=>r.id===f.id)?.frontmatter.get("topic")).toBe("Mine"));
  await act(async () => { expect(await f.leave("switch")).toBe(true); });
});

it("allows a collection switch once an offline Advanced change is on the device", async () => {
  const f = await opened();
  const raw = await advanced();
  f.replica.setOnline(false);
  vi.spyOn(f.client,"awaitReceipt").mockImplementation(async mutation => ({mutation,state:"pending"}));
  change(raw,'{"topic":"On device"}');
  await waitFor(() => expect(f.replica.allRecords[0].frontmatter.get("topic")).toBe("On device"));
  await pause();
  let allowed;
  await act(async () => { allowed = await f.leave("switch"); });
  expect(allowed).toBe(true);
});

it("ignores a rename Undo after the person has undone it and the peer moves the note", async () => {
  const f = await opened();
  fireEvent.click(screen.getByRole("button",{name:"one.md"}));
  const path = await screen.findByRole("textbox",{name:"Markdown path"});
  change(path,"two.md");
  fireEvent.submit(path.closest("form")!);
  fireEvent.click(await screen.findByRole("button",{name:"Undo"}));
  await waitFor(() => expect(screen.queryByRole("button",{name:"Undo"})).toBeNull());
  expect(f.replica.allRecords[0].path).toBe("one.md");
  act(() => f.replica.renameElsewhere(f.id,"peer.md"));
  await pause();
  expect(f.replica.allRecords[0].path).toBe("peer.md");
  expect(screen.queryByRole("button",{name:"Undo"})).toBeNull();
});

it("deletes the requested ID if only its path moved after the last local check", async () => {
  const f = await opened();
  const wait = gate();
  const orig = f.client.delete.bind(f.client);
  const del = vi.spyOn(f.client,"delete").mockImplementationOnce(async (...args) => {
    await wait.held;
    return orig(...args);
  });
  fireEvent.click(await menu(/Delete/));
  await waitFor(() => expect(del).toHaveBeenCalledOnce());
  act(() => f.replica.renameElsewhere(f.id,"peer.md"));
  await act(async () => {wait.resume(); await del.mock.results[0].value.catch(() => {});});
  await pause();
  expect(f.replica.allRecords.some(r => r.id === f.id)).toBe(false);
});

it("keeps newer Source text when Advanced is acknowledged first", async () => {
  const f = await opened();
  const raw = await advanced();
  const wait = gate();
  const orig = f.client.submit.bind(f.client);
  const submit = vi.spyOn(f.client,"submit").mockImplementationOnce(async (...args) => {
    await wait.held;
    return orig(...args);
  });
  change(raw,'{"topic":"Field edit"}');
  await waitFor(() => expect(submit).toHaveBeenCalledOnce(),{timeout:1800});
  fireEvent.click(await screen.findByRole("button",{name:"Property options"}));
  fireEvent.click(await screen.findByRole("menuitem",{name:"Edit as source"}));
  const src = await screen.findByRole("textbox",{name:"Complete record source"}) as HTMLTextAreaElement;
  const later = src.value + " more";
  change(src,later);
  await act(async () => wait.resume());
  await waitFor(() => expect(f.replica.allRecords[0].frontmatter.get("topic")).toBe("Field edit"));
  await pause();
  expect(src).toHaveValue(later);
  fireEvent.blur(src);
  await pause();
  expect(f.replica.allRecords[0].frontmatter.get("topic")).toBe("Field edit");
  expect(src.value).toContain(" more");
});

async function dropNote(path: string, folder: RegExp) {
  const type = "application/x-mdbase-note-paths";
  const data = new Map<string, string>();
  const dataTransfer = {
    types: [type],
    setData: (key: string, value: string) => data.set(key, value),
    getData: (key: string) => data.get(key) ?? ""
  };
  fireEvent.dragStart(await screen.findByRole("option", { name: /other/i }), { dataTransfer });
  expect(JSON.parse(dataTransfer.getData(type))).toEqual([path]);
  fireEvent.drop(screen.getByRole("button", { name: folder }), { dataTransfer });
}

it.each(["Move to", "Delete", "folder move", "drag", "Undo"])("an unanswered review protects a hidden record from %s", async action => {
  const f = await opened();
  const original = action === "Undo" ? "other.md" : "dest/other.md";
  const note = f.replica.seed({ path: original, body: "Other" });
  if (action === "Undo") {
    act(() => f.replica.seed({ path: "dest/anchor.md", body: "Anchor" }));
    await dropNote(original, /^Show notes in dest,/i);
    await screen.findByRole("button", { name: "Undo" });
  }
  const peer = await anotherEditor(f);
  const lease = await peer.openNote("dest/other.md", note.id);
  lease.session.setBody("Only in checkpoint");
  await lease.session.keepDraft();
  lease.release();
  peer.dispose();

  fireEvent.click(await screen.findByRole("option", { name: /other/i }));
  await screen.findByRole("status", { name: "Unsaved draft found" });
  fireEvent.click(screen.getByRole("option", { name: /one/i }));
  await screen.findByDisplayValue("Original");
  if (action === "folder move") {
    fireEvent.keyDown(screen.getByRole("button", { name: /^Show notes in dest,/i }), { key: "F2" });
    const dialog = await screen.findByRole("dialog");
    change(within(dialog).getByRole("textbox", { name: "Folder name" }), "moved");
    fireEvent.click(within(dialog).getByRole("button", { name: "Review changes" }));
  } else if (action === "drag") {
    await dropNote("dest/other.md", /^All notes,/i);
  } else if (action === "Undo") {
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  } else {
    fireEvent.contextMenu(screen.getByRole("option", { name: /other/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: new RegExp(action) }));
    if (action === "Move to") {
      const dialog = await screen.findByRole("dialog", { name: "Move note" });
      fireEvent.click(within(dialog).getByRole("combobox", { name: "Destination folder" }));
      fireEvent.click(await screen.findByRole("option", { name: /collection root/i }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Move" }));
    }
  }
  await screen.findByText(/Recover .*edits (in this note )?before (changing it|moving this note)/);
  expect(f.replica.allRecords.find(r => r.id === note.id)).toMatchObject({ path: "dest/other.md", body: "Other" });
});

it.each(["confirmed", "refused", "lost reply", "navigate", "changed title", "moved path"])("waits for the title commit’s save before naming the note (%s)", async outcome => {
  await noteWriter.preload();
  const f = await readyFixture({}, replica => {
    replica.seed({ path: "Untitled.md", body: "Original" });
    if (outcome === "navigate") replica.seed({ path: "z.md", body: "Next" });
  });
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  const open = vi.spyOn(gateway, "openNote");
  render(<App gateway={gateway} />);
  await screen.findByDisplayValue("Original");
  const { session } = await open.mock.results[0].value;
  const id = session.getSnapshot().record.id;
  const title = screen.getByRole("textbox", { name: "Note title" });
  const submit = f.client.submit.bind(f.client);
  const receipt = f.client.awaitReceipt.bind(f.client);
  const saving = gate(), confirm = gate();
  let lost: string | undefined;
  const writes: string[] = [];
  vi.spyOn(f.client, "submit").mockImplementation(async (ops, opts) => {
    if (!opts?.dryRun) writes.push(ops[0].kind);
    if (ops[0].kind !== "update") return submit(ops, opts);
    await saving.held;
    if (outcome === "refused") f.replica.failNextWrite({ code: "invalid_record", message: "Title refused", recovery: "fix_request" });
    const write = await submit(ops, opts);
    if (outcome === "lost reply") {
      lost = write.mutationId;
      throw new MdbaseError({ code: "unavailable", message: "Lost update reply", recovery: "retry" }, { mutationId: lost });
    }
    return write;
  });
  vi.spyOn(f.client, "awaitReceipt").mockImplementation(async (mutation, opts) => {
    if (mutation !== lost) return receipt(mutation, opts);
    await confirm.held;
    return { mutation, state: "confirmed" };
  });
  title.focus();
  change(title, "My heading");
  try {
    if (outcome === "navigate") {
      await userEvent.click(screen.getByRole("option", { name: "z" }));
      await screen.findByDisplayValue("Next");
    } else act(() => title.blur());
    await waitFor(() => expect(writes).toEqual(["update"]));
    expect(f.replica.allRecords.find(record => record.id === id)?.path).toBe("Untitled.md");
    if (outcome === "changed title") {
      title.focus();
      change(title, "A different heading");
    } else if (outcome === "moved path") {
      act(() => f.replica.renameElsewhere(id, "Moved.md"));
    }
    await act(async () => saving.resume());
    if (outcome === "lost reply") {
      await waitFor(() => expect(session.getSnapshot().state).toBe("recovery"));
      await act(async () => confirm.resume());
      await waitFor(() => expect(session.getSnapshot().lastReceipt).toMatchObject({ mutation: lost, state: "confirmed" }));
      await waitFor(() => expect(session.getSnapshot().state).toBe("saved"));
    } else if (outcome === "refused") {
      await screen.findByRole("button", { name: "Retry save" });
      expect(f.replica.allRecords[0].body).toBe("Original");
    } else if (outcome === "changed title" || outcome === "moved path") {
      await waitFor(() => expect(session.getSnapshot().state).toBe("saved"));
      if (outcome === "changed title") expect(f.replica.allRecords[0].body).toContain("# A different heading");
    } else {
      await waitFor(() => expect(f.replica.allRecords.find(record => record.id === id)?.path).toBe("My heading.md"));
      expect(writes).toEqual(["update", "rename"]);
      return;
    }
    expect(f.replica.allRecords.find(record => record.id === id)?.path).toBe(outcome === "moved path" ? "Moved.md" : "Untitled.md");
    expect(writes).not.toContain("rename");
  } finally {
    saving.resume();
    confirm.resume();
  }
});

it("names a title that autosaved while the person was still in its input", async () => {
  const f = await readyFixture({}, replica => replica.seed({ path: "Untitled.md", body: "Original" }));
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  render(<App gateway={gateway} />);
  await screen.findByDisplayValue("Original");
  const title = screen.getByRole("textbox", { name: "Note title" });
  title.focus();
  change(title, "Already saved");
  await waitFor(() => expect(f.replica.allRecords[0].body).toContain("# Already saved"));
  await waitFor(() => expect(screen.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved"));
  expect(f.replica.allRecords[0].path).toBe("Untitled.md");
  act(() => title.blur());
  await waitFor(() => expect(f.replica.allRecords[0].path).toBe("Already saved.md"));
});

it("explains a rejected field handoff when edit access becomes view access", async () => {
  const f = await opened();
  fireEvent.click(screen.getByRole("button", { name: "Note properties" }));
  const field = await screen.findByRole("textbox", { name: "topic" });
  field.focus();
  change(field, "Held when access changed");
  const snapshot = f.mdbase.getSnapshot();
  act(() => f.controls.publishSnapshot({ ...snapshot, collections: snapshot.collections.map(entry => ({ ...entry, role: "viewer" })) }));
  const raw = await screen.findByRole("textbox", { name: "Raw frontmatter JSON" });
  expect(raw).toHaveAttribute("readonly");
  expect(JSON.parse((raw as HTMLTextAreaElement).value).topic).toBe("Held when access changed");
  expect(within(screen.getByRole("complementary", { name: "Note properties" })).getByRole("alert")).toHaveTextContent("You have view access, so changes can't be saved.");
  expect(f.replica.allRecords[0].frontmatter.get("topic")).toBe("Old");
});

it("reports the discarded invalid form after peer deletion made it read-only", async () => {
  const f = await readyFixture({}, replica => {
    replica.seedType("book", { schema: { value: { type: "object", properties: { rating: { type: "integer", maximum: 5 } } } } });
    replica.seed({ path: "next.md", body: "Next" });
    replica.seed({ path: "one.md", body: "Original", frontmatter: { type: "book", rating: 3, topic: "Old" }, types: ["book"] });
  });
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  render(<App gateway={gateway} />);
  fireEvent.click(await screen.findByRole("option", { name: /one/i }));
  await screen.findByDisplayValue("Original");
  change(await advanced(), '{"type":"book","rating":99,"topic":"Held sibling"}');
  await screen.findByText("Fix invalid fields to continue saving");
  act(() => f.replica.deleteElsewhere(f.replica.allRecords.find(r => r.path === "one.md")!.id));
  await screen.findByRole("status", { name: "Note deleted elsewhere" });
  fireEvent.click(screen.getByRole("option", { name: /next/i }));
  await screen.findByDisplayValue("Next");
  expect(screen.getByText("Invalid property edits were discarded.")).toBeVisible();
});

it.each([false, true].flatMap(rooms => ["Keep my edits", "Use latest"].map(answer => ({ rooms, answer }))))("$answer asks again when the peer changes the field after the first question was shown (rooms: $rooms)", async ({ rooms, answer }) => {
  const f = await opened(false, rooms);
  if (rooms) await waitFor(() => expect(f.session.getSnapshot().room?.status).toBe("live"));
  const raw = await advanced();
  change(raw, '{"topic":"Mine"');
  act(() => f.replica.editElsewhere(f.id, { frontmatter: { topic: "Peer one" } }));
  await waitFor(() => expect(f.session.getSnapshot().frontmatter.topic).toBe("Peer one"));
  change(raw, '{"topic":"Mine"}');
  const question = await screen.findByRole("alert", { name: "Note changed elsewhere" });
  expect(question).toHaveTextContent("Peer one");
  act(() => f.replica.editElsewhere(f.id, { frontmatter: { topic: "Peer two" } }));
  await waitFor(() => expect(f.session.getSnapshot().frontmatter.topic).toBe("Peer two"));
  const submit = vi.spyOn(f.client, "submit");
  fireEvent.click(within(question).getByRole("button", { name: answer }));
  expect(question).toHaveTextContent("Peer two");
  expect(question).toHaveTextContent("Mine");
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(within(question).getByRole("button", { name: "Keep my edits" }));
  await waitFor(() => expect(f.replica.allRecords[0].frontmatter.get("topic")).toBe("Mine"));
  expect(submit).toHaveBeenCalledTimes(1);
});

it("keeps body conflict text available while Viewer access prevents a write", async () => {
  const f = await opened();
  change(f.body, "Local under review");
  act(() => f.replica.editElsewhere(f.id, { body: "Peer writing" }));
  const keep = await screen.findByRole("button", { name: "Keep my edits" });
  const original = f.mdbase.getSnapshot();
  act(() => f.controls.publishSnapshot({ ...original, collections: original.collections.map(entry => ({ ...entry, role: "viewer" })) }));
  await waitFor(() => expect(f.body).toHaveAttribute("readonly"));
  expect(keep).toBeDisabled();
  await userEvent.setup().click(keep);
  expect(f.body).toHaveValue("Local under review");
  expect(f.replica.allRecords[0].body).toBe("Peer writing");
  act(() => f.controls.publishSnapshot(original));
  await waitFor(() => expect(keep).toBeEnabled());
  fireEvent.click(keep);
  await waitFor(() => expect(f.replica.allRecords[0].body).toBe("Local under review"));
});

it("leaves a just-checkpointed edit according to the switch intent during an in-flight submit", async () => {
  const f = await opened();
  const first = gate();
  const submit = f.client.submit.bind(f.client);
  const held = vi.spyOn(f.client, "submit").mockImplementationOnce(async (...args) => {
    await first.held;
    return submit(...args);
  });
  change(f.body, "First");
  await waitFor(() => expect(held).toHaveBeenCalled(), { timeout: 2000 });
  change(f.body, "Second");
  await act(() => f.session.keepDraft());
  expect(f.session.getSnapshot()).toMatchObject({ state: "saving", checkpoint: { stored: true } });
  let left = false;
  const leave = Promise.resolve(f.leave("switch")).then(ok => { left = true; return ok; });
  try {
    await pause(70);
    expect(left).toBe(false);
  } finally { await act(async () => first.resume()); }
  expect(await leave).toBe(true);
  expect(f.replica.allRecords[0].body).toBe("Second");
});

it.each(["confirmed", "refused"])("the receipt of an earlier body write cannot name the file for a later title (%s)", async outcome => {
  const f = await readyFixture({}, replica => replica.seed({ path: "Untitled.md", body: "Original" }));
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  render(<App gateway={gateway} />);
  const body = await screen.findByDisplayValue("Original");
  const firstSave = gate();
  const titleSave = gate();
  const submit = f.client.submit.bind(f.client);
  const writes: string[] = [];
  vi.spyOn(f.client, "submit").mockImplementation(async (ops, opts) => {
    if (!opts?.dryRun) writes.push(ops[0].kind);
    if (ops[0].kind === "update") {
      if (writes.length === 1) await firstSave.held;
      else {
        await titleSave.held;
        if (outcome === "refused") f.replica.failNextWrite({ code: "invalid_record", message: "Title refused", recovery: "fix_request" });
      }
    }
    return submit(ops, opts);
  });
  change(body, "First write");
  try {
    await waitFor(() => expect(writes).toEqual(["update"]));
    const title = screen.getByRole("textbox", { name: "Note title" });
    title.focus();
    change(title, "My heading");
    act(() => title.blur());
    await act(async () => firstSave.resume());
    await waitFor(() => expect(writes).toEqual(["update", "update"]));
    expect(f.replica.allRecords[0]).toMatchObject({ path: "Untitled.md", body: "First write" });
  } finally { firstSave.resume(); await act(async () => titleSave.resume()); }
  if (outcome === "refused") {
    await screen.findByRole("button", { name: "Retry save" });
    expect(writes).toEqual(["update", "update"]);
    expect(f.replica.allRecords[0]).toMatchObject({ path: "Untitled.md", body: "First write" });
  } else {
    await waitFor(() => expect(f.replica.allRecords[0].path).toBe("My heading.md"));
    expect(writes).toEqual(["update", "update", "rename"]);
  }
});

it("does not name an Untitled file from an unrelated save after a title edit was undone", async () => {
  const f = await readyFixture({}, replica => replica.seed({ path: "Untitled.md", body: "# Existing title\n\nOriginal" }));
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  render(<App gateway={gateway} />);
  const body = await screen.findByDisplayValue("Original");
  const title = screen.getByRole("textbox", { name: "Note title" });
  const submit = vi.spyOn(f.client, "submit");
  change(body, "New paragraph");
  title.focus();
  change(title, "Temporary title");
  change(title, "Existing title");
  act(() => title.blur());
  await waitFor(() => expect(f.replica.allRecords[0].body).toContain("New paragraph"));
  await waitFor(() => expect(screen.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved"));
  expect(f.replica.allRecords[0].path).toBe("Untitled.md");
  expect(submit.mock.calls.flatMap(([ops]) => ops.map(op => op.kind))).toEqual(["update"]);
});

async function openSuggestion(rooms: boolean) {
  const keys = ["document", "created_at", "motivation", "target", "suggestion", "status", "resolved_at"];
  const fixture = await readyFixture({ rooms, contracts: [{ id: "mdbase.comment", version: "1.0.0", type: "comment",
    fields: Object.fromEntries(keys.map(key => [key, key])) }] }, replica => {
    replica.seedType("comment", {});
    replica.seed({ path: "one.md", body: "# Title\n\nOne two three." });
    replica.seed({ path: "comments/change.md", body: "Add punctuation", types: ["comment"], frontmatter: {
      document: "[[one]]", created_at: "2026-12-01T00:00:00Z", motivation: "editing", status: "open",
      target: { quote: { exact: "two" } }, suggestion: { replacement: "two!" }
    } });
  });
  const reader = await fixture.replica.client();
  onTestFinished(() => reader.close());
  const view = render(<SdkEditorRoot sdk={fixture.mdbase} />);
  fireEvent.click(await screen.findByRole("option", { name: /^(one|Title)( |$)/i }));
  await waitFor(() => expect(screen.getByLabelText("Note body")).toHaveValue("One two three."));
  fireEvent.click(await screen.findByRole("button", { name: "Comments" }));
  const accept = await screen.findByRole("button", { name: "Accept" });
  return { fixture, reader, view, accept };
}

it.each([true, false])("accepts an offline suggestion once with rooms enabled = %s", async rooms => {
  const { fixture, reader, view, accept } = await openSuggestion(rooms);
  await act(async () => fixture.replica.setOnline(false));
  await waitFor(() => expect(fixture.client.status.connection).toBe("offline"));
  fireEvent.click(accept);
  try {
    await waitFor(() => expect(screen.queryByRole("button", { name: "Accept" })).toBeNull(), { timeout: 7000 });
    await act(async () => fixture.replica.setOnline(true));
    await waitFor(async () => {
      const record = await reader.get({ path: "one.md" }, { include: { body: true } });
      expect(record.body).toBe("# Title\n\nOne two! three.");
      expect((await reader.get({ path: "comments/change.md" })).frontmatter).toMatchObject({ status: "resolved", suggestion: { outcome: "accepted" } });
    }, { timeout: 8000 });
  } finally { fixture.replica.setOnline(true); view.unmount(); }
}, 20000);

it.each([true, false])("refuses Accept if its note lease ends while checking the comment with rooms enabled = %s", async rooms => {
  const opened = vi.spyOn(NativeEditorGateway.prototype, "openNote");
  onTestFinished(() => opened.mockRestore());
  const { reader, view, accept } = await openSuggestion(rooms);
  const lease = await opened.mock.results[opened.mock.calls.findIndex(([path]) => path === "one.md")]!.value;
  const check = deferred<void>();
  const read = NativeEditorGateway.prototype.read;
  const reading = vi.spyOn(NativeEditorGateway.prototype, "read").mockImplementation(async function(this: NativeEditorGateway, ...args) {
    if (args[0] === "comments/change.md") await check.promise;
    return read.apply(this, args);
  });
  try {
    fireEvent.click(accept);
    await waitFor(() => expect(reading.mock.calls.some(([path]) => path === "comments/change.md")).toBe(true));
    lease.release();
    check.resolve();
    await screen.findByText(/This edit cannot be made here/);
    expect((await reader.get({ path: "one.md" }, { include: { body: true } })).body).toBe("# Title\n\nOne two three.");
    expect((await reader.get({ path: "comments/change.md" })).frontmatter.status).toBe("open");
  } finally { check.resolve(); reading.mockRestore(); view.unmount(); }
});

it.each([false, true].flatMap(rooms => ["Enter", "blur"].map(how => ({ rooms, how }))))("saves a valid correction to a stored out-of-range number on $how (rooms: $rooms) (#2725)", async ({ rooms, how }) => {
  await noteProperties.preload();
  const f = await readyFixture({ rooms }, replica => {
    replica.seedType("book", { schema: { value: { type: "object", properties: { rating: { type: "integer", maximum: 10 } } } } });
    replica.seed({ path: "one.md", body: "Original", frontmatter: { type: "book", rating: 12 }, types: ["book"] });
  });
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  onTestFinished(() => gateway.dispose());
  render(<App gateway={gateway} />);
  await screen.findByDisplayValue("Original");
  fireEvent.click(screen.getByRole("button", { name: "Note properties" }));
  const rating = await screen.findByRole("textbox", { name: "rating" });
  expect(rating).toHaveValue("12");
  expect(screen.getByText("Enter 10 or less.")).toBeVisible();
  rating.focus();
  change(rating, "8");
  if (how === "Enter") fireEvent.keyDown(rating, { key: "Enter" });
  else fireEvent.blur(rating);
  await waitFor(() => expect(f.replica.allRecords[0].frontmatter.get("rating")).toBe(8));
  expect(screen.getByRole("textbox", { name: "rating" })).toHaveValue("8");
  expect(screen.queryByText("Enter 10 or less.")).toBeNull();
  expect(screen.queryByText("Fix invalid fields to continue saving")).toBeNull();
});

it("opens the linked ID after a move, and copies it separately from the portable wikilink", async () => {
  const { mdbase, replica, connection } = await readyFixture();
  const record = replica.seed({ path: "Moved/Private title.md", body: "Linked note" });
  replica.seed({ path: "Original.md", body: "Different, newer note" });
  const fragment = `#record=${connection.id}/${record.id}`;
  history.replaceState(null, "", `/?collection=${connection.id}${fragment}`);
  onTestFinished(() => history.replaceState(null, "", "/"));
  const user = userEvent.setup();
  render(<StrictMode><SdkEditorRoot sdk={mdbase} /></StrictMode>);
  expect(await screen.findByRole("textbox", { name: "Note body" })).toHaveValue("Linked note");
  expect(location.hash).toBe("");
  await user.click(screen.getByRole("button", { name: "More note actions" }));
  await user.click(screen.getByRole("menuitem", { name: "Copy record link" }));
  expect(await navigator.clipboard.readText()).toBe(`https://connect.mdbase.dev/open${fragment}`);
  await user.click(screen.getByRole("button", { name: "More note actions" }));
  await user.click(screen.getByRole("menuitem", { name: "Copy wikilink" }));
  expect(await navigator.clipboard.readText()).toBe("[[Moved/Private title]]");
});

it.each(["missing", "another collection"])("never substitutes the newest note when a linked ID is in %s", async reason => {
  const { mdbase, replica, connection, client } = await readyFixture();
  const record = replica.seed({ path: "Newest.md", body: "Unrelated" });
  const lookup = vi.spyOn(client, "find");
  history.replaceState(null, "", `/#record=${reason === "missing" ? connection.id : crypto.randomUUID()}/${reason === "missing" ? crypto.randomUUID() : record.id}`);
  onTestFinished(() => history.replaceState(null, "", "/"));
  render(<SdkEditorRoot sdk={mdbase} />);
  await screen.findByRole("heading", { name: "Couldn’t open this record" });
  if (reason !== "missing") expect(lookup).not.toHaveBeenCalled();
  expect(screen.queryByRole("textbox", { name: "Note body" })).toBeNull();
});
