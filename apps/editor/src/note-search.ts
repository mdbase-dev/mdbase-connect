import type { CollectionTypeDescriptor } from "./connect-types";
import type { NoteSummary } from "./model";
import { noteAliases } from "./links";
import { basename, noteHasTag, noteHasType, noteTags, noteTitle } from "./note";
import { bodySearchTerm } from "./body-search";
import { parseSearchQuery } from "./search-query";

/** Body matches and tag filters answered by the collection's runtime instead
 * of the text and tags the page holds (`BodySearch`). */
export interface IndexedBodies {
  /** Paths whose text contains `term`; undefined while it is unanswered. */
  paths(term: string): ReadonlySet<string> | undefined;
  /** Paths of notes with `tag`, inline tags included; undefined while it is unanswered. */
  tagged(tag: string): ReadonlySet<string> | undefined;
  /** The note's text, when it was read for an excerpt. */
  text(note: NoteSummary): string | undefined;
}

export interface NoteSearchEntry {
  note: NoteSummary;
  title: string;
  aliases: string[];
  filename: string;
  path: string;
  metadata: string;
  body: string;
  metadataText: string;
  bodyText: string;
}

export interface NoteSearchContext {
  kind: "title" | "path" | "metadata" | "body";
  text: string;
  ranges: SearchTextRange[];
}

export interface NoteSearchResult {
  note: NoteSummary;
  context: NoteSearchContext;
}

export interface SearchTextRange {
  from: number;
  to: number;
}

/** Reuses normalized entries for records whose object identity has not changed. */
export class IncrementalNoteSearchIndex {
  private entries = new WeakMap<NoteSummary, NoteSearchEntry>();
  private typeKey?: string;

  build(notes: NoteSummary[], types: CollectionTypeDescriptor[] = []): NoteSearchEntry[] {
    const typeKey = JSON.stringify(types.map((type) => [type.name, type.collection]));
    if (this.typeKey !== typeKey) {
      this.clear();
      this.typeKey = typeKey;
    }
    return notes.map((note) => {
      const cached = this.entries.get(note);
      if (cached) return cached;
      const entry = new IndexedNote(note, types);
      this.entries.set(note, entry);
      return entry;
    });
  }

  clear(): void {
    this.entries = new WeakMap();
  }
}

export function buildNoteSearchIndex(
  notes: NoteSummary[],
  types: CollectionTypeDescriptor[] = []
): NoteSearchEntry[] {
  return notes.map((note) => new IndexedNote(note, types));
}

class IndexedNote implements NoteSearchEntry {
  readonly title: string;
  readonly filename: string;
  readonly path: string;
  private normalizedAliases?: string[];
  private normalizedMetadata?: string;
  private normalizedBody?: string;
  private readable?: string;

  constructor(readonly note: NoteSummary, types: CollectionTypeDescriptor[]) {
    this.title = normalize(noteTitle(note, types));
    this.filename = normalize(basename(note.path));
    this.path = normalize(note.path);
  }

  get aliases() { return this.normalizedAliases ??= noteAliases(this.note).map(normalize); }
  get bodyText() { return this.note.body ?? ""; }
  get body() { return this.normalizedBody ??= normalize(this.note.body ?? ""); }
  get metadataText() { return this.readable ??= readableMetadata(this.note); }
  get metadata() {
    if (this.normalizedMetadata !== undefined) return this.normalizedMetadata;
    const values = [...this.note.types, ...noteTags(this.note)];
    collectSearchValues(this.note.effectiveFrontmatter, values);
    return this.normalizedMetadata = normalize(values.join("\n"));
  }
}

export function searchNotes(index: NoteSearchEntry[], query: string, limit = Number.POSITIVE_INFINITY): NoteSummary[] {
  return searchNoteResults(index, query, limit).map((result) => result.note);
}

/** `bonus` lowers a note's score (ranks it higher); Quick open uses it for
 * recent notes. With `bodies`, body matches and tag filters are the
 * runtime's answers; without, they are read from the text and tags the page
 * holds (which on a native collection has no inline tags). */
