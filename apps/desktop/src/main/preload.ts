import { contextBridge, ipcRenderer } from "electron";
import type { DesktopUpdateStatus } from "./update-coordinator";

contextBridge.exposeInMainWorld("mdbaseConnect", {
  getLocale: () => ipcRenderer.invoke("connect:locale:get"),
  setLocale: (locale: string) => ipcRenderer.invoke("connect:locale:set", locale),
  status: () => ipcRenderer.invoke("connect:status"),
  updateStatus: () => ipcRenderer.invoke("connect:updates:status"),
  checkForUpdates: () => ipcRenderer.invoke("connect:updates:check"),
  installUpdate: () => ipcRenderer.invoke("connect:updates:install"),
  bloodPreview: () => ipcRenderer.invoke("connect:updates:blood-preview"),
  openBloodPreview: () => ipcRenderer.invoke("connect:updates:open-blood-preview"),
  setEarlyAccess: (enabled: boolean) => ipcRenderer.invoke("connect:updates:early-access", enabled === true),
  legacyFolders: () => ipcRenderer.invoke("connect:legacy-folders"),
  reconnectFolder: (folder: { id: string; path: string }, epoch: number) =>
    ipcRenderer.invoke("connect:reconnect-folder", folder, epoch),
  addCollection: () => ipcRenderer.invoke("connect:collections:add"),
  chooseCreateFolder: () => ipcRenderer.invoke("connect:collections:choose-create"),
  createCollection: (input: { parent: string; name: string }) =>
    ipcRenderer.invoke("connect:collections:create", input),
  removeCollection: (collectionId: string) => ipcRenderer.invoke("connect:collections:remove", collectionId),
  setCollectionEnabled: (collectionId: string, enabled: boolean) =>
    ipcRenderer.invoke("connect:collections:set-enabled", { collectionId, enabled }),
  enableSync: (collectionId: string, mode: "private" | "cloud-copy") =>
    ipcRenderer.invoke("connect:collections:sync-enable", { collectionId, mode }),
  collectionTimezone: (collectionId: string, timezone?: string) =>
    ipcRenderer.invoke("connect:collections:timezone", collectionId, timezone),
  collectionModeStatus: (collectionId: string) => ipcRenderer.invoke("connect:collections:mode-status", collectionId),
  changeCollectionMode: (collectionId: string, targetMode?: "private" | "cloud_copy", options?: { cancel?: boolean }) =>
    ipcRenderer.invoke("connect:collections:mode-change", {
      collectionId,
      ...(targetMode === undefined ? {} : { targetMode }),
      options
    }),
  syncFiles: (collectionId: string) => ipcRenderer.invoke("connect:collections:sync-files", collectionId),
  setSyncFiles: (collectionId: string, files: { include: string[]; exclude: string[]; max_size?: number }) =>
    ipcRenderer.invoke("connect:collections:sync-files-set", { collectionId, ...files }),
  listHolds: (collectionId: string) => ipcRenderer.invoke("connect:collections:holds", collectionId),
  resolveHold: (collectionId: string, id: string, how: "keep_mine" | "take_theirs" | "keep_both" | "delete", revision: string) =>
    ipcRenderer.invoke("connect:collections:resolve-hold", { collectionId, id, how, revision }),
  openCollectionFolder: (collectionId: string) => ipcRenderer.invoke("connect:collections:open-folder", collectionId),
  openEditor: (collectionId: string) => ipcRenderer.invoke("connect:editor:open", collectionId),
  listApps: () => ipcRenderer.invoke("connect:apps:list"),
  openApp: (url: string) => ipcRenderer.invoke("connect:apps:open", url),
  getLaunchAtLogin: () => ipcRenderer.invoke("connect:startup:get"),
  setLaunchAtLogin: (enabled: boolean) => ipcRenderer.invoke("connect:startup:set", enabled),
  openAccount: () => ipcRenderer.invoke("connect:account:open"),
  signIn: () => ipcRenderer.invoke("connect:account:sign-in"),
  reopenSignIn: () => ipcRenderer.invoke("connect:account:reopen-sign-in"),
  signOut: () => ipcRenderer.invoke("connect:account:sign-out"),
  renameComputer: (name: string) => ipcRenderer.invoke("connect:account:rename", name),
  listActivity: () => ipcRenderer.invoke("connect:activity:list"),
  updateCollection: (collectionId: string, changes: { name?: string; description?: string }) =>
    ipcRenderer.invoke("connect:collections:update", { collectionId, ...changes }),
  listAccess: () => ipcRenderer.invoke("connect:access:list"),
  approveAccess: (grant: string) => ipcRenderer.invoke("connect:access:approve", grant),
  acknowledgeAccess: (grant: string) => ipcRenderer.invoke("connect:access:ack", grant),
  denyAccess: (grant: string) => ipcRenderer.invoke("connect:access:deny", grant),
  revokeAccess: (grant: string) => ipcRenderer.invoke("connect:access:revoke", grant),
  listPendingDevices: () => ipcRenderer.invoke("connect:devices:pending"),
  approveDevice: (collectionId: string, device: string, sas: string) =>
    ipcRenderer.invoke("connect:devices:approve", { collectionId, device, sas }),
  askAgain: (collectionId: string) => ipcRenderer.invoke("connect:devices:ask-again", collectionId),
  rejectDevice: (collectionId: string, device: string) =>
    ipcRenderer.invoke("connect:devices:reject", { collectionId, device }),
  getSettings: () => ipcRenderer.invoke("connect:settings:get"),
  setRequireApproval: (on: boolean) => ipcRenderer.invoke("connect:settings:require-approval", on),
  onNavigate: (listener: (route: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, route: string) => listener(route);
    ipcRenderer.on("connect:navigate", handler);
    return () => ipcRenderer.removeListener("connect:navigate", handler);
  },
  onUpdateStatus: (listener: (status: DesktopUpdateStatus) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: DesktopUpdateStatus) =>
      listener(status);
    ipcRenderer.on("connect:update-status", handler);
    return () => ipcRenderer.removeListener("connect:update-status", handler);
  }
});
