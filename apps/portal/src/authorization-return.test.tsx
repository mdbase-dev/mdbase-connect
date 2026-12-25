import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { capabilityOperations } from "@mdbase-dev/connect-protocol";
import { api, ApiError } from "./api";
import { Authorization } from "./authorization-view";
import { MAX_TIMEOUT_MS, scheduleAtDeadline } from "./portal-model";
import { fireEvent, render, screen } from "./test/render";

vi.mock("./api", async original => ({ ...await original<typeof import("./api")>(), api: vi.fn() }));

const requestId = "11111111-1111-4111-8111-111111111111";
const callback = "https://app.example/auth/mdbase/callback?code=code_1&state=state_1";
const replace = vi.fn();
const statusCalls = () => vi.mocked(api).mock.calls.filter(([path]) => path.endsWith("/status")).length;

/** A Private approval completes on the pairing page, so this page first loads a
 * request that is no longer pending: its detail is gone and only status knows. */
function answered(status: { status: "approved" | "denied"; redirect_uri?: string }, order: { detailFirst: boolean }) {
  let release!: () => void;
  const first = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(api).mockImplementation(async path => {
    if (path.endsWith("/status")) {
      if (order.detailFirst) await first;
      setTimeout(() => release());
      return status;
    }
    if (!order.detailFirst) await first;
    setTimeout(() => release());
    throw new ApiError(404, "Authorization request not found.");
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  replace.mockReset();
  vi.mocked(api).mockReset();
  vi.stubGlobal("location", { ...location, replace });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("expires a pending request locally and a stale pending poll cannot reopen it", async () => {
  vi.setSystemTime(new Date("2026-11-07T00:00:00Z"));
  vi.mocked(api).mockImplementation(async path => path.endsWith("/status") ? { status: "pending" } : {
    authorization: { id: requestId, application_name: "Reader", expires_at: "2026-11-07T00:00:02Z", requested_operations: [], requirements: { contracts: [], access: "full_collection" }, provisions: { type_packs: [] } },
    collections: [], unavailable_connectors: []
  });
  render(<Authorization requestId={requestId} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.queryByText("This request has expired or was already answered.")).not.toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(screen.getByText("This request has expired or was already answered.")).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(screen.getByText("This request has expired or was already answered.")).toBeInTheDocument();
  expect(screen.queryByText(/expires.*ago/)).not.toBeInTheDocument();
});

it("names the signed-in account beside a pending request, and works without it", async () => {
  vi.setSystemTime(new Date("2026-11-07T00:00:00Z"));
  let known = true;
  vi.mocked(api).mockImplementation(async path => {
    if (path.startsWith("/v1/me")) { if (known) return { user: { name: "Maya Chen", email: "maya@chen.example" } }; throw new ApiError(503, "Unavailable"); }
    return path.endsWith("/status") ? { status: "pending" } : {
      authorization: { id: requestId, application_name: "Reader", expires_at: "2026-11-07T00:10:00Z", requested_operations: [], requirements: { contracts: [], access: "full_collection" }, provisions: { type_packs: [] } },
      collections: [], unavailable_connectors: []
    };
  });
  const view = render(<Authorization requestId={requestId} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByText("Account: maya@chen.example")).toBeInTheDocument();
  view.unmount();
  known = false;
  render(<Authorization requestId={requestId} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.queryByText(/^Account:/)).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Reader" })).toBeInTheDocument();
});

it("does not overflow setTimeout or expire immediately for a far-future deadline", async () => {
  vi.setSystemTime(new Date("2026-11-26T22:00:00Z"));
  const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
  vi.mocked(api).mockImplementation(async path => path.endsWith("/status") ? { status: "pending" } : {
    authorization: { id: requestId, application_name: "Reader", expires_at: "2099-08-01T00:00:00.000Z", requested_operations: [], requirements: { contracts: [], access: "full_collection" }, provisions: { type_packs: [] } },
    collections: [], unavailable_connectors: []
  });
  render(<Authorization requestId={requestId} />);
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(screen.getByRole("heading", { name: "Reader", level: 1 })).toBeInTheDocument();
  expect(screen.queryByText("This request has expired or was already answered.")).not.toBeInTheDocument();
  for (const [, delay] of setTimeoutSpy.mock.calls) {
    if (typeof delay === "number") {
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(MAX_TIMEOUT_MS);
    }
  }
});

it("chunks deadlines beyond the 32-bit setTimeout limit and honors cancellation", () => {
  vi.setSystemTime(new Date("2026-11-26T22:00:00Z"));
  const fired = vi.fn();
  const cancel = scheduleAtDeadline(Date.now() + MAX_TIMEOUT_MS + 5_000, fired);
  vi.advanceTimersByTime(MAX_TIMEOUT_MS);
  expect(fired).not.toHaveBeenCalled();
  vi.advanceTimersByTime(4_999);
  expect(fired).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(fired).toHaveBeenCalledTimes(1);
  cancel?.();

  const cancelled = vi.fn();
  const stop = scheduleAtDeadline(Date.now() + MAX_TIMEOUT_MS + 5_000, cancelled);
  vi.advanceTimersByTime(MAX_TIMEOUT_MS);
  stop?.();
  vi.advanceTimersByTime(10_000);
  expect(cancelled).not.toHaveBeenCalled();

  expect(scheduleAtDeadline(Number.NaN, cancelled)).toBeUndefined();
  expect(scheduleAtDeadline(Number.POSITIVE_INFINITY, cancelled)).toBeUndefined();
});

for (const detailFirst of [true, false]) it(`hands an already approved request back to the app (detail 404 ${detailFirst ? "first" : "last"})`, async () => {
  answered({ status: "approved", redirect_uri: callback }, { detailFirst });
  render(<Authorization requestId={requestId} />);
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(screen.queryByText("This request has expired or was already answered.")).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Access approved" })).toBeInTheDocument();
  expect(screen.getByText(/Returning to/)).toBeInTheDocument();
  expect(screen.queryByText("Your approved collection and permissions will follow you back.")).not.toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(3_000));
  expect(replace).toHaveBeenCalledExactlyOnceWith(callback);
});

it("stops asking for new authorization codes once it holds the return", async () => {
  answered({ status: "approved", redirect_uri: callback }, { detailFirst: false });
  render(<Authorization requestId={requestId} />);
  await act(() => vi.advanceTimersByTimeAsync(100));
  const calls = statusCalls();
  await act(() => vi.advanceTimersByTimeAsync(2_500));
  expect(statusCalls()).toBe(calls);
});

it("returns a request denied elsewhere without a countdown", async () => {
  answered({ status: "denied", redirect_uri: callback }, { detailFirst: true });
  render(<Authorization requestId={requestId} />);
  await act(() => vi.advanceTimersByTimeAsync(100));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(replace).toHaveBeenCalledExactlyOnceWith(callback);
});

it("keeps an expired request expired", async () => {
  vi.mocked(api).mockRejectedValue(new ApiError(404, "Authorization request expired or was not found."));
  render(<Authorization requestId={requestId} />);
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(screen.getByText("This request has expired or was already answered.")).toBeInTheDocument();
  expect(replace).not.toHaveBeenCalled();
});

it("hides legacy desktop continuation for next accounts even when continue_in_desktop is set", async () => {
  vi.setSystemTime(new Date("2026-11-07T00:00:00Z"));
  vi.stubGlobal("location", {
    ...location,
    href: `https://connect.example/authorize/${requestId}?continue_in_desktop=1`,
    search: "?continue_in_desktop=1",
    replace
  });
  vi.mocked(api).mockImplementation(async path => path.endsWith("/status") ? { status: "pending" } : {
    authorization: {
      id: requestId,
      application_name: "mdbase",
      account_backend: "next",
      expires_at: "2026-11-07T00:10:00Z",
      requested_operations: capabilityOperations("collection.read"),
      requirements: {
        contracts: [],
        access: "full_collection",
        capabilities: { contract_version: 2, required: ["collection.read"], optional: [] },
        files: { required: ["list", "read"], scope: { kind: "collection" } }
      },
      provisions: { type_packs: [] }
    },
    collection_creation_available: true,
    collections: [],
    unavailable_connectors: []
  });
  render(<Authorization requestId={requestId} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.queryByText("Use a folder on this computer")).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Use a local folder" })).not.toBeInTheDocument();
  expect(screen.queryByText(/Waiting for mdbase Connect/)).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Create your first collection" })).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Collection name" })).toHaveValue("Notes");
  expect(screen.getByRole("button", { name: "Create and review access" })).toBeEnabled();
  expect(screen.getByRole("link", { name: "mdbase Desktop" })).toHaveAttribute("href", "https://mdbase.dev/downloads/");
});

