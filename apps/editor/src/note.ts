import { displayLocale } from "./i18n/format";
import { t } from "@lingui/core/macro";
import type { CollectionTypeDescriptor, JsonObject } from "./connect-types";
import type { EditableNote, NoteDocument, NoteSummary, TitleSource } from "./model";
import {
  fieldReferencePath,
  fieldReferencePatch,
  readFieldReference,
  recordDisplayField
} from "./field-reference";

// Shared by session writes and waits for a live pane. The SDK reserves one quarter for reads.
export const NOTE_SESSION_TIMEOUT_MS = 4000;
export const LARGE_NOTE_LENGTH = 100_000;

/** A note keeps its editor and undo history when creation completes. */
export function newNoteEditorKey(note: { id: string }): string {
  return `new-note-${note.id}`;
}

/** A type name as a reader sees it: `obsidian_base` → "Obsidian base". The name itself stays the identifier everywhere else. */
export function typeDisplayName(name: string): string {
  const words = name.replace(/[_-]+/g, " ").trim();
  return words ? words[0].toLocaleUpperCase() + words.slice(1) : name;
}

/** A type name inside a sentence: `reading_item` → "reading item", in the case it was declared in. */
export function typeNameInSentence(name: string): string {
  return name.replace(/[_-]+/g, " ").trim() || name;
}

/** The icon a note's type declares, if any. */
export function noteTypeIcon(note: NoteSummary, types: CollectionTypeDescriptor[]): string | undefined {
  return recordDisplayField(note.types, types, "icon");
}

export function summaryFromDocument(document: NoteDocument): NoteSummary {
  // The revision lets the collection index recognise the confirming reread.
  return { ...document, file: { ...document.file, path: document.path } };
}

const titleHeading = /^#\s+(.+?)(?:\r?\n|$)/;
export function headingBodyFrom(body: string): number {
  const heading = body.match(titleHeading);
  if (!heading) return 0;
  const end = heading[0].length;
  return end + (body.startsWith("\r\n", end) ? 2 : body.startsWith("\n", end) ? 1 : 0);
}

export function editableNote(
  note: NoteDocument,
  types: CollectionTypeDescriptor[] = []
): EditableNote {
  const field = recordDisplayField(note.types, types, "name_field");
  const body = note.body ?? "";
  if (field && fieldReferencePath(field)) {
    const value = readFieldReference(note.frontmatter, field)
      ?? readFieldReference(note.effectiveFrontmatter, field);
    return {
      title: typeof value === "string" && value.trim()
        ? value.trim()
        : markdownHeading(body) ?? (untitledPath(note.path) ? "" : basename(note.path)),
      body,
      source: { kind: "frontmatter", field }
    };
  }

  const heading = body.match(titleHeading);
  if (heading) {
    const content = body.slice(headingBodyFrom(body));
    return { title: heading[1].trim(), body: content, source: { kind: "heading" } };
  }

  // A note still on its placeholder file name has no title yet: the field stays empty.
  const title = untitledPath(note.path) ? "" : unnamedRecordTitle(note.path, body);
  return { title, body, source: { kind: "path", title } };
}

/** Whether the file still carries the placeholder name a note gets before it has a title. */
export function untitledPath(path: string): boolean {
  return /^Untitled(?: \(\d+\))?\.md$/i.test(path.split("/").at(-1) ?? "");
}

/** The Markdown a new note is written with: a title heading unless the type names a title field or there is no title yet. */
export function createdBody(input: { title: string; body: string; titleField?: string }): string {
  return input.titleField || !input.title.trim() ? input.body : persistedBody(input.title, input.body, { kind: "heading" });
}

export function persistedBody(title: string, body: string, source: TitleSource): string {
  if (source.kind === "frontmatter") return body;
  // A display stand-in is never written into another app's record unless the person retitles it.
  if (source.kind === "path" && title.trim() === source.title) return body;
  const cleanTitle = title.trim() || "Untitled";
  const cleanBody = body.replace(/^\s*\n/, "");
  return cleanBody ? `# ${cleanTitle}\n\n${cleanBody}` : `# ${cleanTitle}\n`;
}

