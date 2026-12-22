import { act, fireEvent, render, screen, waitFor, within } from "./test/render";
import { StrictMode } from "react";
import { ConnectManagementClient, ManagementApiError, type AccountData, type AccountSession, type ManagementOverview } from "@mdbase/connect-management";
import { AccountManagement } from "./AccountManagement";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectApp } from "./ConnectApp";
import { chooseOption } from "./test/select";
import { runtime } from "./i18n";
import { Toaster } from "@mdbase-dev/ui/toast";
import { writeOverviewPreview } from "./overview-cache";

let overview: ManagementOverview;

beforeEach(() => {
  vi.stubEnv("VITE_MDBASE_READER_URL", undefined);
  vi.stubEnv("VITE_MDBASE_WRITER_URL", undefined);
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/?collection=collection");
  overview = overviewFixture();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/ui-configuration") return Response.json({ editor_url: "https://editor.example.test/connect" });
    if (path === "/v1/account/sessions") {
      return Response.json({ sessions: [] });
    }
    if (path === "/v1/account") {
      return Response.json(init?.method === "DELETE" ? { ok: true } : accountFixture());
    }
    if (path === "/v1/account/collections") {
      return Response.json({ collection: { id: "collection", display_name: JSON.parse(String(init!.body)).display_name } }, { status: 201 });
    }
    return Response.json(overview);
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("ConnectApp", () => {
  it("keeps Account usable when sessions fail and retries without showing the backend code", async () => {
    history.replaceState(null, "", "/account");
    vi.spyOn(ConnectManagementClient.prototype, "sessions")
      .mockRejectedValueOnce(new ManagementApiError(409, "http_error", "session_index_unavailable"))
      .mockResolvedValue({ sessions: [] });
    render(<ConnectApp />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Something went wrong on mdbase. Try again.");
    expect(screen.getByRole("heading", { name: "Account" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Browser sessions" })).toBeInTheDocument();
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(alert).not.toBeInTheDocument());
  });

  it("describes the Editor role for a native Cloud copy invitation", async () => {
    history.replaceState(null, "", "/access?collection=native");
    overview.collection_sharing_available = true;
    overview.native_collections = [{ id: "native", display_name: "Cloud notes", sync: "cloud_copy", computer_ids: [],
      access: { relationship: "owner", role: "owner", can_manage_members: true } }];
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("button", { name: "Invite person" }));
    await chooseOption(user, screen.getByRole("combobox", { name: "Role" }), "editor");
    expect(screen.getByText("Can edit notes and manage types")).toBeInTheDocument();
    expect(screen.queryByText(/rename this collection/i)).not.toBeInTheDocument();
  });

  it.each(["owner", "member"] as const)("offers portal collection deletion only to the native collection owner: %s", async relationship => {
    history.replaceState(null, "", "/?collection=native");
    overview.native_collections = [{ id: "native", display_name: "Cloud notes", sync: "cloud_copy", computer_ids: [],
      access: { relationship, role: relationship === "owner" ? "owner" : "editor", can_manage_members: relationship === "owner" } }];
    render(<ConnectApp />);
    const link = await screen.findByRole("link", { name: "Open in editor: Cloud notes" });
    expect(new URL(link.getAttribute("href")!).searchParams.get("collection")).toBe("native");
    expect(!!screen.queryByRole("button", { name: "Delete" })).toBe(relationship === "owner");
  });

  it("directs time-zone settings to an app with collection access", async () => {
    render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Collection settings" });
    expect(screen.getByText("Use mdbase Desktop or an app with access to this collection to view or change its time zone.")).toBeInTheDocument();
    const requests = vi.mocked(fetch).mock.calls.map(([url, init]) => ({
      path: new URL(String(url)).pathname, method: init?.method ?? "GET",
    }));
    expect(requests).toContainEqual({ path: "/v1/me", method: "GET" });
    expect(requests.filter(({ path, method }) =>
      method !== "GET" || /\/(?:resources|records|grants|authorize)(?:\/|$)/.test(path),
    )).toEqual([]);
  });

  it("lets the owner delete an orphaned Private collection from the portal by typing its name", async () => {
    history.replaceState(null, "", "/collections");
    overview.collections = [];
    overview.native_collections = [{ id: "orphaned-private", display_name: "tasks", sync: "private", computer_ids: [],
      access: { relationship: "owner", role: "owner", can_manage_members: false } }];
    const remove = vi.spyOn(ConnectManagementClient.prototype, "deleteNativeCollection").mockImplementation(async () => {
      overview.native_collections = [];
      return { collection_id: "orphaned-private", deleted: true };
    });
    const user = userEvent.setup();
    render(<ConnectApp />);
    await screen.findByText("Computer not connected");
    await user.click(screen.getByRole("button", { name: "Actions for tasks" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    const dialog = screen.getByRole("dialog", { name: "Delete tasks?" });
    const confirm = within(dialog).getByRole("button", { name: "Delete permanently" });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByRole("textbox"), "tasks");
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    expect(remove).toHaveBeenCalledWith("orphaned-private", "tasks", expect.any(Object));
    await waitFor(() => expect(screen.queryByText("tasks")).not.toBeInTheDocument());
  });

  it("offers unapproved official apps and MCP on Collection Overview in managed environments", async () => {
    vi.stubGlobal("location", {
      href: "https://connect.mdbase.dev/?collection=hosted",
      origin: "https://connect.mdbase.dev",
      pathname: "/",
      search: "?collection=hosted",
      hash: "",
      assign: vi.fn(),
      reload: vi.fn()
    });
    overview.hosted_collections = [hostedCollection()];
    overview.grants = [
      {
        id: "grant-editor", operations: ["read"], scope: { contracts: [], access: "full_collection" },
        created_at: "2026-01-01T00:00:00Z", revoked_at: null, revocation_status: "active",
        reauthorization_required_at: null, reauthorization_reason: null,
        collection_id: "hosted", collection_name: "Hosted research", collection_kind: "hosted",
        application_id: "editor", application_name: "Editor", distribution: "web",
        homepage: "https://editor.mdbase.dev/", project_url: null,
        application_origin: "https://editor.mdbase.dev", icon: null
      }
    ];
    render(<ConnectApp />);

    const openIn = await screen.findByRole("region", { name: "Open this collection in" });
    expect(within(openIn).getAllByRole("link", { name: /^Open / }).map((link) => link.getAttribute("href"))).toEqual([
      "https://reader.mdbase.dev/?collection=hosted",
      "https://writer.mdbase.dev/?collection=hosted",
      "https://journal.mdbase.dev/?collection=hosted",
      "https://app.tasknotes.dev/?collection=hosted"
    ]);
    expect(within(openIn).getByText("Claude, ChatGPT & Codex")).toBeInTheDocument();
    expect(within(openIn).getByText("https://mcp.mdbase.dev/mcp")).toBeInTheDocument();
  });

  it("hides MCP on Collection Overview when MCP is already approved and hides the section for unavailable local collections or custom servers", async () => {
    const managedLocation = {
      href: "https://connect.mdbase.dev/?collection=hosted",
      origin: "https://connect.mdbase.dev",
      pathname: "/",
      search: "?collection=hosted",
      hash: "",
      assign: vi.fn(),
      reload: vi.fn()
    };
    vi.stubGlobal("location", managedLocation);
    overview.hosted_collections = [hostedCollection()];
    overview.grants = [
      {
        id: "grant-mcp", operations: ["read"], scope: { contracts: [], access: "full_collection" },
        created_at: "2026-01-01T00:00:00Z", revoked_at: null, revocation_status: "active",
        reauthorization_required_at: null, reauthorization_reason: null,
        collection_id: "hosted", collection_name: "Hosted research", collection_kind: "hosted",
        application_id: "mcp", application_name: "Claude", distribution: "web",
        homepage: "https://mcp.mdbase.dev/", project_url: null,
        application_origin: "https://mcp.mdbase.dev", icon: null
      }
    ];
    const view = render(<ConnectApp />);
    const openIn = await screen.findByRole("region", { name: "Open this collection in" });
    expect(within(openIn).queryByText("Claude, ChatGPT & Codex")).not.toBeInTheDocument();
    expect(within(openIn).getAllByRole("link", { name: /^Open / })).toHaveLength(5);
    view.unmount();

    // Unavailable local collection hides the section even on a managed environment.
    vi.stubGlobal("location", {
      ...managedLocation,
      href: "https://connect.mdbase.dev/?collection=collection",
      search: "?collection=collection"
    });
    overview.collections[0].enabled = false;
    const pausedView = render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Garden notes" });
    expect(screen.queryByRole("region", { name: "Open this collection in" })).not.toBeInTheDocument();
    pausedView.unmount();

    // Custom server hides the section even when the collection is usable.
    vi.unstubAllGlobals();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/ui-configuration") return Response.json({ editor_url: "https://editor.example.test/connect" });
      if (path === "/v1/account/sessions") return Response.json({ sessions: [] });
      return Response.json(overview);
    }));
    history.replaceState(null, "", "/?collection=hosted");
    render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Hosted research" });
    expect(screen.queryByRole("region", { name: "Open this collection in" })).not.toBeInTheDocument();
  });

  it.each([{ computerIds: [] }, { computerIds: ["computer"] }])("only describes synced computer copies when a computer is enrolled: $computerIds", async ({ computerIds }) => {
    history.replaceState(null, "", "/storage?collection=native");
    Object.assign(overview, { native_collections: [{ id: "native", display_name: "Cloud notes", sync: "cloud_copy", computer_ids: computerIds,
      access: { relationship: "owner", role: "owner", can_manage_members: true } }] });
    render(<ConnectApp />);
    await screen.findByText("Collection copies");
    expect(!!screen.queryByText("Copies sync between your computers. App access is managed separately.")).toBe(computerIds.length > 0);
  });
  it("counts the computer's own native collections on the Computers page", async () => {
    history.replaceState(null, "", "/computers");
    const access = { relationship: "owner" as const, role: "owner" as const, can_manage_members: true };
    Object.assign(overview, { collections: [], native_collections: [
      { id: "cloud", display_name: "Cloud notes", sync: "cloud_copy", computer_ids: ["computer"], access },
      { id: "private", display_name: "Private notes", sync: "private", computer_ids: ["computer"], access },
      { id: "elsewhere", display_name: "Elsewhere", sync: "cloud_copy", computer_ids: [], access }
    ] });
    render(<ConnectApp />);
    expect(await screen.findByText(/^2 collections ·/)).toBeInTheDocument();
  });
  it("keeps an unchanged background load error mounted but announces a Retry result", async () => {
    vi.mocked(fetch).mockImplementation(async () => Response.json({ error: { message: "diagnostic" } }, { status: 503 }));
    render(<ConnectApp />);
    const alert = await screen.findByRole("alert");
    const retry = within(alert).getByRole("button");
    await waitFor(() => expect(retry).toHaveAttribute("aria-disabled", "false"));
    retry.focus();
    let finish!: () => void;
    vi.mocked(fetch).mockImplementation(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return Response.json({ error: { message: "diagnostic" } }, { status: 503 });
    });
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(retry).toHaveAttribute("aria-disabled", "true"));
    expect(retry).toHaveFocus();
    expect(retry).toBeEnabled();
    const calls = vi.mocked(fetch).mock.calls.length;
    fireEvent.click(retry);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(calls);
    await act(async () => finish());
    await waitFor(() => expect(retry).toHaveAttribute("aria-disabled", "false"));
    expect(retry).toHaveFocus();
    expect(screen.getByRole("alert")).toBe(alert);
    vi.mocked(fetch).mockImplementation(async () => Response.json({ error: { message: "diagnostic" } }, { status: 503 }));
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByRole("alert")).not.toBe(alert));
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong on mdbase. Try again.");
  });

  it("reports a quota refusal without assuming a plan when overview is unavailable", async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ error: { code: "account_collection_quota_exceeded", message: "Delete a synced collection before creating another." } }, { status: 429 }));
    render(<ConnectApp />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Your account has reached its synced collection limit.");
    expect(alert).not.toHaveTextContent("Free");
  });

  it("names each collection launch link in the collection list", async () => {
    history.replaceState(null, "", "/collections");
    render(<ConnectApp />);
    await screen.findByRole("link", { name: "Open in editor: Garden notes" });
    for (const link of screen.getAllByRole("link", { name: /^Open in editor:/ })) {
      const name = link.closest("[data-list-item]")!.querySelector(".connect-collection-name strong")!.textContent;
      expect(link).toHaveAccessibleName(`Open in editor: ${name}`);
    }
  });
  it.each([500, 503])("describes HTTP %s as a server failure", async status => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ error: { message: "Backend diagnostics" } }, { status }));
    render(<ConnectApp />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong on mdbase. Try again.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("Check your connection");
  });

  it("keeps network failures distinct from server failures", async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError("Failed to fetch"));
    render(<ConnectApp />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Check your connection and try again.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("Something went wrong on mdbase");
  });

  it("delays row skeletons until the overview has been pending for 150ms", async () => {
    vi.mocked(fetch).mockImplementation(() => new Promise(() => {}));
    render(<ConnectApp />);
    expect(screen.getByRole("complementary", { name: "mdbase Connect navigation" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Computers" })).toBeInTheDocument();
    expect(document.querySelector(".connect-skeleton")).not.toBeInTheDocument();
    await waitFor(() => expect(document.querySelectorAll(".connect-skeleton > div")).toHaveLength(3));
  });

  it("shows cached names immediately, excludes authority and revalidates", async () => {
    writeOverviewPreview(overview);
    const stored = localStorage.getItem("connect-overview-v1:person")!;
    expect(stored).not.toMatch(/grants|pending_authorizations|email|local_id|access|token/);
    let resolveOverview!: (response: Response) => void;
    const original = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => new URL(String(input)).pathname === "/v1/me"
      ? new Promise(resolve => { resolveOverview = resolve; }) : original(input, init));
    render(<ConnectApp />);
    expect(screen.getByText("Garden notes")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Revoke|Approve|Delete/ })).not.toBeInTheDocument();
    overview.collections[0].display_name = "Fresh notes";
    await act(async () => resolveOverview(Response.json(overview)));
    expect(await screen.findByRole("heading", { name: "Fresh notes" })).toBeInTheDocument();
    expect(localStorage.getItem("connect-overview-v1:person")).toContain("Fresh notes");
  });

  it("renames immediately and rolls back a failed request", async () => {
    history.replaceState(null, "", "/computers");
    let rejectRename!: (error: Error) => void;
    vi.spyOn(ConnectManagementClient.prototype, "renameConnector").mockImplementation(() => new Promise((_, reject) => { rejectRename = reject; }));
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("button", { name: "Actions for Home computer" }));
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    await user.clear(screen.getByRole("textbox", { name: "Rename Home computer" }));
    await user.type(screen.getByRole("textbox", { name: "Rename Home computer" }), "Desk computer");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByText("Desk computer")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Saving…" })).not.toBeInTheDocument();
    await act(async () => rejectRename(new Error("Cannot save name")));
    expect(await screen.findByText("Home computer", { exact: true })).toBeInTheDocument();
    expect(screen.getByText("Change could not be saved. Your previous value was restored.")).toBeInTheDocument();
  });

  it("undoes a confirmed rename with a real inverse request", async () => {
    history.replaceState(null, "", "/computers");
    const rename = vi.spyOn(ConnectManagementClient.prototype, "renameConnector").mockImplementation(async (_, name) => { overview.connectors[0].name = name; });
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("button", { name: "Actions for Home computer" }));
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    await user.clear(screen.getByRole("textbox", { name: "Rename Home computer" }));
    await user.type(screen.getByRole("textbox", { name: "Rename Home computer" }), "Desk computer");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    expect(rename).toHaveBeenLastCalledWith("computer", "Home computer", expect.any(Object));
    expect(await screen.findByText("Home computer", { exact: true })).toBeInTheDocument();
  });

  it("does not optimistically remove a computer while revocation is pending", async () => {
    history.replaceState(null, "", "/computers");
    let resolveRevoke!: () => void;
    vi.spyOn(ConnectManagementClient.prototype, "revokeConnector").mockImplementation(() => new Promise(resolve => { resolveRevoke = () => { overview.connectors = []; resolve(); }; }));
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("button", { name: "Actions for Home computer" }));
    await user.click(screen.getByRole("menuitem", { name: "Revoke" }));
    await user.click(screen.getByRole("button", { name: "Revoke computer" }));
    expect(screen.getByText("Home computer", { exact: true })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Revoking access…" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    await act(async () => resolveRevoke());
    await waitFor(() => expect(screen.queryByText("Home computer", { exact: true })).not.toBeInTheDocument());
  });

  it.each([404, 409])("refreshes after a competing computer revocation returns %i", async status => {
    history.replaceState(null, "", "/computers");
    let rejectRequest!: (error: Error) => void;
    const revoke = vi.spyOn(ConnectManagementClient.prototype, "revokeConnector")
      .mockImplementation(() => new Promise((_, reject) => { rejectRequest = reject; }));
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("button", { name: "Actions for Home computer" }));
    await user.click(screen.getByRole("menuitem", { name: "Revoke" }));
    const confirm = screen.getByRole("button", { name: "Revoke computer" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Revoking access…" })).toBeDisabled();
    overview.connectors = [];
    await act(async () => rejectRequest(new ManagementApiError(status, "http_error", "Computer already revoked.")));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Actions for Home computer" })).not.toBeInTheDocument());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it("clears the account preview after signing out", async () => {
    history.replaceState(null, "", "/account");
    vi.spyOn(ConnectManagementClient.prototype, "logout").mockResolvedValue();
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("button", { name: "Sign out of this browser" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    expect(localStorage.getItem("connect-overview-v1:person")).toBeNull();
    expect(sessionStorage.getItem("connect-overview-account")).toBeNull();
  });

  it("clears a cached account when the session expires", async () => {
    writeOverviewPreview(overview);
    vi.mocked(fetch).mockResolvedValue(Response.json({ error: { message: "Session expired" } }, { status: 401 }));
    render(<ConnectApp />);
    await waitFor(() => expect(localStorage.getItem("connect-overview-v1:person")).toBeNull());
    expect(sessionStorage.getItem("connect-overview-account")).toBeNull();
    expect(screen.queryByText("Garden notes")).not.toBeInTheDocument();
  });

  it("never restores an expired pending authorization from the preview", async () => {
    overview.pending_authorizations = [{
      id: "expired", flow: "authorization_code", requested_operations: ["read"], collection_id: "collection",
      expires_at: new Date(Date.now() - 60_000).toISOString(), application_id: "reader", application_name: "Reader",
      distribution: "web", homepage: "https://reader.example", project_url: null, icon: null
    }];
    writeOverviewPreview(overview);
    render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Garden notes" });
    expect(screen.queryByRole("link", { name: /Review request/ })).not.toBeInTheDocument();
  });

  it("counts only live requests and expires them even when another deadline is invalid", async () => {
    vi.useFakeTimers();
    overview.pending_authorizations = ["invalid", "expired", "active"].map(id => ({
      id, flow: "authorization_code", requested_operations: ["read"], application_id: "reader", application_name: "Reader",
      expires_at: id === "invalid" ? "invalid" : new Date(Date.now() + (id === "expired" ? -1 : 1000)).toISOString(),
      distribution: "web", homepage: "https://reader.example", project_url: null, icon: null
    }));
    render(<ConnectApp />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole("link", { name: /Reader is waiting/ })).toHaveAttribute("href", `${location.origin}/authorize/active`);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.queryByText(/Reader is waiting/)).not.toBeInTheDocument();
  });

  it("prefetches account details on navigation intent", async () => {
    const account = vi.spyOn(ConnectManagementClient.prototype, "account").mockResolvedValue(accountFixture());
    const user = userEvent.setup();
    render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Garden notes" });
    const accountLink = screen.getByRole("link", { name: "Account" });
    await user.hover(accountLink);
    expect(account).toHaveBeenCalledTimes(1);
    await user.click(accountLink);
    await screen.findByRole("button", { name: "Sign out of this browser" });
    expect(account).toHaveBeenCalledTimes(1);
  });

  it("prefetches storage mode on navigation intent without starting a switch", async () => {
    history.replaceState(null, "", "/?collection=native");
    Object.assign(overview, { native_collections: [{ id: "native", display_name: "Native notes", sync: "private", access: { relationship: "owner", role: "owner", can_manage_members: false } }] });
    const original = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => new URL(String(input)).pathname === "/v1/next/collections/native/mode"
      ? Promise.resolve(Response.json({ current_mode: "private", execution_available: true, change: null })) : original(input, init));
    const mode = vi.spyOn(ConnectManagementClient.prototype, "collectionModeStatus");
    const change = vi.spyOn(ConnectManagementClient.prototype, "requestCollectionMode");
    const user = userEvent.setup();
    render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Native notes" });
    const storage = screen.getByRole("link", { name: "Storage" });
    await user.hover(storage);
    expect(mode).toHaveBeenCalledTimes(1);
    await user.click(storage);
    await screen.findByRole("heading", { name: "Storage mode" });
    expect(screen.getByRole("heading", { name: "Storage" }).closest("header")).toHaveTextContent("Native notes");
    expect(screen.queryByText(/is stored on your computers/)).not.toBeInTheDocument();
    expect(screen.getByText("Collection copies")).toBeInTheDocument();
    expect(screen.queryByText(/replicas/i)).not.toBeInTheDocument();
    expect(mode).toHaveBeenCalledTimes(1);
    expect(change).not.toHaveBeenCalled();
  });

  it("does not prefetch or mount storage mode controls for shared-with-me native collections", async () => {
    history.replaceState(null, "", "/?collection=shared-native");
    Object.assign(overview, {
      native_collections: [{
        id: "shared-native",
        display_name: "Shared native notes",
        sync: "cloud_copy",
        access: { relationship: "member", role: "editor", can_manage_members: false }
      }]
    });
    const mode = vi.spyOn(ConnectManagementClient.prototype, "collectionModeStatus");
    const user = userEvent.setup();
    render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Shared native notes" });
    const storage = screen.getByRole("link", { name: "Storage" });
    await user.hover(storage);
    await user.click(storage);
    await screen.findByText("Collection copies");
    expect(mode).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Storage mode" })).not.toBeInTheDocument();
  });

  it("opens first-collection setup for a newly flipped next account without a computer", async () => {
    history.replaceState(null, "", "/");
    overview.collections = [];
    overview.hosted_collections = [];
    overview.native_collections = [];
    overview.connectors = [];
    overview.hosted_collections_available = true;
    overview.collection_creation_available = true;
    overview.native_collection_creation_available = false;
    const user = userEvent.setup();
    render(<ConnectApp />);

    expect(await screen.findByText("Add your first collection")).toBeInTheDocument();
    expect(screen.getByText("Choose where your first collection lives.")).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Add collection" }));
    expect(await screen.findByText("No collections")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /New collection/ })).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(location.pathname).toBe("/collections");

    await user.click(screen.getByRole("button", { name: /New collection/ }));
    expect(screen.getByRole("textbox", { name: "Collection name" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create" })).toBeEnabled();
    expect(screen.queryByText("Creating collections is unavailable on this server.")).not.toBeInTheDocument();
  });

  it.each([false, true])("offers one Add collection flow with a Native handoff when Hosted enabled=%s", async hosted => {
    history.replaceState(null, "", "/collections");
    overview.hosted_collections_available = hosted;
    Object.assign(overview, { native_collection_creation_available: true });
    const user = userEvent.setup();
    render(<ConnectApp />);
    const add = await screen.findByRole("button", { name: "Add collection" });
    expect(screen.queryByRole("button", { name: "New hosted collection" })).not.toBeInTheDocument();
    await user.click(add);
    await user.click(screen.getByRole("button", { name: /A folder on this computer/ }));
    expect(screen.getByRole("link", { name: "Open desktop app" })).toHaveAttribute("href", "mdbase-connect://open");
    expect(screen.queryByRole("button", { name: "Create" })).not.toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
  });

  it("keeps Add collection visible without inventing a Native device or Hosted authority", async () => {
    history.replaceState(null, "", "/collections");
    overview.hosted_collections_available = false;
    overview.collection_creation_available = false;
    Object.assign(overview, { native_collection_creation_available: false });
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("button", { name: "Add collection" }));
    expect(screen.getByRole("button", { name: /New collection/ })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: /A folder on this computer/ }));
    expect(screen.getByRole("link", { name: "Open desktop app" })).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Location" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create" })).not.toBeInTheDocument();
  });

  it("maps Private badges to their exact enrolled computer's presence, never another online computer", async () => {
    history.replaceState(null, "", "/collections");
    overview.collections = []; overview.hosted_collections = [];
    overview.connectors.push({ id: "sleeping", name: "Sleeping laptop", created_at: new Date().toISOString(), last_seen_at: new Date(Date.now() - 120_000).toISOString() });
    const access = { relationship: "owner", role: "owner", can_manage_members: true } as const;
    Object.assign(overview, { native_collections: [
      { id: "native-private", display_name: "Computer notes", sync: "private", computer_ids: ["computer"], access },
      { id: "native-offline", display_name: "Offline notes", sync: "private", computer_ids: ["sleeping"], access },
      { id: "native-none", display_name: "Unlinked notes", sync: "private", computer_ids: [], access },
      { id: "native-cloud", display_name: "Cloud notes", sync: "cloud_copy", computer_ids: [], access },
    ] });
    render(<ConnectApp />);
    await screen.findByText("Computer notes");
    const badge = (name: string) => screen.getByText(name).closest(".connect-collection-row")?.querySelector(".connect-status");
    expect(badge("Computer notes")).toHaveTextContent("Connected");
    expect(badge("Offline notes")).toHaveTextContent("Offline");
    expect(badge("Unlinked notes")).toHaveTextContent("Computer not connected");
    expect(badge("Cloud notes")).toBeEmptyDOMElement();
    expect(screen.getByText("Cloud notes").closest(".connect-collection-row")).toHaveTextContent("Cloud copy configured");
    expect(screen.queryByText("Availability unknown")).not.toBeInTheDocument();
  });

  it.each([
    ["lab", "https://editor-lab.mdbase.dev", "https://lab.mdbase-reader.pages.dev", "https://lab.mdbase-writer.pages.dev", "https://lab.mdbase-journal-lab.pages.dev", "https://lab.tasknotes-app.pages.dev"],
    ["staging", "https://editor-staging.mdbase.dev", "https://staging.mdbase-reader.pages.dev", "https://staging.mdbase-writer.pages.dev", "https://staging.mdbase-journal.pages.dev", "https://staging.tasknotes-app.pages.dev"],
    ["production", "https://editor.mdbase.dev", "https://reader.mdbase.dev", "https://writer.mdbase.dev", "https://journal.mdbase.dev", "https://app.tasknotes.dev"],
  ])("discovers all managed apps in %s before access is approved", async (_environment, editor, reader, writer, journal, tasknotes) => {
    const fetchData = vi.mocked(fetch).getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      new URL(String(input)).pathname === "/v1/ui-configuration" ? Response.json({ editor_url: `${editor}/connect` }) : fetchData(input, init)));
    vi.stubEnv("VITE_MDBASE_ENV", "production");
    overview.grants = [];
    history.replaceState(null, "", "/applications");
    render(<ConnectApp />);
    await screen.findByRole("link", { name: "Editor" });
    for (const [name, href] of [["Editor", editor], ["Reader", reader], ["Writer", writer], ["Journal", journal], ["TaskNotes", tasknotes]]) {
      expect(screen.getByRole("link", { name })).toHaveAttribute("href", href);
    }
    expect(screen.getByText("No apps with access")).toBeInTheDocument();
  });

  it("uses explicit app URLs for a custom deployment", async () => {
    vi.stubEnv("VITE_MDBASE_READER_URL", "http://127.0.0.1:5321");
    vi.stubEnv("VITE_MDBASE_WRITER_URL", "http://127.0.0.1:5320");
    history.replaceState(null, "", "/applications");
    render(<ConnectApp />);
    await screen.findByRole("link", { name: "Editor" });
    expect(screen.getByRole("link", { name: "Editor" })).toHaveAttribute("href", "https://editor.example.test");
    expect(screen.getByRole("link", { name: "Reader" })).toHaveAttribute("href", "http://127.0.0.1:5321");
    expect(screen.getByRole("link", { name: "Writer" })).toHaveAttribute("href", "http://127.0.0.1:5320");
  });

  it("does not guess production URLs for unconfigured custom apps", async () => {
    overview.grants = [];
    history.replaceState(null, "", "/applications");
    render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Apps" });
    await screen.findByRole("link", { name: "Editor" });
    expect(screen.getByRole("link", { name: "Editor" })).toHaveAttribute("href", "https://editor.example.test");
    for (const name of ["Reader", "Writer", "Journal", "TaskNotes"]) {
      expect(screen.queryByRole("link", { name })).not.toBeInTheDocument();
    }
    expect(screen.getByText("No apps with access")).toBeInTheDocument();
  });

  it("hides the Editor discovery link when the deployment has no Editor", async () => {
    const fetchData = vi.mocked(fetch).getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      new URL(String(input)).pathname === "/v1/ui-configuration" ? Response.json({ editor_url: null }) : fetchData(input, init)));
    history.replaceState(null, "", "/applications");
    render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Apps" });
    expect(screen.queryByRole("link", { name: "Editor" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Reader" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Writer" })).not.toBeInTheDocument();
  });

  it("shows owned cloud-copy and Private collections and the complete deletion count", async () => {
    const account = accountFixture();
    account.backend = "next";
    account.deletion.owned_collections = 3;
    account.deletion.hosted_collections = 0;
    overview.subscription!.limits.max_document_bytes = 1_048_576;
    account.storage.collections = [];
    overview.native_collections = [
      { id: "cloud", display_name: "Cloud notes", sync: "cloud_copy", access: { relationship: "owner", role: "owner", can_manage_members: true } },
      { id: "private", display_name: "Private notes", sync: "private", access: { relationship: "owner", role: "owner", can_manage_members: true } },
      { id: "shared", display_name: "Someone else's notes", sync: "cloud_copy", access: { relationship: "member", role: "editor", can_manage_members: false } }
    ];
    const client = new ConnectManagementClient(location.origin);
    vi.spyOn(client, "account").mockResolvedValue(account);
    render(<AccountManagement client={client} overview={overview} onOverviewRefresh={async () => {}} onSignedOut={() => {}} onDeleted={() => {}} />);
    const heading = await screen.findByRole("heading", { name: "Collections" });
    const collections = within(heading.closest("section")!);
    expect(collections.getByText("Cloud notes")).toBeInTheDocument();
    expect(collections.getByText("Cloud copy")).toBeInTheDocument();
    expect(collections.getByText("Private notes")).toBeInTheDocument();
    expect(collections.getByText("Private collection")).toBeInTheDocument();
    expect(collections.queryByText("Someone else's notes")).not.toBeInTheDocument();
    expect(heading.closest("section")?.querySelector(".connect-section-title")).toHaveTextContent("Collections2");
    expect(collections.getByText("Beta")).toBeInTheDocument();
    expect(collections.getByText("Usage unavailable")).toBeInTheDocument();
    expect(collections.queryByText(/retained file storage/)).not.toBeInTheDocument();
    expect(collections.getByText(/^Documents up to 1 MB ·/)).toBeInTheDocument();
    expect(screen.queryByText("0 hosted collections")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Delete account…" }));
    expect(screen.getByText("3 collections and their stored data")).toBeInTheDocument();
  });

  it("shows what the log service stores for a native account, not legacy totals", async () => {
    const account = accountFixture();
    account.backend = "next";
    account.storage.collections = [];
    overview.native_collections = [
      { id: "cloud", display_name: "Cloud notes", sync: "cloud_copy", access: { relationship: "owner", role: "owner", can_manage_members: true } }
    ];
    overview.subscription = { ...overview.subscription!, native_storage_bytes: 5 * 1024 * 1024 };
    const client = new ConnectManagementClient(location.origin);
    vi.spyOn(client, "account").mockResolvedValue(account);
    render(<AccountManagement client={client} overview={overview} onOverviewRefresh={async () => {}} onSignedOut={() => {}} onDeleted={() => {}} />);
    const heading = await screen.findByRole("heading", { name: "Collections" });
    const collections = within(heading.closest("section")!);
    expect(collections.getByText("5 MB of 1 GB")).toBeInTheDocument();
    expect(collections.getByRole("progressbar", { name: "Beta hosted storage" })).toHaveAttribute("aria-valuenow", String(5 * 1024 * 1024));
    expect(collections.getByText("Counts uploaded files. Notes don't use storage.")).toBeInTheDocument();
    expect(collections.queryByText(/Markdown ·/)).not.toBeInTheDocument();
  });

  it("shows a signup's storage trial, when it ends, and the storage it drops to", async () => {
    const account = accountFixture();
    account.backend = "next";
    account.storage.collections = [];
    overview.subscription = {
      ...overview.subscription!,
      kind: "entitled",
      profiles: ["free_v1", "trial_v1"],
      limits: { ...overview.subscription!.limits, hosted_storage_bytes: 5 * 1024 ** 3 },
      native_storage_bytes: 300 * 1024 * 1024,
      trial: { ends_at: "2026-12-07T09:30:00.000Z", hosted_storage_bytes_after: 250 * 1024 * 1024 }
    };
    const client = new ConnectManagementClient(location.origin);
    vi.spyOn(client, "account").mockResolvedValue(account);
    render(<AccountManagement client={client} overview={overview} onOverviewRefresh={async () => {}} onSignedOut={() => {}} onDeleted={() => {}} />);
    const heading = await screen.findByRole("heading", { name: "Collections" });
    const collections = within(heading.closest("section")!);
    expect(collections.getByText("Storage trial")).toBeInTheDocument();
    expect(collections.getByText("Ends Dec 7, 2026").closest("time")).toHaveAttribute("dateTime", "2026-12-07T09:30:00.000Z");
    expect(collections.getByText("300 MB of 5 GB")).toBeInTheDocument();
    expect(collections.getByText("On Dec 7, 2026, storage drops to 250 MB. Files you've already uploaded are kept. If they're over the limit, new uploads pause.")).toBeInTheDocument();
    expect(collections.queryByText("Permanent allowance")).not.toBeInTheDocument();
  });

  describe("Plus plan", () => {
    const plusLimits = {
      hosted_storage_bytes: 100 * 1024 ** 3,
      max_hosted_collections: 10,
      max_single_file_bytes: 250 * 1024 ** 2,
      max_collection_member_seats: 5
    };
    const plusFor = (plus: Partial<NonNullable<NonNullable<ManagementOverview["billing"]>["plus"]>> = {}) => ({
      status: "active",
      current_period_end: "2026-12-15T12:00:00.000Z",
      cancels_at: null,
      access_ends_at: "2026-12-22T12:00:00.000Z",
      ...plus
    });

    function renderPlan(billing: ManagementOverview["billing"], onOverviewRefresh = vi.fn(async () => {})) {
      const account = accountFixture();
      account.backend = "next";
      account.storage.collections = [];
      overview.billing = billing;
      const client = new ConnectManagementClient(location.origin);
      vi.spyOn(client, "account").mockResolvedValue(account);
      const element = (value: ManagementOverview) => <><AccountManagement client={client} overview={value} onOverviewRefresh={onOverviewRefresh} onSignedOut={() => {}} onDeleted={() => {}} /><Toaster /></>;
      const view = render(element(overview));
      const plan = async () => within((await screen.findByRole("heading", { name: "Plan" })).closest("section")!);
      return { client, plan, onOverviewRefresh, unmount: view.unmount, rerender: (value: ManagementOverview) => view.rerender(element(value)) };
    }

    function stubNavigation(origin = location.origin) {
      const assign = vi.fn();
      vi.stubGlobal("location", { href: `${origin}/account`, origin, search: "", hash: "", assign });
      return assign;
    }

    it("offers Plus monthly or yearly on Free and leaves for Stripe Checkout", async () => {
      const { client, plan } = renderPlan({ available: true, plus_limits: plusLimits, plus: null });
      const assign = stubNavigation();
      const checkout = vi.spyOn(client, "startPlusCheckout").mockResolvedValue({ url: "https://checkout.stripe.com/c/pay/cs_test" });
      const card = await plan();
      expect(card.getByText("Free")).toBeInTheDocument();
      expect(card.getByText("Upgrade to Plus for 100 GB of storage, 10 collections and 5 people per collection.")).toBeInTheDocument();
      expect(card.queryByRole("button", { name: "Manage billing" })).not.toBeInTheDocument();
      expect(card.getByRole("button", { name: "US$10 a month" })).toBeEnabled();
      await userEvent.setup().click(card.getByRole("button", { name: "US$96 a year" }));
      expect(checkout).toHaveBeenCalledWith("year");
      expect(assign).toHaveBeenCalledWith("https://checkout.stripe.com/c/pay/cs_test");
      expect(card.getByRole("button", { name: "US$10 a month" })).toBeDisabled();
    });

    it("opens a billing session on the Portal origin", async () => {
      const { client, plan } = renderPlan({ available: true, plus_limits: plusLimits, plus: plusFor() });
      const assign = stubNavigation("https://portal.example:8443");
      const url = `${location.origin}/billing/session?plan=plus`;
      vi.spyOn(client, "openBillingPortal").mockResolvedValue({ url });
      await userEvent.setup().click((await plan()).getByRole("button", { name: "Manage billing" }));
      expect(assign).toHaveBeenCalledWith(url);
    });

    it.each([
      ["http://checkout.stripe.com/session"],
      ["http://localhost/session", "http://localhost"],
      ["javascript:void(0)"],
      ["https://account@checkout.stripe.com/session"],
      ["https://:password@billing.stripe.com/session"],
      ["https://checkout.stripe.com.evil.example/session"],
      ["https://example.org/session"],
      ["https://billing.stripe.com:8443/session"],
      ["https://portal.example/session"],
      ["invalid URL"]
    ])("keeps checkout available when the session URL is invalid (%s)", async (url, origin = "https://portal.example:8443") => {
      const { client, plan } = renderPlan({ available: true, plus_limits: plusLimits, plus: null });
      const assign = stubNavigation(origin);
      vi.spyOn(client, "startPlusCheckout").mockResolvedValue({ url });
      const checkout = (await plan()).getByRole("button", { name: "US$10 a month" });
      await userEvent.setup().click(checkout);
      expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong on mdbase. Try again.");
      expect(assign).not.toHaveBeenCalled();
      expect(checkout).toBeEnabled();
    });

    it("hides the plan where Plus isn't sold", async () => {
      for (const billing of [undefined, { available: false, plus_limits: null, plus: null }]) {
        const { unmount } = renderPlan(billing);
        await screen.findByRole("heading", { name: "Collections" });
        expect(screen.queryByRole("heading", { name: "Plan" })).not.toBeInTheDocument();
        unmount();
      }
    });

    it("shows when Plus renews and opens the customer portal", async () => {
      overview.subscription = { ...overview.subscription!, kind: "entitled", profiles: ["free_v1", "plus_v1"] };
      const { client, plan } = renderPlan({ available: true, plus_limits: plusLimits, plus: plusFor() });
      const assign = stubNavigation();
      const portal = vi.spyOn(client, "openBillingPortal").mockResolvedValue({ url: "https://billing.stripe.com/p/session/test" });
      const card = await plan();
      expect(card.getByText("Plus")).toBeInTheDocument();
      expect(card.getByText("Renews Dec 15, 2026")).toBeInTheDocument();
      expect(card.queryByRole("button", { name: /a month/ })).not.toBeInTheDocument();
      await userEvent.setup().click(card.getByRole("button", { name: "Manage billing" }));
      expect(portal).toHaveBeenCalledOnce();
      expect(assign).toHaveBeenCalledWith("https://billing.stripe.com/p/session/test");
      const collections = within(screen.getByRole("heading", { name: "Collections" }).closest("section")!);
      expect(collections.getByText("Plus")).toBeInTheDocument();
    });

    it("shows a scheduled cancellation, a failed payment and a cancelled subscription's last day", async () => {
      const states = [
        [plusFor({ cancels_at: "2026-12-15T12:00:00.000Z" }), "Ends Dec 15, 2026", false],
        [plusFor({ status: "past_due" }), "Payment failed. Plus continues until Dec 22, 2026. Update your payment method in Manage billing.", false],
        [plusFor({ status: "canceled" }), "Ends Dec 22, 2026", true]
      ] as const;
      for (const [plus, detail, offered] of states) {
        const { plan, unmount } = renderPlan({ available: true, plus_limits: plusLimits, plus });
        const card = await plan();
        expect(card.getByText(detail)).toBeInTheDocument();
        expect(card.getByRole("button", { name: "Manage billing" })).toBeInTheDocument();
        expect(Boolean(card.queryByRole("button", { name: "US$10 a month" }))).toBe(offered);
        unmount();
      }
    });

    it("waits for the webhook after checkout and says when Plus is active", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      history.replaceState(null, "", "/account?checkout=success");
      const { plan, onOverviewRefresh, rerender } = renderPlan({ available: true, plus_limits: plusLimits, plus: null });
      const card = await plan();
      expect(card.getByRole("status")).toHaveTextContent("Activating Plus…");
      expect(card.queryByRole("button", { name: "US$10 a month" })).not.toBeInTheDocument();
      expect(location.search).toBe("");
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(onOverviewRefresh).toHaveBeenCalled();
      rerender({ ...overview, billing: { available: true, plus_limits: plusLimits, plus: plusFor() } });
      expect(await screen.findByText("Plus is active.")).toBeInTheDocument();
      expect(card.getByText("Renews Dec 15, 2026")).toBeInTheDocument();
    });

    it("stops waiting after a while and says how to check", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      history.replaceState(null, "", "/account?checkout=success");
      const { plan, onOverviewRefresh } = renderPlan({ available: true, plus_limits: plusLimits, plus: null });
      const card = await plan();
      await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
      expect(onOverviewRefresh).toHaveBeenCalledTimes(15);
      expect(card.getByText("Checkout finished, but Plus hasn't appeared yet. Reload this page in a minute.")).toBeInTheDocument();
      expect(card.getByRole("button", { name: "US$10 a month" })).toBeInTheDocument();
    });

    it("says nothing was charged when checkout is cancelled", async () => {
      history.replaceState(null, "", "/account?checkout=cancelled");
      const { plan } = renderPlan({ available: true, plus_limits: plusLimits, plus: null });
      await plan();
      expect(await screen.findByText("Checkout cancelled. You haven't been charged.")).toBeInTheDocument();
      expect(location.search).toBe("");
    });
  });

  it("counts native collections without legacy shadow rows or content authorization", async () => {
    overview.collections = [];
    overview.hosted_collections = [];
    overview.grants = [];
    overview.native_collections = [
      { id: "native", display_name: "Native notes", sync: "cloud_copy", access: { relationship: "owner", role: "owner", can_manage_members: false } },
      { id: "private", display_name: "Private notes", sync: "private", access: { relationship: "member", role: "viewer", can_manage_members: false } }
    ];
    history.replaceState(null, "", "/collections?server=https%3A%2F%2Funtrusted.example");
    const { container } = render(<ConnectApp />);
    expect(await screen.findByText("Native notes")).toBeInTheDocument();
    expect(screen.getByText("Private notes")).toBeInTheDocument();
    expect(container.querySelectorAll(".connect-collection-row")).toHaveLength(2);
    expect(vi.mocked(fetch).mock.calls.every(([input, init]) => new URL(String(input)).origin === location.origin && (!init?.method || init.method === "GET"))).toBe(true);
  });

  it("closes installation revocation and lists collections when the selected one is gone", async () => {
    history.replaceState(null, "", "/access?collection=collection");
    overview.installation_access = [installationFixture()];
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByText("Reader app"));
    await user.click(screen.getByRole("button", { name: "Revoke access" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Garden notes");
    overview.collections = [{ ...overview.collections[0]!, id: "other", display_name: "Other notes" }];
    overview.installation_access = [{ ...installationFixture(), collection_id: "other", collection_name: "Other notes" }];
    fireEvent(window, new Event("online"));
    // The page's collection is gone: show the list, never another collection's access.
    await screen.findByRole("heading", { name: "Collections" });
    expect(screen.queryByText("Review the access each app has to Other notes.")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });

  it("reviews and revokes genuine installation scope without manufacturing a grant", async () => {
    overview.grants = [];
    overview.installation_access = [installationFixture()];
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("link", { name: "Apps" }));
    await user.click(await screen.findByText("Reader app"));
    expect(await screen.findByText("Entire collection · Access as your account (owner)")).toBeInTheDocument();
    expect(screen.queryByText(/permissions ·/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Revoke collection access" }));
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Revoke collection access" }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input, init]) => new URL(String(input)).pathname === "/v1/account/applications/registered-app/remove-installation-access" && init?.body === JSON.stringify({ collection_id: "collection", confirm: true }))).toBe(true));
    expect(vi.mocked(fetch).mock.calls.some(([input]) => new URL(String(input)).pathname.startsWith("/v1/grants"))).toBe(false);
  });

  it("can revoke a creation-only app registration through canonical installation sign-out", async () => {
    overview.grants = [];
    overview.installation_access = [{ ...installationFixture(), collection_id: null, collection_name: null, sync: null, role: null, create_collections: true }];
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("link", { name: "Apps" }));
    await user.click(await screen.findByText("Reader app"));
    expect(await screen.findByText("No collection access")).toBeInTheDocument();
    expect(screen.getByText("Can create collections for your account")).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Revoke app" }));
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Revoke app" }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input, init]) => new URL(String(input)).pathname === "/v1/account/installations/installation-connector" && init?.method === "DELETE")).toBe(true));
    expect(vi.mocked(fetch).mock.calls.some(([input]) => new URL(String(input)).pathname.startsWith("/v1/grants"))).toBe(false);
  });

  it("refreshes the Apps count when a collection was deleted since the last overview", async () => {
    overview.installation_access = [installationFixture()];
    const user = userEvent.setup();
    render(<ConnectApp />);
    const apps = await screen.findByRole("link", { name: "Apps" });
    await user.click(apps);
    expect(await screen.findByText("1 collection")).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Collections" }));
    await screen.findByRole("heading", { name: "Collections" });

    overview.collections = [];
    overview.installation_access = [{ ...installationFixture(), collection_id: null, collection_name: null, available: false, role: null }];
    await user.click(screen.getByRole("link", { name: "Apps" }));

    expect(await screen.findByText("0 collections")).toBeInTheDocument();
    expect(screen.getByText("Reader app")).toBeInTheDocument();
  });

  it("opens Reader's existing manage-access route on Applications", async () => {
    history.replaceState(null, "", "/account/applications");
    render(<ConnectApp />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Apps", level: 1 })).toBeInTheDocument());
    expect(screen.queryByRole("heading", { name: "Browser sessions" })).not.toBeInTheDocument();
  });

  it("opens /account directly on Connect and retains browser-session controls", async () => {
    history.replaceState(null, "", "/account");
    render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Browser sessions" });
    expect(screen.getByRole("heading", { name: "Account" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Browser sessions" })).toBeInTheDocument();
    expect(location.pathname).toBe("/account");
    expect(screen.queryByRole("complementary", { name: "Collection navigation" })).not.toBeInTheDocument();
  });

  it("keeps the session search labelled and preserves keyboard focus when filtering and clearing", async () => {
    history.replaceState(null, "", "/account");
    const sessions = browserSessions(32);
    vi.spyOn(ConnectManagementClient.prototype, "sessions").mockResolvedValue({ sessions });
    const user = userEvent.setup();
    const { container } = render(<ConnectApp />);
    const search = await screen.findByRole("searchbox", { name: "Filter sessions" });
    const rowIds = () => [...container.querySelectorAll<HTMLElement>('[data-command^="session:"]')].map(row => row.dataset.command);
    const allIds = sessions.map(session => `session:${session.id}`);
    expect(rowIds()).toEqual(allIds);

    await user.keyboard("/");
    expect(search).toHaveFocus();
    await user.keyboard("   ");
    expect(search).toHaveValue("   ");
    expect(rowIds()).toEqual(allIds);
    const clear = screen.getByRole("button", { name: "Clear search" });
    await user.tab();
    expect(clear).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(search).toHaveFocus();
    expect(search).toHaveValue("");

    await user.keyboard(" zÜRICH ");
    expect(search).toHaveFocus();
    expect(rowIds()).toEqual([allIds[0], allIds[31]]);
    expect(screen.getByText("Current")).toBeInTheDocument();
    await user.keyboard("{ArrowDown}");
    expect(container.querySelector('[data-command="session:browser-0"]')).toHaveFocus();

    await user.keyboard("/");
    await user.keyboard("{Escape}");
    expect(search).toHaveFocus();
    expect(search).toHaveValue("");
    expect(rowIds()).toEqual(allIds);
  });

  it("keeps the active session filter across large and empty session refreshes", async () => {
    const props = {
      client: new ConnectManagementClient("http://127.0.0.1:8787"), overview,
      onOverviewRefresh: vi.fn(), onSignedOut: vi.fn(), onDeleted: vi.fn()
    };
    const { container, rerender } = render(<AccountManagement {...props} />);
    expect(await screen.findByText("Checking active sessions…")).toBeInTheDocument();
    expect(screen.queryByText("No sessions match")).not.toBeInTheDocument();
    rerender(<AccountManagement {...props} sessions={browserSessions(12)} />);
    const search = screen.getByRole("searchbox", { name: "Filter sessions" });
    fireEvent.change(search, { target: { value: " zÜRICH " } });
    const sessions = browserSessions(10_000);
    rerender(<AccountManagement {...props} sessions={sessions} />);
    const ids = [...container.querySelectorAll<HTMLElement>('[data-command^="session:"]')].map(row => row.dataset.command);
    expect(ids).toEqual(["session:browser-0", "session:browser-9999"]);
    expect(screen.getByRole("button", { name: "Sign out other sessions" })).toBeInTheDocument();

    fireEvent.change(search, { target: { value: "unmatched" } });
    expect(screen.getByText("No sessions match")).toBeInTheDocument();
    expect(container.querySelector('[data-command^="session:"]')).not.toBeInTheDocument();
    rerender(<AccountManagement {...props} sessions={[]} />);
    expect(search).toHaveValue("unmatched");
    expect(screen.getByText("No sessions match")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign out other sessions" })).not.toBeInTheDocument();
  });

  it("clears password inputs after success even when the following overview refresh fails", async () => {
    const user = userEvent.setup();
    const onOverviewRefresh = vi.fn().mockRejectedValue(new Error("Overview offline"));
    render(<><AccountManagement client={new ConnectManagementClient("http://127.0.0.1:8787")} overview={overview} onOverviewRefresh={onOverviewRefresh} onSignedOut={() => {}} onDeleted={() => {}} /><Toaster /></>);
    await user.click(await screen.findByRole("button", { name: "Change password" }));
    await user.type(screen.getByLabelText("Current password"), "old password");
    await user.type(screen.getByLabelText("New password"), "a sufficiently long password");
    await user.type(screen.getByLabelText("Confirm new password"), "a sufficiently long password");
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText("Password changed. Other browser sessions were signed out.")).toBeInTheDocument();
    expect(await screen.findByText(/Your change was saved, but account details could not refresh/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Current password")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(screen.getByLabelText("Current password")).toHaveValue("");
    expect(screen.getByLabelText("New password")).toHaveValue("");
  });

  it("filters registered computers without revoking them and distinguishes duplicate names", async () => {
    const now = new Date().toISOString();
    overview.connectors = [
      { ...overview.connectors[0], name: "Desk" },
      { id: "offline-11111111", name: "Desk", created_at: "2026-01-01T12:00:00Z", last_seen_at: new Date(Date.now() - 120_000).toISOString() },
      { id: "pending-22222222", name: "Never connected", created_at: now, last_seen_at: null },
      { id: "upgrade-33333333", name: "Old computer", created_at: now, last_seen_at: now, compatibility: "upgrade_required" }
    ];
    const user = userEvent.setup();
    const { container } = render(<ConnectApp />);
    await user.click(await screen.findByRole("link", { name: "Computers" }));
    const rows = () => [...container.querySelectorAll(".connect-main .connect-collection-row")];
    expect(screen.getByRole("heading", { name: "Registered computers" })).toBeInTheDocument();
    expect(rows()).toHaveLength(4);
    expect(screen.queryByText(/ID 11111111/)).not.toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Computer status" })).not.toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
  });

  it("labels duplicate browser sessions and signs out only the explicitly chosen session", async () => {
    const sessions = ["current-11111111", "other-22222222"].map((id, index) => ({
      id, client_name: "Chrome on Linux", provider: "password", created_at: `2026-01-0${index + 1}T12:00:00Z`,
      last_seen_at: new Date().toISOString(), expires_at: "2027-01-01T12:00:00Z", current: index === 0
    }));
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/account/sessions") return Response.json({ sessions });
      if (path === "/v1/account") return Response.json(accountFixture());
      if (init?.method === "DELETE") return Response.json({ ok: true });
      return Response.json(overview);
    });
    const user = userEvent.setup();
    const { container } = render(<ConnectApp />);
    await user.click(await screen.findByRole("link", { name: /Example Person.*person@example\.com/ }));
    await screen.findByRole("heading", { name: "Browser sessions" });
    expect(screen.queryByText(/ID 22222222|ID 11111111/)).not.toBeInTheDocument();
    expect([...container.querySelectorAll("time")].map(time => time.dateTime)).toEqual(sessions.map(session => session.created_at));
    expect(screen.getAllByRole("button", { name: /^Sign out$/ })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: /^Sign out$/ }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "DELETE").map(([input]) => new URL(String(input)).pathname)).toEqual(["/v1/account/sessions/other-22222222"]));
  });

  it("reads sessions again after a revoke overlaps a background overview read", async () => {
    history.replaceState(null, "", "/account");
    const other = { id: "other", provider: "password" as const, client_name: "Other browser", current: false,
      created_at: "2026-01-01T00:00:00Z", last_seen_at: "2026-01-01T00:00:00Z", expires_at: "2027-01-01T00:00:00Z" };
    const reads = vi.spyOn(ConnectManagementClient.prototype, "sessions").mockResolvedValue({ sessions: [other] });
    const revoke = vi.spyOn(ConnectManagementClient.prototype, "revokeSession").mockImplementation(async () => {
      reads.mockResolvedValue({ sessions: [] });
    });
    const user = userEvent.setup();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    render(<ConnectApp />);
    await user.click(await screen.findByRole("button", { name: /^Sign out$/ }));
    let finishOverview!: () => void;
    const readOverview = vi.spyOn(ConnectManagementClient.prototype, "overview").mockImplementationOnce(() => new Promise(resolve => {
      finishOverview = () => resolve(structuredClone(overview));
    }));
    fireEvent(window, new Event("focus"));
    expect(readOverview).toHaveBeenCalledTimes(1);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    expect(revoke).toHaveBeenCalledWith(other.id);
    await act(async () => finishOverview());
    await waitFor(() => expect(screen.queryByText(other.client_name)).not.toBeInTheDocument());
    expect(readOverview).toHaveBeenCalledTimes(2);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("puts current-browser sign-out above sessions and signs out only this browser once", async () => {
    const client = new ConnectManagementClient("http://127.0.0.1:8787");
    let complete!: () => void;
    const logout = vi.spyOn(client, "logout").mockImplementation(() => new Promise<void>(resolve => { complete = resolve; }));
    const revoke = vi.spyOn(client, "revokeSession");
    const others = vi.spyOn(client, "revokeOtherSessions");
    const refresh = vi.fn();
    const destination = { href: "http://127.0.0.1:8787/account", search: "", hash: "" };
    vi.stubGlobal("location", destination);
    const { container } = render(<AccountManagement client={client} overview={overview}
      sessions={[{id:"current",client_name:"This test browser",provider:"password",
        created_at:"2026-01-01T12:00:00Z",last_seen_at:"2026-01-01T12:00:00Z",
        expires_at:"2027-01-01T12:00:00Z",current:true}]}
      onOverviewRefresh={refresh} onSignedOut={vi.fn()} onDeleted={vi.fn()} />);
    const signOut = await screen.findByRole("button", { name: "Sign out of this browser" });
    expect(signOut.compareDocumentPosition(container.querySelector(".connect-row")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(signOut);
    fireEvent.click(signOut);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    expect(logout).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Signing out…" })).toBeDisabled();
    await act(async () => complete());
    expect(destination.href).toBe("http://127.0.0.1:8787/login?return_to=%2Faccount");
    expect(revoke).not.toHaveBeenCalled();
    expect(others).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("keeps sign-out available without session results and makes failure retryable", async () => {
    const client = new ConnectManagementClient("http://127.0.0.1:8787");
    const logout = vi.spyOn(client, "logout").mockRejectedValue(new Error("Sign-out failed. Try again."));
    render(<AccountManagement client={client} overview={overview} onOverviewRefresh={vi.fn()} onSignedOut={vi.fn()} onDeleted={vi.fn()} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Sign out of this browser" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    expect(await within(screen.getByRole("dialog")).findByRole("alert")).toHaveTextContent("Sign-out failed. Try again.");
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" })).toBeEnabled();
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    expect(logout).toHaveBeenCalledTimes(2);
  });

  it("opens account management without requesting a collection grant", async () => {
    const user = userEvent.setup();
    render(<ConnectApp />);

    expect(await screen.findByRole("heading", { name: "Garden notes" })).toBeInTheDocument();
    const calls = vi.mocked(fetch).mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(calls).toEqual(expect.arrayContaining(["/v1/me", "/v1/account/sessions"]));
    expect(calls.some((path) => path.includes("authorization"))).toBe(false);

    await user.click(screen.getByRole("link", { name: "Apps" }));
    await waitFor(() => expect(location.pathname).toBe("/applications"));
    expect(screen.getByRole("heading", { name: "Apps", level: 1 })).toBeInTheDocument();
  });

  it("opens feedback from the quiet Connect footer with current context available", async () => {
    overview.grants = applicationGrants();
    const user = userEvent.setup();
    render(<ConnectApp />);

    await screen.findByRole("heading", { name: "Garden notes" });
    await user.click(screen.getAllByRole("button", { name: "Send feedback" })[0]);

    expect(location.pathname).toBe("/");
    expect(screen.getByRole("dialog", { name: "Send feedback" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /What happened/ })).toHaveFocus();
    await user.click(screen.getByText("What gets sent"));
    expect(screen.getByRole("checkbox", { name: /Include collection name: Garden notes/ })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /Include technical diagnostics/ })).not.toBeChecked();
    expect(screen.getByText("Private feedback to the mdbase team.")).toBeInTheDocument();
  });

  it("manages collections on the portal without mounting the Editor shell", async () => {
    const user = userEvent.setup();
    render(<ConnectApp />);
    expect(await screen.findByRole("heading", { name: "Garden notes" })).toBeInTheDocument();
    const navigation = screen.getByRole("complementary", { name: "mdbase Connect navigation" });
    expect(navigation).toHaveTextContent("Collections");
    expect(navigation).toHaveTextContent("Account");
    expect(screen.queryByRole("complementary", { name: "Collection navigation" })).not.toBeInTheDocument();
    const editor = new URL((await screen.findByRole("link", { name: "Open in editor: Garden notes" })).getAttribute("href")!);
    expect(editor.origin).toBe("https://editor.example.test");
    expect(editor.pathname).toBe("/");
    expect(editor.searchParams.get("collection")).toBe("collection");
    expect(editor.searchParams.get("server")).toBe(location.origin);
    await user.click(screen.getByRole("link", { name: "Storage" }));
    await waitFor(() => expect(location.pathname).toBe("/storage"));
    expect(screen.getByRole("heading", { name: "Storage" })).toHaveFocus();
    expect(document.title).toBe("Storage - mdbase Connect");
  });

  it("does not fall back to a production Editor when none is configured", async () => {
    const original = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => new URL(String(input)).pathname === "/v1/ui-configuration" ? Promise.resolve(Response.json({ editor_url: null })) : original(input, init));
    render(<ConnectApp />);
    expect(await screen.findByRole("heading", { name: "Garden notes" })).toBeInTheDocument();
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input]) => new URL(String(input)).pathname === "/v1/account/sessions")).toBe(true));
    expect(screen.queryByRole("link", { name: /^Open in editor:/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Choose or create my person record" })).not.toBeInTheDocument();
  });

  it("lands on Home and opens a collection's overview from it", async () => {
    overview.grants = applicationGrants();
    localStorage.setItem(`mdbase-connect:last-collection:${location.origin}`, "collection");
    history.replaceState(null, "", "/");
    const user = userEvent.setup();
    render(<ConnectApp />);

    const yours = await screen.findByRole("region", { name: "Your apps" });
    expect(screen.getByRole("heading", { name: "Home", level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
    expect(within(yours).getByRole("link", { name: "Open Reading list" })).toHaveAttribute("href", "https://reading.example");
    // A remembered collection does not turn Home into its overview.
    expect(location.search).toBe("");
    await user.click(within(screen.getByRole("region", { name: "Collections" })).getByRole("link", { name: /Garden notes/ }));
    expect(await screen.findByRole("heading", { name: "Garden notes" })).toBeInTheDocument();
    expect(new URLSearchParams(location.search).get("collection")).toBe("collection");
    await user.click(screen.getByRole("link", { name: "Home" }));
    expect(await screen.findByRole("region", { name: "Your apps" })).toBeInTheDocument();
    expect(`${location.pathname}${location.search}`).toBe("/");
  });

  it("lists collections instead of opening another one when a linked collection is gone", async () => {
    localStorage.setItem(`mdbase-connect:last-collection:${location.origin}`, "collection");
    history.replaceState(null, "", "/?collection=deleted");
    render(<ConnectApp />);
    expect(await screen.findByRole("heading", { name: "Collections" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Garden notes" })).not.toBeInTheDocument();
    expect(location.pathname).toBe("/collections");
  });

  it("opens the reviewed app on the collection's Access page", async () => {
    overview.grants = applicationGrants().map(grant => ({ ...grant, collection_id: "collection", collection_name: "Garden notes" }));
    history.replaceState(null, "", "/?collection=collection");
    const user = userEvent.setup();
    const { container } = render(<ConnectApp />);
    await user.click(await screen.findByRole("link", { name: "Review access" }));
    expect(screen.getByRole("heading", { name: "Access" })).toBeInTheDocument();
    expect(location.pathname).toBe("/access");
    expect(container.querySelector(".connect-application")).toHaveAttribute("open");
    expect(container.querySelector(".connect-application > summary")).toHaveFocus();
  });

  it.each([
    ["active", "Read records"],
    ["revoking", "Revoking…"],
    ["revoked", "Reauthorization required"]
  ] as const)("summarizes %s access on the Access page as it stands", async (revocation_status, summary) => {
    overview.grants = applicationGrants().slice(0, 1).map(grant => ({ ...grant, revocation_status,
      reauthorization_required_at: revocation_status === "revoked" ? grant.created_at : null }));
    history.replaceState(null, "", "/access?collection=collection");
    const { container } = render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Access" });
    expect(container.querySelector(".connect-application > summary")).toHaveTextContent(`Reading list${summary}`);
  });

  it("shows the load failure on Home with a retry", async () => {
    history.replaceState(null, "", "/");
    vi.mocked(fetch).mockImplementation(async () => Response.json({ error: { message: "diagnostic" } }, { status: 503 }));
    render(<ConnectApp />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("We couldn't load Home");
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("opens all collections when a collection link has no unambiguous collection", async () => {
    overview.collections.push(secondCollection());
    history.replaceState(null, "", "/?collection=missing");
    render(<ConnectApp />);

    expect(await screen.findByRole("heading", { name: "Collections" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Collections" })).toHaveAttribute("aria-current", "page");
    await waitFor(() => expect(location.pathname).toBe("/collections"));
    expect(new URLSearchParams(location.search).has("collection")).toBe(false);
  });

  it("restores the last selected collection on direct entry", async () => {
    overview.collections.push(secondCollection());
    localStorage.setItem(`mdbase-connect:last-collection:${location.origin}`, "collection-two");
    history.replaceState(null, "", "/storage");
    render(<ConnectApp />);

    expect(await screen.findByText(/Research notes keeps its main copy/)).toBeInTheDocument();
    await waitFor(() => expect(new URLSearchParams(location.search).get("collection")).toBe("collection-two"));
  });

  it("does not claim an enabled collection is connected when its computer is offline", async () => {
    overview.connectors[0].last_seen_at = new Date(Date.now() - 60_000).toISOString();
    render(<ConnectApp />);

    expect(await screen.findByRole("heading", { name: "Garden notes" })).toBeInTheDocument();
    expect(screen.getAllByText(/^Offline/).length).toBeGreaterThan(0);
    expect(screen.getByText("Open desktop app on Home computer to make this collection available.")).toBeInTheDocument();
    expect(screen.queryByText("The editor can reach this collection now.")).not.toBeInTheDocument();
  });

  it("distinguishes an incompatible computer from an ordinary offline one", async () => {
    overview.connectors[0].compatibility = "upgrade_required";
    overview.connectors[0].connector_version = "0.1.0-beta.30";
    overview.connectors[0].minimum_connector_version = "0.1.0-beta.33";
    overview.connectors[0].update_url = "https://example.test/connect-update";
    const user = userEvent.setup();
    render(<ConnectApp />);

    expect(await screen.findByRole("heading", { name: "Garden notes" })).toBeInTheDocument();
    expect(screen.getAllByText(/^Update required/).length).toBeGreaterThan(0);
    expect(screen.getByText("Update mdbase Connect on Home computer before using this collection."))
      .toBeInTheDocument();
    expect(screen.queryByText("The editor can reach this collection now.")).not.toBeInTheDocument();

    await user.click(screen.getByRole("link", { name: "Computers" }));
    expect(await screen.findByRole("link", { name: "Install version 0.1.0-beta.33 or later" }))
      .toHaveAttribute("href", "https://example.test/connect-update");
  });

  it("recommends the lease-capable update without claiming legacy is incompatible", async () => {
    overview.connectors[0].update_recommended = true;
    overview.connectors[0].minimum_connector_version = "0.1.0-beta.91";
    overview.connectors[0].update_url = "https://example.test/connect-update";
    const user = userEvent.setup();
    render(<ConnectApp />);

    await user.click(await screen.findByRole("link", { name: "Computers" }));
    expect(screen.getByText("Connected", { selector: ".connect-status" })).toBeInTheDocument();
    expect(screen.queryByText("Update required", { selector: ".connect-status" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", {
      name: "Update recommended for current policy protection"
    })).toHaveAttribute("href", "https://example.test/connect-update");
  });

  it("displays a slow successful overview instead of starving it with background generations", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => new URL(String(input)).pathname === "/v1/me"
      ? new Promise<Response>(resolve => setTimeout(() => resolve(Response.json(overview)), 20_000))
      : originalFetch(input, init));
    render(<ConnectApp />);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(screen.getByRole("heading", { name: "Garden notes" })).toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.filter(([input]) => new URL(String(input)).pathname === "/v1/me")).toHaveLength(1);
  });

  it("offers a read-only retry when the initial overview is unavailable", async () => {
    const read = vi.spyOn(ConnectManagementClient.prototype, "overview")
      .mockRejectedValueOnce(new Error("The management request timed out."))
      .mockResolvedValue(overview);
    render(<ConnectApp />);
    await screen.findByText("We couldn't load Overview");
    expect(document.querySelector(".connect-skeleton")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Computers" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Garden notes" })).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetch).mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
  });

  it("starts a fresh read after a mutation rather than reusing its pre-mutation snapshot", async () => {
    const updated = structuredClone(overview);
    updated.hosted_collections.push({ ...hostedCollection(), id: "created", display_name: "Created while loading" });
    let finishOld!: (value: ManagementOverview) => void;
    const read = vi.spyOn(ConnectManagementClient.prototype, "overview")
      .mockResolvedValueOnce(overview)
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
      .mockResolvedValue(updated);
    vi.spyOn(ConnectManagementClient.prototype, "createCollection").mockResolvedValue({ collection: { id: "created", display_name: "Created while loading" } });
    const user = userEvent.setup();
    render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Garden notes" });
    await user.click(screen.getByRole("link", { name: "Collections" }));
    await user.click(screen.getByRole("button", { name: "Add collection" }));
    await user.click(screen.getByRole("button", { name: /New collection/ }));
    await user.type(screen.getByRole("textbox", {name: "Collection name"}), "Created while loading");
    fireEvent(document, new Event("visibilitychange"));
    expect(read).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Creating…" })).not.toBeInTheDocument();
    await act(async () => finishOld(overview));
    expect(await screen.findByRole("heading", { name: "Created while loading" })).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("does not reuse an aborted initial read when effects restart", async () => {
    render(<StrictMode><ConnectApp /></StrictMode>);
    expect(await screen.findByRole("heading", { name: "Garden notes" })).toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.filter(([input]) => new URL(String(input)).pathname === "/v1/me")).toHaveLength(2);
  });

  describe("native storage refresh", () => {
    const overviewReads = () => vi.mocked(fetch).mock.calls.map(([input]) => new URL(String(input)))
      .filter(url => url.pathname === "/v1/me").map(url => url.search);
    const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const omitted = "?native_storage=omit";
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    });

    it("reads configuration once and only refreshes sessions on Account after loading the command palette data", async () => {
      const calls = (path: string) => vi.mocked(fetch).mock.calls.filter(([input]) => new URL(String(input)).pathname === path).length;
      render(<ConnectApp />);
      await settle();
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      fireEvent.click(screen.getByRole("link", { name: "Apps" }));
      await settle();
      expect(calls("/v1/ui-configuration")).toBe(1);
      expect(calls("/v1/account/sessions")).toBe(1);
      fireEvent.click(screen.getByRole("link", { name: "Account" }));
      await settle();
      expect(calls("/v1/account/sessions")).toBe(2);
      expect(calls("/v1/ui-configuration")).toBe(1);
    });

    it.each(["visibilitychange", "focus"] as const)("uses one overview read after %s and its paired event", async first => {
      render(<ConnectApp />);
      await settle();
      const events = first === "focus" ? ["focus", "visibilitychange"] : ["visibilitychange", "focus"];
      for (const event of events) {
        fireEvent(event === "focus" ? window : document, new Event(event));
        await settle();
      }
      expect(overviewReads()).toEqual(["", omitted]);
    });

    it("reads storage on load, focus and visibility but leaves it out of the 15-second refresh", async () => {
      render(<ConnectApp />);
      await settle();
      expect(overviewReads()).toEqual([""]);
      await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
      expect(overviewReads()).toEqual(["", omitted, omitted, omitted]);
      fireEvent(window, new Event("focus"));
      await settle();
      expect(overviewReads().at(-1)).toBe("");
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      fireEvent(document, new Event("visibilitychange"));
      await settle();
      expect(overviewReads()).toEqual(["", omitted, omitted, omitted, "", omitted, omitted, ""]);
    });

    it("doesn't read storage again on focus within 30 seconds of the last read", async () => {
      render(<ConnectApp />);
      await settle();
      fireEvent(window, new Event("focus"));
      await settle();
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      fireEvent(document, new Event("visibilitychange"));
      await settle();
      expect(overviewReads()).toEqual(["", omitted, omitted, omitted]);
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      fireEvent(window, new Event("focus"));
      await settle();
      expect(overviewReads()).toEqual(["", omitted, omitted, omitted, omitted, ""]);
    });

    it("retries a failed storage read on the next 15-second refresh, and counts an unknown figure as read", async () => {
      overview.subscription = { ...overview.subscription!, native_storage_bytes: null };
      let failStorage = false;
      const originalFetch = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (failStorage && url.pathname === "/v1/me" && url.search === "") return Response.json({ error: { message: "unavailable" } }, { status: 503 });
        return originalFetch(input, init);
      });
      render(<ConnectApp />);
      await settle();
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000 - 15_000); });
      failStorage = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(overviewReads().slice(19)).toEqual([omitted, ""]);
      failStorage = false;
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(overviewReads().slice(19)).toEqual([omitted, "", "", omitted]);
    });

    it("includes storage in the background refresh at most every 5 minutes", async () => {
      render(<ConnectApp />);
      await settle();
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000 - 15_000); });
      expect(overviewReads()).toEqual(["", ...Array<string>(19).fill(omitted)]);
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(overviewReads().at(-1)).toBe("");
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000 - 15_000); });
      expect(overviewReads().slice(21)).toEqual(Array<string>(19).fill(omitted));
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(overviewReads().at(-1)).toBe("");
    });

    it("reads storage when the account page opens, even within 30 seconds of the last read", async () => {
      render(<ConnectApp />);
      await settle();
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(overviewReads()).toEqual(["", omitted]);
      fireEvent.click(screen.getByRole("link", { name: "Account" }));
      await settle();
      expect(overviewReads()).toEqual(["", omitted, ""]);
    });

    it("reads storage after an in-flight refresh that left it out", async () => {
      render(<ConnectApp />);
      await settle();
      let finish!: () => void;
      const originalFetch = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        if (new URL(String(input)).search === omitted) await new Promise<void>(resolve => { finish = resolve; });
        return originalFetch(input, init);
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      fireEvent(window, new Event("focus"));
      await settle();
      expect(overviewReads()).toEqual(["", omitted]);
      await act(async () => finish());
      await settle();
      expect(overviewReads()).toEqual(["", omitted, ""]);
    });

    it("keeps the last storage figure on the account page when a refresh leaves it out", async () => {
      history.replaceState(null, "", "/account");
      const account = accountFixture();
      account.backend = "next";
      account.storage.collections = [];
      overview.native_collections = [
        { id: "cloud", display_name: "Cloud notes", sync: "cloud_copy", access: { relationship: "owner", role: "owner", can_manage_members: true } }
      ];
      const withStorage = { ...overview, subscription: { ...overview.subscription!, native_storage_bytes: 5 * 1024 * 1024 } };
      const withoutStorage: ManagementOverview = structuredClone(withStorage);
      delete withoutStorage.subscription!.native_storage_bytes;
      vi.mocked(fetch).mockImplementation(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/account") return Response.json(account);
        if (url.pathname === "/v1/account/sessions") return Response.json({ sessions: [] });
        if (url.pathname === "/v1/me") return Response.json(url.search === omitted ? withoutStorage : withStorage);
        return Response.json({});
      });
      render(<ConnectApp />);
      await settle();
      expect(overviewReads()).toEqual([""]);
      expect(screen.getByText("5 MB of 1 GB")).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(overviewReads()).toEqual(["", omitted]);
      expect(screen.getByText("5 MB of 1 GB")).toBeInTheDocument();
      expect(screen.queryByText("Usage unavailable")).not.toBeInTheDocument();
    });
  });

  it("pauses background refresh while the page is hidden and refreshes on return", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    vi.useFakeTimers();
    render(<ConnectApp />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const overviewCalls = () => vi.mocked(fetch).mock.calls.filter(([input]) => new URL(String(input)).pathname === "/v1/me").length;
    expect(overviewCalls()).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(overviewCalls()).toBe(1);

    visibility.mockReturnValue("visible");
    await act(async () => {
      fireEvent(document, new Event("visibilitychange"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(overviewCalls()).toBe(2);
  });

  it("coalesces visibility refreshes until the pending overview settles", async () => {
    const older = structuredClone(overview);
    let resolveOlder: ((response: Response) => void) | undefined;
    let overviewCall = 0;
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.mocked(fetch).mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/account/sessions") return Response.json({ sessions: [] });
      if (path !== "/v1/me") return Response.json({ ok: true });
      overviewCall += 1;
      if (overviewCall === 1) {
        return new Promise<Response>((resolve) => { resolveOlder = resolve; });
      }
      const newer = structuredClone(overview);
      newer.collections[0].display_name = "Newest collection";
      return Response.json(newer);
    });
    render(<ConnectApp />);
    await waitFor(() => expect(overviewCall).toBe(1));

    fireEvent(document, new Event("visibilitychange"));
    fireEvent(window, new Event("focus"));
    fireEvent(window, new Event("online"));
    expect(overviewCall).toBe(1);
    await act(async () => resolveOlder?.(Response.json(older)));
    expect(await screen.findByRole("heading", { name: "Garden notes" })).toBeInTheDocument();

    visibility.mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    expect(await screen.findByRole("heading", { name: "Newest collection" })).toBeInTheDocument();
    expect(overviewCall).toBe(2);
    expect(screen.queryByRole("heading", { name: "Garden notes" })).not.toBeInTheDocument();
  });

  it("keeps authored collection names in Italian for initial and subsequent creations", async () => {
    history.replaceState(null, "", "/collections");
    await runtime.initialize();
    await runtime.selectLocale("it");
    const user = userEvent.setup();
    const view = render(<ConnectApp />);
    try {
      await user.click(await screen.findByRole("button", { name: "Aggiungi raccolta" }));
      await user.click(screen.getByRole("button", { name: /Nuova raccolta/ }));
      expect(screen.getByLabelText("Nome della raccolta")).toHaveValue("");
      await user.type(screen.getByLabelText("Nome della raccolta"), "La prima raccolta");
      await user.click(screen.getByRole("button", { name: "Crea" }));
      await waitFor(() => expect(screen.queryByLabelText("Nome della raccolta")).not.toBeInTheDocument());
      const request = vi.mocked(fetch).mock.calls.find(([url, init]) =>
        new URL(String(url)).pathname === "/v1/account/collections" && init?.method === "POST")!;
      expect(JSON.parse(String(request[1]!.body)).display_name).toBe("La prima raccolta");
      await user.click(await screen.findByRole("link", { name: "Raccolte" }));
      await user.click(screen.getByRole("button", { name: "Aggiungi raccolta" }));
      await user.click(screen.getByRole("button", { name: /Nuova raccolta/ }));
      const name = screen.getByLabelText("Nome della raccolta");
      expect(name).toHaveValue("");
      await user.clear(name);
      await user.type(name, "La raccolta scelta da me");
      await user.click(screen.getByRole("button", { name: "Crea" }));
      await waitFor(() => expect(screen.queryByLabelText("Nome della raccolta")).not.toBeInTheDocument());
      const authored = vi.mocked(fetch).mock.calls.filter(([url, init]) =>
        new URL(String(url)).pathname === "/v1/account/collections" && init?.method === "POST")[1];
      expect(JSON.parse(String(authored[1]!.body)).display_name).toBe("La raccolta scelta da me");
    } finally {
      view.unmount();
      await act(() => runtime.selectLocale("en"));
    }
  });

  it.each([
    { plan: "beta", limit: 3, used: 3, upgrade: false },
    { plan: "free_v1", limit: 1, used: 1, upgrade: true },
    { plan: "free_v1", limit: 1, used: 10, upgrade: false },
    { plan: "plus_v1", limit: 10, used: 10, upgrade: false },
    { plan: "custom_pro", limit: 25, used: null, upgrade: false },
    { plan: "custom_team", limit: 250, used: 253, upgrade: false }
  ] as const)("shows the effective collection allowance for $plan with $used synced after a refusal", async ({ plan, limit, used, upgrade }) => {
    history.replaceState(null, "", "/collections");
    overview.subscription!.kind = plan === "beta" ? "beta" : "entitled";
    overview.subscription!.profiles = plan === "beta" ? [] : [plan];
    overview.subscription!.limits.max_hosted_collections = limit;
    if (used === null) overview.subscription!.usage = null;
    else overview.subscription!.usage!.hosted_collections = used;
    overview.billing = {
      available: true, plus: null,
      plus_limits: { max_hosted_collections: plan === "beta" ? limit : 10, hosted_storage_bytes: 0, max_single_file_bytes: 0, max_collection_member_seats: 0 }
    };
    const user = userEvent.setup();
    render(<ConnectApp />);
    const add = await screen.findByRole("button", { name: "Add collection" });
    await user.click(add);
    await user.click(screen.getByRole("button", { name: /New collection/ }));
    await user.type(screen.getByLabelText("Collection name"), "Field notes");
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: { code: "account_collection_quota_exceeded" } }, { status: 429 }));
    await user.click(screen.getByRole("button", { name: "Create" }));

    const dialog = within(screen.getByRole("dialog", { name: "Add collection" }));
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent(`Your plan allows ${limit} ${limit === 1 ? "collection" : "collections"} to sync.`);
    if (used === null) expect(alert).not.toHaveTextContent("You're using");
    else expect(alert).toHaveTextContent(`You're using ${used}.`);
    expect(alert).toHaveTextContent("delete a synced collection you own if Delete is available.");
    expect(Boolean(dialog.queryByRole("link", { name: "Upgrade to Plus" }))).toBe(upgrade);
    expect(dialog.queryByText(/Your collection may already exist/)).not.toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: "Retry creation" })).not.toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Back to collections" }));
    await user.click(add);
    await user.click(screen.getByRole("button", { name: /New collection/ }));
    expect(screen.getByLabelText("Collection name")).toHaveValue("");
  });

  it.each([
    ["server failure", Response.json({ error: { code: "unavailable" } }, { status: 503 }), null],
    ["rate limit", Response.json({ error: { code: "rate_limited", message: "Try again later." } }, { status: 429 }), "Try again later."],
    ["account not ready", Response.json({ error: { code: "account_not_ready", message: "Try again later." } }, { status: 409 }), "Try again later."],
    ["network failure", new TypeError("Failed to fetch"), "Check your connection and try again."],
    ["timeout after dispatch", new ManagementApiError(0, "outcome_unknown", "Refresh before trying again."), null]
  ] as const)("keeps the original creation for retry after %s", async (_name, failure, expected) => {
    const user = userEvent.setup();
    render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Garden notes" });
    await user.click(screen.getByRole("link", { name: "Collections" }));
    await user.click(await screen.findByRole("button", { name: "Add collection" }));
    await user.click(screen.getByRole("button", { name: /New collection/ }));

    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    const responses: Array<(result: Response | Error) => void> = [];
    vi.mocked(fetch).mockImplementation((input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/account/collections" && init?.method === "POST") {
        return new Promise((resolve, reject) => responses.push(result => {
          if (result instanceof Error) reject(result);
          else resolve(result);
        }));
      }
      return originalFetch(input, init);
    });
    const input = screen.getByLabelText("Collection name");
    await user.clear(input);
    await user.type(input, "Field notes");
    await user.click(screen.getByRole("button", { name: "Create" }));

    const dialog = within(screen.getByRole("dialog", { name: "Add collection" }));
    expect(dialog.getByRole("status")).toHaveTextContent("Creating your collection. This can take a moment.");
    expect(dialog.queryByRole("alert")).not.toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Creating…" })).toBeDisabled();
    await act(async () => responses[0]!(failure));

    if (expected) expect(dialog.getByRole("alert")).toHaveTextContent(expected);
    else expect(dialog.queryByRole("alert")).not.toBeInTheDocument();
    expect(dialog.getByRole("status")).toHaveTextContent("Your collection may already exist. Retry to finish setting up the same collection.");
    expect(input).toHaveValue("Field notes");
    expect(input).toBeDisabled();
    expect(screen.getByRole("button", { name: "Retry creation" })).toBeInTheDocument();
    const first = JSON.parse(String(vi.mocked(fetch).mock.calls.find(([url,init]) => new URL(String(url)).pathname === "/v1/account/collections" && init?.method === "POST")![1]!.body));
    await user.click(screen.getByRole("button", {name:"Retry creation"}));
    await waitFor(()=>expect(vi.mocked(fetch).mock.calls.filter(([url,init])=>new URL(String(url)).pathname==="/v1/account/collections"&&init?.method==="POST")).toHaveLength(2));
    const second = JSON.parse(String(vi.mocked(fetch).mock.calls.filter(([url,init])=>new URL(String(url)).pathname==="/v1/account/collections"&&init?.method==="POST")[1][1]!.body));
    expect(second).toEqual(first);
    expect(Object.keys(second).sort()).toEqual(["account_id","display_name","request_id","timezone"]);
    expect(dialog.getByRole("status")).toHaveTextContent("Creating your collection. This can take a moment.");
    expect(dialog.queryByRole("alert")).not.toBeInTheDocument();
    await act(async () => responses[1]!(Response.json({ collection: { id: overview.collections[0]!.id, display_name: "Field notes" } })));
    await waitFor(() => expect(screen.queryByLabelText("Collection name")).not.toBeInTheDocument());
    expect(screen.queryByRole("combobox", { name: "Location" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open desktop app" })).not.toBeInTheDocument();
  });

  it("updates an open quota refusal as the account changes from Free to Plus to beta", async () => {
    history.replaceState(null, "", "/collections");
    const subscription = overview.subscription!;
    subscription.kind = "entitled";
    subscription.profiles = ["free_v1"];
    subscription.limits.max_hosted_collections = 1;
    subscription.usage!.hosted_collections = 1;
    overview.billing = { available: true, plus: null, plus_limits: { ...subscription.limits, max_hosted_collections: 10 } };
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("button", { name: "Add collection" }));
    await user.click(screen.getByRole("button", { name: /New collection/ }));
    await user.type(screen.getByLabelText("Collection name"), "Field notes");
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: { code: "account_collection_quota_exceeded" } }, { status: 429 }));
    await user.click(screen.getByRole("button", { name: "Create" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add collection" }));
    expect(await dialog.findByRole("link", { name: "Upgrade to Plus" })).toBeVisible();
    for (const [plan, limit] of [["plus_v1", 10], ["beta", 3]] as const) {
      subscription.kind = plan === "beta" ? "beta" : "entitled";
      subscription.profiles = plan === "beta" ? [] : [plan];
      subscription.limits.max_hosted_collections = limit;
      subscription.usage!.hosted_collections = limit;
      overview.billing.plus_limits!.max_hosted_collections = limit;
      fireEvent(window, new Event("online"));
      await waitFor(() => expect(dialog.getByRole("alert")).toHaveTextContent(`Your plan allows ${limit} collections to sync. You're using ${limit}.`));
      expect(dialog.queryByRole("link", { name: "Upgrade to Plus" })).not.toBeInTheDocument();
    }
  });

  it.each([17, 42])("preserves one creation through repeated failures, then starts a fresh intent (seed %i)", async seed => {
    history.replaceState(null, "", "/collections");
    const user = userEvent.setup();
    render(<ConnectApp />);
    const open = async () => {
      await user.click(await screen.findByRole("button", { name: "Add collection" }));
      await user.click(screen.getByRole("button", { name: /New collection/ }));
      const input = screen.getByLabelText("Collection name");
      expect(input).toHaveValue("");
      await user.type(input, "Field notes");
    };
    await open();
    const original = vi.mocked(fetch).getMockImplementation()!;
    const requests: Array<{ request_id: string }> = [];
    let state = seed;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (new URL(String(url)).pathname !== "/v1/account/collections" || init?.method !== "POST") return original(url, init);
      requests.push(JSON.parse(String(init.body)));
      if (requests.length <= 4) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        if (state >= 0x80000000) throw new TypeError("Failed to fetch");
        return Response.json({ error: { code: "unavailable" } }, { status: 503 });
      }
      return Response.json({ collection: { id: overview.collections[0]!.id, display_name: "Field notes" } });
    });
    await user.click(screen.getByRole("button", { name: "Create" }));
    for (let attempt = 1; attempt <= 4; attempt++) {
      expect(requests).toHaveLength(attempt);
      expect(requests[attempt - 1]).toEqual(requests[0]);
      await user.click(await screen.findByRole("button", { name: "Retry creation" }));
    }
    await waitFor(() => expect(screen.queryByLabelText("Collection name")).not.toBeInTheDocument());
    expect(requests[4]).toEqual(requests[0]);
    await user.click(await screen.findByRole("link", { name: "Collections" }));
    await open();
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(screen.queryByLabelText("Collection name")).not.toBeInTheDocument());
    expect(requests).toHaveLength(6);
    expect(requests[5]!.request_id).not.toBe(requests[0]!.request_id);
  });

  it.each(["creation_intent_mismatch", "creation_backend_changed"])("returns to collections when the saved request gets %s", async code => {
    history.replaceState(null, "", "/collections");
    const user = userEvent.setup();
    render(<ConnectApp />);
    const add = await screen.findByRole("button", { name: "Add collection" });
    await user.click(add);
    await user.click(screen.getByRole("button", { name: /New collection/ }));
    await user.type(screen.getByLabelText("Collection name"), "Field notes");
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: { code, message: "Retry this same request." } }, { status: 409 }));
    await user.click(screen.getByRole("button", { name: "Create" }));

    const dialog = within(screen.getByRole("dialog", { name: "Add collection" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("This creation request can't be retried. Check your collections before starting another.");
    expect(dialog.queryByRole("status")).not.toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: "Retry creation" })).not.toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Back to collections" }));
    expect(vi.mocked(fetch).mock.calls.filter(([url, init]) => new URL(String(url)).pathname === "/v1/account/collections" && init?.method === "POST")).toHaveLength(1);
    expect(localStorage.getItem(`mdbase.connect.collection-creation:${overview.user.id}`)).toBeNull();
  });

  it("restores an uncertain original creation after reload and has one Add action even without creation availability",async()=>{
    overview.hosted_collections_available=false;
    overview.collection_creation_available=false;
    const account=overview.user.id;
    localStorage.setItem(`mdbase.connect.collection-creation:${account}`,JSON.stringify({accountId:account,requestId:"11111111-1111-4111-a111-111111111111",displayName:"Uncertain name",timezone:"UTC"}));
    const user=userEvent.setup();render(<ConnectApp/>);
    await user.click(await screen.findByRole("link",{name:"Collections"}));
    await user.click(await screen.findByRole("button",{name:"Add collection"}));
    expect(screen.getByLabelText("Collection name")).toHaveValue("Uncertain name");
    expect(screen.getByLabelText("Collection name")).toBeDisabled();
    expect(screen.getByText(/Your collection may already exist/)).toBeInTheDocument();
    expect(screen.getByRole("button",{name:"Retry creation"})).toBeDisabled();
    expect(screen.queryByRole("combobox", { name: "Location" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open desktop app" })).not.toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.every(([,init])=>!init?.method||init.method==="GET")).toBe(true);
  });

  it("shows the confirmed result if the browser cannot clear its saved creation request", async () => {
    history.replaceState(null, "", "/collections");
    const key = `mdbase.connect.collection-creation:${overview.user.id}`;
    const removeItem = Storage.prototype.removeItem;
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, name) {
      if (name === key) throw new DOMException("Storage is unavailable", "SecurityError");
      removeItem.call(this, name);
    });
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("button", { name: "Add collection" }));
    await user.click(screen.getByRole("button", { name: /New collection/ }));
    await user.type(screen.getByLabelText("Collection name"), "Field notes");
    await user.click(screen.getByRole("button", { name: "Create" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add collection" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("Created, but this browser could not clear its request.");
    expect(dialog.queryByRole("status")).not.toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Retry creation" })).toBeEnabled();
    expect(localStorage.getItem(key)).not.toBeNull();
  });

  it.each(["retry", "cancel"] as const)("keeps the creation dialog open while offline, then lets the user %s", async next => {
    history.replaceState(null, "", "/collections");
    const key = `mdbase.connect.collection-creation:${overview.user.id}`;
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("button", { name: "Add collection" }));
    await user.click(screen.getByRole("button", { name: /New collection/ }));
    await user.type(screen.getByLabelText("Collection name"), "Field notes");

    const online = vi.mocked(fetch).getMockImplementation()!;
    const creations: unknown[] = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (new URL(String(input)).pathname === "/v1/account/collections" && init?.method === "POST") creations.push(JSON.parse(String(init.body)));
      throw new TypeError("Failed to fetch");
    });
    await user.click(screen.getByRole("button", { name: "Create" }));

    // The readback fails too, and the page behind shows that, but the dialog stays.
    expect(await screen.findByText("We couldn't load Collections")).toBeInTheDocument();
    const dialog = within(screen.getByRole("dialog", { name: "Add collection" }));
    expect(dialog.getByRole("alert")).toHaveTextContent("Check your connection and try again.");
    expect(dialog.getByLabelText("Collection name")).toHaveValue("Field notes");
    expect(creations).toHaveLength(1);
    expect(localStorage.getItem(key)).not.toBeNull();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (new URL(String(input)).pathname === "/v1/account/collections" && init?.method === "POST") {
        creations.push(JSON.parse(String(init.body)));
        return Response.json({ collection: { id: overview.collections[0]!.id, display_name: "Field notes" } });
      }
      return online(input, init);
    });
    if (next === "retry") {
      await user.click(dialog.getByRole("button", { name: "Retry creation" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add collection" })).not.toBeInTheDocument());
      expect(creations).toHaveLength(2);
      expect(creations[1]).toEqual(creations[0]);
      expect(await screen.findByRole("heading", { name: "Garden notes" })).toBeInTheDocument();
    } else {
      await user.click(dialog.getByRole("button", { name: "Cancel" }));
      expect(localStorage.getItem(key)).toBeNull();
      fireEvent(window, new Event("online"));
      await user.click(await screen.findByRole("button", { name: "Add collection" }));
      await user.click(screen.getByRole("button", { name: /New collection/ }));
      expect(screen.getByLabelText("Collection name")).toHaveValue("");
      expect(screen.getByLabelText("Collection name")).toBeEnabled();
      expect(screen.getByRole("button", { name: "Create" })).toBeEnabled();
      expect(screen.queryByRole("button", { name: "Retry creation" })).not.toBeInTheDocument();
      expect(creations).toHaveLength(1);
    }
    expect(localStorage.getItem(key)).toBeNull();
  });

  it("keeps a saved creation request when the dialog is dismissed rather than cancelled", async () => {
    history.replaceState(null, "", "/collections");
    const account = overview.user.id;
    const key = `mdbase.connect.collection-creation:${account}`;
    localStorage.setItem(key, JSON.stringify({ accountId: account, requestId: "11111111-1111-4111-a111-111111111111", displayName: "Uncertain name", timezone: "UTC" }));
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("button", { name: "Add collection" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add collection" })).not.toBeInTheDocument());
    expect(localStorage.getItem(key)).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Add collection" }));
    expect(screen.getByRole("button", { name: "Retry creation" })).toBeInTheDocument();
  });

  it("renames from overflow and confirms destructive collection actions in a modal", async () => {
    overview.hosted_collections = [hostedCollection()];
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("link", { name: "Collections" }));

    await user.click(screen.getByRole("button", { name: "Actions for Hosted research" }));
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    const rename = screen.getByRole("textbox", { name: "Rename Hosted research" });
    await user.clear(rename);
    await user.type(rename, "Shared research");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Rename Hosted research" })).not.toBeInTheDocument());
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "PATCH" && init.body === JSON.stringify({ display_name: "Shared research" }))).toBe(true);

    await user.click(screen.getByRole("button", { name: "Actions for Hosted research" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(screen.getByRole("dialog", { name: "Delete Hosted research?" })).toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Delete permanently" })).not.toBeInTheDocument();
  });

  it("lists synced folders on Storage only when the collection has one, and offers a member no empty actions menu", async () => {
    const member = { ...hostedCollection(), access: { ...hostedCollection().access, relationship: "member" as const, role: "viewer" as const,
      can_manage_collection: false, can_rename_collection: false, can_delete_collection: false, can_manage_members: false } };
    overview.collections = [];
    overview.hosted_collections = [member];
    history.replaceState(null, "", "/storage?collection=hosted");
    const first = render(<ConnectApp />);
    expect(await screen.findByRole("heading", { name: "Main copy" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Synced folders/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Actions for Hosted research" })).not.toBeInTheDocument();
    first.unmount();

    overview.hosted_collections = [{ ...hostedCollection(), replicas: [
      { id: "folder", name: "Studio laptop", mode: "read_write", allowed_types: [], revoked_at: null, revocation_status: "active", created_at: new Date().toISOString(), sync_status: null },
      { id: "gone", name: "Old laptop", mode: "read_only", allowed_types: [], revoked_at: new Date().toISOString(), revocation_status: "revoked", created_at: new Date().toISOString(), sync_status: null }
    ] }];
    localStorage.clear(); sessionStorage.clear();
    render(<ConnectApp />);
    expect(await screen.findByRole("heading", { name: /Synced folders/ })).toBeInTheDocument();
    expect(screen.getByText("Studio laptop")).toBeInTheDocument();
    expect(screen.queryByText("Old laptop")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Actions for Hosted research" })).toBeInTheDocument();
  });

  it("invites and manages collection members from app access", async () => {
    overview.collections = [];
    overview.hosted_collections = [hostedCollection()];
    history.replaceState(null, "", "/access?collection=hosted");
    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/members") && (!init?.method || init.method === "GET")) {
        return Response.json({ members: [
          { kind: "owner", name: "Example Person", role: "owner", state: "active", accepted_at: new Date().toISOString() },
          { kind: "member", id: "member", name: "Shared Person", role: "viewer", state: "active", accepted_at: new Date().toISOString(), revoked_at: null }
        ] });
      }
      if (path.endsWith("/invitations") && init?.method === "POST") {
        return Response.json({ invitation: {
          id: "invitation",
          collection_id: "hosted",
          target_mode: "email",
          submitted_email: "new@example.com",
          role: "editor",
          state: "pending",
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
          created_at: new Date().toISOString(),
          token: "cinv_private-token"
        } }, { status: 202 });
      }
      if (path.endsWith("/invitations") && (!init?.method || init.method === "GET")) {
        return Response.json({ invitations: [] });
      }
      return originalFetch(input, init);
    });
    const user = userEvent.setup();
    render(<ConnectApp />);

    expect(await screen.findByRole("heading", { name: "People & sharing" })).toBeInTheDocument();
    expect(await screen.findByText("Shared Person")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Invite person" }));
    await user.type(screen.getByLabelText("Email address"), "new@example.com");
    await chooseOption(user, screen.getByRole("combobox", { name: "Role" }), "editor");
    expect(screen.getByText(/rename this collection/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create invitation" }));

    const link = await screen.findByLabelText("Collection invitation link");
    expect((link as HTMLInputElement).value).toContain(
      "#collection-invitation=cinv_private-token"
    );
    expect(vi.mocked(fetch).mock.calls.some(([input, init]) =>
      new URL(String(input)).pathname.endsWith("/invitations")
      && init?.method === "POST"
      && init.body === JSON.stringify({ email: "new@example.com", role: "editor" })
    )).toBe(true);

    await chooseOption(user, screen.getByRole("combobox", { name: "Role for Shared Person" }), "editor");
    expect(vi.mocked(fetch).mock.calls.some(([input, init]) =>
      new URL(String(input)).pathname.endsWith("/members/member")
      && init?.method === "PATCH"
      && init.body === JSON.stringify({ role: "editor" })
    )).toBe(true);
  });

  it("tells an owner with no member seats left that Plus adds more", async () => {
    overview.collections = [];
    overview.hosted_collections = [hostedCollection()];
    overview.subscription!.limits.max_collection_member_seats = 1;
    overview.subscription!.usage!.collection_member_seats = 1;
    overview.billing = {
      available: true,
      plus_limits: { hosted_storage_bytes: 107_374_182_400, max_hosted_collections: 10, max_single_file_bytes: 262_144_000, max_collection_member_seats: 5 },
      plus: null
    };
    history.replaceState(null, "", "/access?collection=hosted");
    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/members")) return Response.json({ members: [] });
      if (path.endsWith("/invitations")) return Response.json({ invitations: [] });
      return originalFetch(input, init);
    });
    const user = userEvent.setup();
    const { unmount } = render(<ConnectApp />);

    expect(await screen.findByText("No member seats left")).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Upgrade to Plus" }));
    expect(location.pathname).toBe("/account");
    unmount();

    // Plus already held: removing someone is the only way to free a seat.
    overview.billing.plus = { status: "active", current_period_end: new Date().toISOString(), cancels_at: null, access_ends_at: new Date().toISOString() };
    history.replaceState(null, "", "/access?collection=hosted");
    render(<ConnectApp />);
    expect(await screen.findByText(/can't join until you remove someone/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Upgrade to Plus" })).not.toBeInTheDocument();
  });

  it("hides owner-only and sharing controls from viewers", async () => {
    const hosted = hostedCollection();
    hosted.access = {
      relationship: "member",
      role: "viewer",
      can_authorize_applications: true,
      can_manage_collection: false,
      can_rename_collection: false,
      can_delete_collection: false,
      can_manage_members: false
    };
    overview.collections = [];
    overview.hosted_collections = [hosted];
    history.replaceState(null, "", "/collections?collection=hosted");
    render(<ConnectApp />);

    expect(await screen.findByText("Hosted research")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rename" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "People & sharing" })).not.toBeInTheDocument();
  });

  it.each(["initial load", "already on Home"])("accepts a fragment-bound collection invitation on %s without retaining the token", async route => {
    const fragment = "#delete_token=keep&collection-invitation=cinv_private-token";
    history.replaceState(null, "", route === "initial load" ? `/${fragment}` : "/");
    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/hosted/collection-invitations/accept") {
        const shared = hostedCollection();
        shared.id = "shared";
        shared.display_name = "Shared collection";
        overview.hosted_collections = [shared];
        return Response.json({ membership: {
          id: "membership",
          collection_id: "shared",
          role: "viewer",
          state: "active"
        } }, { status: 201 });
      }
      return originalFetch(input, init);
    });
    const user = userEvent.setup();
    render(<ConnectApp />);

    if (route === "already on Home") {
      await screen.findByRole("heading", { name: "Home" });
      expect(screen.queryByRole("button", { name: "Accept" })).not.toBeInTheDocument();
      act(() => { location.hash = fragment; });
    }
    expect(await screen.findByText("A collection was shared with you")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(location.hash).toBe("#delete_token=keep"));
    expect(vi.mocked(fetch).mock.calls.some(([input, init]) =>
      new URL(String(input)).pathname === "/v1/hosted/collection-invitations/accept"
      && init?.method === "POST"
      && init.body === JSON.stringify({ token: "cinv_private-token" })
    )).toBe(true);
  });

  it("offers recovery actions when no computer is connected", async () => {
    overview.connectors = [];
    overview.collections = [];
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("link", { name: "Computers" }));

    expect(await screen.findByText("No computers connected")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open desktop app" })).toHaveAttribute("href", "mdbase-connect://open");
    expect(screen.getByRole("link", { name: "Install the latest release" })).toHaveAttribute("href", "https://mdbase.dev/downloads/");
  });

  it("shows each pending request once and describes application access plainly", async () => {
    const now = new Date().toISOString();
    overview.pending_authorizations = [{
      id: "request", flow: "authorization_code", requested_operations: ["read", "update"],
      collection_id: "collection", expires_at: new Date(Date.now() + 60_000).toISOString(), application_id: "reading-list",
      application_name: "Reading list", distribution: "web", homepage: "https://reading.example",
      project_url: null, icon: null
    }];
    overview.grants = [{
      id: "grant", operations: ["read", "update"], scope: { contracts: [], access: "full_collection" },
      created_at: now, revoked_at: null, revocation_status: "active",
      reauthorization_required_at: null, reauthorization_reason: null,
      collection_id: "collection", collection_name: "Garden notes",
      collection_kind: "local", application_id: "reading-list", application_name: "Reading list",
      distribution: "web", homepage: "https://reading.example", project_url: null,
      application_origin: "https://reading.example", icon: null
    }];
    render(<ConnectApp />);

    expect(await screen.findByRole("link", { name: /Reading list is waiting.*Review request/ })).toBeInTheDocument();
    expect(screen.getAllByText("Reading list is waiting")).toHaveLength(1);
    expect(screen.getByText("Read and update records")).toBeInTheDocument();
    expect(screen.queryByText(/allowed actions/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Access" })).not.toHaveTextContent("1");
  });

  it("shows real revoked migration evidence until fresh collection authorization replaces it", async () => {
    const now = new Date().toISOString();
    const legacy = {
      id: "legacy", operations: ["read"],
      scope: { contracts: [], access: "contract" as const },
      created_at: now, revoked_at: now, revocation_status: "revoked" as const,
      reauthorization_required_at: now, reauthorization_reason: "collection_level_authorization",
      collection_id: "collection", collection_name: "Garden notes",
      collection_kind: "local" as const, application_id: "reading-list", application_name: "Reading list",
      distribution: "web" as const, homepage: "https://reading.example", project_url: null,
      application_origin: "https://reading.example", icon: null
    };
    overview.grants = [legacy];
    const user = userEvent.setup();
    render(<ConnectApp />);

    await screen.findByRole("heading", { name: "Garden notes" });
    await user.click(screen.getByRole("link", { name: "Apps" }));

    await user.click(screen.getByText("Reading list"));
    expect(await screen.findByText("Legacy scoped access is revoked. Reauthorize this app for the entire collection.")).toBeInTheDocument();
    expect(screen.getByText("Reauthorization required")).toBeInTheDocument();

    overview.grants = [legacy, {
      ...legacy,
      id: "fresh",
      scope: { contracts: [], access: "full_collection" },
      revoked_at: null,
      revocation_status: "active",
      reauthorization_required_at: null,
      reauthorization_reason: null
    }];
    fireEvent(document, new Event("visibilitychange"));

    await waitFor(() => expect(screen.queryByText("Reauthorization required")).not.toBeInTheDocument());
    await user.click(screen.getByText("Permissions", { exact: true }));
    expect(await screen.findByText("Entire collection")).toBeInTheDocument();
  });

  it.each(["local", "hosted", "private", "cloud_copy"] as const)("keeps %s pending revocations visible without claiming success", async (kind) => {
    overview.grants = [{
      id: "grant", operations: ["read"],
      scope: { contracts: [], access: "full_collection" },
      created_at: new Date().toISOString(), revoked_at: new Date().toISOString(),
      revocation_status: "revoking", reauthorization_required_at: null,
      reauthorization_reason: null, collection_id: "collection",
      collection_name: "Garden notes", collection_kind: kind,
      application_id: "app", application_name: "Photo catalog",
      distribution: "web", homepage: "https://photos.example",
      project_url: null, application_origin: "https://photos.example", icon: null
    }];
    const user = userEvent.setup();
    render(<ConnectApp />);

    await screen.findByRole("heading", { name: "Garden notes" });
    await user.click(screen.getByRole("link", { name: "Apps" }));

    await user.click(screen.getByText("Photo catalog"));
    expect(await screen.findByText("Revoking…")).toBeInTheDocument();
    expect(screen.getByText(kind === "local"
      ? /Waiting for the computer holding this collection to confirm enforcement/
      : /Waiting for the hosted authority to confirm enforcement/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Revoke" })).not.toBeInTheDocument();
  });

  it.each(["Apps", "Access"])("shows only the reviewed file actions on the %s page", async page => {
    overview.grants = applicationGrants().map((grant, index) => ({
      ...grant, collection_id: "collection", collection_kind: "private", collection_name: "Garden notes",
      reviewed_file_actions: index === 0 ? ["add", "move"] : null
    }));
    const user = userEvent.setup();
    render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Garden notes" });
    await user.click(screen.getByRole("link", { name: page }));
    await user.click(await screen.findByText("Reading list"));
    // A collection's own page shows each app's permissions without another disclosure.
    if (page === "Apps") for (const summary of await screen.findAllByText("Permissions", { exact: true })) {
      await user.click(summary);
    }
    expect(await screen.findAllByText("Additional file actions approved: Add new files, Move and rename files")).toHaveLength(1);
    expect(screen.queryByText(/Replace existing files/)).toBeNull();
  });

  it("distinguishes same-named grants by their actual origin and collection ID with plain permission labels", async () => {
    const operations = ["read_type", "assess_collection_setup", "apply_collection_setup", "list_timers"];
    overview.grants = applicationGrants().map((grant, index) => ({
      ...grant, operations, collection_name: "New collection", collection_id: index === 0 ? "collection" : "collection-two",
      homepage: "https://homepage.example", application_origin: index === 0 ? "https://lab.tasknotes-app.pages.dev" : "http://127.0.0.1:48220"
    }));
    const user = userEvent.setup();
    const { container } = render(<ConnectApp />);
    await screen.findByRole("heading", { name: "Garden notes" });
    await user.click(screen.getByRole("link", { name: "Apps" }));
    await user.click(screen.getByText("Reading list"));
    await screen.findByText(/4 permissions · lab\.tasknotes-app/);
    const grants = [...container.querySelectorAll<HTMLDetailsElement>("details.connect-grant")];
    expect(grants).toHaveLength(2);
    expect(grants.map(grant => grant.querySelector("summary")?.textContent)).toEqual(expect.arrayContaining([
      "New collection4 permissions · lab.tasknotes-app.pages.devPermissions",
      "New collection4 permissions · Local development (127.0.0.1:48220)Permissions"
    ]));
    for (const grant of grants) {
      await user.click(within(grant).getByText("Permissions", { exact: true }));
      expect(await within(grant).findByText("Collection ID")).toBeInTheDocument();
    }
    expect(grants.map(grant => grant.querySelector(".connect-grant-meta strong")?.textContent).sort()).toEqual(["collection", "collection-two"]);
    for (const grant of grants) {
      expect(grant.textContent).toContain("View record types");
      expect(grant.textContent).toContain("Check what this app needs to set up");
      expect(grant.textContent).toContain("Set up this app in the collection");
      expect(grant.textContent).toContain("See this app's scheduled activity");
      expect(grant.textContent).not.toContain("homepage.example");
    }
  });

  it("revokes every application grant through one batch and refreshes", async () => {
    const now = new Date().toISOString();
    overview.grants = ["grant-a", "grant-b"].map((id, index) => ({
      id,
      operations: ["read"],
      scope: { contracts: [], access: "full_collection" as const },
      created_at: now,
      revoked_at: null,
      revocation_status: "active" as const,
      reauthorization_required_at: null,
      reauthorization_reason: null,
      collection_id: index === 0 ? "collection" : "collection-two",
      collection_name: index === 0 ? "Garden notes" : "Research notes",
      collection_kind: "local" as const,
      application_id: "reading-list",
      application_name: "Reading list",
      distribution: "web" as const,
      homepage: "https://reading.example",
      project_url: null,
      application_origin: "https://reading.example",
      icon: null
    }));
    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path !== "/v1/grants/revoke-batch") return originalFetch(input, init);
      overview.grants = [];
      return Response.json({
        ok: true,
        results: [
          { grant_id: "grant-a", status: "revoked" },
          { grant_id: "grant-b", status: "revoked" }
        ]
      });
    });
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("link", { name: "Apps" }));
    await user.click(screen.getByText("Reading list"));
    await user.click(await screen.findByRole("button", { name: "Revoke app" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Revoke app" }));

    await waitFor(() => expect(screen.queryByText("Reading list")).not.toBeInTheDocument());
    const batchCalls = vi.mocked(fetch).mock.calls.filter(([input]) =>
      new URL(String(input)).pathname === "/v1/grants/revoke-batch"
    );
    expect(batchCalls).toHaveLength(1);
    expect(batchCalls[0][1]?.body).toBe(JSON.stringify({ grant_ids: ["grant-a", "grant-b"] }));
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
  });

  it("suppresses rapid duplicate application revocation clicks", async () => {
    overview.grants = applicationGrants();
    let finishBatch: (() => void) | undefined;
    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (new URL(String(input)).pathname !== "/v1/grants/revoke-batch") {
        return originalFetch(input, init);
      }
      await new Promise<void>((resolve) => { finishBatch = resolve; });
      overview.grants = [];
      return Response.json({
        ok: true,
        results: [
          { grant_id: "grant-a", status: "revoked" },
          { grant_id: "grant-b", status: "revoked" }
        ]
      });
    });
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("link", { name: "Apps" }));
    await user.click(screen.getByText("Reading list"));
    await user.click(await screen.findByRole("button", { name: "Revoke app" }));
    const confirm = within(screen.getByRole("dialog")).getByRole("button", { name: "Revoke app" });

    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(vi.mocked(fetch).mock.calls.filter(([input]) =>
      new URL(String(input)).pathname === "/v1/grants/revoke-batch"
    )).toHaveLength(1);

    await act(async () => finishBatch?.());
    await waitFor(() => expect(screen.queryByText("Reading list")).not.toBeInTheDocument());
  });

  it("shows exact partial revocation and refreshes to the remaining truth", async () => {
    overview.grants = applicationGrants();
    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (new URL(String(input)).pathname !== "/v1/grants/revoke-batch") {
        return originalFetch(input, init);
      }
      overview.grants = overview.grants.filter(({ id }) => id === "grant-b");
      return Response.json({
        ok: false,
        results: [
          { grant_id: "grant-a", status: "revoked" },
          { grant_id: "grant-b", status: "conflict" }
        ]
      });
    });
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("link", { name: "Apps" }));
    await user.click(screen.getByText("Reading list"));
    await user.click(await screen.findByRole("button", { name: "Revoke app" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Revoke app" }));

    expect(await within(screen.getByRole("dialog")).findByRole("alert")).toHaveTextContent(
      "1 grants were revoked; 1 changed concurrently. The current state has been refreshed."
    );
    expect(screen.getByText("Reading list")).toBeInTheDocument();
    expect(screen.getByText("Research notes")).toBeInTheDocument();
    expect(screen.queryByText("Garden notes", { selector: ".connect-application-body strong" }))
      .not.toBeInTheDocument();
  });

  it("clears busy state and explains a mutation whose timed-out outcome is unknown", async () => {
    overview.grants = applicationGrants();
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("link", { name: "Apps" }));
    await user.click(screen.getByText("Reading list"));
    await user.click(await screen.findByRole("button", { name: "Revoke app" }));
    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => {
      if (new URL(String(input)).pathname === "/v1/grants/revoke-batch") {
        return new Promise<Response>(() => undefined);
      }
      return originalFetch(input, init);
    });
    vi.useFakeTimers();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Revoke app" }));

    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(within(screen.getByRole("dialog")).getByRole("alert")).toHaveTextContent(
      "The request timed out after it may have reached the service. Refresh to confirm the current state before trying again."
    );
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Revoke app" })).toBeEnabled();
  });

  it("aborts an in-flight management mutation on unmount without refreshing", async () => {
    overview.grants = applicationGrants();
    let mutationSignal: AbortSignal | undefined;
    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => {
      if (new URL(String(input)).pathname !== "/v1/grants/revoke-batch") {
        return originalFetch(input, init);
      }
      mutationSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        mutationSignal?.addEventListener("abort", () => reject(
          new DOMException("Aborted", "AbortError")
        ), { once: true });
      });
    });
    const user = userEvent.setup();
    const rendered = render(<ConnectApp />);
    await user.click(await screen.findByRole("link", { name: "Apps" }));
    await user.click(screen.getByText("Reading list"));
    await user.click(await screen.findByRole("button", { name: "Revoke app" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Revoke app" }));
    await waitFor(() => expect(mutationSignal).toBeDefined());
    const overviewCalls = vi.mocked(fetch).mock.calls.filter(([input]) =>
      new URL(String(input)).pathname === "/v1/me"
    ).length;

    rendered.unmount();
    expect(mutationSignal?.aborted).toBe(true);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(vi.mocked(fetch).mock.calls.filter(([input]) =>
      new URL(String(input)).pathname === "/v1/me"
    )).toHaveLength(overviewCalls);
  });

  it("generates a one-use sharing code from account settings", async () => {
    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/hosted/collection-invitation-codes" && init?.method === "POST") {
        return Response.json({
          invitation_code: "ABCD-EFGH",
          expires_at: new Date(Date.now() + 86_400_000).toISOString()
        }, { status: 201 });
      }
      return originalFetch(input, init);
    });
    const user = userEvent.setup();
    render(<ConnectApp />);
    await user.click(await screen.findByRole("link", { name: "Account" }));
    await user.click(await screen.findByRole("button", { name: "Generate code" }));

    expect(await screen.findByText("ABCD-EFGH")).toBeInTheDocument();
    expect(screen.getByText("A new one-use sharing code is ready.")).toBeInTheDocument();
  });

  it("explains a temporary account-deletion hold without offering the destructive action", async () => {
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/account/sessions") return Response.json({ sessions: [] });
      if (path === "/v1/account") {
        const account = accountFixture();
        return Response.json({
          ...account,
          deletion: {
            ...account.deletion,
            available: false,
            unavailable_reason: "temporarily_disabled"
          }
        });
      }
      return Response.json(overview);
    });
    const user = userEvent.setup();
    render(<ConnectApp />);

    await user.click(await screen.findByRole("link", { name: /Example Person.*person@example\.com/ }));
    expect(await screen.findByText(
      "Account deletion is temporarily unavailable while we complete a service correction."
    )).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete account…" }))
      .not.toBeInTheDocument();
  });

  it("changes one optional email preference and keeps account email always on", async () => {
    let preferences = { announcements: true, product_updates: false };
    const requests: Array<{ path: string; method?: string; body?: string }> = [];
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      requests.push({ path, method: init?.method, body: init?.body as string | undefined });
      if (path === "/v1/account/sessions") return Response.json({ sessions: [] });
      if (path === "/v1/account/email-preferences") {
        preferences = { ...preferences, ...JSON.parse(String(init?.body)) };
        return Response.json({ email_preferences: preferences });
      }
      if (path === "/v1/account") {
        return Response.json({ ...accountFixture(), email_preferences: preferences });
      }
      return Response.json(overview);
    });
    const user = userEvent.setup();
    render(<ConnectApp />);

    await user.click(await screen.findByRole("link", { name: /Example Person.*person@example\.com/ }));
    expect(await screen.findByRole("heading", { name: "Email" })).toBeInTheDocument();
    expect(screen.getByText("Always on")).toBeInTheDocument();
    const announcements = screen.getByRole("checkbox", { name: /Announcements/ });
    expect(announcements).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /Product updates/ })).not.toBeChecked();

    await user.click(announcements);

    expect(await screen.findByText("Announcements turned off.")).toBeInTheDocument();
    expect(requests).toContainEqual({
      path: "/v1/account/email-preferences",
      method: "PATCH",
      body: JSON.stringify({ announcements: false })
    });
    expect(screen.getByRole("checkbox", { name: /Announcements/ })).not.toBeChecked();
  });

  it("keeps hosted storage, sign-in methods, and account deletion in the editor", async () => {
    const user = userEvent.setup();
    render(<ConnectApp />);

    await user.click(await screen.findByRole("link", { name: /Example Person.*person@example\.com/ }));
    expect(await screen.findByRole("heading", { name: "Hosted storage" })).toBeInTheDocument();
    expect(screen.getByText("Beta")).toBeInTheDocument();
    expect(screen.getByText("Permanent allowance")).toBeInTheDocument();
    expect(screen.getByText("10 MB of 1 GB")).toBeInTheDocument();
    expect(screen.getByText("4 KB Markdown · 10 MB files")).toBeInTheDocument();
    expect(screen.getByText("2 MB of 2 GB retained file storage")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Sign-in methods" })).toBeInTheDocument();
    expect(screen.getByText("Local collection files stay on your computers and are not measured here.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Delete account…" }));
    expect(screen.getByLabelText("Type DELETE to confirm")).toHaveFocus();
    await user.type(screen.getByLabelText("Type DELETE to confirm"), "DELETE");
    await user.click(screen.getByRole("button", { name: "Delete account permanently" }));

    expect(await screen.findByRole("heading", { name: "Your account has been deleted." })).toBeInTheDocument();
    expect(localStorage.getItem("connect-overview-v1:person")).toBeNull();
    expect(sessionStorage.getItem("connect-overview-account")).toBeNull();
    expect(location.pathname).toBe("/account-deleted");
    expect(screen.getByText(/local collection and mirror files remain/i)).toBeInTheDocument();
  });
});

