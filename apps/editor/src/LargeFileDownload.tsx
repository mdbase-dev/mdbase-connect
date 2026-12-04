import { Trans } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { collectionFileTitle } from "./collection-browser";
import { gatewayError } from "./gateway";
import type { CollectionFile, CollectionGateway } from "./model";

/** Without a save picker the browser holds the whole file in memory as a Blob. */
export const MAX_BLOB_DOWNLOAD_BYTES = 512 * 1024 * 1024;
/** Firefox can drop a download whose object URL is revoked while its click is
 * still being handled. Every URL is revoked after this delay, mounted or not. */
export const DOWNLOAD_URL_LIFETIME_MS = 40_000;

type Downloads = Pick<CollectionGateway, "downloadFile">;
type SavePicker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
type PickerWindow = Window & { showSaveFilePicker?: SavePicker };

/** The streaming route writes into the file the user chose; the browser
 * commits it only on close, so a failed or cancelled download leaves nothing. */
async function saveWithPicker(showSaveFilePicker: SavePicker, file: CollectionFile, gateway: Downloads, signal: AbortSignal) {
  const handle = await showSaveFilePicker({ suggestedName: collectionFileTitle(file) });
  signal.throwIfAborted();
  const target = await handle.createWritable();
  try {
    signal.throwIfAborted();
    await gateway.downloadFile(file, chunk => target.write(chunk as BufferSource), { signal });
    signal.throwIfAborted();
    await target.close();
  } catch (reason) {
    // The download failure is the error to report; a failed discard of the
    // uncommitted swap file must not replace it.
    await target.abort().catch(() => {});
    throw reason;
  }
}

/** The capped route assembles the verified stream before any URL exists. */
async function saveAsBlob(file: CollectionFile, gateway: Downloads, signal: AbortSignal) {
  const chunks: Uint8Array[] = [];
  await gateway.downloadFile(file, async chunk => { chunks.push(chunk); }, { signal });
  signal.throwIfAborted();
  const url = URL.createObjectURL(new Blob(chunks as BlobPart[]));
  setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_LIFETIME_MS);
  const link = document.createElement("a");
  link.href = url;
  link.download = collectionFileTitle(file);
  link.click();
}

export function LargeFileDownload({ file, gateway, notice }: {
  file: CollectionFile; gateway: Downloads; notice: string;
}) {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => { request.current?.abort(); }, [gateway]);
  const pickerWindow = window as PickerWindow;
  const picker = typeof pickerWindow.showSaveFilePicker === "function";

  if (!picker && file.size > MAX_BLOB_DOWNLOAD_BYTES) {
    return <span><Trans>This file is too large to download in this browser. Use Chrome, Edge or another Chromium browser, or mdbase Desktop.</Trans></span>;
  }

  async function save() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      if (picker) await saveWithPicker(options => pickerWindow.showSaveFilePicker!(options), file, gateway, controller.signal);
      else await saveAsBlob(file, gateway, controller.signal);
    } catch (reason) {
      // Cancelling the picker or the download is not a failure.
      if (!controller.signal.aborted && !(reason instanceof DOMException && reason.name === "AbortError")) {
        setError(gatewayError(reason));
      }
    } finally {
      request.current = null;
      setBusy(false);
    }
  }

  return <><span>{notice}</span>
    {busy
      ? <><span role="status"><Trans>Downloading…</Trans></span>
        <button type="button" onClick={() => request.current?.abort()}><Trans>Cancel download</Trans></button></>
      : <button type="button" onClick={() => void save()}><Trans>Download</Trans></button>}
    {error && <span role="alert">{error}</span>}
  </>;
}