export function titlePatch(title: string, source: TitleSource, frontmatter: JsonObject = {}): JsonObject {
  if (source.kind !== "frontmatter") return {};
  // An untitled note with no name yet stays that way; only clearing a name that was set writes the placeholder.
  if (!title.trim() && readFieldReference(frontmatter, source.field) === undefined) return {};
  return fieldReferencePatch(frontmatter, source.field, title.trim() || "Untitled");
}

export function noteTitle(
  note: Pick<NoteDocument, "path" | "effectiveFrontmatter" | "types"> & { body?: string },
  types: CollectionTypeDescriptor[] = []
): string {
  const field = recordDisplayField(note.types, types, "name_field");
  const value = readFieldReference(note.effectiveFrontmatter, field);
  if (typeof value === "string" && value.trim()) return value.trim();
  const heading = markdownHeading(note.body ?? "");
  if (heading) return heading;
  return field ? basename(note.path) : unnamedRecordTitle(note.path, note.body ?? "");
}

const excerptCache = new WeakMap<NoteSummary, { typeKey: CollectionTypeDescriptor[]; value: string }>();

/** A one-line description for list rows: the type's declared description field, else the opening prose. */
export function noteExcerpt(note: NoteSummary, types: CollectionTypeDescriptor[] = []): string {
  const cached = excerptCache.get(note);
  if (cached?.typeKey === types) return cached.value;
  const field = recordDisplayField(note.types, types, "description_field");
  const description = readFieldReference(note.effectiveFrontmatter, field);
  const value = typeof description === "string" && description.trim()
    ? description.trim()
    : markdownExcerpt(note.body ?? "", noteTitle(note, types));
  excerptCache.set(note, { typeKey: types, value });
  return value;
}

function markdownExcerpt(body: string, title = "", maximumLength = 160): string {
  return markdownPlainText(body, title, maximumLength);
}

/** Scan lazily so excerpts can stop once they have enough prose. */
function* unfencedLines(body: string) {
  let fence = "";
  let number = 0;
  for (let start = 0, end: number; start <= body.length; start = end + 1) {
    number++;
    end = body.indexOf("\n", start);
    if (end === -1) end = body.length;
    const lineEnd = end < body.length && body.charCodeAt(end - 1) === 13 ? end - 1 : end;
    const line = body.slice(start, lineEnd);
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && /^[^\S\r\n\u2028\u2029]*$/.test(line.slice(marker[0].length))) fence = "";
    } else if (marker) {
      fence = marker[1];
    } else {
      yield { line, number };
    }
  }
}

/** Readable prose for excerpts/snippets, without Markdown presentation syntax. */
export function markdownPlainText(body: string, title = "", maximumLength = Number.POSITIVE_INFINITY, maximumLines = Number.POSITIVE_INFINITY): string {
  const lines: string[] = [];
  let length = 0;
  for (const { line: raw } of unfencedLines(body)) {
    if (!raw) continue;
    let line = raw;
    if (line.includes("[")) line = markdownReferenceText(line);
    if (line.includes("](")) line = line.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
    line = line.replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/, "");
    if (/[*_~`]/.test(line)) line = line.replace(/(\*\*|__|~~|`)/g, "");
    if (/[*_]/.test(line)) line = line.replace(/(^|[^\w*])[*_]([^*_]+)[*_](?=[^\w*]|$)/g, "$1$2");
    if (line.includes("<")) line = line.replace(/<[^>]+>/g, "");
    line = line.trim();
    if (!line || /^([-*_]\s*){3,}$/.test(line) || /^\|/.test(line)) continue;
    if (!lines.length && title && line.toLocaleLowerCase() === title.toLocaleLowerCase()) continue;
    lines.push(line);
    length += line.length + 1;
    if (length >= maximumLength || lines.length >= maximumLines) break;
  }
  const text = lines.join(" ");
  return text.length > maximumLength ? `${text.slice(0, maximumLength).replace(/\s+\S*$/, "")}…` : text;
}

export function markdownReferenceText(source: string): string {
  return source
    .replace(/!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_, target: string, alias?: string) => alias ?? target.split("/").at(-1) ?? target);
}