it("pre-fills a sensible first collection name and advances straight to review in one click", async () => {
  vi.setSystemTime(new Date("2026-11-07T00:00:00Z"));
  const created = { id: "col-first", display_name: "Tasks" };
  const posts: Array<{ path: string; body: unknown }> = [];
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path === "/v1/me") return { user: { id: "owner" } };
    if (path === "/v1/account/collections") {
      posts.push({ path, body: JSON.parse(String(options?.body)) });
      return { collection: created };
    }
    if (path.endsWith("/status")) return { status: "pending" };
    return {
      authorization: {
        id: requestId,
        application_name: "TaskNotes",
        account_backend: "next",
        expires_at: "2026-11-07T00:10:00Z",
        requested_operations: capabilityOperations("collection.read"),
        requirements: {
          contracts: [],
          access: "full_collection",
          capabilities: { contract_version: 2, required: ["collection.read"], optional: [] },
          files: { required: ["list", "read"], scope: { kind: "collection" } }
        },
        provisions: { type_packs: [] },
        notifications: { criteria: [] }
      },
      collection_creation_available: true,
      collections: [],
      unavailable_connectors: []
    };
  });
  render(<Authorization requestId={requestId} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByRole("heading", { name: "Create your first collection" })).toBeInTheDocument();
  expect(screen.queryByText("Choose another way")).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Collection name" })).toHaveValue("Tasks");
  const createButton = screen.getByRole("button", { name: "Create and review access" });
  expect(createButton).toBeEnabled();
  expect(posts).toEqual([]);
  fireEvent.click(createButton);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(posts).toHaveLength(1);
  expect(posts[0]!.body).toMatchObject({ display_name: "Tasks" });
  expect(screen.getByRole("button", { name: "Allow access" })).toBeEnabled();
  expect(screen.getByText("TaskNotes can use Tasks until you revoke access in mdbase Connect.")).toBeInTheDocument();
});

