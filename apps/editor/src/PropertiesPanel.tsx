import { i18n } from "@lingui/core";
import { displayLocale } from "./i18n/format";
import { Trans } from "@lingui/react/macro";
import { plural, t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import {
  FileCodeIcon as FileCode2,
  DotsThreeIcon as MoreHorizontal,
  XIcon as X
} from "./icons";
import { useDeferredValue, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CollectionTypeDescriptor, JsonObject } from "./connect-types";
import { declaredFields } from "./field-reference";
import { CodeEditor } from "./CodeEditor";
import { ConflictResolver } from "./ConflictResolver";
import { Menu, useMenuTrigger } from "@mdbase-dev/ui/menu";
import type { NoteDocument } from "./model";
import { type PropertyEdits, sourceOf, type FieldPatch, type HeldFieldConflict } from "./property-edits";
import { frontmatterPatch, noteWordCount, sameFieldValue } from "./note";
import { useDelayedBusy } from "./use-delayed-busy";
import { isEmptyValue, PropertyList, type PropertyInfo } from "@mdbase-dev/ui/properties";
import "@mdbase-dev/ui/properties.css";
import { propertyValidationErrors } from "./StructuredPropertiesEditor";
import type { RecordLinking } from "./LinkPropertyEditor";
import { propertyInfos } from "./property-info";
import { usePropertyRecords } from "./property-records";
import { recordLinkProperties } from "./record-links";

function copyField(target: JsonObject, source: JsonObject, key: string) {
  if (Object.hasOwn(source, key)) target[key] = source[key];
  else delete target[key];
}

interface PropertiesPanelProps {
  note: NoteDocument;
  types: CollectionTypeDescriptor[];
  /** The note's text as edited, which may be ahead of `note`. */
  body?: string;
  /** How this collection's records are found, opened and made when a property links to one. */
  linking?: RecordLinking;
  readOnly?: boolean;
  onClose: () => void;
  edits: PropertyEdits;
  values: JsonObject;
  confirmDiscard: () => Promise<boolean>;
  onDiscardInvalid?: () => void;
  onSave: (patch: FieldPatch, against: JsonObject) => HeldFieldConflict | void;
  onSaveDocument?: (document: string, base: NoteDocument) => Promise<NoteDocument | false> | NoteDocument | false;
}

export function PropertiesPanel({
  note,
  types,
  body = note.body ?? "",
  linking,
  readOnly = false,
  onClose,
  edits,
  values, confirmDiscard, onDiscardInvalid,
  onSave,
  onSaveDocument
}: PropertiesPanelProps) {
  useLingui();
  const menu = useMenuTrigger();
  // Counting waits until typing pauses, so a long note keeps up with the keyboard.
  const countedBody = useDeferredValue(body);
  const wordCount = useMemo(() => noteWordCount(countedBody), [countedBody]);
  const invalidDiscard = useRef(onDiscardInvalid);
  invalidDiscard.current = onDiscardInvalid;
  useSyncExternalStore(edits.subscribe, edits.snapshot);
  const held = edits.held;
  const conflict = held?.conflict;
  const draft = held?.values ?? edits.heldFocus?.values ?? values;
  // Keep a focused editor's formatting while it still describes the session's fields.
  const raw = held?.text ?? (edits.raw && sameFieldValue(edits.raw.values, values)
    ? edits.raw.text : JSON.stringify(draft, null, 2));
  const rawError = edits.raw?.error;
  const source = edits.source?.text ?? sourceOf(note);
  const contract = useMemo(() => mergedSchema(note.types, types), [note.types, types, i18n.locale]);
  const linkRules = useMemo(() => recordLinkProperties(note.types, types), [note.types, types]);
  const links = useMemo(() => linking && { ...linking, properties: linkRules }, [linking, linkRules]);
  const declared = useMemo(() => propertyInfos(contract.properties, contract.required, linkRules, draft), [contract, linkRules, draft]);
  const [showEmpty, setShowEmpty] = useState(readShowEmptyProperties);
  const [listResetKey, setListResetKey] = useState(0);
  const fieldsRef = useRef<HTMLDivElement>(null);
  const advancedRef = useRef<HTMLDivElement>(null);
  const [hasNativeEmptyToggle, setHasNativeEmptyToggle] = useState(false);
  const emptyTopLevel = useMemo(() => countEmptyTopLevel(draft, declared), [draft, declared]);
  const emptyNested = useMemo(() => countEmptyNestedParts(draft, declared), [draft, declared]);
  const displayedDraft = useMemo(
    () => showEmpty && !readOnly ? expandEmptyNestedParts(draft, declared) : draft,
    [draft, declared, showEmpty, readOnly]
  );
  const showEmptyFieldsLabel = (count: number) => plural(count, { one: "Show # empty field", other: "Show # empty fields" });
  const propertyListLabels = useMemo(() => ({
    showEmpty: (count: number) => showEmptyFieldsLabel(count <= emptyTopLevel ? count + emptyNested : count),
    hideEmpty: t`Hide empty fields`
  }), [emptyTopLevel, emptyNested, i18n.locale]);
  const [mode, setMode] = useState<"fields" | "json" | "source">("fields");
  const [saving, setSaving] = useState(false);
  const slowSourceSave = useDelayedBusy(saving, note.path);
  const [sourceSaveError, setSourceSaveError] = useState<string>();
  const sourceChanged = !!edits.source;
  const fieldErrors = propertyValidationErrors(draft, contract);
  const records = usePropertyRecords(links, draft);
  // What the note's type provides without the file holding it: a default, or a value worked out from others.
  const automatic = Object.fromEntries(Object.entries(note.effectiveFrontmatter ?? {})
    .filter(([name, value]) => !(name in draft) || JSON.stringify(draft[name]) !== JSON.stringify(value)));

  useLayoutEffect(() => {
    const container = fieldsRef.current;
    if (!container || mode !== "fields") {
      setHasNativeEmptyToggle(false);
      return;
    }
    setHasNativeEmptyToggle(Boolean(container.querySelector(".mdbase-properties .mdbase-properties-action.is-toggle")));
  }, [mode, displayedDraft, declared, showEmpty, listResetKey, readOnly]);

  // Keep the editing control mounted until its normal blur handler hands over its text.
  const finishingField = readOnly && edits.heldFocus;
  useLayoutEffect(() => { if (finishingField) finishingField.input.blur(); }, [finishingField]);

  function toggleEmptyProperties() {
    const next = !showEmpty;
    writeShowEmptyProperties(next);
    setShowEmpty(next);
    if (!next) setListResetKey((value) => value + 1);
  }

  function handoffValues(next: JsonObject, text: string, baseValues: JsonObject, answer?: typeof held) {
    const patch = frontmatterPatch(baseValues, next);
    const schemaInvalid = Object.keys(propertyValidationErrors(next, contract)).length > 0;
    if (schemaInvalid) {
      edits.raw = Object.keys(patch).length ? { text, values: next, baseValues, schemaInvalid } : undefined;
    } else {
      try {
        // Choosing the displayed value still depends on that field matching it.
        for (const key of answer?.conflict?.keys ?? []) patch[key] = next[key] as FieldPatch[string];
        const conflict = Object.keys(patch).length ? onSave(patch, baseValues) : undefined;
        if (conflict && answer) {
          for (const key of conflict.keys) {
            copyField(next, answer.values, key);
          }
          text = JSON.stringify(next, null, 2);
        }
        edits.raw = conflict ? { text, values: next, baseValues, conflict } :
          advancedRef.current?.contains(document.activeElement) ? { text, values: next, baseValues: next } : undefined;
      } catch (error) {
        edits.raw = { text, values: next, baseValues, error: String(error) };
      }
    }
    edits.changed();
  }

  function chooseHeldFields(keepMine: boolean) {
    if (!held || !conflict) return;
    const base = conflict.values;
    const chosen = { ...base };
    for (const key of Object.keys(frontmatterPatch(held.baseValues, held.values))) copyField(chosen, held.values, key);
    for (const key of conflict.keys) copyField(chosen, keepMine ? held.values : base, key);
    handoffValues(chosen, JSON.stringify(chosen, null, 2), base, held);
  }

  function changeField(name: string, value: unknown) {
    const cleaned = stripUndefinedValues(value);
    const next = { ...draft };
    if (cleaned === null || (isPlainObject(cleaned) && !Object.keys(cleaned).length && !(name in draft))) delete next[name];
    else next[name] = cleaned;
    const base = held?.baseValues ?? edits.heldFocus?.values ?? values;
    // An input may hand over its text and stay focused for the next entry.
    edits.focus = undefined;
    handoffValues(next, JSON.stringify(next, null, 2), base);
    if (edits.raw?.error) setMode("json");
  }

  function updateRaw(text: string) {
    if (readOnly) return;
    const baseValues = held?.baseValues ?? values;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!isPlainObject(parsed)) throw new Error(t`Frontmatter must be a JSON object.`);
      handoffValues(parsed as JsonObject, text, baseValues);
    } catch (error) {
      edits.raw = { text, baseValues, values: draft, error: error instanceof Error ? error.message : t`Invalid JSON.` };
      edits.changed();
    }
  }

  async function saveSource() {
    if (readOnly || !onSaveDocument || !edits.source) return;
    setSaving(true);
    setSourceSaveError(undefined);
    try {
      const saved = await edits.saveSource(onSaveDocument);
      if (!saved) throw new Error(t`Source could not be saved. Your edits are still here.`);
      return true;
    } catch (error) {
      setSourceSaveError(error instanceof Error ? error.message : t`Source could not be saved. Your edits are still here.`);
    } finally { setSaving(false); }
  }

  async function finish() {
    const active = document.activeElement;
    if (active instanceof HTMLElement && fieldsRef.current?.contains(active)) active.blur();
    if (edits.source && !readOnly && await saveSource() && !edits.dirty) return true;
    if (edits.raw?.schemaInvalid) {
      edits.raw = undefined;
      edits.changed();
      invalidDiscard.current?.();
    }
    if (!edits.dirty) return true;
    if (!await confirmDiscard()) return false;
    edits.raw = undefined;
    edits.focus = undefined;
    edits.discardSource();
    return true;
  }

  useLayoutEffect(() => {
    edits.finish = finish;
    return () => { edits.finish = undefined; };
  });

  useLayoutEffect(() => () => {
    if (edits.raw?.schemaInvalid) invalidDiscard.current?.();
    edits.focus = undefined;
    edits.raw = undefined;
  }, [edits]);

  async function switchMode(next: typeof mode) {
    if (next === mode) return;
    if ((edits.dirty || edits.raw?.schemaInvalid) && !await finish()) return;
    setMode(next);
    setSourceSaveError(undefined);
  }
  function closePanel() { void finish().then(ok => { if (ok) onClose(); }); }

  return <aside className="properties-panel" aria-label={t`Note properties`}>
    <header className="panel-header">
      <div><h2><Trans>Properties</Trans></h2><p>{note.types.length ? note.types.join(", ") : t`No type`}</p></div>
      <button className="icon-button" aria-label={t`Close properties`} data-inspector-close onClick={closePanel}><X aria-hidden="true" /></button>
    </header>

    <div className="property-view-controls">
      <div className="panel-tabs" role="tablist" aria-label={t`Properties format`} onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const modes = ["fields", "json"] as const;
        const offset = event.key === "ArrowRight" ? 1 : -1;
        const next = modes[((mode === "json" ? 1 : 0) + offset + modes.length) % modes.length];
        void switchMode(next);
        document.getElementById(`properties-${next}-tab`)?.focus();
      }}>
        <button id="properties-fields-tab" role="tab" aria-controls={mode === "fields" ? "properties-fields-panel" : undefined} aria-selected={mode === "fields"} tabIndex={mode !== "json" ? 0 : -1} onClick={() => void switchMode("fields")}><Trans>Fields</Trans></button>
        <button id="properties-json-tab" role="tab" aria-controls={mode === "json" ? "properties-json-panel" : undefined} aria-selected={mode === "json"} tabIndex={mode === "json" ? 0 : -1} onClick={() => void switchMode("json")}><Trans>Advanced</Trans></button>
      </div>
      <div className="note-actions">
        <button {...menu.triggerProps} className="icon-button" aria-label={t`Property options`}><MoreHorizontal aria-hidden="true" /></button>
        <Menu open={menu.open} id={menu.id} label={t`Property options`} triggerRef={menu.trigger} onClose={menu.close}>
          <button role="menuitem" className="mdbase-menu-item" onClick={() => { menu.close(true); void switchMode(mode === "source" ? "fields" : "source"); }}><FileCode2 aria-hidden="true" />{mode === "source" ? t`Back to fields` : t`Edit as source`}</button>
        </Menu>
      </div>
    </div>

    {mode === "fields" ? <div id="properties-fields-panel" ref={fieldsRef} className="property-fields" role="tabpanel" aria-labelledby="properties-fields-tab"
      onChangeCapture={event => {
        const input = event.target;
        if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) {
          // Before React commits this change, defaultValue is the input's previous text.
          edits.focus ??= { input, initialText: input.defaultValue, values };
          if (input.value === edits.focus.initialText) edits.focus = undefined;
        }
      }}
      onBlur={() => { edits.focus = undefined; edits.changed(); }}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest(".mdbase-properties .mdbase-properties-action.is-toggle")) {
          const next = readShowEmptyProperties();
          setShowEmpty(next);
          if (!next) setListResetKey((value) => value + 1);
        }
      }}>
      {!declared.length && !Object.keys(draft).length && <p className="quiet-empty"><Trans>Add a property to keep details like tags, dates, or a status with this note.</Trans></p>}
      <PropertyList key={listResetKey} values={displayedDraft} declared={declared} errors={fieldErrors} records={records} labels={propertyListLabels} onChange={readOnly && !finishingField ? undefined : changeField} />
      {!readOnly && !hasNativeEmptyToggle && (emptyTopLevel > 0 || emptyNested > 0) && <div className="mdbase-properties-foot property-fields-empty-foot">
        <button type="button" className="mdbase-properties-action is-toggle" aria-expanded={showEmpty} onClick={toggleEmptyProperties}>
          {showEmpty
            ? t`Hide empty fields`
            : showEmptyFieldsLabel(emptyTopLevel + emptyNested)}
        </button>
      </div>}
      {Object.keys(automatic).length > 0 && <section className="effective-properties" aria-label={t`Automatic properties`}>
        <div><h3><Trans>Automatic</Trans></h3><p><Trans>Provided by the note's type, not stored in this file.</Trans></p></div>
        <PropertyList values={automatic} declared={providedFields(declared, automatic)} records={records} onChange={undefined} />
      </section>}
    </div> : mode === "json" ? <div ref={advancedRef}
      onBlurCapture={() => { if (!edits.held) { edits.raw = undefined; edits.changed(); } }}
      id="properties-json-panel" className="raw-properties" role="tabpanel" aria-labelledby="properties-json-tab">
      <p className="raw-properties-note"><Trans>Edit the underlying property values. Other apps use these values too.</Trans></p>
      <CodeEditor value={raw} onChange={updateRaw} label={t`Raw frontmatter JSON`} language="json" lineWrapping={false} readOnly={readOnly} />
      {rawError && <p className="property-error" role="alert">{rawError}</p>}
    </div> : <div id="properties-source-panel" className="record-source" role="region" aria-label={t`Record source`}>
      <p><Trans>Exact Markdown source, including YAML frontmatter and body.</Trans></p>
      <CodeEditor value={source} onChange={(value) => { if (!readOnly) edits.editSource(note, value); }} onBlur={() => { if (!readOnly) void saveSource(); }} label={t`Complete record source`} language="markdown" lineWrapping={false} readOnly={readOnly} />
    </div>}

    <dl className="file-facts">
      <div><dt><Trans>Words</Trans></dt><dd>{wordCount.toLocaleString(displayLocale())}</dd></div>
      {note.file?.size !== undefined && <div><dt><Trans>Size</Trans></dt><dd>{formatBytes(note.file.size)}</dd></div>}
      {note.file?.mtime && !Number.isNaN(Date.parse(note.file.mtime)) && <div><dt><Trans>Modified</Trans></dt><dd>{formatDate(note.file.mtime)}</dd></div>}
    </dl>

    <div className="property-footer">
      {conflict && held && <ConflictResolver fields={conflict.keys} disabled={readOnly}
        local={{ frontmatter: held.values }} remote={{ frontmatter: conflict.values }}
        onUseRemote={() => chooseHeldFields(false)} onKeepLocal={() => chooseHeldFields(true)} />}
      {sourceSaveError && <p className="property-error" role="alert">{sourceSaveError}</p>}
      {mode === "source"
        ? <div className="source-save-actions">
          <p className="property-save-state" aria-live="polite">{slowSourceSave
            ? t`Saving…`
            : sourceChanged
              ? t`Source saves when focus leaves the editor`
              : ""}</p>
          <button className="property-save mdbase-button is-primary" disabled={readOnly || !sourceChanged || saving} onClick={() => { void saveSource().then(ok => { if (ok && !edits.source) onClose(); }); }}>{slowSourceSave ? t`Saving…` : t`Save source`}</button>
        </div>
        : <p className="property-save-state" aria-live="polite">{rawError
          ? t`Fix the JSON to continue saving`
          : Object.keys(fieldErrors).length ? t`Fix invalid fields to continue saving` : ""}</p>}
    </div>
  </aside>;
}

