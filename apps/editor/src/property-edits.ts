import type { RecordView } from "@mdbase-dev/sdk";
import type { NoteDocument } from "./model";
import { frontmatterPatch } from "./note";
import { composeRecordSource } from "./record-source";

export type FieldPatch = ReturnType<typeof frontmatterPatch>;
type SaveSource = (text: string, base: NoteDocument) => Promise<NoteDocument | false> | NoteDocument | false;

export function sourceOf(note: NoteDocument) {
  return note.document ?? composeRecordSource(note.frontmatter, note.body ?? "");
}

/** Only mounted panel inputs can hold writing outside the record session. */
export class PropertyEdits {
  focus?: { against: RecordView; values: NoteDocument["frontmatter"]; initialText: string; changed: boolean };
  raw?: { against: RecordView; text: string; baseValues: NoteDocument["frontmatter"]; values: NoteDocument["frontmatter"]; schemaInvalid?: boolean; error?: string };
  finish?: () => Promise<boolean>;
  source?: { base: NoteDocument; text: string };
  private savingSource?: Promise<NoteDocument | false>;
  private listeners = new Set<() => void>();
  private version = 0;
  get dirty() { return !!this.focus?.changed || !!this.raw?.error || !!this.source; }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.version;
  changed() { this.version++; for (const listener of this.listeners) listener(); }

  editSource(note: NoteDocument, text: string) {
    const base = this.source?.base ?? note;
    this.source = !this.savingSource && text === sourceOf(base) ? undefined : { base, text };
    this.changed();
  }

  discardSource() {
    this.source = undefined;
    this.changed();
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
        this.source = latest && latest.text !== sent.text ? { ...latest, base: saved.document === sent.text ? saved : latest.base } : undefined;
        this.changed();
      }
      return saved;
    }).finally(() => { this.savingSource = undefined; });
    return this.savingSource;
  }
}
