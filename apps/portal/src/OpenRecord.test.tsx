// @vitest-environment-options {"url":"https://connect.mdbase.dev/open"}
import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "./test/render";
import type { ManagementOverview } from "@mdbase/connect-management";
import { OpenRecord } from "./OpenRecord";
import { recordHandlers, recordSignIn, restoreRecordLink } from "./record-handlers";
import { parseRecordLink, recordFragment, recordUrl } from "../../record-link";

const link = { collection: "01900123-4567-7000-8000-000000000001", id: "01900123-4567-7000-8000-000000000002", manuscript: true };
const collection = { id: link.collection, display_name: "Drafts", sync: "private" };
function installation(app: string) {
  return { application_family_id: `bundle:dev.mdbase.${app}`, application_origin: `https://${app}.mdbase.dev`,
    collection_id: link.collection, available: true, sync: "private" };
}
const overview = { user: { id: "person" }, native_collections: [collection], grants: [],
  installation_access: ["editor", "writer", "editor", "reader"].map(installation) } as unknown as ManagementOverview;

afterEach(() => { history.replaceState(null, "", "/"); sessionStorage.clear(); });

it("keeps record identity out of requests and sign-in, restoring the link once in the initiating tab", () => {
  const url = new URL(recordUrl(location.origin, link));
  expect(url.search).toBe("");
  expect(parseRecordLink(url.hash)).toEqual(link);
  expect(parseRecordLink(url.hash + "&record=other")).toBeNull();
  expect(parseRecordLink("#record=../../note.md")).toBeNull();
  const login = new URL(recordSignIn(link, true));
  expect(login.href).not.toContain(link.id);
  expect(login.href).not.toContain(link.collection);
  history.replaceState(null, "", login.searchParams.get("return_to")!);
  restoreRecordLink();
  expect(location.href).toBe(recordUrl(location.origin, link, true));
  history.replaceState(null, "", login.searchParams.get("return_to")!);
  restoreRecordLink();
  expect(location.hash).toBe("");
});

it("offers only trusted handlers with matching active access, once per app", () => {
  const row = overview.native_collections![0];
  const handlers = (data = overview, request = link) => recordHandlers(data, row, request).map(app => app.id);
  expect(handlers()).toEqual(["editor", "writer"]);
  expect(handlers(overview, { ...link, manuscript: false })).toEqual(["editor"]);
  expect(recordHandlers(overview, row, link, "https://other.test")).toEqual([]);
  const [editor] = overview.installation_access!;
  const denied = { ...overview, installation_access: [
    { ...editor, available: false }, { ...editor, application_origin: "https://evil.test" },
    { ...editor, collection_id: "another" }, { ...editor, application_family_id: "fake" }
  ] };
  expect(handlers(denied)).toEqual([]);
  const grant = { ...editor, collection_kind: "private", revocation_status: "active", scope: { access: "full_collection" }, operations: ["read"] } as unknown as ManagementOverview["grants"][number];
  expect(handlers({ ...denied, grants: [grant] })).toEqual(["editor"]);
  expect(handlers({ ...denied, grants: [{ ...grant, revocation_status: "revoking" }, { ...grant, operations: [] },
    { ...grant, scope: { access: "contract", contracts: [] } }, { ...grant, reauthorization_required_at: "now" }] })).toEqual([]);
});

it("remembers an explicit choice for this account and collection, allows clearing, and drops stale choices", async () => {
  const request = vi.fn(async () => Response.json(overview));
  vi.stubGlobal("fetch", request);
  history.replaceState(null, "", recordUrl(location.origin, link, true));
  const page = render(<OpenRecord />);
  const writer = await screen.findByRole("link", { name: /Writer/ });
  expect(writer.getAttribute("href")).toBe(`https://writer.mdbase.dev/?collection=${link.collection}${recordFragment(link)}`);
  expect(JSON.stringify(request.mock.calls)).not.toContain(link.id);
  writer.addEventListener("click", event => event.preventDefault());
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(writer);
  expect(screen.getByText("Default")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Always ask" }));
  expect(screen.queryByText("Default")).toBeNull();
  fireEvent.click(writer);
  page.unmount();
  request.mockImplementation(async () => Response.json({ ...overview, installation_access: overview.installation_access!.slice(0, 1) }));
  render(<OpenRecord />);
  await screen.findByRole("link", { name: /Editor/ });
  expect(screen.queryByText("Default")).toBeNull();
  expect(screen.queryByRole("link", { name: /Writer/ })).toBeNull();
});

it.each([
  [401, {}, "Sign in to open this record"],
  [503, {}, "Couldn’t check access"],
  [200, { ...overview, native_collections: [] }, "Collection unavailable"],
  [200, { ...overview, installation_access: [] }, "No connected app can open this record"]
] as const)("handles %s with %s", async (status, data, heading) => {
  vi.stubGlobal("fetch", async () => Response.json(data, { status }));
  history.replaceState(null, "", recordUrl(location.origin, link));
  render(<OpenRecord />);
  await screen.findByRole("heading", { name: heading });
  expect(screen.queryByRole("link", { name: /Editor|Writer/ })).toBeNull();
});
