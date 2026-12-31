import { LocaleProvider } from "@mdbase-dev/i18n/react";
import { runtime } from "./i18n";
import { LanguageSetting } from "./language-setting";
import { t, plural } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useLocaleRevision, i18n } from "@mdbase-dev/ui/i18n";
import "@mdbase-dev/ui/fonts.css";
import "@mdbase/connect-ui/styles.css";
import "@mdbase-dev/ui/palette.css";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { CommandPalette, matchingCommands, type Command } from "@mdbase-dev/ui/command-palette";
import { Dialog } from "@mdbase-dev/ui/dialog";
import { signalMdbaseMark } from "@mdbase-dev/ui/mark-activity";
import { ConfirmAction } from "@mdbase/connect-ui/confirm-action";
import { KeyboardShortcuts, navigationShortcuts, useConnectKeyboard } from "@mdbase/connect-ui/keyboard";
import { AccessView } from "./access-view";
import { ActivityView } from "./activity-view";
import { CollectionsView } from "./collections-view";
import { DEVICE_REQUESTS_PER_PAGE, DeviceRequests } from "./device-requests";
import { HomeView } from "./home-view";
import { cloudSetting, groupAccess, presentCollection, presentConnection, type CloudSetting } from "./daemon-view.mjs";
import { updateActions } from "../main/update-actions";
import { consumePairingCompleted } from "./onboarding-state.mjs";
import { pollWhileVisible, singleFlight } from "./visible-poll.mjs";
import { retainCollections, retainSnapshot } from "./snapshot.mjs";
import { LegacyFolderRecovery } from "./legacy-folder-recovery";
import { SignInPanel } from "./sign-in-panel";
import {
  MobileProductBar,
  ProductSidebar,
  SectionHeading,
  SettingSwitch,
  ThemeMenu
} from "./ui-components";
import { message, type Route } from "./view-model";
import "./styles.css";

const routeCopy: Record<Route, { title: string; lede: string }> = {
  overview: {
    get title() { return t(i18n)({ message: "Home", context: "Connect interface" }); },
    get lede() { return t(i18n)({ message: "Open your apps and see the collections they use." }); }
  },
  collections: {
    get title() { return t(i18n)({ message: "Collections", context: "Connect interface" }); },
    get lede() { return t(i18n)({ message: "Folders on this computer that your apps can use, and how each one syncs." }); }
  },
  access: {
    get title() { return t(i18n)({ message: "Apps", context: "Connect interface" }); },
    get lede() { return t(i18n)({ message: "Apps you approve in mdbase reach your local collections through this computer." }); }
  },
  activity: {
    get title() { return t(i18n)({ message: "Activity", context: "Connect interface" }); },
    get lede() { return t(i18n)({ message: "App access and collection changes on this computer." }); }
  },
  settings: {
    get title() { return t(i18n)({ message: "Settings", context: "Connect interface" }); },
    get lede() { return t(i18n)({ message: "This computer's account, app approval and background behavior." }); }
  }
};

const POLL_MS = 5_000;

