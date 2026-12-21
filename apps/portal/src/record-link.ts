/** A locator, never a grant. Only the destination can resolve the record.
 * The SDK may change ?collection during sign-in, so bind both IDs together. */
export interface RecordLink {
  collection: string;
  id: string;
  manuscript: boolean;
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function validId(id: string) {
  return uuid.test(id) && id !== "00000000-0000-0000-0000-000000000000";
}

export function recordFragment({ collection, id }: RecordLink) {
  return `#record=${collection}/${id}`;
}

export function recordUrl(origin: string, link: RecordLink, choose = false) {
  const url = new URL("/open", origin);
  url.hash = recordFragment(link) + (link.manuscript ? "&kind=manuscript" : "") + (choose ? "&choose=1" : "");
  return url.href;
}

export function parseRecordLink(hash: string): RecordLink | null {
  const params = new URLSearchParams(hash.slice(1));
  const parts = params.get("record")?.split("/");
  if (params.getAll("record").length !== 1 || parts?.length !== 2 || !parts.every(validId)) return null;
  return { collection: parts[0], id: parts[1], manuscript: params.get("kind") === "manuscript" && params.getAll("kind").length === 1 };
}
