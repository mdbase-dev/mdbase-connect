// For drafts written by Editor builds before SDK checkpoints. Remove one release
// after the migration has spent seven days in production.
import type { JsonObject, RecordCheckpointOptions, RecordSessionSnapshot } from "@mdbase-dev/sdk";
import type { NoteDocument } from "./model";

const prefix = "mdbase-editor:draft:v1:";
const retentionMs = 7 * 24 * 60 * 60 * 1000;

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function purgePrivateDrafts(server: string, collection: string): void {
  try {
    const start = prefix + JSON.stringify([server, collection]).slice(0, -1) + ",";
    for (const key of Object.keys(localStorage)) if (key.startsWith(start)) localStorage.removeItem(key);
  } catch { /* Storage can be disabled. Private leases never enable checkpoints. */ }
}

export function legacyNoteDraft(server: string, collection: string, path: string) {
  const key = prefix + JSON.stringify([server, collection, path]);
  let raw: string | null;
  try { raw = localStorage.getItem(key); } catch { return; }
  if (raw === null) return;

  let draft: NonNullable<RecordCheckpointOptions["importDraft"]> | undefined;
  let old;
  try { old = JSON.parse(raw); } catch { /* Malformed or expired entries retire after a successful open. */ }
  if (old && typeof old.body === "string" && typeof old.baseBody === "string"
      && object(old.patch) && object(old.baseFrontmatter) && Number.isFinite(old.savedAt) && (old.awaitingSync === true || Date.now() - old.savedAt <= retentionMs)) {
    // V1 encoded absence as null. A new key with null was explicitly set.
    const fields = Object.fromEntries(Object.entries(old.patch as JsonObject)
      .map(([k, v]) => [k, v === null && Object.hasOwn(old.baseFrontmatter, k) ? undefined : v]));
    draft = { body: old.body, baseBody: old.baseBody, fields, baseFrontmatter: old.baseFrontmatter };
  }
  const matches = (body: string | undefined, fields: JsonObject) => draft?.body === (body ?? "") &&
    Object.entries(draft?.fields ?? {}).every(([k, v]) => JSON.stringify(fields[k]) === JSON.stringify(v));
  return {
    draft,
    matches(record: NoteDocument) { return !record.pendingSync && matches(record.body, record.frontmatter as JsonObject); },
    finish(snapshot: RecordSessionSnapshot, imported: boolean) {
      if (draft && !imported && (snapshot.record.state.state === "pending" || !matches(snapshot.record.body, snapshot.record.frontmatter))) return;
      if (draft && imported) {
        const { checkpoint, record, body, frontmatter } = snapshot;
        if (!checkpoint?.stored || checkpoint.problem || body !== draft.body || checkpoint.baseBody !== draft.baseBody
            || JSON.stringify(checkpoint.baseFrontmatter) !== JSON.stringify(draft.baseFrontmatter)) return;
        // An existing SDK draft takes precedence over importDraft. Compare the
        // whole projected note so extra field edits cannot retire the old copy.
        const expected = { ...record.frontmatter, ...draft.fields };
        if (Object.keys({ ...expected, ...frontmatter }).some(key => JSON.stringify(expected[key]) !== JSON.stringify(frontmatter[key]))) return;
      }
      if (localStorage.getItem(key) === raw) localStorage.removeItem(key);
    }
  };
}
