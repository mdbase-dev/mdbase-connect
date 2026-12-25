import { i18n } from "@lingui/core";
import { plural, t } from "@lingui/core/macro";
import type { CollectionTypeDescriptor } from "./connect-types";
import { displayLocale } from "./i18n/format";
import type { CollectionFile, NoteSummary } from "./model";
import { noteTitle } from "./note";
import { noteFieldValue, type NoteSort, type SortField } from "./note-sort";
import { parseSearchQuery } from "./search-query";
import { useMemo } from "react";

type BrowserFilter = { kind: "folder" | "tag" | "type"; value: string };

export type CollectionBrowserEntry =
  | { kind: "note"; path: string; note: NoteSummary }
  | { kind: "file"; path: string; file: CollectionFile };

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function noteAndFileCount(noteCount: number, fileCount: number, order?: string): string {
  const notes = plural(noteCount, { one: "# note", other: "# notes" });
  const files = plural(fileCount, { one: "# file", other: "# files" });
  return order ? t`${notes} · ${files} · ${order}` : t`${notes} · ${files}`;
}

/** Filter-only queries have no relevance scores. A text query ranks by relevance
 * in the default view and respects a chosen title, path, or field order. */
export function relevanceOrder(query: string, sort: NoteSort): boolean {
  return sort.key === "modified" && sort.direction === "desc" && parseSearchQuery(query).words.length > 0;
}

export function collectionBrowserEntries(
  notes: readonly NoteSummary[],
  files: readonly CollectionFile[],
  sort: NoteSort,
  types: CollectionTypeDescriptor[] = [],
  preserveNoteOrder = false
): CollectionBrowserEntry[] {
  const noteEntries: CollectionBrowserEntry[] = notes.map((note) => ({ kind: "note", path: note.path, note }));
  const fileEntries: CollectionBrowserEntry[] = files.map((file) => ({ kind: "file", path: file.path, file }));
  if (preserveNoteOrder) return [...noteEntries, ...fileEntries.sort((left, right) => collator.compare(left.path, right.path))];
  // Compute each entry's sort key once, not on every comparison (n log n
  // title, field and date parses for a large collection).
  const direction = sort.direction === "desc" ? -1 : 1;
  return [...noteEntries, ...fileEntries]
    .map((entry) => {
      const key = entrySortKey(entry, sort, types);
      return { entry, key, group: sort.key === "title" ? titleGroupLabel(String(key)) : "" };
    })
    .sort((left, right) => {
      if (left.group !== right.group) {
        const order = collator.compare(left.group, right.group) || (left.group < right.group ? -1 : 1);
        return order * direction;
      }
      const order = sort.key === "field" || sort.key === "modified"
        ? compareOptional(left.key, right.key, direction)
        : collator.compare(left.key as string, right.key as string) * direction;
      return order || collator.compare(left.entry.path, right.entry.path);
    })
    .map(({ entry }) => entry);
}

export function useCollectionBrowserEntries(
  notes: readonly NoteSummary[],
  files: readonly CollectionFile[],
  filter: BrowserFilter | undefined,
  query: string,
  sort: NoteSort,
  types: CollectionTypeDescriptor[]
) {
  const visibleFiles = useMemo(() => {
    if (filter && filter.kind !== "folder") return [];
    const needle = query.trim().toLocaleLowerCase();
    return files.filter((file) => (!filter || file.path === filter.value || file.path.startsWith(`${filter.value}/`))
      && (!needle || file.path.toLocaleLowerCase().includes(needle)));
  }, [files, filter, query, i18n.locale]);
  const entries = useMemo(
    () => collectionBrowserEntries(notes, visibleFiles, sort, types, relevanceOrder(query, sort)),
    [notes, query, sort, types, visibleFiles, i18n.locale]
  );
  return { visibleFiles, entries };
}

export function collectionFileTitle(file: CollectionFile): string {
  return file.path.split("/").at(-1) || file.path;
}

export function collectionFileFormat(file: CollectionFile): string {
  const extension = collectionFileTitle(file).match(/\.([^.]+)$/)?.[1];
  return (extension || file.mediaClass).toLocaleUpperCase();
}

export function formatFileSize(size: number): string {
  if (size < 1_000) return `${size} B`;
  if (size < 1_000_000) return `${trimNumber(size / 1_000)} KB`;
  if (size < 1_000_000_000) return `${trimNumber(size / 1_000_000)} MB`;
  return `${trimNumber(size / 1_000_000_000)} GB`;
}

function entrySortKey(entry: CollectionBrowserEntry, sort: NoteSort, types: CollectionTypeDescriptor[]): number | string | undefined {
  return sort.key === "field" ? entryFieldValue(entry, sort.field)
    : sort.key === "modified" ? modifiedTime(entry)
    : sort.key === "title" ? entryTitle(entry, types)
    : entry.path;
}

/** Entries without a value stay last in either direction. */
function compareOptional(left: number | string | undefined, right: number | string | undefined, direction: -1 | 1): number {
  if (left === undefined && right === undefined) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  return (typeof left === "number" && typeof right === "number" ? left - right : collator.compare(String(left), String(right))) * direction;
}

