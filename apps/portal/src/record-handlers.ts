import type { ManagementOverview, NativeCollection } from "@mdbase/connect-management";
import { collectionAppUrl, officialAppsAt } from "@mdbase/connect-ui/home";
import { recordFragment, recordUrl, parseRecordLink, validId, type RecordLink } from "../../record-link";
import { managedOriginsFor, signInRedirectUrl } from "./portal-model";

/** Account visibility and approval make an app a candidate. The app's own
 * SDK still checks this device's access. Never take a launch URL from a link,
 * a manifest, an access row or a saved preference. */
export function recordHandlers(data: ManagementOverview, collection: NativeCollection, link: RecordLink, origin = location.origin) {
  if (collection.id !== link.collection) return [];
  return officialAppsAt(managedOriginsFor(origin)).flatMap(app => {
    if (app.id !== "editor" && !(app.id === "writer" && link.manuscript)) return [];
    const matches = (row: { collection_id: string | null; application_family_id?: string; application_origin: string }) =>
      row.collection_id === link.collection && row.application_family_id === `bundle:dev.mdbase.${app.id}`
      && row.application_origin === app.url;
    const approved = data.installation_access?.some(row => matches(row) && row.available && row.sync === collection.sync)
      || data.grants.some(row => matches(row) && row.collection_kind === collection.sync
        && row.revocation_status === "active" && !row.reauthorization_required_at
        && row.scope.access === "full_collection" && row.operations.includes("read"));
    if (!approved) return [];
    const url = new URL(collectionAppUrl(app.url, link.collection));
    if (app.id === "editor") url.searchParams.set("server", origin);
    url.hash = recordFragment(link);
    return [{ ...app, href: url.href }];
  });
}

// Only a random tab-local handle goes through the server-visible sign-in return URL.
const pending = "mdbase:pending-record";
export function recordSignIn(link: RecordLink, choose: boolean) {
  const token = crypto.randomUUID();
  sessionStorage.setItem(pending, JSON.stringify({ token, hash: new URL(recordUrl(location.origin, link, choose)).hash }));
  return signInRedirectUrl(location.origin, false, new URL(`/open?resume=${token}`, location.origin).href);
}

export function restoreRecordLink() {
  const token = new URLSearchParams(location.search).get("resume");
  if (!token || !validId(token) || location.hash) return;
  try {
    const saved = JSON.parse(sessionStorage.getItem(pending) ?? "null");
    if (saved?.token !== token) return;
    sessionStorage.removeItem(pending);
    const link = parseRecordLink(saved.hash);
    if (link) history.replaceState(history.state, "", recordUrl(location.origin, link, new URLSearchParams(saved.hash.slice(1)).has("choose")));
  } catch { /* An expired or inaccessible handoff shows the invalid link page. */ }
}