export function searchNoteResults(
  index: NoteSearchEntry[],
  query: string,
  limit = Number.POSITIVE_INFINITY,
  bonus?: (note: NoteSummary) => number,
  bodies?: IndexedBodies
): NoteSearchResult[] {
  const parsed = parseSearchQuery(query);
  // Share the runtime's current answers across the scan and its lazy contexts.
  const tokens = parsed.words.flatMap((word) => {
    const text = normalize(word);
    const term = bodySearchTerm(word);
    return text ? [{
      text,
      term,
      bodyPaths: term === undefined ? undefined : bodies?.paths(term),
      exact: parsed.phrases.has(word),
      wordStart: new RegExp(`(?:^|[\\s/_.-])${escapeRegExp(text)}`)
    }] : [];
  });
  const contextTokens = highlightTokens(parsed.words);
  const tagPaths = bodies && parsed.tags.map(tag => bodies.tagged(tag));
  const candidates = parsed.tags.length || parsed.types.length
    ? index.filter(({ note }) => (tagPaths
      ? tagPaths.every(paths => paths?.has(note.path))
      : parsed.tags.every(tag => noteHasTag(note, tag)))
      && parsed.types.every(type => noteHasType(note, type)))
    : index;
  if (!tokens.length) {
    return candidates.slice(0, limit).map((entry) => {
      let context: NoteSearchContext | undefined;
      return {
        note: entry.note,
        get context() {
          return context ??= searchContext(entry.note.path, contextTokens, "path");
        }
      };
    });
  }
  const ranked: { entry: NoteSearchEntry; score: number }[] = [];
  // For quick open, keep just the best few scores. Ties retain input order.
  const bounded = Number.isSafeInteger(limit) && limit > 0 && limit < candidates.length;
  for (const entry of candidates) {
    const cutoff = bounded && ranked.length === limit ? ranked[limit - 1].score : Number.POSITIVE_INFINITY;
    const penalty = Math.min(entry.path.length / 1_000, 0.25);
    const boost = bonus?.(entry.note) ?? 0;
    const score = noteScore(entry, tokens, bodies, cutoff, penalty, boost);
    if (!Number.isFinite(score) || score >= cutoff) continue;
    const candidate = { entry, score };
    if (!bounded) ranked.push(candidate);
    else {
      const worse = ranked.findIndex(item => item.score > score);
      if (worse < 0) ranked.push(candidate);
      else ranked.splice(worse, 0, candidate);
      if (ranked.length > limit) ranked.pop();
    }
  }
  if (!bounded) ranked.sort((left, right) => left.score - right.score);
  return ranked.slice(0, limit).map(({ entry }) => new RankedResult(entry, contextTokens, tokens, bodies));
}

class RankedResult implements NoteSearchResult {
  private excerptBody?: string;
  private shown?: NoteSearchContext;

  constructor(private entry: NoteSearchEntry, private words: string[], private tokens: SearchToken[], private bodies?: IndexedBodies) {}

  get note() { return this.entry.note; }

  get context(): NoteSearchContext {
    this.shown ??= bestSearchContext(this.entry, this.words, this.tokens, this.bodies);
    // A newly cached excerpt can change this row's text without reranking the list.
    if (this.shown.kind === "body" && this.note.body === undefined && this.bodies) {
      const next = this.bodies.text(this.note);
      if (next !== this.excerptBody) {
        this.excerptBody = next;
        this.shown = searchContext(next ?? "", this.words, "body", true);
      }
    }
    return this.shown;
  }
}

interface SearchToken {
  text: string;
  /** The word as the runtime matches it in note text, if long enough. */
  term?: string;
  bodyPaths?: ReadonlySet<string>;
  /** A quoted phrase: matched as written, never as scattered letters. */
  exact: boolean;
  wordStart: RegExp;
}

function noteScore(
  entry: NoteSearchEntry, tokens: SearchToken[], bodies: IndexedBodies | undefined,
  cutoff: number, penalty: number, boost: number
): number {
  let score = 0;
  for (const token of tokens) {
    const remaining = cutoff - score - penalty + boost;
    let tokenScore = fuzzyScore(entry.title, token, remaining);
    if (tokenScore > 0.1) tokenScore = Math.min(tokenScore, aliasScore(entry, token, remaining));
    if (tokenScore > 0.35 && entry.filename !== entry.title) {
      tokenScore = Math.min(tokenScore, fuzzyScore(entry.filename, token, remaining - 0.35) + 0.35);
    }
    if (tokenScore > 0.75) tokenScore = Math.min(tokenScore, fuzzyScore(entry.path, token, remaining - 0.75) + 0.75);
    // No remaining field can score under 2, and later tokens add nonnegative
    // scores. Skip metadata and bodies when even that bound cannot rank.
    if (score + Math.min(tokenScore, 2) + penalty - boost >= cutoff) return Number.POSITIVE_INFINITY;
    if (tokenScore > 2) tokenScore = Math.min(tokenScore, substringScore(entry.metadata, token) + 2);
    if (tokenScore > 4) tokenScore = Math.min(tokenScore, (bodies ? indexedBodyScore(entry, token) : bodyScore(entry, token)) + 4);
    if (!Number.isFinite(tokenScore)) return Number.POSITIVE_INFINITY;
    score += tokenScore;
  }
  return score + penalty - boost;
}

