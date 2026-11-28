import type { ManagementOverview } from "@mdbase/connect-management";
import { useEffect } from "react";
import type { ConnectView } from "./ConnectPrimitives";

/** `storageAgeMs`: include storage when the last successful storage read is at least this old. */
type Refresh = (signal?: AbortSignal, animate?: boolean, storageAgeMs?: number) => Promise<void>;
const collectionDeletionChannel = "mdbase-connect:collection-deleted";

export function announceCollectionDeletion(): void {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(collectionDeletionChannel);
  channel.postMessage(null);
  channel.close();
}

/**
 * Each native storage read wakes every held collection's log, so reads are
 * rationed: at most every 5 minutes in the background, and not again within
 * 30 seconds on focus. A read that omits storage keeps the last figure.
 */
export class NativeStorageReads {
  private readAt = -Infinity;
  private bytes: number | null | undefined;

  due(storageAgeMs = 5 * 60_000): boolean {
    return Date.now() - this.readAt >= storageAgeMs;
  }

  /** Records a successful read's figure (null included), or restores the last one into a read that omitted it. */
  received(overview: ManagementOverview, includedStorage: boolean): void {
    if (includedStorage) {
      this.readAt = Date.now();
      this.bytes = overview.subscription?.native_storage_bytes;
    } else if (overview.subscription) {
      overview.subscription.native_storage_bytes = this.bytes;
    }
  }
}

/** Refreshes on load, while visible, and when Account or Apps opens. */
export function useOverviewRefresh(refresh: Refresh, invalidate: () => Promise<void>, view: ConnectView): void {
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal, false, 0);
    const whenVisible = (storageAgeMs?: number) => () => {
      if (document.visibilityState === "visible") void refresh(controller.signal, false, storageAgeMs);
    };
    const refreshWhenVisible = whenVisible();
    const refreshStorageWhenVisible = whenVisible(30_000);
    let resumedAt = -Infinity;
    // Browsers can dispatch focus and visibility in either order on return.
    const onResume = () => {
      if (document.visibilityState !== "visible" || performance.now() - resumedAt < 250) return;
      resumedAt = performance.now();
      refreshStorageWhenVisible();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") resumedAt = -Infinity;
      else onResume();
    };
    const timer = window.setInterval(refreshWhenVisible, 15_000);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onResume);
    window.addEventListener("online", refreshWhenVisible);
    return () => {
      controller.abort();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onResume);
      window.removeEventListener("online", refreshWhenVisible);
      window.clearInterval(timer);
    };
  }, [refresh]);

  useEffect(() => {
    if (view === "account") void refresh(undefined, false, 0);
    if (view === "applications") void refresh();
  }, [view, refresh]);

  useEffect(() => {
    if (view !== "applications" || typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(collectionDeletionChannel);
    channel.onmessage = () => { void invalidate(); };
    return () => channel.close();
  }, [view, invalidate]);
}
