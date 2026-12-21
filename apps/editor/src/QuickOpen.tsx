import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import type { CollectionTypeDescriptor } from "./connect-types";
import { Dialog } from "@mdbase-dev/ui/dialog";
import { shortcutLabel, type Command } from "@mdbase-dev/ui/command-palette";
import { noteTitle, notesByPath } from "./note";
import type { NoteSummary } from "./model";
import { searchNoteResults, searchTextRanges, type NoteSearchEntry, type NoteSearchResult } from "./note-search";
import type { NotePassage } from "./code-editor-reveal";
import { SearchMatchText } from "./SearchMatchText";
import { commandDefinitions, commandShortcuts, filterCommands, rememberCommand, useShortcuts, type CommandDefinition, type CommandId, type EditorCommand } from "./editor-commands";

export function quickOpenResults({ notes, getSearchIndex, recentPaths, types, commands, onSelect, onOpenInNewTab, onCreate }: {
  notes: NoteSummary[];
  getSearchIndex: () => NoteSearchEntry[];
  recentPaths: string[];
  types: CollectionTypeDescriptor[];
  commands: EditorCommand[];
  onSelect: (path: string, passage?: NotePassage) => void;
  /** Shift+Enter's alternative to `onSelect`. */
  onOpenInNewTab?: ((path: string, passage?: NotePassage) => void) | undefined;
  onCreate?: ((title: string) => void) | undefined;
}, query: string): Command[] {
  const commandMode = query.trimStart().startsWith(">");
  const commandQuery = (commandMode ? query.trimStart().slice(1) : query).trim();
  const results = commandMode ? [] : commandQuery
    ? searchNoteResults(getSearchIndex(), commandQuery, RESULT_LIMIT, recentBonus(recentPaths))
    : recentNotes(notes, recentPaths);
  const entries: Command[] = results.map(result => {
    const passage = result.context.kind === "body" ? { query: commandQuery } : undefined;
    const title = noteTitle(result.note, types);
    return {
      id: encodeURIComponent(result.note.path), label: title, group: t`Notes`, detail: result.context.text,
      content: <><strong><SearchMatchText text={title} ranges={searchTextRanges(title, commandQuery)} /></strong>
        {result.context.kind === "title"
          ? <small className="search-result-context path"><SearchMatchText text={result.note.path} ranges={searchTextRanges(result.note.path, commandQuery)} /></small>
          : <small className={`search-result-context ${result.context.kind}`}><SearchMatchText text={result.context.text} ranges={result.context.ranges} /></small>}</>,
      run: () => onSelect(result.note.path, passage),
      alternate: onOpenInNewTab && { label: t`Open in new tab`, run: () => onOpenInNewTab(result.note.path, passage) }
    };
  });
  // A search can always become a note, unless a note already has exactly that title.
  const titled = commandQuery.toLocaleLowerCase();
  if (!commandMode && commandQuery && onCreate && !entries.some((entry) => entry.label.toLocaleLowerCase() === titled)) entries.push({ id: "create-note", label: t`Create note ‘${query.trim()}’`, group: t`Notes`, run: () => onCreate(commandQuery) });
  if (commandMode || !commandQuery || !results.length) entries.push(...filterCommands(commands, commandQuery).map(command => ({
    id: command.id, label: command.label, detail: command.hint, group: t`Actions`, shortcut: command.shortcut, context: commandQuery ? undefined : command.context,
    content: commandQuery ? <><strong><SearchMatchText text={command.label} ranges={searchTextRanges(command.label, commandQuery)} /></strong>
      {command.hint && <small><SearchMatchText text={command.hint} ranges={searchTextRanges(command.hint, commandQuery)} /></small>}</> : undefined,
    run: () => { rememberCommand(command.id); command.run(); }
  })));
  return entries;
}

/** Less than one match tier (exact, prefix, word start: 0.4 apart), so recency only breaks near-ties. */
function recentBonus(paths: string[]): (note: NoteSearchEntry["note"]) => number {
  const rank = new Map(paths.map((path, index) => [path, index]));
  return (note) => {
    const index = rank.get(note.path);
    return index === undefined ? 0 : 0.3 * (1 - index / paths.length);
  };
}

const RESULT_LIMIT = 12;

function recentNotes(notes: NoteSummary[], paths: string[]): NoteSearchResult[] {
  const byPath = paths.length ? notesByPath(notes) : undefined;
  const recent = new Set<NoteSummary>();
  for (const path of paths) {
    const note = byPath?.get(path);
    if (note) recent.add(note);
    if (recent.size === RESULT_LIMIT) break;
  }
  for (const note of notes) {
    if (recent.size === RESULT_LIMIT) break;
    recent.add(note);
  }
  return [...recent].map(note => ({
    note,
    context: { kind: "path", text: note.path, ranges: [] }
  }));
}

export function ShortcutHelp({ onClose, onCustomize, canRename }: { onClose: () => void; onCustomize: () => void; canRename: boolean }) {
  useLingui();
  useShortcuts();
  const groups = { Navigate: t`Navigate`, Note: t`Note`, Text: t`Text`, Other: t({ message: "Other", context: "shortcut group" }) };
  const bound = (Object.entries(commandDefinitions) as [CommandId, CommandDefinition][])
    .map(([id, entry]) => ({ id, entry, chords: commandShortcuts(id) }))
    .filter(({ id, chords }) => chords.length > 0 && (id !== "rename" || canRename));
  return <Dialog open title={t`Shortcuts`} className="shortcut-help" onClose={onClose}>
    <div className="shortcut-groups">{Object.entries(groups).map(([group, label]) => {
      const rows = bound.filter(({ entry }) => (entry.group ?? "Other") === group);
      return rows.length > 0 && <section key={group}><h3>{label}</h3><dl>
        {rows.map(({ id, entry, chords }) => <div key={id}>
          <dt>{entry.label}{(entry.scope ?? entry.hint) && <small>{entry.scope ?? entry.hint}</small>}</dt>
          <dd>{chords.map(keys => <kbd key={keys}>{shortcutLabel(keys)}</kbd>)}</dd>
        </div>)}
      </dl></section>;
    })}</div>
    <div className="shortcut-help-actions"><button className="mdbase-button is-tertiary" onClick={onCustomize}>{t`Change shortcuts`}</button></div>
  </Dialog>;
}
