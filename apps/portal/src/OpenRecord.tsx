import { Trans } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { CaretRightIcon } from "@phosphor-icons/react/CaretRight";
import { ConnectManagementClient, ManagementApiError, type ManagementOverview } from "@mdbase/connect-management";
import { MdbaseMark } from "@mdbase-dev/ui/brand";
import { MinimalAuthPage } from "./auth-view";
import { parseRecordLink, recordUrl, type RecordLink } from "../../record-link";
import { recordHandlers, recordSignIn } from "./record-handlers";
import "./open-record.css";

const management = new ConnectManagementClient(location.origin);

export function OpenRecord() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const changed = () => setHash(location.hash);
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  const link = parseRecordLink(hash);
  return <MinimalAuthPage><section className="mdbase-page-panel record-chooser">
    {link ? <ChooseApp key={hash} link={link} choose={new URLSearchParams(hash.slice(1)).has("choose")} />
      : <><h1><Trans>Invalid record link</Trans></h1><p><Trans>Open the original link again or ask for a new one.</Trans></p></>}
  </section></MinimalAuthPage>;
}

function ChooseApp({ link, choose }: { link: RecordLink; choose: boolean }) {
  const [state, setState] = useState<ManagementOverview | "offline" | "login" | "storage">();
  const [remember, setRemember] = useState(false);
  const [preferred, setPreferred] = useState<string | null>(null);
  const preference = (user: string) => `mdbase:open:${user}:${link.collection}:${link.manuscript ? "manuscript" : "record"}`;
  useEffect(() => {
    const controller = new AbortController();
    management.overview({ nativeStorage: false, signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return;
      setState(data);
      const collection = data.native_collections?.find(item => item.id === link.collection);
      if (!collection) return;
      const key = preference(data.user.id);
      let saved;
      try { saved = localStorage.getItem(key); } catch { return; }
      if (!saved) return;
      const app = recordHandlers(data, collection, link).find(item => item.id === saved);
      if (!app) {
        try { localStorage.removeItem(key); } catch { /* A stale preference cannot launch an app. */ }
        return;
      }
      setPreferred(app.id);
      if (!choose) {
        // Back returns here to change the default, without redirecting again.
        history.replaceState(history.state, "", recordUrl(location.origin, link, true));
        location.assign(app.href);
      }
    }, reason => {
      if (!controller.signal.aborted) setState(reason instanceof ManagementApiError && reason.status === 401 ? "login" : "offline");
    });
    return () => controller.abort();
  }, []);
  if (!state) return <p role="status"><Trans>Checking access…</Trans></p>;
  const retry = <button className="mdbase-button" onClick={() => location.reload()}><Trans>Try again</Trans></button>;
  if (state === "offline") return <><h1><Trans>Couldn’t check access</Trans></h1>
    <p><Trans>Check your connection and try again.</Trans></p>{retry}</>;
  if (state === "login" || state === "storage") return <><h1><Trans>Sign in to open this record</Trans></h1>
    <p><Trans>This link doesn’t grant access.</Trans></p>
    {state === "storage" && <p role="alert"><Trans>Allow browser storage or reopen the link after signing in.</Trans></p>}
    <button className="mdbase-button is-primary" onClick={() => {
      if (state === "storage") { location.assign("/login"); return; }
      try { location.assign(recordSignIn(link, choose)); } catch { setState("storage"); }
    }}><Trans>Sign in</Trans></button></>;
  const collection = state.native_collections?.find(item => item.id === link.collection);
  if (!collection) return <><h1><Trans>Collection unavailable</Trans></h1>
    <p><Trans>Check your account or ask the owner for access. This link doesn’t grant access.</Trans></p>
    <a className="mdbase-button" href="/account"><Trans>Account</Trans></a></>;
  const apps = recordHandlers(state, collection, link);
  const key = preference(state.user.id);
  function save(id: string | null) {
    try {
      if (id) localStorage.setItem(key, id);
      else localStorage.removeItem(key);
      setPreferred(id);
    } catch { /* Opening once still works when storage is unavailable. */ }
  }
  if (!apps.length) return <><h1><Trans>No connected app can open this record</Trans></h1>
    <p><Trans>Connect Editor to this collection, then try again.</Trans></p>
    <a className="mdbase-button" href={`/?collection=${link.collection}`} target="_blank" rel="noopener noreferrer"><Trans>Apps</Trans></a> {retry}</>;
  return <>
    <h1><Trans>Open with…</Trans></h1>
    <p><bdi>{collection.display_name}</bdi></p>
    <div className="record-apps">
      {apps.map(app => <a key={app.id} href={app.href} referrerPolicy="no-referrer" onClick={() => { if (remember) save(app.id); }}>
        <MdbaseMark app={app.id === "writer" ? "writer" : undefined} />
        <span><strong>{app.name}</strong><small>{app.description}</small></span>
        {app.id === preferred && <small><Trans>Default</Trans></small>}
        <CaretRightIcon aria-hidden="true" />
      </a>)}
    </div>
    <label><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />
      {link.manuscript ? <Trans>Remember for manuscripts in this collection</Trans> : <Trans>Remember for records in this collection</Trans>}</label>
    {preferred && <button className="mdbase-button is-tertiary" onClick={() => save(null)}><Trans>Always ask</Trans></button>}
    <p className="record-privacy"><Trans>This link doesn’t grant access.</Trans></p>
  </>;
}
