import { t } from "@lingui/core/macro";
import { useLocaleRevision } from "./i18n.js";
import { Dialog } from "./Dialog.js";
import { shortcutLabel } from "./shortcuts.js";
export { isApplePlatform, shortcutLabel } from "./shortcuts.js";
import { Fragment, useLayoutEffect, useId, useMemo, useRef, useState, type JSX, type KeyboardEvent, type RefObject, type ReactNode } from "react";

export interface Command {
  readonly id: string;
  readonly label: string;
  readonly content?: ReactNode;
  readonly detail?: string | undefined;
  readonly icon?: ReactNode;
  /** Stable group ID; headings follow first appearance and may be presented by groupLabel. */
  readonly group: string;
  readonly keywords?: string | undefined;
  /** For example "mod+shift+f"; see shortcutLabel. */
  readonly shortcut?: string | undefined;
  readonly context?: string | undefined;
  readonly run: () => void;
  /** A variant run with Shift+Enter or Shift+click, such as opening beside the document. */
  readonly alternate?: { readonly label: string; readonly run: () => void } | undefined;
}

const browseLimit = 6;
const searchLimit = 40;

function contextualCommands(commands: readonly Command[]): readonly Command[] {
  const contextual: Command[] = [];
  const regular: Command[] = [];
  commands.forEach((command) => {
    if (command.context) contextual.push({ ...command, group: "context" });
    else regular.push(command);
  });
  return contextual.concat(regular);
}

function includesTerms(text: string, terms: readonly string[]): boolean {
  for (const term of terms) if (!text.includes(term)) return false;
  return true;
}

/**
 * Without a query, show a few of each group (every command of the groups in `showAll`); with
 * one, show up to 40 commands matching all its terms. Label matches take priority before grouping.
 */
export function matchingCommands(
  commands: readonly Command[],
  query: string,
  showAll: readonly string[] = []
): readonly Command[] {
  commands = contextualCommands(commands);
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) {
    const counts = new Map<string, number>();
    return commands.filter((command) => {
      const count = counts.get(command.group) ?? 0;
      counts.set(command.group, count + 1);
      return command.context !== undefined || showAll.includes(command.group) || count < browseLimit;
    });
  }
  const terms = needle.split(/\s+/u);
  const names: Command[] = [];
  const otherMatches: Command[] = [];
  for (const command of commands) {
    const content = `${command.label} ${command.detail ?? ""} ${command.group} ${command.keywords ?? ""}`.toLocaleLowerCase();
    if (!includesTerms(content, terms)) continue;
    if (includesTerms(command.label.toLocaleLowerCase(), terms)) {
      names.push(command);
      // Even a later label match cannot displace one of these first 40.
      if (names.length === searchLimit) break;
    } else if (otherMatches.length < searchLimit) {
      otherMatches.push(command);
    }
  }
  const selected = names.concat(otherMatches.slice(0, searchLimit - names.length));
  if (selected.length < 2) return selected;
  const groups = new Map<string, Command[]>();
  if (selected.some(command => command.context)) groups.set("context", []);
  for (const command of selected) {
    const group = groups.get(command.group);
    if (group) group.push(command);
    else groups.set(command.group, [command]);
  }
  return [...groups.values()].flat();
}

/**
 * Find or run anything: every mdbase app opens it with Mod+K. Typing filters commands; the
 * arrows move, Enter runs, Shift+Enter runs a command's alternate, Escape closes.
 */
export function CommandPalette({ open, commands, onClose, label = t({ message: "Commands" }), placeholder = t({ message: "Search commands" }), showAll, groupLabel, returnFocusRef, emptyState, initialQuery = "", getResults, inputLabel = placeholder }: {
  readonly open: boolean;
  readonly commands: readonly Command[];
  readonly onClose: () => void;
  readonly label?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly showAll?: readonly string[] | undefined;
  /** Presentation only: translate headings without changing group or showAll IDs. */
  readonly groupLabel?: ((group: string) => string) | undefined;
  readonly returnFocusRef?: RefObject<HTMLElement | null> | undefined;
  readonly emptyState?: ReactNode;
  readonly initialQuery?: string;
  readonly getResults?: (query: string) => readonly Command[];
  readonly inputLabel?: string;
}): JSX.Element | null {
  useLocaleRevision();
  return <Dialog open={open} title={label} onClose={onClose} returnFocusRef={returnFocusRef} className="mdbase-command-palette">
    <OpenCommandPalette open={open} commands={commands} onClose={onClose} label={label} placeholder={placeholder} showAll={showAll} groupLabel={groupLabel} returnFocusRef={returnFocusRef} emptyState={emptyState} initialQuery={initialQuery} getResults={getResults} inputLabel={inputLabel} />
  </Dialog>;
}

