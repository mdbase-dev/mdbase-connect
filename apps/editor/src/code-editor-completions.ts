import { t } from "@lingui/core/macro";
import {
  autocompletion,
  closeCompletion,
  startCompletion,
  type Completion,
  type CompletionContext
} from "@codemirror/autocomplete";
import { EditorSelection, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { LinkTargets } from "./collection-links";
import type { CreateLinkedRecord } from "./LinkPropertyEditor";
import { linkMatches, wikilinkFor, type LinkSuggestion } from "./links";
import type { CollectionFile, NoteSummary } from "./model";
import { typeNameInSentence } from "./note";

/** The completion type of a row that makes the record it links to. */
export const CREATE_COMPLETION = "create";

export function writerAutocomplete(
  suggestions: () => LinkSuggestion[],
  types: () => string[],
  currentPath: () => string | undefined,
  recentPaths: () => string[],
  files: () => CollectionFile[],
  notes: () => NoteSummary[],
  linkTargets: () => LinkTargets | undefined,
  create: () => CreateLinkedRecord | undefined = () => undefined
): Extension {
  return autocompletion({
    activateOnTyping: true,
    interactionDelay: 0,
    optionClass: (completion) => completion.type === CREATE_COMPLETION ? "cm-completion-create" : "",
    override: [(context) => linkCompletion(
      context,
      suggestions,
      types(),
      currentPath(),
      recentPaths(),
      files(),
      notes(),
      linkTargets(),
      create()
    ) ?? slashCompletion(context)]
  });
}

export function linkCompletion(
  context: CompletionContext,
  getSuggestions: () => LinkSuggestion[],
  types: string[],
  currentPath?: string,
  recentPaths: string[] = [],
  files: CollectionFile[] = [],
  notes: NoteSummary[] = [],
  linkTargets?: LinkTargets,
  create?: CreateLinkedRecord
) {
  const wikilink = context.matchBefore(/!?\[\[[^\]\n]*/);
  const mention = context.matchBefore(/(?:^|[\s([{])@[^@\n]*/);
  if (!wikilink && !mention) return null;
  if (wikilink && (!mention || wikilink.from > mention.from)) {
    const openerLength = wikilink.text.startsWith("![[") ? 3 : 2;
    const query = wikilink.text.slice(openerLength);
    // The link's own `]]` after the caret, closed as `[[` was typed, gives way to the completion's.
    const to = context.state.sliceDoc(context.pos, context.pos + 2) === "]]" ? context.pos + 2 : context.pos;
    const heading = headingCompletions(
      wikilink.from + openerLength,
      to,
      query,
      notes,
      context.state.doc.toString(),
      linkTargets
    );
    return heading ?? objectCompletions(
      wikilink.from + openerLength,
      to,
      getSuggestions(),
      files,
      query,
      currentPath,
      recentPaths,
      wikilink.text.startsWith("![["),
      types,
      create
    );
  }

  const at = mention!.text.lastIndexOf("@");
  const from = mention!.from + at;
  const scope = mentionScope(mention!.text.slice(at + 1), types);
  const options: Completion[] = [];
  if (scope.showTypes) {
    const typeQuery = scope.typeQuery.toLocaleLowerCase();
    for (const type of types.filter((candidate) => candidate.toLocaleLowerCase().includes(typeQuery))) {
      options.push({
        label: `/${type}`,
        detail: t`Filter links by type`,
        type: "type",
        apply: (view, _completion, applyFrom, applyTo) => {
          const insert = `@/${type}/`;
          view.dispatch({ changes: { from: applyFrom, to: applyTo, insert }, selection: { anchor: applyFrom + insert.length } });
          queueMicrotask(() => startCompletion(view));
        }
      });
    }
  }
  if (!scope.typeQuery || scope.type) {
    const matches = objectOptions(getSuggestions(), scope.query, scope.type, true, currentPath, recentPaths);
    options.push(...matches, ...createOptions(scope.query, matches, scope.type ? [scope.type] : types, !scope.type, true, create));
  }
  return { from, to: context.pos, options, filter: false };
}

function objectCompletions(
  from: number,
  to: number,
  suggestions: LinkSuggestion[],
  files: CollectionFile[],
  query: string,
  currentPath?: string,
  recentPaths: string[] = [],
  embed = false,
  types: string[] = [],
  create?: CreateLinkedRecord
) {
  const matches = objectOptions(suggestions, query, undefined, false, currentPath, recentPaths, embed);
  return {
    from,
    to,
    options: [
      ...matches,
      ...fileOptions(files, query, embed),
      // Nothing is made to be transcluded: an embed shows what is already written.
      ...(embed ? [] : createOptions(query, matches, types, true, false, create))
    ],
    filter: false
  };
}

/**
 * Rows that make the record being linked to: one per type it could be, and a
 * plain note when no type was asked for. They follow the matches, and are
 * left out when a match already has exactly the typed name.
 */
function createOptions(
  query: string,
  matches: readonly Completion[],
  types: readonly string[],
  plainNote: boolean,
  mention: boolean,
  create?: CreateLinkedRecord
): Completion[] {
  const title = query.trim().replace(/\s+/gu, " ");
  // `|`, `#` and brackets are link syntax, not part of a name.
  if (!create || !title || /[|#[\]]/u.test(title)) return [];
  if (matches.some((match) => match.label.localeCompare(title, undefined, { sensitivity: "accent" }) === 0)) return [];
  // A collection with a type called "note" means that type by "New note".
  const noteType = types.some((type) => type.toLocaleLowerCase() === "note");
  const kinds: Array<{ type?: string; label: string }> = [
    ...(plainNote && !noteType ? [{ label: t`New note` }] : []),
    ...types.map((type) => {
      const typeLabel = typeNameInSentence(type);
      return { type, label: t`New ${typeLabel}` };
    })
  ];
  return kinds.map(({ type, label }) => ({
    label: t`${label} “${title}”`,
    type: CREATE_COMPLETION,
    apply: (view, _completion, from, to) => {
      const typed = view.state.sliceDoc(from, to);
      closeCompletion(view);
      create(type, title, {
        anchor: () => {
          const caret = view.dom.isConnected ? view.coordsAtPos(Math.min(from, view.state.doc.length)) : null;
          return caret ? new DOMRect(caret.left, caret.top, 0, caret.bottom - caret.top) : undefined;
        },
        link: (made) => {
          if (!view.dom.isConnected) return;
          const insert = `${mention ? "[[" : ""}${wikilinkFor(made, made.title)}]]`;
          // A form may have been filled in since. If the text moved meanwhile, the link goes at the caret instead of over a guess.
          const range = view.state.sliceDoc(from, to) === typed ? { from, to } : view.state.selection.main;
          view.dispatch({ changes: { from: range.from, to: range.to, insert }, selection: EditorSelection.cursor(range.from + insert.length), scrollIntoView: true });
          view.focus();
        },
        restoreFocus: () => view.focus()
      });
    }
  }));
}

function objectOptions(
  suggestions: LinkSuggestion[],
  query: string,
  type?: string,
  mention = false,
  currentPath?: string,
  recentPaths: string[] = [],
  embed = false
): Completion[] {
  return linkMatches(suggestions, query, type, 50, { currentPath, recentPaths }).map(({ suggestion, label }) => ({
    label,
    detail: embed ? t`Transclude note · ${suggestionDetail(suggestion, label)}` : suggestionDetail(suggestion, label),
    type: "text",
    apply: mention ? `[[${wikilinkFor(suggestion, label)}]]` : `${wikilinkFor(suggestion, label)}]]`
  }));
}

function fileOptions(files: CollectionFile[], query: string, embed: boolean): Completion[] {
  const needle = query.trim().toLocaleLowerCase();
  return files
    .filter((file) => {
      const path = file.path.toLocaleLowerCase();
      const filename = path.split("/").at(-1) ?? path;
      return !needle || path.includes(needle) || filename.includes(needle);
    })
    .sort((left, right) => left.path.length - right.path.length || left.path.localeCompare(right.path))
    .slice(0, 30)
    .map((file) => ({
      label: file.path.split("/").at(-1) ?? file.path,
      detail: embed ? t`Transclude file · ${file.path}` : t`File · ${file.path}`,
      type: "text",
      apply: `${file.path}]]`
    }));
}

function headingCompletions(
  from: number,
  to: number,
  query: string,
  notes: NoteSummary[],
  currentBody: string,
  linkTargets?: LinkTargets
) {
  const hash = query.indexOf("#");
  if (hash < 0) return undefined;
  const target = query.slice(0, hash).trim();
  const fragmentQuery = query.slice(hash + 1).toLocaleLowerCase();
  const complete = (body: string | undefined) => body === undefined
    ? { from: from + hash + 1, to, options: [], filter: false }
    : anchorCompletions(from + hash + 1, to, body, fragmentQuery);
  if (!target) return complete(currentBody);
  // The section list belongs to the note the collection resolves the target to.
  if (!linkTargets) return complete(undefined);
  return linkTargets.resolve(`[[${target}]]`).then(
    (resolved) => complete(resolved.kind === "note" ? notes.find((note) => note.path === resolved.path)?.body : undefined),
    () => complete(undefined)
  );
}

function anchorCompletions(from: number, to: number, body: string, fragmentQuery: string) {
  const options = markdownAnchors(body)
    .filter((anchor) => !fragmentQuery || anchor.label.toLocaleLowerCase().includes(fragmentQuery))
    .map((anchor) => ({
      label: anchor.label,
      detail: anchor.kind === "heading" ? t`Section in note` : t`Block · ${anchor.preview ?? ""}`,
      type: "text",
      apply: `${anchor.value}]]`
    }));
  return { from, to, options, filter: false };
}

function markdownAnchors(body: string): Array<{ label: string; value: string; kind: "heading" | "block"; preview?: string }> {
  const withoutFences = body.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, "");
  const headings = [...withoutFences.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)].map((match) => ({
    label: match[1].trim(),
    value: match[1].trim(),
    kind: "heading" as const
  }));
  const blocks = [...withoutFences.matchAll(/^(.+?)\s+\^([\p{L}\p{N}_-]+)\s*$/gmu)].map((match) => ({
    label: `^${match[2]}`,
    value: `^${match[2]}`,
    kind: "block" as const,
    preview: match[1].trim().slice(0, 72)
  }));
  return [...headings, ...blocks];
}

function suggestionDetail(suggestion: LinkSuggestion, label: string): string {
  const parts: string[] = [];
  if (label !== suggestion.title) parts.push(suggestion.title);
  if (suggestion.types?.length) parts.push(suggestion.types.join(", "));
  parts.push(suggestion.path);
  return parts.join(" · ");
}

export function mentionScope(raw: string, types: string[]): {
  query: string;
  type?: string;
  typeQuery: string;
  showTypes: boolean;
} {
  if (!raw.startsWith("/")) return { query: raw.trim(), typeQuery: "", showTypes: !raw.trim() };
  const scoped = raw.slice(1);
  const separator = scoped.indexOf("/");
  if (separator < 0) return { query: "", typeQuery: scoped.trim(), showTypes: true };
  const requestedType = scoped.slice(0, separator).trim();
  const type = types.find((candidate) => candidate.localeCompare(requestedType, undefined, { sensitivity: "accent" }) === 0);
  return {
    query: scoped.slice(separator + 1).trim(),
    type,
    typeQuery: type ? "" : requestedType,
    showTypes: !type
  };
}

function slashCompletion(context: CompletionContext) {
  const command = context.matchBefore(/[^\S\n]*\/[^\n]*/);
  if (!command || command.from !== context.state.doc.lineAt(context.pos).from) return null;
  const query = command.text.slice(command.text.indexOf("/") + 1).trim().toLocaleLowerCase();
  const options = slashCommands
    .filter((item) => !query || item.label.toLocaleLowerCase().includes(query) || item.keywords.some((keyword) => keyword.includes(query)))
    .map((item) => ({
      label: item.label,
      detail: item.detail,
      type: "keyword",
      apply: (view: EditorView, _completion: Completion, from: number, to: number) => {
        const indentation = command.text.slice(0, command.text.indexOf("/"));
        const insert = `${indentation}${item.insert}`;
        const cursor = from + indentation.length + item.cursor;
        view.dispatch({
          changes: { from, to, insert },
          selection: EditorSelection.cursor(cursor),
          scrollIntoView: true
        });
        if (item.complete) queueMicrotask(() => startCompletion(view));
      }
    }));
  return { from: command.from, to: context.pos, options, filter: false };
}

const slashCommands: Array<{
  label: string;
  detail: string;
  insert: string;
  cursor: number;
  keywords: string[];
  complete?: boolean;
}> = [
  { get label() { return t`Heading 1`; }, get detail() { return t`Large section heading`; }, insert: "# ", cursor: 2, keywords: ["title", "h1"] },
  { get label() { return t`Heading 2`; }, get detail() { return t`Section heading`; }, insert: "## ", cursor: 3, keywords: ["subtitle", "h2"] },
  { get label() { return t`Heading 3`; }, get detail() { return t`Small section heading`; }, insert: "### ", cursor: 4, keywords: ["h3"] },
  { get label() { return t`Bulleted list`; }, get detail() { return t`Start a list`; }, insert: "- ", cursor: 2, keywords: ["bullet", "unordered"] },
  { get label() { return t`Numbered list`; }, get detail() { return t`Start an ordered list`; }, insert: "1. ", cursor: 3, keywords: ["ordered", "number"] },
  { get label() { return t`Task`; }, get detail() { return t`Start a checkable task`; }, insert: "- [ ] ", cursor: 6, keywords: ["todo", "checkbox"] },
  { get label() { return t`Quote`; }, get detail() { return t`Set off quoted text`; }, insert: "> ", cursor: 2, keywords: ["blockquote"] },
  { get label() { return t`Code block`; }, get detail() { return t`Insert a fenced code block`; }, insert: "```\n\n```", cursor: 4, keywords: ["fence", "preformatted"] },
  { get label() { return t`Divider`; }, get detail() { return t`Separate sections`; }, insert: "---", cursor: 3, keywords: ["rule", "separator"], complete: false },
  { get label() { return t`Link to note or file`; }, get detail() { return t`Insert an internal link`; }, insert: "[[", cursor: 2, keywords: ["wikilink", "reference"], complete: true },
  { get label() { return t`Transclude note or file`; }, get detail() { return t`Embed collection content`; }, insert: "![[", cursor: 3, keywords: ["embed", "reference"], complete: true },
  { get label() { return t`Table`; }, get detail() { return t`Insert a Markdown table`; }, insert: "| Column | Column |\n| --- | --- |\n| Value | Value |", cursor: 2, keywords: ["grid", "columns"], complete: false }
];
