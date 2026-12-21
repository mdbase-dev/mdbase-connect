import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { Dialog } from "@mdbase-dev/ui/dialog";
import { i18n, useLocaleRevision } from "@mdbase-dev/ui/i18n";
import { toast } from "@mdbase-dev/ui/toast";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { DesktopLink, errorMessage } from "./ConnectPrimitives";
import { signInRedirectUrl } from "./portal-model";
import type { CollectionExportProgress, ExportCollectionMode } from "./collection-export";

export interface ExportableCollectionTarget {
  readonly id: string;
  readonly name: string;
  readonly mode: ExportCollectionMode;
  readonly unavailableMessage: string | null;
  readonly showDesktopLink: boolean;
}

type ExportDialogState =
  | { kind: "idle" }
  | { kind: "unavailable"; message: string; showDesktopLink: boolean }
  | { kind: "running"; progress: CollectionExportProgress }
  | { kind: "error"; message: string; showDesktopLink: boolean };

function progressLabel(progress: CollectionExportProgress): string {
  switch (progress.phase) {
    case "connecting":
      return t(i18n)({ message: "Connecting to collection…", context: "Collection export" });
    case "waiting_for_device":
      return t(i18n)({ message: "Waiting for your computer…", context: "Collection export" });
    case "reading_files":
      return progress.total > 0
        ? t(i18n)`Reading files (${progress.completed} of ${progress.total})…`
        : t(i18n)({ message: "Reading collection files…", context: "Collection export" });
    case "building_zip":
      return t(i18n)({ message: "Building zip archive…", context: "Collection export" });
  }
}

function unavailableReasonMessage(reason: string): { message: string; showDesktopLink: boolean } {
  switch (reason) {
    case "device_offline":
    case "connector_offline":
      return {
        message: t(i18n)({ message: "The computer holding this collection is offline. Open the desktop app on that computer and try again." }),
        showDesktopLink: true
      };
    case "connector_paused":
      return {
        message: t(i18n)({ message: "Access to this collection is paused on its computer." }),
        showDesktopLink: true
      };
    case "device_not_serving":
      return {
        message: t(i18n)({ message: "Your computer is online, but it is not serving this collection right now. Open the desktop app to check it." }),
        showDesktopLink: true
      };
    case "desktop_update_required":
    case "old_connector_running":
    case "not_yet_migrated":
      return {
        message: t(i18n)({ message: "The mdbase Connect app on this computer needs to be updated before you can continue." }),
        showDesktopLink: true
      };
    case "no_device_registered":
      return {
        message: t(i18n)({ message: "Private collections stay encrypted on your computers. Open the desktop app on a computer holding this collection to export it." }),
        showDesktopLink: true
      };
    case "approval_required":
      return {
        message: t(i18n)({ message: "Your computer has not approved export access yet. Open the desktop app and try again." }),
        showDesktopLink: true
      };
    default:
      return {
        message: t(i18n)({ message: "This collection is not available to export right now. Refresh and try again." }),
        showDesktopLink: false
      };
  }
}

export function ExportCollectionDialog({ open, collection, baseUrl, returnFocusRef, onClose }: {
  open: boolean;
  collection: ExportableCollectionTarget;
  baseUrl: string;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  onClose(): void;
}) {
  useLocaleRevision();
  const [state, setState] = useState<ExportDialogState>({ kind: "idle" });
  const abortRef = useRef<AbortController | null>(null);
  const runIdRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const cancelActive = useCallback(() => {
    runIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const startExport = useCallback(async () => {
    cancelActive();
    const runId = runIdRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    setState({ kind: "running", progress: { phase: "connecting" } });
    try {
      const exporter = await import("./collection-export");
      if (controller.signal.aborted || runId !== runIdRef.current) return;
      const result = await exporter.exportCollectionAsZip({
        baseUrl,
        collectionId: collection.id,
        collectionName: collection.name,
        mode: collection.mode,
        signal: controller.signal,
        onProgress: (progress) => {
          if (!controller.signal.aborted && runId === runIdRef.current) {
            setState({ kind: "running", progress });
          }
        }
      });
      if (controller.signal.aborted || runId !== runIdRef.current) return;
      exporter.triggerZipDownload(result.bytes, result.filename);
      toast(t(i18n)`Exported ${result.filename}`);
      setState({ kind: "idle" });
      onCloseRef.current();
    } catch (reason) {
      if (controller.signal.aborted || runId !== runIdRef.current) return;
      const exporter = await import("./collection-export");
      if (runId !== runIdRef.current) return;
      if (reason instanceof exporter.CollectionExportUnauthenticatedError) {
        location.href = signInRedirectUrl(baseUrl, true);
        return;
      }
      if (reason instanceof exporter.CollectionExportUnavailableError) {
        const mapped = unavailableReasonMessage(reason.reason);
        setState({ kind: "unavailable", message: mapped.message, showDesktopLink: mapped.showDesktopLink });
        return;
      }
      setState({
        kind: "error",
        message: errorMessage(reason),
        showDesktopLink: collection.mode !== "cloud_copy"
      });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }, [baseUrl, cancelActive, collection.id, collection.mode, collection.name]);

  useEffect(() => {
    if (!open) {
      cancelActive();
      setState({ kind: "idle" });
      return;
    }
    if (collection.unavailableMessage) {
      setState({
        kind: "unavailable",
        message: collection.unavailableMessage,
        showDesktopLink: collection.showDesktopLink
      });
      return;
    }
    void startExport();
    return () => cancelActive();
  }, [open, collection.unavailableMessage, collection.showDesktopLink, startExport, cancelActive]);

  const handleClose = () => {
    cancelActive();
    onClose();
  };

  return <Dialog
    open={open}
    title={t(i18n)`Export ${collection.name}`}
    returnFocusRef={returnFocusRef}
    onClose={handleClose}
  >
    <div className="connect-edit-form">
      {state.kind === "running" && <p role="status">{progressLabel(state.progress)}</p>}
      {state.kind === "unavailable" && <>
        <p role="status">{state.message}</p>
        {state.showDesktopLink && <DesktopLink href="mdbase-connect://open"><Trans>Open desktop app</Trans></DesktopLink>}
      </>}
      {state.kind === "error" && <>
        <p role="alert">{state.message}</p>
        {state.showDesktopLink && <DesktopLink href="mdbase-connect://open"><Trans>Open desktop app</Trans></DesktopLink>}
      </>}
      <footer className="mdbase-dialog-actions">
        {state.kind === "running" ? (
          <button type="button" className="mdbase-button is-tertiary" data-autofocus onClick={handleClose}>
            <Trans>Cancel</Trans>
          </button>
        ) : (
          <>
            <button type="button" className="mdbase-button is-tertiary" onClick={handleClose}>
              <Trans>Cancel</Trans>
            </button>
            <button type="button" className="mdbase-button is-primary" data-autofocus onClick={() => void startExport()}>
              <Trans>Try again</Trans>
            </button>
          </>
        )}
      </footer>
    </div>
  </Dialog>;
}