function App() {
  useLocaleRevision();
  const [route, setRoute] = useState<Route>("overview");
  const [arrival, setArrival] = useState<string | null>(null);
  const [status, setStatus] = useState<DaemonStatus["account"] | null>(null);
  const [checked, setChecked] = useState(false);
  const [cloud, setCloud] = useState<CloudSetting | null>(null);
  const [collections, setCollections] = useState<DaemonCollection[]>([]);
  const [access, setAccess] = useState<AccessEntry[]>([]);
  const [devices, setDevices] = useState<PendingDevice[]>([]);
  const [devicePage, setDevicePage] = useState(0);
  const lastDevicePage = Math.max(0, Math.ceil(devices.length / DEVICE_REQUESTS_PER_PAGE) - 1);
  const currentDevicePage = Math.min(devicePage, lastDevicePage);
  useEffect(() => {
    if (devicePage !== currentDevicePage) setDevicePage(currentDevicePage);
  }, [devicePage, currentDevicePage]);
  const [activity, setActivity] = useState<ActivityEntry[] | null>([]);
  const [requireApproval, setRequireApproval] = useState<boolean | null>(null);
  const [startup, setStartup] = useState<StartupSetting>({ enabled: false, available: false });
  const [updateStatus, setUpdateStatus] = useState<DesktopUpdateStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [signInReason, setSignInReason] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [navigationOpen, setNavigationOpen] = useState(false);

  const currentRoute = useRef(route);
  currentRoute.current = route;
  const wasPairing = useRef(false);
  const refresh = useMemo(() => singleFlight(async () => {
    const api = window.mdbaseConnect;
    const view = currentRoute.current;
    await Promise.allSettled([
      api.status().then((next) => {
        const account = cloudSetting(next);
        const paired = account.configured && !account.pairing;
        if (paired && (consumePairingCompleted(localStorage) || wasPairing.current)) {
          setRoute("collections");
          setSignInReason(null);
        }
        if (paired || account.lastError) wasPairing.current = false;
        if (account.pairing) wasPairing.current = true;
        setStatus((previous) => retainSnapshot(previous, next.account));
        setCloud((previous) => retainSnapshot(previous, account));
        setCollections((previous) => retainCollections(previous, next.collections));
        setChecked(true);
      }, () => {
        // The connection indicator is live. The collection list keeps its last value.
        setStatus(null);
        setCloud((previous) => previous?.online ? { ...previous, online: false } : previous);
        setChecked(true);
      }),
      api.listAccess().then((next) => setAccess((previous) => retainSnapshot(previous, next))),
      view === "settings" || view === "access"
        ? api.getSettings().then((next) => setRequireApproval(next.require_grant_approval))
        : undefined,
      view === "activity"
        ? api.listActivity().then((next) => setActivity((previous) => retainSnapshot(previous, next)), () => setActivity(null))
        : undefined
    ]);
  }), []);
  const refreshDevices = useMemo(() => singleFlight(async () => {
    const next = await window.mdbaseConnect.listPendingDevices().catch(() => null);
    if (next) setDevices((previous) => retainSnapshot(previous, next));
  }), []);
  const refreshAfterAction = useCallback(async () => {
    void refreshDevices(true);
    await refresh(true);
  }, [refresh, refreshDevices]);

  useEffect(() => {
    const stopPolling = pollWhileVisible(refresh, POLL_MS);
    const stopDevices = pollWhileVisible(refreshDevices, POLL_MS);
    const removeNavigation = window.mdbaseConnect.onNavigate((next) => {
      const target = next.startsWith("access") ? "access" : next;
      if (["overview", "collections", "access", "activity", "settings"].includes(target)) setRoute(target as Route);
    });
    let updatePushed = false;
    const removeUpdateStatus = window.mdbaseConnect.onUpdateStatus((next) => {
      updatePushed = true;
      setUpdateStatus(next);
    });
    void window.mdbaseConnect.updateStatus().then((next) => {
      if (!updatePushed) setUpdateStatus(next);
    }).catch(() => undefined);
    return () => {
      stopPolling();
      stopDevices();
      removeNavigation();
      removeUpdateStatus();
    };
  }, [refresh, refreshDevices]);

  const onPairing = useCallback((pairing: string) => {
    wasPairing.current = true;
    setCloud((previous) => previous && { ...previous, pairing, lastError: null });
    void refresh(true);
  }, [refresh]);

  useEffect(() => {
    if (route === "settings" || route === "activity" || route === "access") void refresh(true);
    if (route !== "settings") return;
    let active = true;
    void window.mdbaseConnect.getLaunchAtLogin().then((next) => {
      if (active) setStartup(next);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [route, refresh]);

  const act = useCallback(async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      await refreshAfterAction();
      signalMdbaseMark("saved");
    } catch (reason) {
      signalMdbaseMark("error");
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }, [refreshAfterAction]);

  /** Collections are registered to an account, so adding one needs sign-in first. */
  function requireSignIn(): boolean {
    if (cloud?.configured) return true;
    setSignInReason(t(i18n)({ message: "Sign in first, then add your collection." }));
    return false;
  }

  function openCreate() {
    if (!requireSignIn()) return;
    setCreateOpen(true);
  }

  function addExisting() {
    if (!requireSignIn()) return;
    void act(async () => {
      const added = await window.mdbaseConnect.addCollection();
      if (added) {
        openCollection(added.id);
        setNotice(t(i18n)`${added.name} was added.`);
      }
    });
  }

  const groups = useMemo(() => groupAccess(access), [access]);
  const pendingApps = useMemo(() => [...new Set(groups.pending.map(entry => entry.app_name))], [groups]);
  const showCollectionNames = route === "access" || devices.length > 0 || groups.pending.length > 0;
  const names = useMemo(() => showCollectionNames ? Object.fromEntries(collections.map((c) => [c.id, c.name])) : {}, [collections, showCollectionNames]);
  const running = status !== null || !checked;
  const needAttention = useMemo(() => collections.filter((collection) => presentCollection(collection, running).attention).length, [collections, running]);
  const connection = presentConnection(status && { account: status, collections }, checked);
  const copy = routeCopy[route];
  const selectRoute = (next: Route) => {
    // A confirmation belongs to the view it was shown in.
    if (next !== route) setNotice(null);
    setArrival(null);
    setRoute(next);
    setNavigationOpen(false);
  };
  const openCollection = (id: string) => {
    selectRoute("collections");
    setArrival(id);
  };
  const reviewApproval = (next: Route, commandId: string, deviceIndex?: number) => {
    flushSync(() => {
      if (deviceIndex !== undefined) setDevicePage(Math.floor(deviceIndex / DEVICE_REQUESTS_PER_PAGE));
      selectRoute(next);
    });
    const prompt = [...document.querySelectorAll<HTMLElement>(".content .approval-prompt")].find(element => element.dataset.command === commandId);
    if (prompt) keyboard.invoker.current = prompt;
    prompt?.focus();
    prompt?.scrollIntoView({ block: "nearest" });
  };

  const paletteContext = useRef<string | null>(null);
  const builtInCommands: Command[] = [
    ...([["overview", t(i18n)({ message: "Home", context: "Connect interface" })], ["collections", t(i18n)({ message: "Collections", context: "Connect interface" })], ["access", t(i18n)({ message: "Apps", context: "Connect interface" })], ["activity", t(i18n)({ message: "Activity", context: "Connect interface" })], ["settings", t(i18n)({ message: "Settings", context: "Connect interface" })]] as const)
      .map(([id, label]) => ({ id, label: t(i18n)`Go to ${label}`, shortcut: id === "access" ? navigationShortcuts.applications : id === "overview" ? navigationShortcuts.home : navigationShortcuts[id], group: "commands", run: () => selectRoute(id) })),
    { id: "add", label: t(i18n)({ message: "Add existing folder" }), group: "commands", run: addExisting },
    { id: "create", label: t(i18n)({ message: "Create collection" }), shortcut: "c", group: "commands", run: openCreate },
    { id: "shortcuts", label: t(i18n)`Keyboard shortcuts`, shortcut: "?", group: "commands", run: () => keyboard.showHelp() }
  ];
  const keyboard = useConnectKeyboard({ commands: builtInCommands, enabled: true, root: ".content", filter: ".collection-filter input", listFocus: "summary", onShow: () => { paletteContext.current = document.activeElement?.closest("[data-command]")?.getAttribute("data-command") ?? null; } });
  // Build the searchable commands on the first palette query for this render.
  // Only the built-in commands participate in keyboard shortcuts.
  let paletteCommands: Command[] | undefined;
  function getPaletteResults(query: string) {
    if (!paletteCommands) {
      const unnamedDevice = t(i18n)`Another device`;
      paletteCommands = [
        ...groups.pending.map(entry => ({ id: `approval:${entry.grant}`, label: t(i18n)`Review ${entry.app_name}`, detail: names[entry.collection] ?? entry.collection, group: "approvals", run: () => reviewApproval("access", `approval:${entry.grant}`) })),
        ...devices.map((device, index) => ({ id: `device:${device.collection}/${device.device}`, label: t(i18n)`Review ${device.name ?? unnamedDevice}`, detail: names[device.collection] ?? device.collection_name ?? device.collection, group: "approvals", run: () => reviewApproval("collections", `device:${device.collection}/${device.device}`, index) })),
        ...builtInCommands,
        ...collections.map((collection) => ({ id: `collection:${collection.id}`, label: collection.name, detail: collection.root, group: "collections", context: paletteContext.current === `collection:${collection.id}` ? collection.name : undefined, run: () => { void act(() => window.mdbaseConnect.openCollectionFolder(collection.id)); } }))
      ];
    }
    return matchingCommands(paletteCommands, query, ["approvals", "commands"]);
  }

  return (
    <div className={`shell product-shell ${navigationOpen ? "navigation-open" : ""}`}>
      <ProductSidebar
        route={route}
        collectionCount={collections.length}
        pendingCount={groups.attention}
        deviceCount={devices.length}
        signingIn={cloud?.configured === false}
        connection={connection}
        computerName={needAttention > 0
          ? t(i18n)`${plural(needAttention, { one: "# collection needs attention", other: "# collections need attention" })}`
          : t(i18n)`This computer · ${plural(collections.length, { one: "# collection", other: "# collections" })}`}
        onSelect={selectRoute}
        onSearch={keyboard.show}
      />
      <CommandPalette open={keyboard.open} commands={builtInCommands} getResults={getPaletteResults} onClose={keyboard.close} returnFocusRef={keyboard.invoker} groupLabel={(group) => group === "collections" ? t(i18n)({ message: "Collections", context: "Connect interface" }) : group === "approvals" ? t(i18n)`Waiting for your approval` : t(i18n)({ message: "Commands", context: "Connect interface" })} label={t(i18n)({ message: "Commands", context: "Connect interface" })} placeholder={t(i18n)({ message: "Search", context: "Connect interface" })} />
      <KeyboardShortcuts keyboard={keyboard} commands={builtInCommands} />
      <button className="product-sidebar-backdrop" aria-label={t(i18n)({ message: "Close navigation", context: "Connect interface" })} onClick={() => setNavigationOpen(false)} />
      <div className="product-canvas desktop-canvas">
        <MobileProductBar open={navigationOpen} signingIn={cloud?.configured === false} onOpen={() => setNavigationOpen(true)} />
        <main className="content">
          <header className="topbar">
            <div><h1>{copy.title}</h1><p className="lede">{copy.lede}</p></div>
          </header>

          <div className="app-messages" aria-live="polite">
            {error && <div className="mdbase-message is-error" role="alert"><span>{error}</span> <button className="mdbase-button is-tertiary" onClick={() => setError(null)}><Trans>Dismiss</Trans></button></div>}
            {checked && !status && <div className="mdbase-message is-error" role="status">{t(i18n)({ message: "mdbase is not running on this computer. It restarts automatically; if this stays, restart mdbase connect." })}</div>}
            {notice && <div className="mdbase-message is-success"><span>{notice}</span> <button className="mdbase-button is-tertiary" onClick={() => setNotice(null)}><Trans>Dismiss</Trans></button></div>}
          </div>

          {status && (route === "overview" || route === "collections") &&
            <LegacyFolderRecovery signedIn={status.signed_in} busy={busy} onAct={act} />}
          {cloud !== null && !cloud.configured && <div hidden={route === "activity"}>
            <SignInPanel cloud={cloud} reason={signInReason} onPairing={onPairing} />
          </div>}

          {(route === "overview" || route === "collections") &&
            <DeviceRequests devices={devices} page={currentDevicePage} onPageChange={setDevicePage} names={names} busy={busy} onAct={act} onNotice={setNotice} />}

          {route === "overview" ? (
            cloud?.configured ? <HomeView
              environment={status?.environment}
              collections={collections}
              running={running}
              pendingApps={pendingApps}
              busy={busy}
              onNavigate={selectRoute}
              onOpenCollection={openCollection}
              onReview={() => groups.pending[0] ? reviewApproval("access", `approval:${groups.pending[0].grant}`) : selectRoute("access")}
              onAdd={addExisting}
              onCreate={openCreate}
              onAct={act}
            /> : null
          ) : route === "collections" ? (
            <CollectionsView collections={collections} devices={devices} computerName={cloud?.computerName ?? t(i18n)`This computer`} running={running} busy={busy} arrival={arrival} onAdd={addExisting} onCreate={openCreate} onAct={act} onNotice={setNotice} onRefresh={refreshAfterAction} />
          ) : route === "access" ? (
            <AccessView groups={groups} names={names} busy={busy} requireApproval={requireApproval} movedWaiting={collections.filter((c) => c.notices?.some((n) => n.code === "private_sync_pending")).length} onAct={act} onNotice={setNotice} />
          ) : route === "activity" ? (
            <ActivityView entries={activity} />
          ) : (
            <Settings
              cloud={cloud}
              connectionLabel={connection.settingsLabel}
              connectionDetail={connection.detail}
              requireApproval={requireApproval}
              startup={startup}
              onStartupChange={setStartup}
              updateStatus={updateStatus}
              busy={busy}
              onAct={act}
              onNotice={setNotice}
            />
          )}
        </main>

        <CreateCollectionDialog open={createOpen} busy={busy} onClose={() => setCreateOpen(false)} onCreate={async (input) => {
          // Failures stay in the dialog with the draft, not behind it.
          setBusy(true);
          try {
            const created = await window.mdbaseConnect.createCollection(input);
            setCreateOpen(false);
            openCollection(created.id);
            setError(null);
            setNotice(t(i18n)`${created.name} was created.`);
            await refreshAfterAction();
          } finally {
            setBusy(false);
          }
        }} />
      </div>
    </div>
  );
}

function CreateCollectionDialog({ open, busy, onClose, onCreate }: {
  open: boolean;
  busy: boolean;
  onClose(): void;
  onCreate(input: { parent: string; name: string }): Promise<void>;
}) {
  useLocaleRevision();
  const [name, setName] = useState("");
  const [parent, setParent] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => { if (open) { setName(""); setParent(""); setFailure(null); } }, [open]);
  return (
    <Dialog open={open} onClose={() => !busy && onClose()} title={t(i18n)({ message: "Create a collection", context: "Connect interface" })} className="modal" closeDisabled={busy}>
      {failure && <div className="mdbase-message is-error" role="alert">{failure}</div>}
      <p><Trans>mdbase creates a new folder with this name and keeps it on this computer. You can turn on sync later.</Trans></p>
      <label><span><Trans>Collection name</Trans></span><input className="mdbase-field" autoFocus disabled={busy} value={name} maxLength={100} onChange={(event) => setName(event.target.value)} placeholder={t(i18n)`Workouts`} /></label>
      <label><span><Trans>Create the folder in</Trans></span><button className="mdbase-field folder-picker" disabled={busy} onClick={() => void window.mdbaseConnect.chooseCreateFolder().then((chosen) => { if (chosen) setParent(chosen); }).catch((reason) => setFailure(message(reason)))}>{parent || t(i18n)({ message: "Choose a location…", context: "Connect interface" })}</button></label>
      <div className="modal-actions">
        <button className="mdbase-button" disabled={busy} onClick={onClose}><Trans>Cancel</Trans></button>
        <button className="mdbase-button is-primary" disabled={busy || !name.trim() || !parent} onClick={() => { setFailure(null); void onCreate({ parent, name: name.trim() }).catch((reason) => setFailure(message(reason))); }}>{busy ? t(i18n)({ message: "Creating…", context: "Connect interface" }) : <Trans>Create collection</Trans>}</button>
      </div>
    </Dialog>
  );
}

function Settings({ cloud, connectionLabel, connectionDetail, requireApproval, startup, onStartupChange, updateStatus, busy, onAct, onNotice }: {
  cloud: CloudSetting | null;
  connectionLabel: string;
  connectionDetail?: string;
  requireApproval: boolean | null;
  startup: StartupSetting;
  onStartupChange(startup: StartupSetting): void;
  updateStatus: DesktopUpdateStatus | null;
  busy: boolean;
  onAct(action: () => Promise<unknown>): Promise<void>;
  onNotice(value: string): void;
}) {
  useLocaleRevision();
  return (
    <div className="workspace-stack settings-stack">
      {cloud?.configured && (
        <section>
          <SectionHeading title={t(i18n)({ message: "Account", context: "Connect interface" })} note={t(i18n)({ message: "The mdbase account this computer is signed in to." })} />
          <div className="settings-rows">
            <SettingRow label={t(i18n)({ message: "mdbase service", context: "Connect interface" })} value={cloud.serverUrl ?? t(i18n)`Signed in`} detail={cloud.online ? t(i18n)`Connected` : t(i18n)`Saved app access still works on this computer`} mono />
            <SettingRow label={t(i18n)({ message: "Connection", context: "Connect interface" })} value={connectionLabel} detail={connectionDetail ?? t(i18n)`Keeps apps on your other devices connected to this computer`} />
            {cloud.syncVersions && <SettingRow label={t(i18n)`Daemon version`} value={cloud.syncVersions.daemon} detail={t(i18n)`Sync requires version ${cloud.syncVersions.minimum} or later.`} mono />}
            <ComputerNameRow name={cloud.computerName ?? null} busy={busy} onAct={onAct} onNotice={onNotice} />
          </div>
          <div className="portal-connection-actions">
            <button className="mdbase-button" disabled={busy} onClick={() => void onAct(() => window.mdbaseConnect.openAccount())}><Trans>Manage in mdbase</Trans></button>
            <ConfirmAction className="mdbase-button is-tertiary is-danger disconnect-button" busy={busy} label={t(i18n)({ message: "Sign out on this computer…", context: "Connect interface" })} confirmLabel={t(i18n)({ message: "Sign out", context: "Connect interface" })} question={t(i18n)({ message: "Sign out on this computer? Apps can no longer reach your local collections through this computer. Your files are unaffected." })} onConfirm={() => onAct(() => window.mdbaseConnect.signOut())} />
          </div>
        </section>
      )}
      <section>
        <SectionHeading title={t(i18n)({ message: "App approval", context: "Connect interface" })} note={t(i18n)({ message: "How new apps get access to your local collections." })} />
        <div className="settings-rows">
          <SettingSwitch
            className="setting-toggle"
            label={t(i18n)({ message: "Ask before new apps connect" })}
            description={t(i18n)({ message: "When on, an app you approve in mdbase also waits for your approval on this computer" })}
            checked={requireApproval === true}
            disabled={busy || requireApproval === null}
            stateLabel={requireApproval === null ? t(i18n)`Unavailable` : requireApproval ? t(i18n)`On` : t(i18n)`Off`}
            onChange={(checked) => void onAct(async () => {
              // Turning it off is confirmed on this computer's screen by mdbase itself.
              await window.mdbaseConnect.setRequireApproval(checked);
              onNotice(checked ? t(i18n)({ message: "New apps now wait for your approval on this computer." }) : t(i18n)({ message: "New apps connect without asking; you are still notified." }));
            })}
          />
        </div>
      </section>
      <section>
        <SectionHeading title={t(i18n)({ message: "Background behavior", context: "Connect interface" })} note={t(i18n)({ message: "Keep mdbase connect in the tray without opening a window." })} />
        <div className="settings-rows">
          <SettingSwitch
            className="setting-toggle"
            label={t(i18n)({ message: "Start at login", context: "Connect interface" })}
            description={startup.available ? t(i18n)({ message: "Launch in the tray when you sign in" }) : t(i18n)({ message: "Available in installed builds" })}
            checked={startup.enabled}
            disabled={!startup.available || busy}
            stateLabel={startup.available ? startup.enabled ? t(i18n)`On` : t(i18n)`Off` : t(i18n)`Unavailable`}
            onChange={(checked) => void onAct(async () => {
              onStartupChange(await window.mdbaseConnect.setLaunchAtLogin(checked));
              onNotice(checked ? t(i18n)({ message: "mdbase connect will start at login." }) : t(i18n)({ message: "Launch at login is off.", context: "Connect interface" }));
            })}
          />
        </div>
      </section>
      <section>
        <SectionHeading title={t(i18n)({ message: "Updates", context: "Connect interface" })} note={t(i18n)({ message: "Releases are checked against signed provenance before installation." })} />
        <div className="settings-rows">
          <UpdateRow status={updateStatus} busy={busy} onAct={onAct} />
          <SettingSwitch
            className="setting-toggle"
            label={t(i18n)({ message: "Get updates early", context: "Connect interface" })}
            description={t(i18n)({ message: "Install updates first, including early-access-only releases. Update checks report this setting with a daily rotating identifier to count installations.", context: "Connect interface" })}
            checked={updateStatus?.early_access === true}
            disabled={busy || !updateStatus || updateStatus.phase === "unavailable"}
            stateLabel={updateStatus?.early_access ? t(i18n)`On` : t(i18n)`Off`}
            onChange={(checked) => void onAct(async () => {
              await window.mdbaseConnect.setEarlyAccess(checked);
              onNotice(checked
                ? t(i18n)({ message: "This computer now gets each release as soon as it starts rolling out.", context: "Connect interface" })
                : t(i18n)({ message: "This computer now gets releases in stages, at most once a day.", context: "Connect interface" }));
            })}
          />
          {updateStatus?.early_access && <BloodPreview busy={busy} onAct={onAct} />}
          {updateStatus?.daemon_notice ? <SettingRow label={t(i18n)({ message: "mdbase daemon", context: "Connect interface" })} value={t(i18n)`Previous version restored`} detail={updateStatus.daemon_notice} /> : null}
        </div>
      </section>
      <section>
        <SectionHeading title={t(i18n)({ message: "Appearance", context: "Connect interface" })} note={t(i18n)({ message: "Use the system setting or keep a theme on this computer." })} />
        <div className="settings-rows">
          <div className="setting-row">
            <span><Trans>Theme</Trans></span>
            <div><strong><Trans>Color theme</Trans></strong><small><Trans>System follows your operating system appearance</Trans></small></div>
            <ThemeMenu />
          </div>
          <LanguageSetting />
        </div>
      </section>
      <section className="privacy-block"><span className="privacy-lock">⌁</span><div><strong><Trans>Folder locations are never uploaded.</Trans></strong><p><Trans>Collections stay on this computer. Synced collections send changes to mdbase; private sync encrypts them so mdbase cannot read them. Your account only receives collection names and app-access details.</Trans></p></div></section>
    </div>
  );
}

function ComputerNameRow({ name, busy, onAct, onNotice }: {
  name: string | null;
  busy: boolean;
  onAct(action: () => Promise<unknown>): Promise<void>;
  onNotice(value: string): void;
}) {
  useLocaleRevision();
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null) {
    return <div className="setting-row"><span><Trans>This computer</Trans></span><div><strong>{name ?? t(i18n)({ message: "Unnamed", context: "Connect interface" })}</strong><small><Trans>How this computer appears in your mdbase account</Trans></small></div><button className="mdbase-button is-tertiary" disabled={busy} onClick={() => setDraft(name ?? "")}><Trans>Rename</Trans></button></div>;
  }
  return (
    <div className="setting-row">
      <span><Trans>This computer</Trans></span>
      <div className="computer-name-form">
        <input className="mdbase-field" aria-label={t(i18n)({ message: "Computer name", context: "Connect interface" })} autoFocus value={draft} maxLength={100} disabled={busy} onChange={(event) => setDraft(event.target.value)} />
        <button className="mdbase-button" disabled={busy} onClick={() => setDraft(null)}><Trans>Cancel</Trans></button>
        <button className="mdbase-button is-primary" disabled={busy || !draft.trim()} onClick={() => void onAct(async () => {
          const renamed = await window.mdbaseConnect.renameComputer(draft.trim());
          setDraft(null);
          onNotice(t(i18n)`This computer is now called ${renamed.name}.`);
        })}><Trans>Save</Trans></button>
      </div>
    </div>
  );
}