function entryFieldValue(entry: CollectionBrowserEntry, field: SortField): number | string | undefined {
  return entry.kind === "note" ? noteFieldValue(entry.note, field) : undefined;
}

function modifiedTime(entry: CollectionBrowserEntry): number | undefined {
  const value = entry.kind === "file" ? entry.file.modifiedAt : entry.note.file?.mtime;
  const timestamp = value ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function entryTitle(entry: CollectionBrowserEntry, types: CollectionTypeDescriptor[]): string {
  return entry.kind === "file" ? collectionFileTitle(entry.file) : noteTitle(entry.note, types);
}

export function browserGroupLabel(entry: CollectionBrowserEntry, sort: NoteSort, types: CollectionTypeDescriptor[] = [], now = new Date()): string {
  return groupLabeler(sort, types, startOfDay(now))(entry);
}

function groupLabeler(sort: NoteSort, types: CollectionTypeDescriptor[], today: number): (entry: CollectionBrowserEntry) => string {
  if (sort.key === "path") return entry => entryPathFolder(entry.path);
  if (sort.key === "title") return entry => titleGroupLabel(entryTitle(entry, types));
  if (sort.key === "field") return entry => fieldGroupLabel(entryFieldValue(entry, sort.field), sort.field);
  // Translate the six date buckets once for this list, including after a locale change.
  const undated = t`Undated`, older = t`Older`, current = t`Today`, yesterday = t`Yesterday`;
  const week = t`Previous 7 days`, month = t`Previous 30 days`;
  return entry => {
    const timestamp = modifiedTime(entry);
    if (timestamp === undefined) return undated;
    if (timestamp <= today - 30 * DAY_MS) return older;
    const day = Math.floor((today - startOfDay(new Date(timestamp))) / DAY_MS);
    if (day <= 0) return current;
    if (day === 1) return yesterday;
    if (day < 7) return week;
    return day < 30 ? month : older;
  };
}

function fieldGroupLabel(value: number | string | undefined, field: SortField): string {
  if (value === undefined) return t`No value`;
  if (field.kind === "choice") return String(field.choices[value as number]);
  if (field.kind === "text") return titleGroupLabel(value as string);
  if (field.kind === "number") return field.label;
  return monthFormat(field.kind === "date").format(value as number);
}

const monthFormats = new Map<string, Intl.DateTimeFormat>();
/** One formatter per locale, not one per list entry. */
function monthFormat(dateOnly: boolean): Intl.DateTimeFormat {
  const locale = displayLocale(), key = `${locale}|${dateOnly}`;
  let format = monthFormats.get(key);
  if (!format) {
    // Date-only values parse as UTC midnight, which is the previous day west of Greenwich.
    format = new Intl.DateTimeFormat(locale, { month: "long", year: "numeric", ...(dateOnly ? { timeZone: "UTC" } : {}) });
    monthFormats.set(key, format);
  }
  return format;
}

function entryPathFolder(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : t`Collection root`;
}

function titleGroupLabel(title: string): string {
  const [letter] = title.trim().normalize("NFC").toLocaleUpperCase();
  if (!letter || !/\p{L}/u.test(letter)) return "#";
  const base = letter.normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC");
  return collator.compare(letter, base) === 0 ? base : letter;
}

const DAY_MS = 86_400_000;

function startOfDay(value: Date): number {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
}

export interface BrowserListItem {
  key: string;
  kind: "header" | "entry";
  label?: string;
  entry?: CollectionBrowserEntry;
  entryIndex?: number;
}

export function browserListItems(
  entries: readonly CollectionBrowserEntry[],
  sort: NoteSort,
  types: CollectionTypeDescriptor[] = [],
  now = new Date(),
  searching = false,
  pinnedPaths: ReadonlySet<string> = new Set()
): BrowserListItem[] {
  const items: BrowserListItem[] = [];
  if (searching) {
    // Relevance order has no meaningful groups; recency headers would contradict it.
    entries.forEach((entry, entryIndex) => items.push({ key: entry.kind === "file" ? `file:${entry.file.fileId}` : `note:${entry.note.path}`, kind: "entry", entry, entryIndex }));
    return items;
  }
  let currentLabel: string | undefined;
  let headerCount = 0;
  const labelFor = groupLabeler(sort, types, startOfDay(now));
  entries.forEach((entry, entryIndex) => {
    const label = entry.kind === "note" && pinnedPaths.has(entry.path) ? t`Pinned` : labelFor(entry);
    if (label !== currentLabel) {
      currentLabel = label;
      items.push({ key: `header:${headerCount}:${label}`, kind: "header", label });
      headerCount += 1;
    }
    items.push({ key: entry.kind === "file" ? `file:${entry.file.fileId}` : `note:${entry.note.path}`, kind: "entry", entry, entryIndex });
  });
  return items;
}

function trimNumber(value: number): string {
  return value.toFixed(value >= 10 ? 0 : 1).replace(/\.0$/, "");
}
