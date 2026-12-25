import type { ConnectionNotice } from "@mdbase-dev/ui/connection-notice";
import type { ContractCatalog } from "./contract-catalog";

export type AppPhase = "starting" | "disconnected" | "loading" | "ready";
export type MobilePane = "collections" | "notes" | "editor";
export type Surface = "notes" | "types" | "settings";
export type ConnectionState = "connected" | "reconnecting" | "stopped";
/** Whether changes reach the collection: "offline" while it can't be reached,
 * "saved_on_device" while changes are kept on this device until they sync,
 * "unsynced" in work before connecting, which is saved only in this browser. */
export type EditorSyncState = "synced" | "unsynced" | ConnectionNotice;
export type ContractCatalogLoadState =
  | { status: "idle" | "loading" }
  | { status: "ready"; catalog: ContractCatalog }
  | { status: "error"; message: string };

export interface MobileHistoryState {
  mdbaseEditor: true;
  pane: MobilePane;
  surface: Surface;
  /** The note this entry shows: a visit in its tab's history. Absent until the note has opened. */
  visit?: { tab: string; index: number };
  /** How many entries back the notes list is, in an entry that shows a note. */
  depth?: number;
}

export function isMobileHistoryState(value: unknown): value is MobileHistoryState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<MobileHistoryState>;
  return state.mdbaseEditor === true
    && (state.pane === "collections" || state.pane === "notes" || state.pane === "editor")
    && (state.surface === "notes" || state.surface === "types" || state.surface === "settings");
}