/** An alias is another name for the note, so it ranks just behind the title. */
function aliasScore(entry: NoteSearchEntry, token: SearchToken, remaining: number): number {
  let best = Number.POSITIVE_INFINITY;
  for (const alias of entry.aliases) best = Math.min(best, fuzzyScore(alias, token, remaining - 0.1) + 0.1);
  return best;
}

function fuzzyScore(value: string, token: SearchToken, remaining = Number.POSITIVE_INFINITY): number {
  const query = token.text;
  if (value === query) return 0;
  if (value.startsWith(query)) return 0.4;
  if (remaining < 0.8 || query.length > value.length) return Number.POSITIVE_INFINITY;
  const substring = value.indexOf(query);
  if (substring >= 0) {
    const wordIndex = value.search(token.wordStart);
    return wordIndex >= 0 ? 0.8 + wordIndex / 1_000 : 1.4 + substring / 1_000;
  }
  if (token.exact || remaining < 2.2) return Number.POSITIVE_INFINITY;

  const first = value.indexOf(query[0]);
  if (first < 0) return Number.POSITIVE_INFINITY;
  let last = first;
  for (let i = 1; i < query.length; i += 1) {
    last = value.indexOf(query[i], last + 1);
    if (last < 0) return Number.POSITIVE_INFINITY;
  }
  return 2.2 + (last - first - query.length + 1) * 0.08 + first * 0.005;
}

/** Terms each body is known not to contain, newest last. A body without
 * "lant" has no "lantern" either, so as a search is typed out, each body is
 * read in full about once per word rather than once per keystroke. */
const bodyMisses = new WeakMap<NoteSearchEntry, string[]>();
const REMEMBERED_MISSES = 8;

function bodyScore(entry: NoteSearchEntry, token: SearchToken): number {
  const misses = bodyMisses.get(entry);
  if (misses?.some((miss) => token.text.includes(miss))) return Number.POSITIVE_INFINITY;
  const score = substringScore(entry.body, token);
  if (score !== Number.POSITIVE_INFINITY) return score;
  if (!misses) bodyMisses.set(entry, [token.text]);
  else if (misses.push(token.text) > REMEMBERED_MISSES) misses.shift();
  return score;
}

function indexedBodyScore(entry: NoteSearchEntry, token: SearchToken): number {
  return token.bodyPaths?.has(entry.note.path) ? 0 : Number.POSITIVE_INFINITY;
}

/** Words too short to be asked of the index cannot rule a body excerpt out;
 * every word that was asked must match. */
function indexedBodyContextScore(entry: NoteSearchEntry, tokens: SearchToken[]): number {
  const asked = tokens.filter((token) => token.term !== undefined);
  return asked.length && asked.every(token => token.bodyPaths?.has(entry.note.path)) ? 0 : Number.POSITIVE_INFINITY;
}

function substringScore(value: string, token: SearchToken): number {
  const index = value.indexOf(token.text);
  return index < 0 ? Number.POSITIVE_INFINITY : index / 10_000;
}

function collectSearchValues(value: unknown, values: string[]) {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    values.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSearchValues(item, values);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectSearchValues(item, values);
  }
}

function highlightTokens(words: string[]): string[] {
  return [...new Set(words.map(normalize).filter(Boolean))]
    .sort((left, right) => right.length - left.length);
}

export function searchTextRanges(text: string, query: string): SearchTextRange[] {
  return textRanges(text, highlightTokens(parseSearchQuery(query).words));
}

function textRanges(text: string, tokens: string[]): SearchTextRange[] {
  if (!tokens.length) return [];
  const folded = foldWithOffsets(text);
  const ranges: SearchTextRange[] = [];
  for (const token of tokens) {
    let at = folded.text.indexOf(token);
    while (at >= 0) {
      // Report the original characters, so "cafe" highlights all of "Café".
      const from = folded.start?.[at] ?? at;
      const to = folded.end?.[at + token.length - 1] ?? at + token.length;
      if (!ranges.some((range) => from < range.to && to > range.from)) ranges.push({ from, to });
      at = folded.text.indexOf(token, at + Math.max(token.length, 1));
    }
  }
  return ranges.sort((left, right) => left.from - right.from);
}

