import { act, render, screen, waitFor, within } from "./test/render";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagementOverview } from "@mdbase/connect-management";
import { ConnectApp } from "./ConnectApp";
import {
  CollectionExportUnavailableError,
  type CollectionExportProgress,
  type PortalExportOptions
} from "./collection-export";

const { exportSpy, downloadSpy } = vi.hoisted(() => ({
  exportSpy: vi.fn(),
  downloadSpy: vi.fn()
}));

vi.mock("./collection-export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./collection-export")>();
  return {
    ...actual,
    exportCollectionAsZip: exportSpy,
    triggerZipDownload: downloadSpy
  };
});

let overview: ManagementOverview;

function baseOverview(): ManagementOverview {
  return {
    user: { id: "user-1", name: "Owner", email: "owner@example.test", login: null },
    subscription: null,
    authentication: { provider: "password", registration: "open" },
    connectors: [
      {
        id: "comp-online",
        name: "Work Laptop",
        last_seen_at: new Date().toISOString(),
        created_at: "2026-01-01T00:00:00Z"
      },
      {
        id: "comp-offline",
        name: "Home Desktop",
        last_seen_at: "2026-01-01T00:00:00Z",
        created_at: "2026-01-01T00:00:00Z"
      }
    ],
    collections: [],
    hosted_collections: [],
    native_collections: [],
    grants: [],
    pending_authorizations: []
  };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  overview = baseOverview();
  exportSpy.mockReset();
  downloadSpy.mockReset();
  downloadSpy.mockImplementation(() => undefined);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/ui-configuration") return Response.json({ editor_url: "https://editor.example.test" });
    if (path === "/v1/account/sessions") return Response.json({ sessions: [] });
    return Response.json(overview);
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Portal collection zip export UI", () => {
  it("exports an owned Cloud copy collection from the Collections row menu and Overview settings, and hides Export for members", async () => {
    history.replaceState(null, "", "/collections");
    overview.native_collections = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        display_name: "Cloud Notes",
        sync: "cloud_copy",
        computer_ids: [],
        access: { relationship: "owner", role: "owner", can_manage_members: true }
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        display_name: "Shared Team Notes",
        sync: "cloud_copy",
        computer_ids: [],
        access: { relationship: "member", role: "editor", can_manage_members: false }
      }
    ];
    let resolveExport!: (value: { bytes: Uint8Array; filename: string; fileCount: number }) => void;
    let emitProgress: ((progress: CollectionExportProgress) => void) | undefined;
    exportSpy.mockImplementation((options: PortalExportOptions) => {
      emitProgress = options.onProgress;
      return new Promise((resolve) => {
        resolveExport = resolve;
      });
    });

    const user = userEvent.setup();
    render(<ConnectApp />);
    await screen.findByText("Cloud Notes");

    // Non-owner does not see Export as zip.
    await user.click(screen.getByRole("button", { name: "Actions for Shared Team Notes" }));
    expect(screen.queryByRole("menuitem", { name: "Export as zip" })).not.toBeInTheDocument();

    // Owner triggers Export as zip from the row menu.
    await user.click(screen.getByRole("button", { name: "Actions for Cloud Notes" }));
    await user.click(screen.getByRole("menuitem", { name: "Export as zip" }));

    const dialog = await screen.findByRole("dialog", { name: "Export Cloud Notes" });
    expect(within(dialog).getByRole("status")).toHaveTextContent("Connecting to collection…");
    expect(exportSpy).toHaveBeenCalledWith(expect.objectContaining({
      collectionId: "11111111-1111-4111-8111-111111111111",
      collectionName: "Cloud Notes",
      mode: "cloud_copy"
    }));

    act(() => {
      emitProgress?.({ phase: "reading_files", completed: 2, total: 5 });
    });
    expect(within(dialog).getByRole("status")).toHaveTextContent("Reading files (2 of 5)…");

    act(() => {
      emitProgress?.({ phase: "building_zip", files: 5 });
    });
    expect(within(dialog).getByRole("status")).toHaveTextContent("Building zip archive…");

    const zipBytes = new Uint8Array([0x50, 0x4b, 0x05, 0x06]);
    act(() => {
      resolveExport({ bytes: zipBytes, filename: "Cloud Notes.zip", fileCount: 5 });
    });

    await waitFor(() => expect(downloadSpy).toHaveBeenCalledWith(zipBytes, "Cloud Notes.zip"));
    await screen.findByText("Exported Cloud Notes.zip");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Export Cloud Notes" })).not.toBeInTheDocument());
  });

  it("shows Export as zip in Collection settings on Overview for owned collections and hides it for members", async () => {
    history.replaceState(null, "", "/?collection=11111111-1111-4111-8111-111111111111");
    overview.native_collections = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        display_name: "Cloud Notes",
        sync: "cloud_copy",
        computer_ids: [],
        access: { relationship: "owner", role: "owner", can_manage_members: true }
      }
    ];
    exportSpy.mockResolvedValue({ bytes: new Uint8Array([1, 2]), filename: "Cloud Notes.zip", fileCount: 1 });

    const user = userEvent.setup();
    render(<ConnectApp />);
    const button = await screen.findByRole("button", { name: "Export as zip" });
    await user.click(button);
    await waitFor(() => expect(downloadSpy).toHaveBeenCalledWith(new Uint8Array([1, 2]), "Cloud Notes.zip"));
  });

  it("exports an online Private collection and shows the portal's offline/disconnected state for offline Private collections", async () => {
    history.replaceState(null, "", "/collections");
    overview.native_collections = [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        display_name: "Private Online",
        sync: "private",
        computer_ids: ["comp-online"],
        access: { relationship: "owner", role: "owner", can_manage_members: false }
      },
      {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        display_name: "Private Offline",
        sync: "private",
        computer_ids: ["comp-offline"],
        access: { relationship: "owner", role: "owner", can_manage_members: false }
      },
      {
        id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        display_name: "Private Detached",
        sync: "private",
        computer_ids: [],
        access: { relationship: "owner", role: "owner", can_manage_members: false }
      }
    ];
    exportSpy.mockResolvedValue({ bytes: new Uint8Array([9]), filename: "Private Online.zip", fileCount: 3 });

    const user = userEvent.setup();
    render(<ConnectApp />);
    await screen.findByText("Private Online");

    // Online Private collection exports directly.
    await user.click(screen.getByRole("button", { name: "Actions for Private Online" }));
    await user.click(screen.getByRole("menuitem", { name: "Export as zip" }));
    await waitFor(() => expect(exportSpy).toHaveBeenCalledWith(expect.objectContaining({
      collectionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      mode: "private"
    })));
    await waitFor(() => expect(downloadSpy).toHaveBeenCalledWith(new Uint8Array([9]), "Private Online.zip"));

    // Offline Private collection shows the portal's offline explanation without calling export.
    exportSpy.mockClear();
    await user.click(screen.getByRole("button", { name: "Actions for Private Offline" }));
    await user.click(screen.getByRole("menuitem", { name: "Export as zip" }));
    const offlineDialog = await screen.findByRole("dialog", { name: "Export Private Offline" });
    expect(offlineDialog).toHaveTextContent("Open desktop app on Home Desktop to make this collection available.");
    expect(within(offlineDialog).getByRole("link", { name: "Open desktop app" })).toBeInTheDocument();
    expect(exportSpy).not.toHaveBeenCalled();
    await user.click(within(offlineDialog).getByRole("button", { name: "Cancel" }));

    // Detached Private collection (no computer connected) shows the Private encryption explanation.
    await user.click(screen.getByRole("button", { name: "Actions for Private Detached" }));
    await user.click(screen.getByRole("menuitem", { name: "Export as zip" }));
    const detachedDialog = await screen.findByRole("dialog", { name: "Export Private Detached" });
    expect(detachedDialog).toHaveTextContent("Private collections stay encrypted on your computers.");
    expect(within(detachedDialog).getByRole("link", { name: "Open desktop app" })).toBeInTheDocument();
    expect(exportSpy).not.toHaveBeenCalled();
  });

  it("exports an online Local collection using its local_id and explains paused Local collections", async () => {
    history.replaceState(null, "", "/collections");
    overview.collections = [
      {
        id: "row-local-online",
        connector_id: "comp-online",
        local_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        connector_name: "Work Laptop",
        display_name: "Local Active",
        spec_version: "0.2.1",
        enabled: true,
        contracts: [],
        last_seen_at: new Date().toISOString()
      },
      {
        id: "row-local-paused",
        connector_id: "comp-online",
        local_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        connector_name: "Work Laptop",
        display_name: "Local Paused",
        spec_version: "0.2.1",
        enabled: false,
        contracts: [],
        last_seen_at: new Date().toISOString()
      }
    ];
    exportSpy.mockResolvedValue({ bytes: new Uint8Array([7]), filename: "Local Active.zip", fileCount: 2 });

    const user = userEvent.setup();
    render(<ConnectApp />);
    await screen.findByText("Local Active");

    await user.click(screen.getByRole("button", { name: "Actions for Local Active" }));
    await user.click(screen.getByRole("menuitem", { name: "Export as zip" }));
    await waitFor(() => expect(exportSpy).toHaveBeenCalledWith(expect.objectContaining({
      collectionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      collectionName: "Local Active",
      mode: "local"
    })));
    await waitFor(() => expect(downloadSpy).toHaveBeenCalledWith(new Uint8Array([7]), "Local Active.zip"));

    exportSpy.mockClear();
    await user.click(screen.getByRole("button", { name: "Actions for Local Paused" }));
    await user.click(screen.getByRole("menuitem", { name: "Export as zip" }));
    const pausedDialog = await screen.findByRole("dialog", { name: "Export Local Paused" });
    expect(pausedDialog).toHaveTextContent("Access to this collection is paused on its computer.");
    expect(exportSpy).not.toHaveBeenCalled();
  });

  it("aborts in-flight export on Cancel and retries after an unavailable error", async () => {
    history.replaceState(null, "", "/?collection=11111111-1111-4111-8111-111111111111");
    overview.native_collections = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        display_name: "Private Vault",
        sync: "private",
        computer_ids: ["comp-online"],
        access: { relationship: "owner", role: "owner", can_manage_members: false }
      }
    ];
    let capturedSignal: AbortSignal | undefined;
    exportSpy
      .mockImplementationOnce((options) => {
        capturedSignal = options.signal;
        return new Promise(() => undefined);
      })
      .mockRejectedValueOnce(new CollectionExportUnavailableError("device_offline", "Offline"))
      .mockResolvedValueOnce({ bytes: new Uint8Array([5]), filename: "Private Vault.zip", fileCount: 1 });

    const user = userEvent.setup();
    render(<ConnectApp />);

    // First attempt: cancel while running.
    await user.click(await screen.findByRole("button", { name: "Export as zip" }));
    const dialog = await screen.findByRole("dialog", { name: "Export Private Vault" });
    await waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(capturedSignal?.aborted).toBe(true);
    expect(downloadSpy).not.toHaveBeenCalled();

    // Second attempt: runtime reports device offline, then Try again succeeds.
    await user.click(screen.getByRole("button", { name: "Export as zip" }));
    const retryDialog = await screen.findByRole("dialog", { name: "Export Private Vault" });
    await within(retryDialog).findByText(/computer holding this collection is offline/i);
    await user.click(within(retryDialog).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(downloadSpy).toHaveBeenCalledWith(new Uint8Array([5]), "Private Vault.zip"));
  });
});
