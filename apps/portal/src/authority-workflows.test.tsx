import { act, cleanup, fireEvent, render, screen, waitFor, within } from "./test/render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Pairing } from "./authority-workflows";
import { api, ApiError, type DevicePairing } from "./api";
vi.mock("./api", async importOriginal => ({...await importOriginal<typeof import("./api")>(),api:vi.fn()}));
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });
function preparedPairing(): DevicePairing {
  return { connector_name: "Reader", approved_at: null, installation_device: true, kind: "app-runtime",
    account_selection_confirmed: true, attested: true, fingerprint: "1234-5678", account_email: "owner@example.test",
    signed_in_account_email: "owner@example.test", app_origin: "https://reader.example", scope_only: true,
    collections: [{ collection_id: "work", display_name: "Work", role: "owner" }, { collection_id: "notes", display_name: "Notes", role: "owner" }] };
}
const collections = [...Array.from({length:160},(_,i)=>({collection_id:`collection-${i}`,display_name:`[test] Notes ${i}`,role:"owner"})),{collection_id:"named-new",display_name:"New collection",role:"owner"},{collection_id:"named-create",display_name:"create collection",role:"owner"}];
async function show(canCreate=true, selected="", hint=selected, prepared=true) {
  vi.mocked(api).mockClear();
  vi.mocked(api).mockResolvedValue({pairing:{connector_name:"Reader",approved_at:null,installation_device:true,kind:"app-runtime",...(prepared ? {account_selection_confirmed:true,attested:true} : {}),account_email:"test@example.test",app_origin:"https://reader.example",selected_collection_id:selected,collection_hint:hint,can_create_collection:canCreate,collections}});
  const view=render(<Pairing pairingId="pairing"/>);
  return {...view,picker:await screen.findByRole("listbox",{name:"Open in Reader"}),input:screen.getByRole("combobox",{name:"Open in Reader"})};
}
describe("approval collection chooser",()=>{
  it("expires an open decision at its deadline without offering consent or sending a mutation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-07T00:00:00Z"));
    vi.mocked(api).mockReset().mockResolvedValue({ pairing: { ...preparedPairing(), expires_at: "2026-11-07T00:00:02Z" } });
    try {
      render(<Pairing pairingId="pairing" />);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(screen.getByRole("heading", { name: /^Reader$/ })).toHaveFocus();
      expect(screen.getByRole("combobox", { name: "Open in Reader" })).toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(screen.getByText("This request has expired or was already answered.")).toBeInTheDocument();
      expect(screen.queryByRole("combobox", { name: "Open in Reader" })).not.toBeInTheDocument();
      expect(screen.queryByText(/expires.*ago/)).not.toBeInTheDocument();
      expect(vi.mocked(api).mock.calls.some(([, options]) => options?.method === "POST")).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it("drops an unconfirmed installation revocation when a different account opens a pairing", async () => {
    const first = { ...preparedPairing(), retained_collection_ids: ["work"] };
    const next = { ...first, connector_name: "Writer", account_email: "other@example.test", signed_in_account_email: "other@example.test" };
    vi.mocked(api).mockReset().mockImplementation(async path => ({ pairing: path.includes("second") ? next : first }));
    const view = render(<Pairing pairingId="first" />);
    fireEvent.click(await screen.findByText("Allow offline access to additional collections"));
    fireEvent.click(screen.getByRole("button", { name: "Revoke access" }));
    expect(screen.getByRole("group", { name: "Confirm revocation" })).toHaveTextContent("Work");
    view.rerender(<Pairing pairingId="second" />);
    await screen.findByRole("combobox", { name: "Open in Writer" });
    expect(screen.queryByRole("group", { name: "Confirm revocation" })).not.toBeInTheDocument();
    expect(vi.mocked(api).mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(0);
  });

  it.each([
    ["missing approval ID", null, "/oauth/authorize"],
    ["different origin", "original", "https://other.example/oauth/authorize?request_id=original"],
  ])("shows a handoff error for %s", async (_name, requestId, nativeUri) => {
    const pairing = { ...preparedPairing(), native_authorization_id: requestId };
    vi.mocked(api).mockReset().mockImplementation(async path =>
      path.endsWith("/approve") ? { native_authorization_uri: nativeUri } : { pairing });
    render(<Pairing pairingId="pairing" />);
    fireEvent.click(await screen.findByRole("option", { name: "Notes" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Reader" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The original app approval changed.");
    expect(vi.mocked(api).mock.calls.filter(([path]) => path.endsWith("/approve"))).toHaveLength(1);
  });

  it("shows the server's missing grant error and leaves the approval available for an explicit retry", async () => {
    const pairing = preparedPairing();
    vi.mocked(api).mockReset().mockImplementation(async path => {
      if (path.endsWith("/approve")) throw new ApiError(409, "The grant ID is missing.");
      return { pairing };
    });
    render(<Pairing pairingId="pairing" />);
    fireEvent.click(await screen.findByRole("option", { name: "Notes" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Reader" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The grant ID is missing.");
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(vi.mocked(api).mock.calls.filter(([path]) => path.endsWith("/approve"))).toHaveLength(1);
  });

  it("does not re-add revoked Work when approving Notes", async () => {
    let pairing = { ...preparedPairing(), retained_collection_ids: ["work"] };
    vi.mocked(api).mockReset().mockImplementation(async (path, options) => {
      if (options?.method === "POST") {
        if (path.endsWith("/remove-access")) pairing = { ...pairing, retained_collection_ids: [] };
        else if (path.endsWith("/approve")) pairing = { ...pairing, approved_at: "approved", selected_collection_id: "notes" };
        else throw new Error(`Unexpected mutation: ${path}`);
        return {};
      }
      return { pairing };
    });
    render(<Pairing pairingId="pairing" />);
    await screen.findByRole("option", { name: "Notes" });
    fireEvent.click(screen.getByText("Allow offline access to additional collections"));
    fireEvent.click(screen.getByRole("button", { name: "Revoke access" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Confirm revocation" })).getByRole("button", { name: "Revoke access" }));
    await waitFor(() => expect(screen.queryByRole("group", { name: "Confirm revocation" })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /^Work/ })).not.toBeChecked());
    fireEvent.click(screen.getByRole("option", { name: "Notes" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Reader" }));
    await screen.findByRole("heading", { name: "Reader can now use Notes" });
    const approvals = vi.mocked(api).mock.calls.filter(([path]) => path.endsWith("/approve"));
    expect(approvals).toHaveLength(1);
    expect(JSON.parse(String(approvals[0]![1]!.body))).toMatchObject({ collection_ids: ["notes"], selected_collection_id: "notes" });
  });

  it("reloads failed inspection after a successful approval without offering another approve", async () => {
    const pairing = preparedPairing();
    let approved = false, inspections = 0;
    let finish!: (value: { pairing: DevicePairing }) => void;
    vi.mocked(api).mockReset().mockImplementation(async (path, options) => {
      if (options?.method === "POST") { approved = true; return {}; }
      if (!approved) return { pairing };
      if (++inspections === 1) throw new ApiError(503, "Readback unavailable");
      return new Promise(resolve => { finish = resolve; });
    });
    render(<Pairing pairingId="pairing" />);
    fireEvent.click(await screen.findByRole("option", { name: "Notes" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Reader" }));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(screen.queryByRole("button", { name: "Open Reader" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    await act(async () => finish({ pairing: { ...pairing, approved_at: "approved", selected_collection_id: "notes" } }));
    await screen.findByRole("heading", { name: "Reader can now use Notes" });
    expect(vi.mocked(api).mock.calls.filter(([path]) => path.endsWith("/approve"))).toHaveLength(1);
  });

  it("surfaces other mdbase apps and MCP on an approved pairing receipt on managed environments", async () => {
    vi.stubGlobal("location", {
      href: "https://connect.mdbase.dev/pair/pairing",
      origin: "https://connect.mdbase.dev",
      pathname: "/pair/pairing",
      search: "",
      hash: "",
      replace: vi.fn(),
      assign: vi.fn()
    });
    vi.mocked(api).mockReset().mockResolvedValue({
      pairing: {
        ...preparedPairing(),
        app_origin: "https://reader.mdbase.dev",
        approved_at: "2026-01-01T00:00:00Z",
        selected_collection_id: "notes"
      }
    });
    try {
      render(<Pairing pairingId="pairing" />);
      const discovery = await screen.findByRole("region", { name: "Also works with Notes" });
      expect(within(discovery).getAllByRole("link", { name: /^Open / }).map((link) => link.getAttribute("href"))).toEqual([
        "https://editor.mdbase.dev/?collection=notes",
        "https://writer.mdbase.dev/?collection=notes",
        "https://journal.mdbase.dev/?collection=notes",
        "https://app.tasknotes.dev/?collection=notes"
      ]);
      expect(within(discovery).getByText("Claude, ChatGPT & Codex")).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("moves Cancel focus to the real approval target while denial is pending", async () => {
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    let finish!: () => void;
    vi.mocked(api).mockReset().mockImplementation(async (_path, options) => options?.method === "POST"
      ? new Promise(resolve => { finish = () => resolve({}); }) : { pairing: preparedPairing() });
    render(<Pairing pairingId="pairing" />);
    fireEvent.click(await screen.findByRole("option", { name: "Notes" }));
    const cancel = screen.getByRole("button", { name: "Cancel" });
    cancel.focus();
    fireEvent.click(cancel);
    expect(cancel).toBeDisabled();
    expect(document.querySelector(".approval-target")).toHaveFocus();
    await act(async () => finish());
    await screen.findByRole("heading", { name: "Sign-in cancelled" });
    expect(close).toHaveBeenCalledTimes(1);
  });
  it("refreshes shared collections on return without losing the person's selection", async () => {
    await show(true, "collection-5", "collection-5", false);
    const pairing = (await vi.mocked(api).mock.results[0]!.value).pairing;
    vi.mocked(api).mockResolvedValue({ pairing: { ...pairing, collections: [...collections, { collection_id: "shared", display_name: "Newly shared notes", role: "editor" }] } });
    fireEvent(window, new Event("focus"));
    expect(await screen.findByRole("option", { name: "Newly shared notes" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "[test] Notes 5" })).toHaveAttribute("aria-selected", "true");
    expect(vi.mocked(api).mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });

  it("refreshes on visibility change and stops listening after unmount", async () => {
    const view = await show(true, "", "", false);
    const pairing = (await vi.mocked(api).mock.results[0]!.value).pairing;
    vi.mocked(api).mockResolvedValue({ pairing: { ...pairing, collections: [...collections, { collection_id: "shared", display_name: "Newly shared notes", role: "editor" }] } });
    fireEvent(document, new Event("visibilitychange"));
    expect(await screen.findByRole("option", { name: "Newly shared notes" })).toBeInTheDocument();
    view.unmount();
    const calls = vi.mocked(api).mock.calls.length;
    fireEvent(window, new Event("focus"));
    fireEvent(document, new Event("visibilitychange"));
    expect(vi.mocked(api)).toHaveBeenCalledTimes(calls);
  });

  it("replaces the native select with one combobox/listbox and an explicit creation button",async()=>{
    const f=await show();
    expect(f.picker.parentElement?.querySelector("select")).toBeNull();
    expect(within(f.picker).getAllByRole("option")).toHaveLength(collections.length);
    expect(screen.getByRole("button",{name:"Create a new collection…"})).toBeInTheDocument();
    expect(screen.getByRole("option",{name:"New collection"})).toBeInTheDocument();
    expect(screen.getByRole("option",{name:"create collection"})).toBeInTheDocument();
    expect(within(f.picker).queryAllByRole("option",{selected:true})).toEqual([]);
    expect(screen.getByRole("button",{name:"Open Reader"})).toBeDisabled();
  });
  it("filters without Escape, auto-selection or approval and names the explicit choice",async()=>{
    const f=await show();f.input.focus();
    fireEvent.change(f.input,{target:{value:"notes 159"}});
    expect(within(f.picker).getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(f.input,{key:"Enter"});expect(within(f.picker).queryAllByRole("option",{selected:true})).toEqual([]);
    fireEvent.keyDown(f.input,{key:"ArrowDown"});expect(within(f.picker).queryAllByRole("option",{selected:true})).toEqual([]);
    fireEvent.keyDown(f.input,{key:"Enter"});
    expect(screen.getByRole("option",{name:"[test] Notes 159"})).toHaveAttribute("aria-selected","true");
    expect(screen.getByRole("button",{name:"Open Reader"})).toBeEnabled();
    expect(vi.mocked(api)).toHaveBeenCalledTimes(1);
  });
  it("does not preselect a collection hint on a fresh approval",async()=>{
    const f=await show(false,"","collection-8");
    expect(within(f.picker).queryAllByRole("option",{selected:true})).toEqual([]);
    expect(screen.getByRole("button",{name:"Open Reader"})).toBeDisabled();
    expect(screen.queryByRole("button",{name:"Create a new collection…"})).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option",{name:"[test] Notes 8"}));
    fireEvent.change(f.input,{target:{value:"notes 159"}});
    expect(screen.queryByRole("option",{name:"[test] Notes 8"})).not.toBeInTheDocument();
    expect(screen.getByRole("button",{name:"Open Reader"})).toBeEnabled();
    expect(vi.mocked(api)).toHaveBeenCalledTimes(1);
  });
  it("announces no matches and restores the catalog after clearing search",async()=>{
    const f=await show(false);fireEvent.change(f.input,{target:{value:"absent-name"}});
    expect(screen.getByRole("status")).toHaveTextContent("No collections match");fireEvent.change(f.input,{target:{value:""}});
    expect(within(f.picker).getAllByRole("option")).toHaveLength(collections.length);
  });
  it("keeps creation an explicit choice with its named approval and no mutation from selection",async()=>{
    await show();fireEvent.click(screen.getByRole("button",{name:"Create a new collection…"}));
    expect(screen.getByRole("button",{name:"Open Reader"})).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox",{name:"New collection name"}),{target:{value:"New notes"}});
    expect(screen.getByRole("button",{name:"Open Reader"})).toBeEnabled();
    expect(vi.mocked(api)).toHaveBeenCalledTimes(1);
  });
  it("opens directly on first-collection creation with a suggested name when an account has no collections", async () => {
    let selected = false, attested = false, approved = false;
    let created: { collection_id: string; display_name: string; completed: boolean } | null = null;
    let available: Array<{ collection_id: string; display_name: string; role: string }> = [];
    vi.mocked(api).mockReset().mockImplementation(async (path, options) => {
      if (options?.method === "POST") {
        if (path.endsWith("/select-account")) { selected = true; attested = true; return {}; }
        if (path.endsWith("/collections")) {
          const { display_name } = JSON.parse(String(options.body));
          created = { collection_id: "col-1", display_name, completed: true };
          available = [{ collection_id: "col-1", display_name, role: "owner" }];
          return { collection_id: "col-1" };
        }
        if (path.endsWith("/approve")) { approved = true; return {}; }
        throw new Error(`Unexpected mutation: ${path}`);
      }
      return {
        pairing: {
          connector_name: "TaskNotes", approved_at: approved ? "2026-12-06T00:00:00Z" : null,
          installation_device: true, kind: "app-runtime", account_selection_confirmed: selected,
          attested, fingerprint: attested ? "1234-5678" : null,
          signed_in_account_email: "new@example.test", account_email: selected ? "new@example.test" : null,
          app_origin: "https://app.tasknotes.dev", can_create_collection: true,
          creation: created, selected_collection_id: created?.collection_id ?? null, collections: available
        }
      };
    });
    render(<Pairing pairingId="first" />);
    expect(await screen.findByRole("heading", { name: "Create your first collection" })).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Open in TaskNotes" })).not.toBeInTheDocument();
    expect(screen.queryByRole("listbox", { name: "Open in TaskNotes" })).not.toBeInTheDocument();
    expect(screen.queryByText("No collections are available.")).not.toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: "Collection name" });
    expect(input).toHaveValue("Tasks");
    const submit = screen.getByRole("button", { name: "Create and open TaskNotes" });
    expect(submit).toBeEnabled();
    expect(vi.mocked(api).mock.calls.some(([, options]) => options?.method === "POST")).toBe(false);
    fireEvent.change(input, { target: { value: "   " } });
    expect(submit).toBeDisabled();
    fireEvent.change(input, { target: { value: "Tasks" } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    expect(await screen.findByRole("heading", { name: "TaskNotes can now use Tasks" })).toBeInTheDocument();
    expect(vi.mocked(api).mock.calls.filter(([, options]) => options?.method === "POST").map(([path]) => path.split("/").at(-1)))
      .toEqual(["select-account", "collections", "approve"]);
  });
  it("switches to the manual picker without preselecting if a collection is synced while on first-collection setup", async () => {
    let available: Array<{ collection_id: string; display_name: string; role: string }> = [];
    vi.mocked(api).mockReset().mockImplementation(async () => ({
      pairing: {
        connector_name: "TaskNotes", approved_at: null, installation_device: true, kind: "app-runtime",
        account_selection_confirmed: false, signed_in_account_email: "new@example.test",
        app_origin: "https://app.tasknotes.dev", can_create_collection: true, collections: available
      }
    }));
    render(<Pairing pairingId="first" />);
    expect(await screen.findByRole("heading", { name: "Create your first collection" })).toBeInTheDocument();
    available = [{ collection_id: "synced-1", display_name: "Obsidian Vault", role: "owner" }];
    fireEvent(window, new Event("focus"));
    const option = await screen.findByRole("option", { name: "Obsidian Vault" });
    expect(option).toHaveAttribute("aria-selected", "false");
    expect(screen.getByRole("button", { name: "Open TaskNotes" })).toBeDisabled();
    expect(vi.mocked(api).mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });
  it.each([["Australia/Melbourne", "Australia/Melbourne"], ["local", null]])("passes the browser time zone %s when creating in pairing", async (reported, expected) => {
    vi.mocked(api).mockReset().mockResolvedValue({ pairing: { ...preparedPairing(), can_create_collection: true } });
    render(<Pairing pairingId="pairing" />);
    const create = await screen.findByRole("button", { name: "Create a new collection…" });
    const zone = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
      .mockReturnValue({ timeZone: reported } as Intl.ResolvedDateTimeFormatOptions);
    try {
      fireEvent.click(create);
      fireEvent.change(screen.getByRole("textbox", { name: "New collection name" }), { target: { value: "New notes" } });
      fireEvent.click(screen.getByRole("button", { name: "Open Reader" }));
      await waitFor(() => expect(vi.mocked(api)).toHaveBeenCalledWith("/v1/pairing-requests/pairing/collections", {
        method: "POST", body: JSON.stringify({ display_name: "New notes", timezone: expected }),
      }));
    } finally {
      zone.mockRestore();
    }
  });
  it("shows markup-shaped application and collection names literally",async()=>{
    const app="<0/> <b>Planner</b>", name="<b>Notes</b> <1/>";
    vi.mocked(api).mockClear();
    vi.mocked(api).mockResolvedValue({pairing:{connector_name:app,approved_at:null,installation_device:true,kind:"app-runtime",account_selection_confirmed:true,attested:true,account_email:"test@example.test",app_origin:"https://planner.example",can_create_collection:false,collections:[{collection_id:"c",display_name:name,role:"owner"}]}});
    render(<Pairing pairingId="pairing"/>);
    expect(await screen.findByRole("heading",{name:app})).toBeInTheDocument();
    expect(screen.getByRole("combobox",{name:`Open in ${app}`})).toBeInTheDocument();
    expect(document.querySelector(".request-origin code")).toHaveTextContent("https://planner.example");
    fireEvent.click(screen.getByRole("option",{name}));
    expect(screen.getByText(/^Selected:/)).toHaveTextContent(`Selected: ${name}`);
  });
  it("shows backslash application and collection names literally",async()=>{
    const app=String.raw`C:\x41pps\u0042 Planner`, name=String.raw`Notes\x41 \u0042 a\\b`;
    vi.mocked(api).mockClear();
    vi.mocked(api).mockResolvedValue({pairing:{connector_name:app,approved_at:null,installation_device:true,kind:"app-runtime",account_selection_confirmed:true,attested:true,account_email:"test@example.test",app_origin:"https://planner.example",can_create_collection:false,collections:[{collection_id:"c",display_name:name,role:"owner"}]}});
    render(<Pairing pairingId="pairing"/>);
    fireEvent.click(await screen.findByRole("option",{name}));
    expect(screen.getByRole("button",{name:`Open ${app}`})).toHaveAccessibleDescription(expect.stringContaining(name));
  });
  async function privateChoice(native="native-request",extra:Partial<DevicePairing>={}) {
    vi.mocked(api).mockClear();
    vi.mocked(api).mockImplementation(async path=>String(path).endsWith("/approve") ? {ok:true} : {pairing:{
      connector_name:"Reader",approved_at:null,installation_device:true,kind:"app-runtime",account_selection_confirmed:true,attested:true,
      account_email:"test@example.test",fingerprint:"1234-5678-1234-5678",native_authorization_id:native||null,
      requested_create_collections:true,can_create_collection:true,
      collections:[{collection_id:"original-private",display_name:"[test] Original Private",role:"owner",kind:"private"}],...extra,
    }});
    render(<Pairing pairingId="pairing"/>);
    fireEvent.click(await screen.findByRole("option",{name:"[test] Original Private"}));
  }
  it("lists the optional Private file actions before approving them", async () => {
    await privateChoice("native-request", {private_file_actions:["add","move"]});
    expect(screen.getByText("Add new files")).toBeVisible();
    expect(screen.getByText("Move and rename files")).toBeVisible();
    expect(screen.queryByText("Delete files")).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"Open Reader"}));
    await waitFor(() => {
      const call = vi.mocked(api).mock.calls.find(([path]) => String(path).endsWith("/approve"));
      expect(JSON.parse(String(call?.[1]?.body ?? "{}")).private_file_actions).toEqual(["add","move"]);
    });
  });
  it("requires a fresh click when preparation reveals optional Private file actions", async () => {
    const choice={connector_name:"Reader",approved_at:null,installation_device:true,kind:"app-runtime",attested:true,
      fingerprint:"1234-5678-1234-5678",account_email:"test@example.test",signed_in_account_email:"test@example.test",
      return_url:"org.example.reader://signed-in",collections:[{collection_id:"original-private",display_name:"Private notes",role:"owner",kind:"private"}]};
    let confirmed=false;
    vi.mocked(api).mockClear();
    vi.mocked(api).mockImplementation(async path=>{
      if(String(path).endsWith("/select-account")){confirmed=true;return {ok:true};}
      if(String(path).endsWith("/approve"))return {ok:true};
      return {pairing:{...choice,account_selection_confirmed:confirmed,
        ...(confirmed ? {native_authorization_id:"native-request",private_file_actions:["add"]} : {})}};
    });
    render(<Pairing pairingId="pairing"/>);
    fireEvent.click(await screen.findByRole("option",{name:"Private notes"}));
    fireEvent.click(screen.getByRole("button",{name:"Open Reader"}));
    expect(await screen.findByText("Add new files")).toBeVisible();
    const approvals=()=>vi.mocked(api).mock.calls.filter(([path])=>String(path).endsWith("/approve"));
    expect(approvals()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button",{name:"Open Reader"}));
    await waitFor(()=>expect(approvals()).toHaveLength(1));
  });
  it("uses the SAME chooser/confirm for Private without creating or granting Hosted scopes",async()=>{
    await privateChoice();
    expect(screen.getByRole("option",{name:"[test] Original Private"})).toHaveAttribute("aria-selected","true");
    expect(screen.queryByText("Allow offline access to additional collections")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button",{name:"Open Reader"}));
    await waitFor(()=>expect(vi.mocked(api)).toHaveBeenCalledWith("/v1/pairing-requests/pairing/approve",expect.objectContaining({method:"POST"})));
    const approval=vi.mocked(api).mock.calls.find(([path])=>String(path).endsWith("/approve"))!;
    expect(JSON.parse(approval[1]!.body as string)).toEqual({fingerprint:"1234-5678-1234-5678",collection_ids:[],create_collections:false,selected_collection_id:"original-private",selected_collection_kind:"private"});
    expect(vi.mocked(api).mock.calls.some(([path])=>String(path).endsWith("/collections"))).toBe(false);
  });
  it("sends the person back to an app that must prepare while this page is in front (tasknotes-app#492)",async()=>{
    await privateChoice("",{return_url:"org.example.reader://signed-in"});
    expect(screen.getByRole("link",{name:"Continue in Reader"})).toHaveAttribute("href","org.example.reader://signed-in");
  });
  it("surfaces a failed Private preparation read and removes the incomplete return link", async () => {
    await privateChoice("", {return_url:"org.example.reader://signed-in"});
    vi.mocked(api).mockRejectedValue(new Error("Private approval unavailable"));
    await waitFor(() => expect(screen.getByText("Private approval unavailable")).toBeInTheDocument(), {timeout: 3000});
    expect(screen.queryByRole("link",{name:"Continue in Reader"})).not.toBeInTheDocument();
  });
  it("offers no way back once the app has prepared, or when the app gave none",async()=>{
    await privateChoice("native-request",{return_url:"org.example.reader://signed-in"});
    expect(screen.queryByRole("link",{name:"Continue in Reader"})).not.toBeInTheDocument();
  });
  it("without a return address only reports that the app is preparing",async()=>{
    await privateChoice("");
    expect(screen.queryByRole("link",{name:"Continue in Reader"})).not.toBeInTheDocument();
  });
  it("keeps the person's pick when the app opens the same approval page again (tasknotes-app#492)",async()=>{
    await privateChoice("native-request",{return_url:"org.example.reader://signed-in"});
    cleanup();
    render(<Pairing pairingId="pairing"/>);
    expect(await screen.findByRole("option",{name:"[test] Original Private"})).toHaveAttribute("aria-selected","true");
    expect(screen.getByRole("button",{name:"Open Reader"})).toBeEnabled();
  });
  it("forgets an unapproved pick on reload when the app gave no way back",async()=>{
    await privateChoice("native-request");
    cleanup();
    render(<Pairing pairingId="pairing"/>);
    expect(await screen.findByRole("option",{name:"[test] Original Private"})).toHaveAttribute("aria-selected","false");
  });
  it("does not hold the page waiting for an app the person has to go back to first (tasknotes-app#492)",async()=>{
    let confirmed=false;
    vi.mocked(api).mockClear();
    vi.mocked(api).mockImplementation(async path=>{
      if(String(path).endsWith("/select-account")){confirmed=true;return {ok:true};}
      if(String(path).endsWith("/approve"))return {ok:true};
      return {pairing:{connector_name:"Reader",approved_at:null,installation_device:true,kind:"app-runtime",account_selection_confirmed:confirmed,attested:false,
        account_email:"test@example.test",signed_in_account_email:"test@example.test",return_url:"org.example.reader://signed-in",
        collections:[{collection_id:"original-private",display_name:"[test] Original Private",role:"owner",kind:"private"}]}};
    });
    render(<Pairing pairingId="pairing"/>);
    fireEvent.click(await screen.findByRole("option",{name:"[test] Original Private"}));
    fireEvent.click(screen.getByRole("button",{name:"Open Reader"}));
    expect(await screen.findByRole("link",{name:"Continue in Reader"})).toHaveAttribute("href","org.example.reader://signed-in");
    expect(screen.getAllByRole("status")[0]).toHaveTextContent("Continue in Reader to finish. This page opens again when it's ready.");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/couldn't prepare/)).not.toBeInTheDocument();
    expect(vi.mocked(api).mock.calls.some(([path])=>String(path).endsWith("/approve"))).toBe(false);
  });
  it("does not approve Private from catalog metadata before its signed companion is prepared",async()=>{
    await privateChoice("");
    expect(screen.getByRole("status")).toHaveTextContent("Preparing Reader");
    fireEvent.click(screen.getByRole("button",{name:"Open Reader"}));
    await waitFor(() => expect(screen.getByRole("button",{name:"Approving…"})).toBeDisabled());
    expect(vi.mocked(api).mock.calls.some(([,options])=>options?.method==="POST")).toBe(false);
  });
});
describe("a sign-in started with another account",()=>{
  const foreign = () => new ApiError(403,"This sign-in was started with a different mdbase account. Switch back to that account to continue.","installation_account_changed");
  it("says what happened and cancels it, so the app stops waiting", async () => {
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    vi.mocked(api).mockReset().mockImplementation(async (_path, options) => {
      if (options?.method === "POST") return { ok: true };
      throw foreign();
    });
    render(<Pairing pairingId="pairing"/>);
    await screen.findByRole("heading",{name:"Signed in to a different account"});
    expect(screen.getByText(/started with a different mdbase account\. To continue, switch back to that account/)).toBeInTheDocument();
    expect(screen.queryByRole("button",{name:"Try again"})).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button",{name:"Cancel sign-in"}));
    await screen.findByRole("heading",{name:"Sign-in cancelled"});
    expect(vi.mocked(api)).toHaveBeenCalledWith("/v1/pairing-requests/pairing/deny",{method:"POST"});
    expect(close).toHaveBeenCalled();
  });
  it("loads the request again once the browser is back on the original account", async () => {
    let switched = false;
    vi.mocked(api).mockReset().mockImplementation(async () => { if (!switched) throw foreign(); return { pairing: preparedPairing() }; });
    render(<Pairing pairingId="pairing"/>);
    await screen.findByRole("heading",{name:"Signed in to a different account"});
    switched = true;
    fireEvent.click(screen.getByRole("button",{name:"Check again"}));
    await screen.findByRole("combobox",{name:"Open in Reader"});
    expect(vi.mocked(api).mock.calls.some(([,options])=>options?.method==="POST")).toBe(false);
  });
  it("keeps the explanation when only the original account may cancel", async () => {
    vi.mocked(api).mockReset().mockImplementation(async () => { throw foreign(); });
    render(<Pairing pairingId="pairing"/>);
    await screen.findByRole("heading",{name:"Signed in to a different account"});
    fireEvent.click(screen.getByRole("button",{name:"Cancel sign-in"}));
    await screen.findByText("This sign-in was started with a different mdbase account. Switch back to that account to continue.");
    expect(screen.getByRole("heading",{name:"Signed in to a different account"})).toBeInTheDocument();
  });
});