function OpenCommandPalette({ open, commands, onClose, label, placeholder, showAll, groupLabel, returnFocusRef, emptyState, initialQuery, getResults, inputLabel }: {
  readonly open: boolean;
  readonly commands: readonly Command[];
  readonly onClose: () => void;
  readonly label: string;
  readonly placeholder: string;
  readonly showAll?: readonly string[] | undefined;
  readonly groupLabel?: ((group: string) => string) | undefined;
  readonly returnFocusRef?: RefObject<HTMLElement | null> | undefined;
  readonly emptyState?: ReactNode;
  readonly initialQuery: string;
  readonly inputLabel: string;
  readonly getResults?: ((query: string) => readonly Command[]) | undefined;
}): JSX.Element {
  useLocaleRevision();
  const [query, setQuery] = useState(initialQuery);
  const [selected, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const matches = useMemo(() => getResults ? contextualCommands(getResults(query)) : matchingCommands(commands, query, showAll), [commands, query, showAll, getResults]);
  // Live command updates can shrink the list under the selection.
  const active = Math.min(selected, Math.max(0, matches.length - 1));
  useLayoutEffect(() => {
    resultsRef.current!.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active, matches]);
  useLayoutEffect(() => { if (open) { setQuery(initialQuery); setActive(0); } }, [open, initialQuery]);
  const run = (command: Command, alternate = false): void => {
    inputRef.current?.closest("dialog")?.close();
    returnFocusRef?.current?.focus({ preventScroll: true });
    onClose();
    (alternate && command.alternate ? command.alternate.run : command.run)();
  };
  const hintId = useId();
  return <>
      <label className="mdbase-command-search">
        <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6">
          <circle cx="11" cy="11" r="6.5" />
          <path d="m16 16 4 4" />
        </svg>
        <span className="mdbase-visually-hidden">{inputLabel}</span>
        <input
          ref={inputRef}
          data-autofocus
          value={query}
          placeholder={placeholder}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={`${hintId}-results`}
          aria-activedescendant={matches[active] ? `${hintId}-${matches[active].id}` : undefined}
          onKeyDown={(event) => { if (!event.nativeEvent.isComposing) handleKeys(event, matches, active, setActive, run, onClose); }}
        />
      </label>
      <div ref={resultsRef} id={`${hintId}-results`} className="mdbase-command-results" role="listbox" aria-label={t({ message: "Results" })} aria-describedby={hintId}>
        {matches.length > 0
          ? matches.map((command, index) => <Fragment key={command.id}>
            {command.group !== matches[index - 1]?.group || command.context !== matches[index - 1]?.context
              ? <div className="mdbase-command-group" role="presentation">{command.context ?? (groupLabel ? groupLabel(command.group) : command.group)}</div>
              : null}
            <CommandRow id={`${hintId}-${command.id}`} command={command} query={query} active={index === active} onActivate={() => setActive(index)} onRun={run} />
          </Fragment>)
          : <div className="mdbase-command-empty" role="status">{emptyState ?? t({ message: "Nothing matches" })}</div>}
      </div>
      <footer className="mdbase-command-footer" id={hintId}>
        <span><kbd>↑</kbd><kbd>↓</kbd>  {t({ message: "to move" })}</span>
        <span><kbd>↵</kbd>  {t({ message: "to run" })}</span>
        {matches[active]?.alternate
          ? <span><kbd>{shortcutLabel("shift")}</kbd><kbd>↵</kbd> {matches[active].alternate.label.toLocaleLowerCase()}</span>
          : null}
        <span><kbd>{t({ message: "Esc" })}</kbd>  {t({ message: "to close" })}</span>
      </footer>
  </>;
}

function CommandRow({ id, command, query, active, onActivate, onRun }: {
  readonly id: string;
  readonly command: Command;
  readonly query: string;
  readonly active: boolean;
  readonly onActivate: () => void;
  readonly onRun: (command: Command, alternate?: boolean) => void;
}): JSX.Element {
  useLocaleRevision();
  const pattern = query.trim().split(/\s+/u).filter(Boolean).map(term => term.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|");
  const label = pattern ? command.label.split(new RegExp(`(${pattern})`, "giu"))
    .map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part) : command.label;
  return <button id={id} tabIndex={-1} type="button" role="option" aria-selected={active} onPointerMove={event => { if (event.movementX || event.movementY) onActivate(); }} onMouseDown={event => event.preventDefault()} onClick={(event) => onRun(command, event.shiftKey)}>
    {command.icon && <span className="mdbase-command-icon" aria-hidden="true">{command.icon}</span>}
    <span className="mdbase-command-copy">
      {command.content ?? <><strong>{label}</strong>{command.detail ? <small>{command.detail}</small> : null}</>}
    </span>
    {command.alternate && active
      ? <span className="mdbase-command-alternate">{shortcutLabel("shift")}↵ {command.alternate.label}</span>
      : null}
    {command.shortcut ? <kbd>{shortcutLabel(command.shortcut)}</kbd> : null}
  </button>;
}

function handleKeys(
  event: KeyboardEvent<HTMLInputElement>,
  matches: readonly Command[],
  active: number,
  setActive: (value: number) => void,
  run: (command: Command, alternate?: boolean) => void,
  close: () => void
): void {
  if (event.key === "Escape") {
    event.preventDefault();
    close();
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const direction = event.key === "ArrowDown" ? 1 : -1;
    setActive((active + direction + matches.length) % Math.max(1, matches.length));
  } else if (event.key === "Home" || event.key === "End") {
    event.preventDefault();
    setActive(event.key === "Home" ? 0 : Math.max(0, matches.length - 1));
  } else if (event.key === "Enter") {
    const command = matches[active];
    if (command) {
      event.preventDefault();
      run(command, event.shiftKey);
    }
  }
}