function BloodPreview({ busy, onAct }: { busy: boolean; onAct(action: () => Promise<unknown>): Promise<void> }) {
  useLocaleRevision();
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let active = true;
    void window.mdbaseConnect.bloodPreview().then(found => { if (active) setAvailable(found); });
    return () => { active = false; };
  }, []);
  if (!available) return null;
  return (
    <div className="setting-row">
      <span><Trans>Blood preview</Trans></span>
      <div><small><Trans>Try the native app separately. This app will keep receiving updates.</Trans></small></div>
      <button className="mdbase-button is-tertiary" disabled={busy} onClick={() => void onAct(() => window.mdbaseConnect.openBloodPreview())}>
        <Trans>Open release page</Trans>
      </button>
    </div>
  );
}

function UpdateRow({ status, busy, onAct }: {
  status: DesktopUpdateStatus | null;
  busy: boolean;
  onAct(action: () => Promise<unknown>): Promise<void>;
}) {
  useLocaleRevision();
  const actions = updateActions(status ?? { can_check: false, can_install: false });
  return (
    <div className="setting-row">
      <span><Trans>Application</Trans></span>
      <div><strong>{status?.current_version ? t(i18n)`Version ${status.current_version}` : t(i18n)`Checking version…`}</strong><small role="status">{status?.message ?? t(i18n)({ message: "Reading update status…", context: "Connect interface" })}</small></div>
      {status && status.phase !== "unavailable" ? (
        <div className="update-actions">
          {actions.map((option) => (
            <button key={option.action} className="mdbase-button is-tertiary" disabled={busy || !option.enabled} onClick={() => void onAct(() =>
              option.action === "install" ? window.mdbaseConnect.installUpdate() : window.mdbaseConnect.checkForUpdates())}>
              {option.action === "install" ? status.install_labels?.settings : t(i18n)({ message: "Check for updates", context: "Connect interface" })}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function SettingRow({ label, value, detail, mono = false }: { label: string; value: string; detail: string; mono?: boolean }) {
  useLocaleRevision();
  return <div className="setting-row"><span>{label}</span><div><strong className={mono ? "mono" : ""}>{value}</strong><small>{detail}</small></div></div>;
}

function LocalizedApp() {
  const revision = useLocaleRevision();
  const [languageError, setLanguageError] = useState(false);
  useEffect(() => setLanguageError(false), [revision]);
  const showLanguageError = useCallback(() => setLanguageError(true), []);
  return <LocaleProvider runtime={runtime} onError={showLanguageError}>
    {languageError && <p role="alert">{t(i18n)`The language could not be loaded. Choose it again in Settings.`}</p>}
    <App />
  </LocaleProvider>;
}
createRoot(document.getElementById("root")!).render(<React.StrictMode><LocalizedApp /></React.StrictMode>);