function browserSessions(count: number): AccountSession[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `browser-${i}`,
    client_name: i === 0 || i === count - 1 ? "Firefox in Zürich" : `Chrome ${i}`,
    provider: "password",
    current: i === 0,
    created_at: "2026-01-01T00:00:00Z",
    last_seen_at: "2026-01-01T00:00:00Z",
    expires_at: "2027-01-01T00:00:00Z"
  }));
}

function installationFixture(): NonNullable<ManagementOverview["installation_access"]>[number] {
  return { application_id: "registered-app", application_family_id: "reader-family", application_name: "Reader app", application_origin: "https://reader.example", icon: null, connector_id: "installation-connector", installation_id: "installation-11111111", device_kind: "app-runtime", created_at: "2026-01-01T12:00:00Z", create_collections: false, collection_id: "collection", collection_name: "Garden notes", sync: "cloud_copy", available: true, role: "owner", approved_optional_file_actions: [] };
}

function overviewFixture(): ManagementOverview {
  const now = new Date().toISOString();
  return {
    user: { id: "person", name: "Example Person", email: "person@example.com", login: null },
    subscription: {
      kind: "beta",
      profiles: ["beta_v1"],
      permanent: true,
      limits: {
        hosted_storage_bytes: 1_073_741_824,
        retained_file_bytes: 2_147_483_648,
        max_document_bytes: 2_097_152,
        max_single_file_bytes: 262_144_000,
        max_mirror_replicas_per_collection: 10,
        max_application_replicas_per_collection: 50,
        max_hosted_collections: 250,
        max_files_per_collection: 10_000,
        max_collection_member_seats: 10
      },
      usage: {
        hosted_collections: 1,
        live_content_bytes: 4_096,
        live_file_bytes: 10_485_760,
        live_storage_bytes: 10_489_856,
        retained_file_bytes: 2_097_152
      },
      reconciliation: { entitlement_revision: 1, provider_revision: 1 }
    },
    hosted_collections_available: true,
    collection_creation_available: true,
    collection_sharing_available: true,
    authentication: { provider: "github", registration: "closed" },
    connectors: [{ id: "computer", name: "Home computer", last_seen_at: now, created_at: now }],
    collections: [{
      id: "collection", connector_id: "computer", local_id: "local", connector_name: "Home computer",
      display_name: "Garden notes", spec_version: "1", enabled: true, contracts: [], last_seen_at: now
    }],
    hosted_collections: [],
    grants: [],
    pending_authorizations: []
  };
}

