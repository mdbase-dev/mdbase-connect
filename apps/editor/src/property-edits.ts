import type { JsonObject } from "./connect-types";
import type { NoteDocument } from "./model";
import { frontmatterPatch } from "./note";
import { composeRecordSource } from "./record-source";

export type FieldPatch = ReturnType<typeof frontmatterPatch>;
type SaveFields = (base: NoteDocument, patch: FieldPatch) => Promise<NoteDocument | void>;
type SaveSource = (text: string, base: NoteDocument) => Promise<NoteDocument | false> | NoteDocument | false;

export function sourceOf(note: NoteDocument) {
  return note.document ?? composeRecordSource(note.frontmatter, note.body ?? "");
}

function applyPatch(base: JsonObject, patch: FieldPatch): JsonObject {
  const next = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next;
}

export function fieldsOverlap(base: NoteDocument, current: NoteDocument, patch: FieldPatch) {
  return Object.keys(patch).some(key => JSON.stringify(current.frontmatter[key]) !== JSON.stringify(base.frontmatter[key]));
}

/** Panel writing belongs to the open record, including while its panel is unmounted. */
export class PropertyEdits {
  fields?: { base: NoteDocument; values: JsonObject; raw: string; error?: string };
  source?: { base: NoteDocument; text: string };
  private savingSource?: Promise<NoteDocument | false>;
  private savingFields?: Promise<NoteDocument | void>;
  private listeners = new Set<() => void>();
  private version = 0;
  get fieldsSaving() { return !!this.savingFields; }
  get dirty() { return !!this.fields || !!this.source; }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.version;
  private changed() { this.version++; for (const listener of this.listeners) listener(); }

  editSource(note: NoteDocument, text: string) {
    const base = this.source?.base ?? note;
    this.source = !this.savingSource && text === sourceOf(base) ? undefined : { base, text };
    this.changed();
  }

  discardSource() {
    this.source = undefined;
    this.changed();
  }

  editFields(note: NoteDocument, values: JsonObject, raw: string, error?: string) {
    const base = this.fields?.base ?? note;
    this.fields = error || this.savingFields || Object.keys(frontmatterPatch(base.frontmatter, values)).length
      ? { base, values, raw, error } : undefined;
    this.changed();
  }

  resolveFields(note: NoteDocument, keepMine: boolean) {
    const fields = this.fields;
    this.fields = undefined;
    if (fields && keepMine) {
      const values = applyPatch(note.frontmatter, frontmatterPatch(fields.base.frontmatter, fields.values));
      this.editFields(note, values, JSON.stringify(values, null, 2));
    } else this.changed();
  }

  async saveFields(save: SaveFields): Promise<NoteDocument | void> {
    if (this.savingFields) {
      const requested = this.fields;
      await this.savingFields;
      // A queued blur may submit the edit it validated, never later invalid text.
      if (!requested || this.fields?.raw !== requested.raw) return;
      return this.saveFields(save);
    }
    const sent = this.fields;
    if (!sent || sent.error) return;
    const patch = frontmatterPatch(sent.base.frontmatter, sent.values);
    this.savingFields = Promise.resolve(save(sent.base, patch));
    try {
      const saved = await this.savingFields;
      const current = this.fields;
      if (current === sent) this.fields = undefined;
      else if (current) {
        // Compare later typing with the submission, including when the JSON is unfinished.
        this.fields = { ...current, base: { ...sent.base, frontmatter: sent.values } };
      }
      return saved ?? { ...sent.base, frontmatter: sent.values };
    } finally { this.savingFields = undefined; this.changed(); }
  }

  async saveSource(save: SaveSource): Promise<NoteDocument | false> {
    if (this.savingSource) {
      const saved = await this.savingSource;
      if (!saved || !this.source) return saved;
      return this.saveSource(save);
    }
    const sent = this.source;
    if (!sent) return false;
    this.savingSource = Promise.resolve(save(sent.text, sent.base)).then(saved => {
      if (saved) {
        const latest = this.source;
        this.source = latest && latest.text !== sent.text ? { ...latest, base: saved } : undefined;
        this.changed();
      }
      return saved;
    }).finally(() => { this.savingSource = undefined; });
    return this.savingSource;
  }
}