it("can cancel a refused saved creation and submit a fresh request from approval", async () => {
  const account = "owner";
  const key = `mdbase.connect.collection-creation:${account}`;
  const staleId = crypto.randomUUID();
  localStorage.setItem(key, JSON.stringify({ accountId: account, requestId: staleId, displayName: "Old", timezone: null }));
  const submissions: Array<{ request_id: string; display_name: string }> = [];
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path === "/v1/me") return { user: { id: account } };
    if (path === "/v1/account/collections") {
      submissions.push(JSON.parse(String(options?.body)));
      throw new ApiError(409, "Collection unavailable.");
    }
    if (path.endsWith("/status")) return { status: "pending" };
    return {
      authorization: { id: requestId, application_name: "Reader", expires_at: "2099-08-01T00:00:00Z",
        requested_operations: capabilityOperations("collection.read"),
        requirements: { contracts: [], access: "full_collection", capabilities: { contract_version: 2, required: ["collection.read"], optional: [] } },
        provisions: { type_packs: [] } },
      collection_creation_available: true, collections: [], unavailable_connectors: []
    };
  });
  try {
    render(<Authorization requestId={requestId} />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    for (const name of ["Different", "Fresh"]) {
      fireEvent.change(screen.getByRole("textbox", { name: "Collection name" }), { target: { value: name } });
      fireEvent.click(screen.getByRole("button", { name: "Create and review access" }));
      await act(() => vi.advanceTimersByTimeAsync(0));
      if (name === "Different") {
        expect(submissions).toHaveLength(0);
        expect(screen.getByRole("textbox", { name: "Collection name" })).toHaveValue("Old");
        fireEvent.click(screen.getByRole("button", { name: "Retry creation" }));
        await act(() => vi.advanceTimersByTimeAsync(0));
      }
      expect(screen.getByRole("alert")).toHaveTextContent("Collection unavailable.");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    }
    expect(submissions.map(post => post.display_name)).toEqual(["Old", "Fresh"]);
    expect(submissions[0].request_id).toBe(staleId);
    expect(submissions[1].request_id).not.toBe(staleId);
    expect(localStorage.getItem(key)).toBeNull();
  } finally { localStorage.removeItem(key); }
});

it("keeps legacy desktop continuation available for legacy accounts", async () => {
  vi.setSystemTime(new Date("2026-11-07T00:00:00Z"));
  vi.mocked(api).mockImplementation(async path => path.endsWith("/status") ? { status: "pending" } : {
    authorization: {
      id: requestId,
      application_name: "mdbase",
      account_backend: "legacy",
      expires_at: "2026-11-07T00:10:00Z",
      requested_operations: ["describe", "query"],
      requirements: { contracts: [], access: "full_collection" },
      provisions: { type_packs: [] }
    },
    collection_creation_available: false,
    collections: [],
    unavailable_connectors: []
  });
  render(<Authorization requestId={requestId} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByRole("link", { name: "Use a local folder" })).toHaveAttribute(
    "href",
    `mdbase-connect://authorize?request_id=${requestId}`
  );
});