function mergedSchema(typeNames: string[], types: CollectionTypeDescriptor[]): { properties: Record<string, JsonObject>; required: string[] } {
  const properties: Record<string, JsonObject> = {};
  const required = new Set<string>();
  for (const typeName of typeNames) {
    const descriptor = types.find((type) => type.name.toLocaleLowerCase() === typeName.toLocaleLowerCase());
    if (descriptor) Object.assign(properties, Object.fromEntries(declaredFields(descriptor)));
    if (Array.isArray(descriptor?.schema.required)) {
      for (const name of descriptor.schema.required) if (typeof name === "string") required.add(name);
    }
  }
  return { properties, required: [...required] };
}

function formatBytes(value: number): string {
  if (value < 1_000) return `${value} B`;
  if (value < 1_000_000) return `${(value / 1_000).toFixed(1)} KB`;
  return `${(value / 1_000_000).toFixed(1)} MB`;
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat(displayLocale(), { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

const SHOW_EMPTY_PROPERTIES_KEY = "mdbase:show-empty-properties";

function readShowEmptyProperties(): boolean {
  try {
    return localStorage.getItem(SHOW_EMPTY_PROPERTIES_KEY) === "1";
  } catch {
    return false;
  }
}

function writeShowEmptyProperties(show: boolean): void {
  try {
    localStorage.setItem(SHOW_EMPTY_PROPERTIES_KEY, show ? "1" : "0");
  } catch {
    // Ignore storage errors.
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The declared fields as far as the type provides them: only the fields, and the parts of
 * groups, that hold a value. Nothing in the automatic list can be filled in, so it has no
 * empty fields to offer.
 */
function providedFields(declared: readonly PropertyInfo[], values: Readonly<Record<string, unknown>>): PropertyInfo[] {
  return declared.filter((field) => field.name in values).map(({ required: _required, ...field }) => {
    const value = values[field.name];
    if (field.kind === "group" && field.parts && isPlainObject(value)) {
      return { ...field, parts: providedFields(field.parts, value) };
    }
    if (field.kind === "list" && field.items?.kind === "group" && field.items.parts && Array.isArray(value)) {
      const held = Object.assign({}, ...value.filter(isPlainObject)) as Record<string, unknown>;
      return { ...field, items: { ...field.items, parts: providedFields(field.items.parts, held) } };
    }
    return field;
  });
}

function countEmptyTopLevel(values: JsonObject, declared: readonly PropertyInfo[]): number {
  return declared.filter((field) => !field.required && isEmptyValue(values[field.name])).length;
}

function countEmptyNestedParts(values: Readonly<Record<string, unknown>>, declared: readonly PropertyInfo[]): number {
  let count = 0;
  for (const field of declared) {
    const value = values[field.name];
    if (field.kind === "group" && field.parts?.length && isPlainObject(value) && Object.keys(value).length > 0) {
      for (const part of field.parts) {
        if (!part.required && !(part.name in value)) count += 1;
      }
      count += countEmptyNestedParts(value, field.parts);
    } else if (field.kind === "list" && field.items?.kind === "group" && field.items.parts?.length && Array.isArray(value)) {
      for (const item of value) {
        if (!isPlainObject(item)) continue;
        for (const part of field.items.parts) {
          if (!part.required && !(part.name in item)) count += 1;
        }
        count += countEmptyNestedParts(item, field.items.parts);
      }
    }
  }
  return count;
}

function expandEmptyNestedParts(values: JsonObject, declared: readonly PropertyInfo[]): JsonObject {
  let changed = false;
  const next: Record<string, unknown> = { ...values };
  for (const field of declared) {
    const value = values[field.name];
    if (field.kind === "group" && field.parts?.length) {
      if (value === undefined || value === null || isPlainObject(value)) {
        const expanded = expandGroupParts(isPlainObject(value) ? value : {}, field.parts);
        if (expanded !== value) {
          next[field.name] = expanded;
          changed = true;
        }
      }
    } else if (field.kind === "list" && field.items?.kind === "group" && field.items.parts?.length && Array.isArray(value)) {
      let listChanged = false;
      const expandedList = value.map((item) => {
        if (!isPlainObject(item)) return item;
        const expandedItem = expandGroupParts(item, field.items!.parts!);
        if (expandedItem !== item) listChanged = true;
        return expandedItem;
      });
      if (listChanged) {
        next[field.name] = expandedList;
        changed = true;
      }
    }
  }
  return changed ? next as JsonObject : values;
}

function expandGroupParts(group: Record<string, unknown>, parts: readonly PropertyInfo[]): Record<string, unknown> {
  let changed = false;
  const next: Record<string, unknown> = { ...group };
  for (const part of parts) {
    const current = group[part.name];
    if (part.kind === "group" && part.parts?.length && (current === undefined || current === null || isPlainObject(current))) {
      const expanded = expandGroupParts(isPlainObject(current) ? current : {}, part.parts);
      if (expanded !== current) {
        next[part.name] = expanded;
        changed = true;
      }
    } else if (!(part.name in group)) {
      next[part.name] = undefined;
      changed = true;
    }
  }
  return changed ? next : group;
}

function stripUndefinedValues(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripUndefinedValues);
  if (!isPlainObject(value)) return value;
  const entries: Array<[string, unknown]> = [];
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    const cleaned = stripUndefinedValues(entry);
    if (isPlainObject(cleaned) && Object.keys(cleaned).length === 0 && Object.values(entry as Record<string, unknown>).every((nested) => nested === undefined)) {
      continue;
    }
    entries.push([key, cleaned]);
  }
  return Object.fromEntries(entries);
}