function bestSearchContext(entry: NoteSearchEntry, query: string[], tokens: SearchToken[], bodies?: IndexedBodies): NoteSearchContext {
  const fields = [
    { kind: "title" as const, score: combinedScore(entry.title, tokens, fuzzyScore) },
    { kind: "alias" as const, score: Math.min(Number.POSITIVE_INFINITY, ...entry.aliases.map((alias) => combinedScore(alias, tokens, fuzzyScore) + 0.1)) },
    { kind: "filename" as const, score: combinedScore(entry.filename, tokens, fuzzyScore) + 0.35 },
    { kind: "path" as const, score: combinedScore(entry.path, tokens, fuzzyScore) + 0.75 },
    { kind: "metadata" as const, score: combinedScore(entry.metadata, tokens, substringScore) + 2 },
    { kind: "body" as const, score: bodies
      ? indexedBodyContextScore(entry, tokens) + 4
      : combinedScore(entry.body, tokens, substringScore) + 4 }
  ].sort((left, right) => left.score - right.score);
  const best = fields.find((field) => Number.isFinite(field.score))?.kind;
  if (best === "body") return searchContext(entry.bodyText, query, "body", true);
  if (best === "metadata" || best === "alias") return searchContext(entry.metadataText, query, "metadata", true);
  if (best === "title" || best === "filename") return { kind: "title", text: "", ranges: [] };
  return searchContext(entry.note.path, query, "path");
}

function combinedScore(
  value: string,
  tokens: SearchToken[],
  score: (value: string, query: SearchToken) => number
): number {
  let total = 0;
  for (const token of tokens) {
    const next = score(value, token);
    if (!Number.isFinite(next)) return Number.POSITIVE_INFINITY;
    total += next;
  }
  return total;
}

function searchContext(
  value: string,
  query: string[],
  kind: NoteSearchContext["kind"],
  excerpted = false
): NoteSearchContext {
  const text = excerpted ? searchExcerpt(value, query) : value;
  return { kind, text, ranges: textRanges(text, query) };
}

export function firstBodyMatch(body: string, query: string): SearchTextRange | undefined {
  return firstMatch(body, highlightTokens(parseSearchQuery(query).words));
}

function firstMatch(value: string, tokens: string[]): SearchTextRange | undefined {
  const folded = foldWithOffsets(value);
  let first: SearchTextRange | undefined;
  for (const token of tokens) {
    const at = folded.text.indexOf(token);
    if (at < 0) continue;
    const from = folded.start?.[at] ?? at;
    if (!first || from < first.from) first = { from, to: folded.end?.[at + token.length - 1] ?? at + token.length };
  }
  return first;
}

function searchExcerpt(value: string, query: string[], maximumLength = 104): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= maximumLength) return text;
  const anchor = firstMatch(text, query)?.from ?? 0;
  let from = Math.max(0, anchor - Math.floor(maximumLength * 0.34));
  let to = Math.min(text.length, from + maximumLength);
  if (to === text.length) from = Math.max(0, to - maximumLength);
  if (from > 0) {
    const nextSpace = text.indexOf(" ", from);
    if (nextSpace >= 0 && nextSpace < anchor) from = nextSpace + 1;
  }
  if (to < text.length) {
    const previousSpace = text.lastIndexOf(" ", to);
    if (previousSpace > anchor) to = previousSpace;
  }
  return `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`;
}

function readableMetadata(note: NoteSummary): string {
  const values = [
    ...note.types,
    ...noteTags(note).map((tag) => `#${tag}`)
  ];
  collectReadableMetadata(note.effectiveFrontmatter, values);
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].join(" · ");
}

function collectReadableMetadata(value: unknown, values: string[], key?: string) {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    values.push(key ? `${key}: ${String(value)}` : String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectReadableMetadata(item, values, key);
    return;
  }
  if (value && typeof value === "object") {
    for (const [childKey, item] of Object.entries(value)) collectReadableMetadata(item, values, childKey);
  }
}

/** Case- and accent-insensitive form: "Café" and "cafe" both become "cafe". */
const asciiCaseMatchesLocale = "I".toLocaleLowerCase() === "i";
const ascii = /^[\x00-\x7F]*$/u;

function normalize(value: string): string {
  if (asciiCaseMatchesLocale && ascii.test(value)) return value.toLowerCase();
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase();
}

/** The normalized text, with the original range each of its UTF-16 units came from. */
function foldWithOffsets(value: string): { text: string; start?: number[]; end?: number[] } {
  // ASCII folding preserves offsets and can process the whole string at once.
  if (asciiCaseMatchesLocale && ascii.test(value)) return { text: value.toLowerCase() };
  let text = "", offset = 0;
  const start: number[] = [], end: number[] = [];
  for (const character of value) {
    const folded = normalize(character);
    for (let index = 0; index < folded.length; index += 1) {
      start.push(offset);
      end.push(offset + character.length);
    }
    text += folded;
    offset += character.length;
  }
  return { text, start, end };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
