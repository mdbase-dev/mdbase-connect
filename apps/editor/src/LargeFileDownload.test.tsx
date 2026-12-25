import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "./test/locale";
import type { CollectionFile, CollectionGateway } from "./model";
import { FileAssetStore } from "./file-asset-store";
import { FileWorkspace } from "./FileViewer";
import { DOWNLOAD_URL_LIFETIME_MS, MAX_BLOB_DOWNLOAD_BYTES } from "./LargeFileDownload";

const previewLimit = 64 * 1024 * 1024;
const selected: CollectionFile = {
  fileId: "file-id", path: "attachments/report.bin", revision: "r1",
  contentDigest: "sha256:00", size: previewLimit + 1, mediaClass: "other", modifiedAt: ""
};

type Download = CollectionGateway["downloadFile"];
async function workspace(file: CollectionFile, downloadFile: Download) {
  const readFile = vi.fn(async () => new Blob(["preview"]));
  const asset = await new FileAssetStore({ readFile }).load(file);
  const view = render(<FileWorkspace gateway={{ downloadFile }} file={file} asset={asset} onBack={() => {}} onRetry={() => {}} />);
  return { ...view, readFile };
}

function picker() {
  const target = { write: vi.fn(async (_: Uint8Array) => {}), close: vi.fn(async () => {}), abort: vi.fn(async () => {}) };
  const open = vi.fn(async () => ({ createWritable: async () => target }));
  vi.stubGlobal("showSaveFilePicker", open);
  return { target, open };
}