export function formatTimestamp(value: string | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const formats = timestampFormats(displayLocale());
  if (date.toDateString() === now.toDateString()) return formats.time.format(date);
  if (date.getFullYear() === now.getFullYear()) return formats.day.format(date);
  return formats.date.format(date);
}

/** Every visible row formats a timestamp on each render; building a formatter is the costly part. */
let timestampFormatCache: { locale: string; time: Intl.DateTimeFormat; day: Intl.DateTimeFormat; date: Intl.DateTimeFormat } | undefined;
function timestampFormats(locale: string) {
  if (timestampFormatCache?.locale !== locale) timestampFormatCache = {
    locale,
    time: new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }),
    day: new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }),
    date: new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric" })
  };
  return timestampFormatCache;
}

export function folder(path: string): string {
  const separator = path.lastIndexOf("/");
  return separator < 0 ? "" : path.slice(0, separator);
}

const notePathIndexes = new WeakMap<readonly NoteSummary[], ReadonlyMap<string, NoteSummary>>();

/** All panes share the index of the same collection snapshot. */
export function notesByPath(notes: readonly NoteSummary[]): ReadonlyMap<string, NoteSummary> {
  let index = notePathIndexes.get(notes);
  if (!index) {
    const byPath = new Map<string, NoteSummary>();
    for (const note of notes) byPath.set(note.path, note);
    notePathIndexes.set(notes, byPath);
    index = byPath;
  }
  return index;
}

export function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "") || t`Untitled`;
}

/** Generated UUID filenames aren't useful names. A readable body line is only
 * a display stand-in: TitleSource keeps body-only edits from persisting it. */
function unnamedRecordTitle(path: string, body: string): string {
  const filename = basename(path);
  return opaqueFilename(path) ? markdownPlainText(body, "", 80, 1) || filename : filename;
}

/** Metadata-only rows need their existing content index for a readable stand-in. */
export function noteNeedsBodyTitle(note: Pick<NoteSummary, "path" | "types" | "body">, types: CollectionTypeDescriptor[]): boolean {
  return note.body === undefined && opaqueFilename(note.path)
    && !recordDisplayField(note.types, types, "name_field");
}

