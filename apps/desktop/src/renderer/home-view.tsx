import { t, plural } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { AppTile, McpConnectRow, appsByCollection, homeApps, officialAppsAt, type LaunchableApp } from "@mdbase/connect-ui/home";
import { i18n, useLocaleRevision } from "@mdbase-dev/ui/i18n";
import React, { useEffect, useMemo, useState } from "react";
import { managedAppOrigins } from "../../../../scripts/lib/managed-app-origins.mjs";
import { StatusGlyph } from "@mdbase/connect-ui/status-glyph";
import { byName } from "./collections-view";
import { presentCollection } from "./daemon-view.mjs";
import { Empty } from "./ui-components";
import { pollWhileVisible } from "./visible-poll.mjs";
import { retainSnapshot } from "./snapshot.mjs";
import { message, type Route } from "./view-model";

const APPS_POLL_MS = 60_000;
const COLLECTION_PREVIEW_SIZE = 12;

const listFormat = (names: string[]) => new Intl.ListFormat(i18n.locale, { type: "conjunction" }).format(names);

/** The managed environment origins this computer is signed in to; undefined for a custom server. */
const originsFor = (environment: string | undefined) => managedAppOrigins[environment as keyof typeof managedAppOrigins];

export function HomeView({ environment, collections, running, pendingApps, busy, onNavigate, onOpenCollection, onReview, onAdd, onCreate, onAct }: {
  environment: string | undefined;
  collections: DaemonCollection[];
  running: boolean;
  pendingApps: string[];
  busy: boolean;
  onNavigate(route: Route): void;
  onOpenCollection(id: string): void;
  onReview(): void;
  onAdd(): void;
  onCreate(): void;
  onAct(action: () => Promise<unknown>): Promise<void>;
}) {
  const localeRevision = useLocaleRevision();
  const [approved, setApproved] = useState<AccountApplication[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    const load = () => window.mdbaseConnect.listApps().then(
      (result) => { if (current) { setApproved((previous) => retainSnapshot(previous, result.applications)); setFailure(null); } },
      (reason) => { if (current) setFailure(message(reason)); }
    );
    const stopPolling = pollWhileVisible(load, APPS_POLL_MS);
    return () => { current = false; stopPolling(); };
  }, []);

  const origins = originsFor(environment);
  const { yours, suggested } = useMemo(
    () => homeApps(approved ?? [], officialAppsAt(origins), pendingApps),
    [approved, origins, pendingApps]
  );
  const usedBy = useMemo(() => appsByCollection(approved ?? []), [approved]);
  // By name like Collections, with the ones that need the user first so none hides below the preview.
  const preview = useMemo(() => {
    const rows = byName(collections).map((collection) => ({ collection, view: presentCollection(collection, running) }));
    return [...rows.filter(({ view }) => view.attention), ...rows.filter(({ view }) => !view.attention)].slice(0, COLLECTION_PREVIEW_SIZE);
  }, [collections, running, localeRevision]);
  const open = (url: string) => void onAct(() => window.mdbaseConnect.openApp(url));

  return (
    <div className="workspace-stack home">
      {pendingApps.length > 0 && <div className="mdbase-message home-pending" role="status">
        <span>{t(i18n)`${plural(pendingApps.length, { one: "# app is waiting for your approval.", other: "# apps are waiting for your approval." })}`}</span>
        <button className="mdbase-button" onClick={onReview}><Trans>Review</Trans></button>
      </div>}

      {(yours.length > 0 || failure || (approved && suggested.length === 0)) && <section aria-labelledby="home-apps">
        <h2 id="home-apps" className="home-heading">{t(i18n)`Your apps`}</h2>
        {failure && <div className="mdbase-message is-error" role="alert">{t(i18n)`Your apps could not be listed. ${failure}`}</div>}
        {yours.length > 0
          ? <ul className="app-grid">{yours.map(app => <OpenTile key={app.key} app={app} busy={busy} onOpen={open} />)}</ul>
          : !failure && <p className="home-note">{t(i18n)`Apps you approve appear here.`}</p>}
      </section>}

      {(suggested.length > 0 || origins) && <div className="home-more-group">
        {suggested.length > 0 && <section aria-labelledby="home-more">
          <h2 id="home-more" className="home-heading">{yours.length > 0 ? t(i18n)`More apps from mdbase` : t(i18n)`Start with an app`}</h2>
          <ul className="app-grid">{suggested.map(app => <OpenTile key={app.key} app={app} busy={busy} onOpen={open} />)}</ul>
          <p className="home-note">{t(i18n)`An app asks for access to a collection the first time you use it, and you choose what it can do.`}</p>
        </section>}
        {origins && <McpConnectRow onOpenSetup={open} />}
      </div>}

      <section aria-labelledby="home-collections">
        <div className="home-heading-row">
          <h2 id="home-collections" className="home-heading"><Trans context="Connect interface">Collections</Trans></h2>
          {collections.length > 0 && <button className="mdbase-button is-tertiary" disabled={busy || !running} onClick={onAdd}><Trans>Add existing folder</Trans></button>}
        </div>
        {collections.length === 0 ? <>
          <Empty title={t(i18n)({ message: "Add your first collection" })} text={t(i18n)({ message: "Choose a folder of Markdown notes, or create a new one. It stays on this computer; your apps reach it through mdbase." })} />
          <div className="collection-config-actions">
            <button className="mdbase-button is-primary" disabled={busy || !running} onClick={onAdd}><Trans>Add existing folder</Trans></button>
            <button className="mdbase-button" disabled={busy || !running} onClick={onCreate}><Trans>Create collection</Trans></button>
          </div>
        </> : <ul className="home-collections">
          {preview.map(({ collection, view }) => {
            const apps = usedBy.get(collection.id) ?? [];
            return <li key={collection.id}>
              <a href="#collections" onClick={(event) => { event.preventDefault(); onOpenCollection(collection.id); }}>
                <strong>{collection.name}</strong>
                <span>{view.glyph && <StatusGlyph state={view.glyph} />}{view.mode ? `${view.status} · ${view.mode}` : view.status}</span>
                <small>{apps.length > 0 ? listFormat(apps) : t(i18n)`No apps yet`}</small>
              </a>
            </li>;
          })}
        </ul>}
        {collections.length > COLLECTION_PREVIEW_SIZE && <button className="mdbase-button" onClick={() => onNavigate("collections")}><Trans>View all collections</Trans></button>}
      </section>

      {(yours.some(app => app.url) || suggested.length > 0) &&
        <p className="home-note">{t(i18n)`Apps open in a window of their own in your default browser.`}</p>}
    </div>
  );
}

function OpenTile({ app, busy, onOpen }: { app: LaunchableApp; busy: boolean; onOpen(url: string): void }) {
  useLocaleRevision();
  return <AppTile app={app}>
    {app.url && <button className="mdbase-button" disabled={busy} aria-label={t(i18n)`Open ${app.name}`} onClick={() => onOpen(app.url!)}><Trans>Open</Trans></button>}
  </AppTile>;
}