/** Writes `chunks`, then resolves when the test calls `finish` and rejects when the caller aborts. */
function pausedDownload(chunks: Uint8Array[]) {
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  let signal!: AbortSignal;
  const download = vi.fn<Download>(async (_file, write, options) => {
    signal = options.signal!;
    for (const chunk of chunks) await write(chunk);
    await new Promise<void>((resolve, reject) => {
      void finished.then(resolve);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  return { download, finish, signal: () => signal };
}

let created: string[];
let revoked: string[];
let blobs: Blob[];
let clicks: HTMLAnchorElement[];
beforeEach(() => {
  created = []; revoked = []; blobs = []; clicks = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation(blob => {
    blobs.push(blob as Blob);
    const url = `blob:download-${created.length}`;
    created.push(url);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(url => { revoked.push(url); });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { clicks.push(this); });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("keeps the original preview at exactly 64 MiB", async () => {
  const download = vi.fn();
  const { readFile } = await workspace({ ...selected, size: previewLimit }, download);
  expect(screen.getByRole("link", { name: "Open original" })).toBeVisible();
  expect(readFile).toHaveBeenCalledOnce();
  expect(download).not.toHaveBeenCalled();
});

it("streams one byte above the preview limit into the picked file and commits only after verification", async () => {
  const { target, open } = picker();
  const paused = pausedDownload([Uint8Array.of(1), Uint8Array.of(2)]);
  const { readFile } = await workspace(selected, paused.download);
  expect(readFile).not.toHaveBeenCalled();
  expect(paused.download).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  expect(open).toHaveBeenCalledWith({ suggestedName: "report.bin" });
  await waitFor(() => expect(target.write).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("status")).toHaveTextContent("Downloading…");
  expect(target.close).not.toHaveBeenCalled();
  await act(async () => paused.finish());
  expect(target.close).toHaveBeenCalledOnce();
  expect(target.abort).not.toHaveBeenCalled();
  expect(created).toEqual([]);
  expect(screen.getByRole("button", { name: "Download" })).toBeEnabled();
});

it("streams through the picker with no size cap", async () => {
  const { target } = picker();
  const paused = pausedDownload([Uint8Array.of(1)]);
  await workspace({ ...selected, size: 8 * MAX_BLOB_DOWNLOAD_BYTES }, paused.download);
  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  await waitFor(() => expect(target.write).toHaveBeenCalledOnce());
  await act(async () => paused.finish());
  expect(target.close).toHaveBeenCalledOnce();
});

it("discards the picked file when verification fails", async () => {
  const { target } = picker();
  await workspace(selected, async (_file, write) => {
    await write(Uint8Array.of(1));
    throw new Error("Verification failed");
  });
  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Verification failed");
  expect(target.abort).toHaveBeenCalledOnce();
  expect(target.close).not.toHaveBeenCalled();
});

it("dismisses the picker without reading the source", async () => {
  const download = vi.fn();
  vi.stubGlobal("showSaveFilePicker", vi.fn().mockRejectedValue(new DOMException("Dismissed", "AbortError")));
  await workspace(selected, download);
  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Download" })).toBeEnabled());
  expect(download).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("cancels a picker download and discards the partial file", async () => {
  const { target } = picker();
  const paused = pausedDownload([Uint8Array.of(1)]);
  await workspace(selected, paused.download);
  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  await waitFor(() => expect(target.write).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "Cancel download" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Download" })).toBeEnabled());
  expect(paused.signal().aborted).toBe(true);
  expect(target.abort).toHaveBeenCalledOnce();
  expect(target.close).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("downloads a verified Blob at the cap without a picker and revokes its URL", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const paused = pausedDownload([Uint8Array.of(1, 2), Uint8Array.of(3)]);
  const view = await workspace({ ...selected, size: MAX_BLOB_DOWNLOAD_BYTES }, paused.download);
  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  await vi.waitFor(() => expect(paused.download).toHaveBeenCalledOnce());
  // No URL exists until the gateway has verified the whole stream.
  expect(created).toEqual([]);
  await act(async () => paused.finish());
  expect(created).toEqual(["blob:download-0"]);
  expect(new Uint8Array(await blobs[0]!.arrayBuffer())).toEqual(Uint8Array.of(1, 2, 3));
  expect(clicks).toHaveLength(1);
  expect(clicks[0]).toHaveAttribute("href", "blob:download-0");
  expect(clicks[0]).toHaveAttribute("download", "report.bin");
  // Leaving the file does not strand the URL.
  view.unmount();
  vi.advanceTimersByTime(DOWNLOAD_URL_LIFETIME_MS - 1);
  expect(revoked).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(revoked).toEqual(created);
});

it("creates no object URL when a Blob download fails verification", async () => {
  await workspace(selected, async (_file, write) => {
    await write(Uint8Array.of(1));
    throw new Error("Verification failed");
  });
  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Verification failed");
  expect(created).toEqual([]);
  expect(clicks).toEqual([]);
});

it("creates no object URL when a Blob download is cancelled", async () => {
  const paused = pausedDownload([Uint8Array.of(1)]);
  await workspace(selected, paused.download);
  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  await waitFor(() => expect(paused.download).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "Cancel download" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Download" })).toBeEnabled());
  expect(paused.signal().aborted).toBe(true);
  expect(created).toEqual([]);
  expect(clicks).toEqual([]);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("aborts an in-flight download when the file view unmounts", async () => {
  const paused = pausedDownload([Uint8Array.of(1)]);
  const view = await workspace(selected, paused.download);
  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  await waitFor(() => expect(paused.download).toHaveBeenCalledOnce());
  view.unmount();
  expect(paused.signal().aborted).toBe(true);
  await act(async () => {});
  expect(created).toEqual([]);
});

it("explains the alternatives above the cap without a picker and offers no dead button", async () => {
  const download = vi.fn();
  await workspace({ ...selected, size: MAX_BLOB_DOWNLOAD_BYTES + 1 }, download);
  expect(screen.getByText(
    "This file is too large to download in this browser. Use Chrome, Edge or another Chromium browser, or mdbase Desktop."
  )).toBeVisible();
  expect(screen.queryByRole("button", { name: /download/i })).toBeNull();
  expect(screen.queryByText(/Download this/)).toBeNull();
  expect(download).not.toHaveBeenCalled();
});
