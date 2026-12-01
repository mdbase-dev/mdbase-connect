import { t } from "@lingui/core/macro";
import type { MdbaseSnapshot } from "@mdbase-dev/sdk";
import { useCallback, useSyncExternalStore } from "react";
import "./i18n.js";

export type ConnectionNotice = "outcome_unknown" | "sync_delayed" | "attention" | "offline" | "saved_on_device" | "reconnecting";

export const connectionNoticeLabels: Readonly<Record<ConnectionNotice, string>> = {
  get outcome_unknown() { return t({ message: "Can't confirm this change was saved yet. Keep your copy.", context: "Collection sync status" }); },
  get sync_delayed() { return t({ message: "Changes haven't reached the server", context: "Collection sync status" }); },
  get attention() { return t({ message: "Needs attention", context: "Collection sync status" }); },
  get offline() { return t({ message: "Offline", context: "Collection sync status" }); },
  get saved_on_device() { return t({ message: "Saved on this device", context: "Collection sync status" }); },
  get reconnecting() { return t({ message: "Reconnecting", context: "Collection sync status" }); },
};

/** A notice for the open collection. The SDK tracks connectivity and pending write age. */
export function connectionNotice(sync: MdbaseSnapshot["sync"]): ConnectionNotice | null {
  if (!sync) return null;
  if (sync.writes?.rejected.some(write => write.problem?.code === "outcome_unknown")) return "outcome_unknown";
  if (sync.attention.includes("rejected") || sync.pendingFor === "long") return "sync_delayed";
  if (sync.state === "attention") return "attention";
  if (sync.connection === "offline") return "offline";
  if (sync.connection === "local" || sync.state === "saved_on_device" || sync.writes?.saveState === "saved_on_device")
    return "saved_on_device";
  if (sync.connection === "reconnecting" || sync.live === false) return "reconnecting";
  return null;
}

interface SyncSource {
  getSnapshot(): Pick<MdbaseSnapshot, "sync">;
  subscribe(listener: () => void): () => void;
}

const unsubscribe = () => {};

/** Subscribe to the same notice in a React app. */
export function useConnectionNotice(source: SyncSource | null | undefined): ConnectionNotice | null {
  const subscribe = useCallback((listener: () => void) => source?.subscribe(listener) ?? unsubscribe, [source]);
  const read = () => connectionNotice(source?.getSnapshot().sync ?? null);
  return useSyncExternalStore(subscribe, read, read);
}
