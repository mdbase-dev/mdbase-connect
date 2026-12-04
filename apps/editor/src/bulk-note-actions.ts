import { t } from "@lingui/core/macro";
import type { CollectionTypeDescriptor, JsonObject } from "./connect-types";
import { declaredFields } from "./field-reference";
import { isMdbaseError } from "@mdbase-dev/sdk";
import type { DocumentReplacement, NoteDocument, NoteSummary } from "./model";
import { pendingNoteRequestId } from "./pending-note-mutation";

export type BulkPropertyChange =
  | { kind: "add-tag" | "remove-tag"; tag: string }
  | { kind: "property"; field: string; value: unknown };

export interface BulkField {
  name: string;
  schema: JsonObject;
  rootSchema: JsonObject;
  shared: boolean;
}

/** Only declared fields, with one compatible contract across the selection. */
export function bulkFields(notes: readonly Pick<NoteSummary, "types">[], types: CollectionTypeDescriptor[]): BulkField[] {
  const perNote = notes.map((note) => {
    const fields = new Map<string, { schema: JsonObject; rootSchema: JsonObject }>();
    for (const name of note.types) {
      const type = types.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
      if (!type) continue;
      for (const [field, schema] of declaredFields(type)) fields.set(field, { schema, rootSchema: type.schema });
    }
    return fields;
  });
  const names = [...new Set(perNote.flatMap((fields) => [...fields.keys()]))].sort();
  return names.map((name) => {
    const first = perNote.find((fields) => fields.has(name))!.get(name)!;
    return { name, ...first, shared: perNote.every((fields) => {
      const field = fields.get(name);
      return field && JSON.stringify(field.schema) === JSON.stringify(first.schema)
        && (!JSON.stringify(first.schema).includes('"$ref"') || JSON.stringify(field.rootSchema) === JSON.stringify(first.rootSchema));
    }) };
  });
}

export function bulkFrontmatter(document: NoteDocument, change: BulkPropertyChange): JsonObject {
  if (change.kind === "property") return { ...document.frontmatter, [change.field]: change.value };
  const current = document.frontmatter.tags;
  if (current !== undefined && current !== null && typeof current !== "string" && !(Array.isArray(current) && current.every((tag) => typeof tag === "string"))) throw new Error(t`Tags must be text or a list of text before they can be changed together.`);
  const tags: string[] = Array.isArray(current) ? current as string[] : typeof current === "string" ? [current] : [];
  const normalize = (tag: string) => tag.replace(/^#/, "").trim();
  const tag = normalize(change.tag);
  const next = change.kind === "add-tag"
    ? tags.some((value) => normalize(value) === tag) ? tags : [...tags, tag]
    : tags.filter((value) => normalize(value) !== tag);
  if (JSON.stringify(next) === JSON.stringify(tags)) return document.frontmatter;
  return { ...document.frontmatter, tags: next };
}

export interface BatchResult<Value> {
  succeeded: Array<{ path: string; value: Value }>;
  failed: Array<{ path: string; error: unknown }>;
}

/** Serial batches respect the existing per-note operation queue; failures don't skip later notes. */
export async function runNoteBatch<Value>(paths: readonly string[], operation: (path: string) => Promise<Value | undefined>): Promise<BatchResult<Value>> {
  const result: BatchResult<Value> = { succeeded: [], failed: [] };
  const uniquePaths = [...new Set(paths)];
  for (const [index, path] of uniquePaths.entries()) {
    try {
      const value = await operation(path);
      if (value !== undefined) result.succeeded.push({ path, value });
    } catch (error) {
      result.failed.push({ path, error });
      if (pendingNoteRequestId(error)) {
        result.failed.push(...uniquePaths.slice(index + 1).map((path) => ({ path, error: new Error(t`Not changed because an earlier note's change isn't confirmed yet.`) })));
        break;
      }
    }
  }
  return result;
}

/** Each session keeps its queue until the shared receipt and readbacks settle.
 * Limit both concurrent preparation and the number of documents in a submit. */
export async function runPropertyBatch<Value>(paths: string[],
  edit: (path: string, replace: (change: DocumentReplacement) => Promise<NoteDocument>) => Promise<Value | undefined>,
  submit: (changes: DocumentReplacement[]) => Promise<NoteDocument[]>, pending: () => boolean): Promise<BatchResult<Value>> {
  const result: BatchResult<Value> = { succeeded: [], failed: [] };
  const unique = [...new Set(paths)];
  const window = 16;
  for (let start = 0; start < unique.length; start += window) {
    if (pending()) {
      for (const path of unique.slice(start)) result.failed.push({ path, error: new Error(t`Not changed because an earlier note's change isn't confirmed yet.`) });
      break;
    }
    const writes: Array<{ change: DocumentReplacement; resolve(note: NoteDocument): void; reject(error: unknown): void }> = [];
    const done: Promise<void>[] = [];
    await Promise.all(unique.slice(start, start + window).map(path => new Promise<void>(ready => {
      done.push(edit(path, change => new Promise<NoteDocument>((resolve, reject) => {
        writes.push({ change, resolve, reject });
        ready();
      })).then(value => {
        if (value !== undefined) result.succeeded.push({ path, value });
      }, error => { result.failed.push({ path, error }); }).finally(ready));
    })));
    if (writes.length) {
      try {
        const documents = await submit(writes.map(write => write.change));
        writes.forEach((write, i) => write.resolve(documents[i]));
      } catch (error) {
        // A refused atomic group changed nothing. Isolate invalid records so
        // one stale revision or oversized group doesn't discard its neighbours.
        const isolate = writes.length > 1 && isMdbaseError(error)
          && (["invalid_record", "not_found", "too_large", "invalid_request"].includes(error.code)
            || (error.code === "conflict" && error.reason !== undefined));
        for (const write of writes) {
          if (!isolate || pending()) { write.reject(error); continue; }
          try { write.resolve((await submit([write.change]))[0]); }
          catch (singleError) { write.reject(singleError); }
        }
      }
    }
    await Promise.all(done);
  }
  return result;
}