function opaqueFilename(path: string): boolean {
  return /^(?:[a-z][a-z\d]*[_-])?[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(basename(path));
}

function markdownHeading(body: string): string | undefined {
  return body.match(/^#\s+(.+?)(?:\r?\n|$)/)?.[1].trim() || undefined;
}

export interface FolderTreeNode {
  name: string;
  path: string;
  noteCount: number;
  fileCount: number;
  children: FolderTreeNode[];
}

interface MutableFolderTreeNode extends Omit<FolderTreeNode, "children"> {
  children: Map<string, MutableFolderTreeNode>;
}

const facetCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function folderTree(notes: NoteSummary[], files: readonly { path: string }[] = []): FolderTreeNode[] {
  const roots = new Map<string, MutableFolderTreeNode>();
  const directories = new Map<string, { noteCount: number; fileCount: number }>();
  function countPath(path: string, kind: "noteCount" | "fileCount") {
    const directory = folder(path);
    if (!directory) return;
    let counts = directories.get(directory);
    if (!counts) {
      counts = { noteCount: 0, fileCount: 0 };
      directories.set(directory, counts);
    }
    counts[kind]++;
  }
  for (const note of notes) countPath(note.path, "noteCount");
  for (const file of files) countPath(file.path, "fileCount");

  for (const [directory, counts] of directories) {
    let siblings = roots;
    let parentPath = "";
    for (const name of directory.split("/").filter(Boolean)) {
      const path = parentPath ? `${parentPath}/${name}` : name;
      let node = siblings.get(name);
      if (!node) {
        node = { name, path, noteCount: 0, fileCount: 0, children: new Map() };
        siblings.set(name, node);
      }
      node.noteCount += counts.noteCount;
      node.fileCount += counts.fileCount;
      parentPath = path;
      siblings = node.children;
    }
  }

  const freeze = (nodes: Map<string, MutableFolderTreeNode>): FolderTreeNode[] =>
    [...nodes.values()]
      .sort((left, right) => facetCollator.compare(left.name, right.name))
      .map((node) => ({ ...node, children: freeze(node.children) }));

  return freeze(roots);
}

const noteTagCache = new WeakMap<NoteSummary, readonly string[]>();

export function noteTags(note: NoteSummary): readonly string[] {
  let tags = noteTagCache.get(note);
  if (!tags) {
    const unique = new Set<string>();
    function add(tag: unknown) {
      if (typeof tag !== "string") return;
      const name = tag.replace(/^#/, "").trim();
      if (name) unique.add(name);
    }
    if (Array.isArray(note.file.tags)) note.file.tags.forEach(add);
    const frontmatterTags = note.effectiveFrontmatter.tags;
    if (Array.isArray(frontmatterTags)) frontmatterTags.forEach(add);
    else add(frontmatterTags);
    tags = [...unique];
    noteTagCache.set(note, tags);
  }
  return tags;
}

/** The note has `tag` or a tag nested under it (`project` covers
 * `project/alpha`) among the tags the page holds, by the runtime's
 * `file.hasTag` rule. Only Quick open uses it: the note list asks the
 * runtime (`searchTag`), since record views carry no inline tags. */
export function noteHasTag(note: NoteSummary, tag: string): boolean {
  const wanted = tag.replace(/^#+/, "");
  return wanted !== "" && noteTags(note).some((name) => name === wanted || name.startsWith(`${wanted}/`));
}

export function noteHasType(note: NoteSummary, type: string): boolean {
  const wanted = type.toLocaleLowerCase();
  return note.types.some((name) => name.toLocaleLowerCase() === wanted);
}

export function tags(notes: NoteSummary[]): Array<{ name: string; count: number }> {
  const counts = new Map<string, number>();
  for (const note of notes) {
    for (const tag of noteTags(note)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => ({ name, count }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function types(notes: NoteSummary[], declared: string[] = []): Array<{ name: string; count: number }> {
  const counts = new Map(declared.map((name) => [name, 0]));
  for (const note of notes) {
    for (const type of note.types.length > 1 ? new Set(note.types) : note.types) {
      const count = counts.get(type);
      if (count !== undefined) counts.set(type, count + 1);
    }
  }
  return [...counts].map(([name, count]) => ({ name, count }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function safeRenamePath(value: string): string {
  return value.trim().replaceAll("\\", "/").replace(/^\/+/, "");
}

export interface NoteHeading {
  level: number;
  text: string;
  line: number;
}

// Match ordinary heading text from its last non-delimiter. The shortest
// match still handles empty labels and multiple trailing hash groups.
const outlineMarker = /^\s{0,3}(#{1,6})\s+(.*[^\s#]|.+?)\s*#*\s*$/;

export function noteHeadings(body: string): NoteHeading[] {
  const headings: NoteHeading[] = [];
  for (const { line, number } of unfencedLines(body)) {
    const match = outlineMarker.exec(line);
    if (match) headings.push({ level: match[1].length, text: cleanHeadingText(match[2]), line: number });
  }
  return headings;
}

function cleanHeadingText(value: string): string {
  return (value.includes("#") ? value.replace(/\s+#+\s*$/, "") : value).trim();
}

export function noteWordCount(body: string): number {
  if (!body.trim()) return 0;
  const prose = Array.from(unfencedLines(body), ({ line }) => line).join("\n")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-+*>]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/gm, "")
    .replace(/[*_~]+/g, "");
  const words = prose.match(/[\p{L}\p{N}]+(?:['’\u2010\u2011\u2012\u2013\u2014-][\p{L}\p{N}]+)*/gu);
  return words ? words.length : 0;
}

/** JSON objects compare by member, arrays by position, numbers by their displayed value. */
export function sameFieldValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object" ||
      Array.isArray(left) !== Array.isArray(right)) return false;
  const entries = Object.entries(left);
  return entries.length === Object.keys(right).length && entries.every(([key, value]) =>
    Object.hasOwn(right, key) && sameFieldValue(value, (right as Record<string, unknown>)[key]));
}

/** Top-level SDK field changes. Missing keys unset a field, null is a value. */
export function frontmatterPatch(base: JsonObject, current: JsonObject) {
  return Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(current)])]
    .filter(key => !sameFieldValue(base[key], current[key]))
    .map(key => [key, current[key] as import("@mdbase-dev/sdk").JsonValue | undefined]));
}