function applicationGrants(): ManagementOverview["grants"] {
  const now = new Date().toISOString();
  return ["grant-a", "grant-b"].map((id, index) => ({
    id,
    operations: ["read"],
    scope: { contracts: [], access: "full_collection" as const },
    created_at: now,
    revoked_at: null,
    revocation_status: "active" as const,
    reauthorization_required_at: null,
    reauthorization_reason: null,
    collection_id: index === 0 ? "collection" : "collection-two",
    collection_name: index === 0 ? "Garden notes" : "Research notes",
    collection_kind: "local" as const,
    application_id: "reading-list",
    application_name: "Reading list",
    distribution: "web" as const,
    homepage: "https://reading.example",
    project_url: null,
    application_origin: "https://reading.example",
    icon: null
  }));
}

function secondCollection(): ManagementOverview["collections"][number] {
  return {
    id: "collection-two", connector_id: "computer", local_id: "local-two", connector_name: "Home computer",
    display_name: "Research notes", spec_version: "1", enabled: true, contracts: [], last_seen_at: new Date().toISOString()
  };
}

function hostedCollection(): ManagementOverview["hosted_collections"][number] {
  return {
    id: "hosted",
    display_name: "Hosted research",
    template: "mdbase",
    provider_url: "https://storage.example",
    spec_version: "1",
    contracts: [],
    authority_state: "active",
    authority_epoch: 1,
    transferred_collection_id: null,
    created_at: new Date().toISOString(),
    access: {
      relationship: "owner",
      role: "owner",
      can_authorize_applications: true,
      can_manage_collection: true,
      can_rename_collection: true,
      can_delete_collection: true,
      can_manage_members: true
    },
    replicas: []
  };
}

function accountFixture(): AccountData {
  return {
    backend: "legacy",
    user: { id: "person", name: "Example Person", email: "person@example.com", login: null },
    authentication: {
      managed: true,
      current_provider: "password",
      available_providers: { github: false, google: false, password: true },
      identities: [],
      password: {
        configured: true,
        email: "person@example.com",
        current: true,
        change_available: true
      }
    },
    storage: {
      status: "available",
      total_content_bytes: 4_096,
      total_file_bytes: 10_485_760,
      total_storage_bytes: 10_489_856,
      total_stored_file_bytes: 12_582_912,
      total_records: 2,
      collections: [{
        id: "hosted",
        display_name: "Hosted research",
        usage: {
          collection_id: "hosted",
          record_count: 2,
          content_bytes: 4_096,
          max_records: 100_000,
          max_content_bytes: 1_073_741_824,
          max_document_bytes: 2_097_152,
          file_count: 2,
          file_bytes: 10_485_760,
          stored_file_bytes: 12_582_912,
          max_files: 10_000,
          max_file_bytes: 1_073_741_824,
          max_stored_file_bytes: 2_147_483_648,
          max_single_file_bytes: 262_144_000
        }
      }]
    },
    email_preferences: { announcements: true, product_updates: false },
    deletion: {
      available: true,
      unavailable_reason: null,
      owned_collections: 1,
      hosted_collections: 1,
      local_collections: 1,
      computers: 1,
      development_confirmation: true
    }
  };
}
