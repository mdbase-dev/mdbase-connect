import { i18n } from "@lingui/core";
import { displayLocale } from "./i18n/format";
import { Trans } from "@lingui/react/macro";
import { t, plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { Menu, useMenuTrigger } from "@mdbase-dev/ui/menu";
import { useOverlay } from "@mdbase-dev/ui/overlay";
import type { CollectionTypeDescriptor } from "./connect-types";
import { CaretDownIcon as CaretDown, CheckCircleIcon, FilePlusIcon as FilePlus, PlusIcon as Plus, SidebarSimpleIcon as PanelLeft, UploadSimpleIcon as UploadSimple } from "./icons";
import { ContextMenu, type ActionMenuItem } from "./ContextMenu";
import { FOLDER_PATH_MIME } from "./folder-change";
import type { NotePreviewController } from "./NotePreview";
import { NoteSearchField } from "./NoteSearchField";
import type { CollectionFile, NoteSummary } from "./model";
import { folder, noteExcerpt, formatTimestamp, noteTitle, noteTypeIcon, typeDisplayName } from "./note";
import { NOTE_PATHS_MIME, moveListIndex, selectNote, type NoteFilter, type NoteRowStatus, type SearchFacet, type NoteSelection, type ListNavigationKey } from "./note-list-view";
import { noteSortSummary, type NoteSort, type NoteSortPreference, type SortField } from "./note-sort";
import { NoteListViewOptions } from "./NoteListViewOptions";
import { searchTextRanges, type NoteSearchContext, type NoteSearchResult } from "./note-search";
import { SearchMatchText } from "./SearchMatchText";
import { TypeIcon } from "./TypeIcon";
import { SkeletonLines } from "./WorkspaceChrome";
import { browserListItems, relevanceOrder, noteAndFileCount, collectionFileFormat, collectionFileTitle, formatFileSize, type CollectionBrowserEntry } from "./collection-browser";

// The glyph font is large; rows reserve the icon's space and draw it once the font module arrives.

const listNavigationKeys: Record<string, true> = { ArrowDown: true, ArrowUp: true, Home: true, End: true, PageDown: true, PageUp: true };

import { matchesCommandShortcut } from "./editor-commands";

export function NoteList({ entries, selection, onSelection, selecting = false, onStartSelecting, selectionBar, pinnedPaths = [], noteCount, fileCount, types, selectedPath, selectedFilePath, pendingPath, pendingFilePath, statuses, arrivingPath, search, searchQuery, searchContexts, sort, getSortFields, scopeLabel, collectionName, loading, structureLoading, structureError, filesLoading, fileError, searchPending, searchError, contentError, total, leadingActions, trailingActions, onSearch, onSort, onClearScope, onRetryStructure, onRetrySearch, onRetryContent, onRetryFiles, onSelect, onSelectFile, onOpenInNewTab, filter, tags = [], filterTypes = [], onFilter, noteActions, onRename, onDelete, hoverPreview, onPeek, peek, peekTitle, onClosePeek, onCreate, onCreateOfType, onUploadFiles, uploadLabel, onDropFiles, uploadingFiles = false, drafts = [], onOpenDraft, onCollections, compact = false, onCompact }: {
  entries: CollectionBrowserEntry[];
  selection?: NoteSelection;
  onSelection?: (selection: NoteSelection) => void;
  /** Touch selection mode: a tap adds or removes a note instead of opening it. */
  selecting?: boolean;
  onStartSelecting?: () => void;
  selectionBar?: ReactNode;
  pinnedPaths?: string[];
  noteCount: number;
  fileCount: number;
  types: CollectionTypeDescriptor[];
  selectedPath?: string;
  selectedFilePath?: string;
  pendingPath?: string;
  pendingFilePath?: string;
  statuses: Map<string, NoteRowStatus>;
  arrivingPath?: string;
  search: string;
  searchQuery: string;
  searchContexts: Map<string, NoteSearchResult>;
  sort: NoteSort;
  getSortFields: () => SortField[];
  scopeLabel?: string;
  collectionName: string;
  loading: boolean;
  structureLoading: boolean;
  structureError?: string;
  filesLoading: boolean;
  fileError?: string;
  /** The collection has not yet answered which note texts match the search. */
  searchPending: boolean;
  searchError?: string;
  /** Loading note text (for titles taken from it) failed. */
  contentError?: string;
  total?: number;
  leadingActions?: ReactNode;
  trailingActions?: ReactNode;
  onSearch: (value: string) => void;
  onSort: (sort: NoteSortPreference) => void;
  onClearScope: () => void;
  onRetryStructure: () => void;
  onRetrySearch?: () => void;
  onRetryContent: () => void;
  onRetryFiles: () => void;
  onSelect: (path: string, options?: { keyboard?: boolean }) => void;
  onSelectFile: (file: CollectionFile) => void;
  /** Opens a note in a new tab, from Ctrl/Cmd-click or middle-click on its row; without it, those fall back to regular row behavior. */
  onOpenInNewTab?: (path: string) => void;
  filter?: NoteFilter;
  tags?: SearchFacet[];
  filterTypes?: SearchFacet[];
  onFilter?: (filter?: NoteFilter) => void;
  noteActions?: (path: string) => ActionMenuItem[];
  onRename?: (path: string) => void;
  onDelete?: (path: string) => void;
  hoverPreview?: Pick<NotePreviewController, "request" | "dismiss">;
  onPeek?: (path: string) => void;
  peek?: ReactNode;
  peekTitle?: string;
  onClosePeek?: () => void;
  onCreate?: () => void;
  /** New note with its type chosen first; offered when the collection has types. */
  onCreateOfType?: () => void;
  /** Upload non-Markdown files directly into the collection without editing a note. */
  onUploadFiles?: () => void;
  uploadLabel?: string;
  /** Upload external files dropped directly onto the notes and files list. */
  onDropFiles?: (files: File[]) => void;
  uploadingFiles?: boolean;
  /** New notes that are not in the collection yet: untouched, waiting on a required field, or being written. */
  drafts?: { id: string; title: string; status: string; selected: boolean }[];
  onOpenDraft?: (id: string) => void;
  onCollections: () => void;
  /** Title-only rows. */
  compact?: boolean;
  onCompact?: (compact: boolean) => void;
}) {
  useLingui();
  const scrollRef = useRef<HTMLDivElement>(null);
  const newMenu = useMenuTrigger();
  const [fileDragOver, setFileDragOver] = useState(false);
  const acceptsExternalFiles = (dataTransfer: DataTransfer | null) => {
    if (!onDropFiles || uploadingFiles || !dataTransfer) return false;
    const types = [...dataTransfer.types];
    return types.includes("Files") && !types.includes(NOTE_PATHS_MIME) && !types.includes(FOLDER_PATH_MIME);
  };
  const handleFileDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!acceptsExternalFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setFileDragOver(true);
  };
  const handleFileDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
      setFileDragOver(false);
    }
  };
  const handleFileDrop = (event: DragEvent<HTMLDivElement>) => {
    setFileDragOver(false);
    if (!acceptsExternalFiles(event.dataTransfer)) return;
    const files = [...event.dataTransfer.files];
    if (!files.length) return;
    event.preventDefault();
    onDropFiles?.(files);
  };
  useEffect(() => {
    if (document.activeElement === document.body) scrollRef.current?.focus({ preventScroll: true });
  }, []);
  const { ref: peekRef, present: peekPresent } = useOverlay<HTMLElement>(Boolean(peek));
  const peekContent = useRef({ body: peek, title: peekTitle });
  if (peek) peekContent.current = { body: peek, title: peekTitle };
  const revealedEntry = useRef<string | undefined>(undefined);
  const searching = Boolean(searchQuery.trim());
  const pins = useMemo(() => new Set(!searching && !filter ? pinnedPaths : []), [filter, pinnedPaths, searching, i18n.locale]);
  const ranked = relevanceOrder(searchQuery, sort);
  const listItems = useMemo(() => browserListItems(entries, sort, types, undefined, ranked, pins), [entries, ranked, sort, types, pins, i18n.locale]);
  const headerIndexes = useMemo(() => listItems.flatMap((item, index) => item.kind === "header" ? [index] : []), [listItems]);
  // The group the viewport is inside stays rendered and sticks to the top of the list.
  const stickyHeader = useRef<number | undefined>(undefined);
  const rangeExtractor = useCallback((range: Range) => {
    stickyHeader.current = undefined;
    for (const index of headerIndexes) {
      if (index > range.startIndex) break;
      stickyHeader.current = index;
    }
    const indexes = defaultRangeExtractor(range);
    return stickyHeader.current === undefined || indexes.includes(stickyHeader.current) ? indexes : [stickyHeader.current, ...indexes];
  }, [headerIndexes]);
  const currentSelection = selection ?? { paths: selectedPath ? [selectedPath] : [], anchor: selectedPath, focus: selectedPath };
  const selectedPaths = new Set(currentSelection.paths);
  const focusedPath = currentSelection.focus ?? selectedPath;
  // Read by handlers only: a render must not walk every entry.
  const selectablePaths = () => entries.filter((entry) => entry.kind === "note" && !statuses.get(entry.path)?.disabled).map((entry) => entry.path);
  const chooseNote = (path: string, mode: "single" | "toggle" | "range", keyboard = false) => {
    const selectable = mode === "single" ? [] : selectablePaths();
    const next = selectNote(currentSelection, path, selectable, mode);
    onSelection?.(next);
    if (mode === "single" || !currentSelection.anchor || !selectable.includes(currentSelection.anchor)) onSelect(next.anchor!, { keyboard });
    if (mode !== "single" || keyboard) scrollRef.current?.focus({ preventScroll: true });
  };
  // Row menus offer Select to enter multi-selection mode (for touch and non-contiguous desktop picks).
  const rowActions = (path: string): ActionMenuItem[] => {
    const actions = noteActions?.(path) ?? [];
    if (!onStartSelecting || selecting || (currentSelection.paths.length > 1 && selectedPaths.has(path))) return actions;
    const selectAction: ActionMenuItem = { label: t`Select`, icon: <CheckCircleIcon aria-hidden="true" />, onSelect: () => {
      onSelection?.({ paths: [path], anchor: path, focus: path });
      onStartSelecting();
    } };
    if (coarsePointer()) return [selectAction, ...actions];
    const dangerAt = actions.findIndex((item) => item.tone === "danger");
    return dangerAt < 0 ? [...actions, selectAction] : [...actions.slice(0, dangerAt), selectAction, ...actions.slice(dangerAt)];
  };
  const virtualizer = useVirtualizer({
    count: listItems.length,
    getScrollElement: () => scrollRef.current,
    scrollPaddingEnd: 1,
    // Keyboard reveal keeps the focused row clear of the stuck group heading.
    scrollPaddingStart: headerIndexes.length ? 34 : 0,
    // Rows keep one height whether or not an excerpt has loaded, so the list never reflows as bodies arrive.
    estimateSize: (index) => listItems[index].kind === "header" ? 34 : compact ? 36 : 56,
    overscan: 8,
    rangeExtractor,
    // TanStack keys its measurement cache on this callback. Compact mode also changes row heights.
    getItemKey: useCallback((index: number) => listItems[index].key, [listItems, compact])
  });
  const selectedEntryIndex = useMemo(() => entries.findIndex((entry) => entry.kind === "note"
    ? entry.path === focusedPath && !selectedFilePath
    : entry.path === selectedFilePath), [entries, selectedFilePath, focusedPath, i18n.locale]);
  const selectedItemId = useMemo(() => {
    if (selectedEntryIndex < 0) return undefined;
    const itemIndex = listItems.findIndex((item) => item.entryIndex === selectedEntryIndex);
    return itemIndex >= 0 ? `note-entry-${itemIndex}` : undefined;
  }, [listItems, selectedEntryIndex, i18n.locale]);

  useLayoutEffect(() => {
    const card = peekRef.current;
    const list = scrollRef.current;
    if (!peekPresent || !card || !list) return;
    const position = () => {
      const anchor = list.querySelector(`#${selectedItemId}`)?.getBoundingClientRect() ?? list.getBoundingClientRect();
      const width = Math.min(480, window.innerWidth - 24);
      const left = anchor.right + 8 + width <= window.innerWidth ? anchor.right + 8 : Math.max(12, window.innerWidth - width - 12);
      card.style.left = `${left}px`;
      card.style.top = `${Math.max(12, Math.min(anchor.top, window.innerHeight - card.offsetHeight - 12))}px`;
    };
    card.showPopover();
    position();
    const close = (event: Event) => {
      if (event instanceof globalThis.KeyboardEvent && event.key !== "Escape") return;
      if ((event.type === "pointerdown" || event.type === "focusin") && event.target instanceof Node && (card.contains(event.target) || list.contains(event.target))) return;
      if (event.type === "keydown") { event.preventDefault(); event.stopPropagation(); }
      if (card.contains(document.activeElement)) list.focus();
      onClosePeek?.();
    };
    window.addEventListener("resize", position);
    list.addEventListener("scroll", position);
    document.addEventListener("pointerdown", close);
    document.addEventListener("focusin", close);
    document.addEventListener("keydown", close, true);
    return () => {
      window.removeEventListener("resize", position);
      list.removeEventListener("scroll", position);
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("focusin", close);
      document.removeEventListener("keydown", close, true);
    };
  }, [peekPresent, selectedItemId, onClosePeek]);

  const openEntry = useCallback((entry: CollectionBrowserEntry, options?: { keyboard?: boolean }) => {
    if (entry.kind === "note") onSelect(entry.note.path, options);
    else onSelectFile(entry.file);
  }, [onSelect, onSelectFile]);

  useEffect(() => {
    const identity = selectedFilePath ? `file:${selectedFilePath}` : focusedPath ? `note:${focusedPath}` : undefined;
    if (!identity) { revealedEntry.current = undefined; return; }
    if (selectedEntryIndex < 0 || revealedEntry.current === identity) return;
    const itemIndex = listItems.findIndex((item) => item.entryIndex === selectedEntryIndex);
    if (itemIndex >= 0) {
      virtualizer.scrollToIndex?.(itemIndex, { align: "auto" });
      revealedEntry.current = identity;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEntryIndex, selectedFilePath, focusedPath, searchQuery]);

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable=true]")) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      const selectable = selectablePaths();
      const anchor = currentSelection.anchor && selectable.includes(currentSelection.anchor) ? currentSelection.anchor : selectable[0];
      onSelection?.({ paths: selectable, anchor, focus: currentSelection.focus ?? anchor });
      if (anchor && anchor !== currentSelection.anchor) onSelect(anchor, { keyboard: true });
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onSelection?.({ ...currentSelection, paths: focusedPath ? [focusedPath] : [] }); return;
    }
    const selected = entries[selectedEntryIndex];
    if (selected?.kind === "note") {
      if (matchesCommandShortcut("rename", event)) { event.preventDefault(); onRename?.(selected.path); return; }
      if (matchesCommandShortcut("delete", event)) { event.preventDefault(); onDelete?.(selected.path); return; }
      if (matchesCommandShortcut("note-actions", event)) {
        event.preventDefault();
        scrollRef.current?.querySelector(`#${selectedItemId}`)?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
        return;
      }
    }
    if (matchesCommandShortcut("peek", event) && selected?.kind === "note") {
      event.preventDefault();
      if (!statuses.get(selected.path)?.disabled) onPeek?.(selected.path);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      if (selectedEntryIndex >= 0 && selectedEntryIndex < entries.length) {
        event.preventDefault();
        if (selected?.kind === "note") chooseNote(selected.path, "single");
        else openEntry(entries[selectedEntryIndex]);
      }
      return;
    }
    const key = matchesCommandShortcut("list-next", event) ? "ArrowDown" : matchesCommandShortcut("list-previous", event) ? "ArrowUp" : event.key;
    if (!(key in listNavigationKeys) || !entries.length) return;
    event.preventDefault();
    let next = moveListIndex(selectedEntryIndex, entries.length, key as ListNavigationKey);
    // Range selection and peek traversal only ever land on notes.
    if (event.shiftKey || peek) {
      const direction = next < selectedEntryIndex ? -1 : 1;
      while (next >= 0 && next < entries.length && (entries[next].kind !== "note" || statuses.get(entries[next].path)?.disabled)) next += direction;
    }
    if (next < 0 || next >= entries.length || next === selectedEntryIndex) return;
    const entry = entries[next];
    if (entry.kind === "note" && !statuses.get(entry.path)?.disabled) chooseNote(entry.path, event.shiftKey ? "range" : "single", true);
    else if (!event.shiftKey) { onSelection?.({ paths: [] }); openEntry(entry, { keyboard: true }); }
  };

  const touch = coarsePointer();
  return <section className="note-list-pane" aria-label={t`Notes and files`}>
    <header className="list-header"><button className="mobile-collections icon-button" aria-label={t`Collections`} onClick={onCollections}><PanelLeft aria-hidden="true" /></button>{leadingActions}<div><h1>{collectionName}</h1><p aria-live="polite">{browserCountLabel(noteCount, fileCount, entries.length, loading, structureLoading, filesLoading, searchPending, total, Boolean(search.trim()), ranked, sort, Boolean(structureError || (search.trim() && searchError)))}{structureError ? <button className="list-retry" title={structureError} onClick={onRetryStructure}><Trans>Retry notes</Trans></button> : contentError && <button className="list-retry" title={contentError} onClick={onRetryContent}><Trans>Retry notes</Trans></button>}{search.trim() && searchError && (onRetrySearch ? <button className="list-retry" title={searchError} onClick={onRetrySearch}><Trans>Retry search</Trans></button> : <> · <Trans>Search limit reached. Try a different term.</Trans></>)}{fileError && <button className="list-retry" title={fileError} onClick={onRetryFiles}><Trans>Retry files</Trans></button>}</p></div>{trailingActions}{onCreate ? <div className="new-note-group"><button className="new-note" aria-label={t`New note`} title={t`New note`} aria-keyshortcuts="C Control+Shift+N Meta+Shift+N" onClick={onCreate}><Plus aria-hidden="true" /><span><Trans context="button that creates a note">New</Trans></span></button>{onUploadFiles ? <><button {...newMenu.triggerProps} className="new-note-type" aria-label={t`New menu`} title={t`New menu`}><CaretDown aria-hidden="true" /></button><Menu open={newMenu.open} id={newMenu.id} label={t`New`} triggerRef={newMenu.trigger} onClose={newMenu.close}>{onCreateOfType && <button role="menuitem" className="mdbase-menu-item" onClick={() => { newMenu.close(true); onCreateOfType(); }}><FilePlus aria-hidden="true" /><Trans>New note of type…</Trans></button>}<button role="menuitem" className="mdbase-menu-item" disabled={uploadingFiles} onClick={() => { newMenu.close(true); onUploadFiles(); }}><UploadSimple aria-hidden="true" />{uploadingFiles ? t`Uploading files…` : uploadLabel ?? t`Upload files…`}</button></Menu></> : onCreateOfType && <button className="new-note-type" aria-label={t`New note of type…`} title={t`New note of type…`} aria-keyshortcuts="Shift+C" aria-haspopup="dialog" onClick={onCreateOfType}><CaretDown aria-hidden="true" /></button>}</div> : onUploadFiles && <div className="new-note-group"><button className="new-note" aria-label={uploadLabel ?? t`Upload files`} title={uploadLabel ?? t`Upload files`} disabled={uploadingFiles} onClick={onUploadFiles}><UploadSimple aria-hidden="true" /><span>{uploadLabel ?? t`Upload`}</span></button></div>}</header>
    <div className="note-list-controls">
      <NoteSearchField search={search} filter={filter} tags={tags} types={filterTypes} onSearch={onSearch} onFilter={onFilter ?? onClearScope} onResults={(first) => {
        if (first && entries[0]) {
          const entry = entries[0];
          if (entry.kind === "note") chooseNote(entry.path, "single", true);
          else openEntry(entry, { keyboard: true });
        } else if (!first) {
          if (searching) revealedEntry.current = undefined;
          const entryIndex = entries.findIndex((entry) => selectedFilePath ? entry.kind === "file" && entry.path === selectedFilePath : entry.kind === "note" && entry.path === selectedPath);
          if (entryIndex >= 0) {
            if (!selectedFilePath && selectedPath) onSelection?.({ paths: [selectedPath], anchor: selectedPath, focus: selectedPath });
            const itemIndex = listItems.findIndex((item) => item.entryIndex === entryIndex);
            virtualizer.scrollToIndex(itemIndex, { align: "auto" });
          }
        }
        scrollRef.current?.focus({ preventScroll: true });
      }} />
      <NoteListViewOptions sort={sort} getFields={getSortFields} scopeLabel={filter ? undefined : scopeLabel} compact={compact} onSort={onSort} onClearScope={onClearScope} onCompact={onCompact} />
    </div>
    <div className="note-selection-slot">{selectionBar}</div>
    <div className="note-drafts" role="group" aria-label={t`Notes not saved yet`} hidden={!drafts.length}>{drafts.map((draft) => <button key={draft.id}
      className={`note-draft${draft.selected ? " selected" : ""}`} aria-current={draft.selected ? "true" : undefined} onClick={() => onOpenDraft?.(draft.id)}>
      <span className={`note-title${draft.title ? "" : " note-title-empty"}`}>{draft.title || t`Untitled`}</span>
      <span className="note-transition">{draft.status}</span>
    </button>)}</div>
    <div className={`note-scroll${compact ? " compact" : ""}${fileDragOver ? " is-file-drag-over" : ""}`} ref={scrollRef} role="listbox" aria-multiselectable="true" aria-label={t`Collection notes and files`} aria-busy={structureLoading || filesLoading} tabIndex={entries.length ? 0 : undefined} aria-activedescendant={selectedItemId} onKeyDown={handleListKeyDown} onDragOver={handleFileDragOver} onDragLeave={handleFileDragLeave} onDrop={handleFileDrop}>
      {fileDragOver && <div className="list-file-drop-hint" aria-hidden="true"><UploadSimple aria-hidden="true" /><span>{uploadLabel ?? t`Drop files to upload`}</span></div>}
      {entries.length ? <div className="virtual-list" style={{ height: virtualizer.getTotalSize() }}>{virtualizer.getVirtualItems().map((virtualRow) => {
        const item = listItems[virtualRow.index];
        if (item.kind === "header") {
          const sticky = virtualRow.index === stickyHeader.current;
          return <div key={item.key} id={`note-entry-${virtualRow.index}`} className={`note-group-header${sticky ? " sticky" : ""}`} style={sticky ? { height: virtualRow.size } : { transform: `translateY(${virtualRow.start}px)`, height: virtualRow.size }} aria-hidden="true"><span>{item.label}</span></div>;
        }
        const entry = item.entry!;
        if (entry.kind === "file") {
          const file = entry.file;
          const selected = file.path === selectedFilePath;
          const pending = file.path === pendingFilePath;
          const title = collectionFileTitle(file);
          return <button key={`file:${file.fileId}`} id={`note-entry-${virtualRow.index}`} tabIndex={-1} role="option" aria-selected={selected} aria-busy={pending || undefined} className={`note-row file-row${selected ? " selected list-focused" : ""}${pending ? " busy" : ""}`} onClick={() => { onSelection?.({ paths: [] }); onSelectFile(file); }} style={{ transform: `translateY(${virtualRow.start}px)`, height: virtualRow.size }}><span className="note-title-line"><span className={`file-kind-icon ${file.mediaClass}`} aria-hidden="true" /><span className="note-title"><SearchMatchText text={title} ranges={searchQuery ? searchTextRanges(title, searchQuery) : []} /></span><span className="file-format">{collectionFileFormat(file)}</span>{!compact && <Timestamp value={formatTimestamp(file.modifiedAt)} />}</span>{pending ? <span className="note-transition"><Trans>Opening</Trans></span> : !compact && <span className="note-detail"><span>{formatFileSize(file.size)}</span><span className="file-folder">{fileFolder(file)}</span></span>}</button>;
        }
        const note = entry.note;
        const status: NoteRowStatus | undefined = pendingPath === note.path ? { label: t`Opening`, tone: "busy", busy: true } : statuses.get(note.path);
        const context = searching && !compact ? searchContexts.get(note.path)?.context : undefined;
        const match = context?.kind !== "title" && context?.text ? context : undefined;
        const excerpt = compact || match ? "" : noteExcerpt(note, types);
        const title = noteTitle(note, types);
        return <ContextMenu key={note.path} className="note-row-context" showTrigger={false} label={t`${title} note actions`} getItems={() => rowActions(note.path)} style={{ transform: `translateY(${virtualRow.start}px)`, height: virtualRow.size }}><button id={`note-entry-${virtualRow.index}`} tabIndex={-1} role="option" aria-selected={selectedPaths.has(note.path)} aria-busy={status?.busy || undefined} aria-disabled={status?.disabled || undefined} aria-describedby={excerpt ? `note-excerpt-${virtualRow.index}` : undefined} className={`note-row${note.path === arrivingPath ? " note-row-arrival" : ""}${selectedPaths.has(note.path) ? " selected" : ""}${note.path === focusedPath ? " list-focused" : ""}${status ? ` ${status.tone}` : ""}`}
          onMouseEnter={(event) => {
            if (!hoverPreview || peek || status?.disabled || event.buttons !== 0) return;
            const { top, bottom, right } = event.currentTarget.getBoundingClientRect();
            hoverPreview.request(note.path, { top, bottom, right });
          }}
          onMouseLeave={() => hoverPreview?.dismiss("leave")}
          draggable={!status?.disabled && !touch} onDragStart={(event) => { event.dataTransfer.setData(NOTE_PATHS_MIME, JSON.stringify(selectedPaths.has(note.path) ? currentSelection.paths : [note.path])); event.dataTransfer.effectAllowed = "move"; }} onClick={(event) => {
            if (status?.disabled) return;
            if (selecting) onSelection?.(selectNote(currentSelection, note.path, selectablePaths(), "toggle"));
            else if ((event.metaKey || event.ctrlKey) && !event.shiftKey && onOpenInNewTab && currentSelection.paths.length <= 1) {
              event.preventDefault();
              onOpenInNewTab(note.path);
            } else chooseNote(note.path, event.shiftKey ? "range" : event.metaKey || event.ctrlKey ? "toggle" : "single");
          }} onMouseDown={(event) => { if (event.button === 1 && onOpenInNewTab) event.preventDefault(); }} onAuxClick={(event) => {
            if (event.button !== 1 || !onOpenInNewTab || status?.disabled) return;
            event.preventDefault();
            onOpenInNewTab(note.path);
          }}>
          <NoteRowContent note={note} title={title} types={types} compact={compact} showType={filter?.kind !== "type"}
            status={status?.label} index={virtualRow.index} searchQuery={searchQuery} timestamp={compact ? "" : formatTimestamp(note.file?.mtime)}
            match={match} excerpt={excerpt} />
        </button></ContextMenu>;
      })}</div> : structureLoading || filesLoading ? <div className="list-loading" role="status"><span className="sr-only"><Trans>Reading notes and files…</Trans></span><SkeletonLines count={10} /></div> : searching && searchPending ? <div className="list-loading">{t`Searching`}</div> : <div className="list-empty"><p>{structureError ? t`Notes could not finish loading.` : search && searchError ? t`Search is incomplete.` : search || filter ? t`No notes or files found.` : t`This collection is empty.`}</p>{!search && (!filter || filter.kind === "folder") && !structureError && (onCreate || onUploadFiles) && <div className="list-empty-actions">{!filter && onCreate && <button type="button" onClick={onCreate}><Trans>Create the first note</Trans></button>}{onUploadFiles && <button type="button" disabled={uploadingFiles} onClick={onUploadFiles}>{uploadLabel ?? t`Upload files`}</button>}</div>}</div>}
    </div>
    {peekPresent && <aside ref={peekRef} popover="manual" className="note-peek" data-open={Boolean(peek)} role="region" aria-label={peekContent.current.title}>{peekContent.current.body}</aside>}
  </section>;
}


const NoteRowContent = memo(function NoteRowContent({ note, title, types, compact, showType, status, index, searchQuery, timestamp, match, excerpt }: {
  note: NoteSummary;
  title: string;
  types: CollectionTypeDescriptor[];
  compact: boolean;
  showType: boolean;
  status?: string;
  index: number;
  searchQuery: string;
  timestamp: string;
  match?: NoteSearchContext;
  excerpt: string;
}) {
  useLingui();
  const noteFolder = folder(note.path);
  const typed = showType && note.types.length > 0;
  const icon = typed ? noteTypeIcon(note, types) : undefined;
  return <>
    <span className="note-title-line">
      <span className="note-title"><SearchMatchText text={title} ranges={searchQuery ? searchTextRanges(title, searchQuery) : []} /></span>
      {compact ? status && <span className="note-transition">{status}</span> : <Timestamp value={timestamp} />}
    </span>
    {!compact && (status ? <span className="note-transition">{status}</span> : <span className="note-detail">
      {noteFolder && <span className="note-folder">{noteFolder}</span>}
      {match ? <span className={`note-excerpt note-search-context ${match.kind}`}><SearchMatchText text={match.text} ranges={match.ranges} /></span>
        : excerpt ? <span id={`note-excerpt-${index}`} aria-hidden="true" className="note-excerpt"><SearchMatchText text={excerpt} ranges={searchQuery ? searchTextRanges(excerpt, searchQuery) : []} /></span>
        : note.body !== undefined
          ? <span className="note-excerpt note-excerpt-empty" aria-hidden="true"><Trans>No additional text</Trans></span>
          : <span className="note-excerpt note-excerpt-placeholder" aria-hidden="true" />}
      {typed && <span className="note-type-badge" title={t`Type: ${note.types.join(", ")}`}>{icon && <span className="note-type-icon" aria-hidden="true"><TypeIcon name={icon} /></span>}{note.types.map(typeDisplayName).join(" · ")}</span>}
    </span>)}
  </>;
});

function browserCountLabel(noteCount: number, fileCount: number, resultCount: number, loading: boolean, structureLoading: boolean, filesLoading: boolean, searchPending: boolean, total: number | undefined, searching: boolean, ranked: boolean, sort: NoteSort, incomplete: boolean): string {
  if (incomplete) return searching ? t`${resultCount.toLocaleString(displayLocale())} found so far · incomplete` : t`${noteCount.toLocaleString(displayLocale())} notes loaded · incomplete`;
  if ((loading || filesLoading || searchPending) && searching) return resultCount ? t`${resultCount.toLocaleString(displayLocale())} found so far` : t`Searching`;
  if ((structureLoading || filesLoading) && noteCount === 0 && fileCount === 0) return t`Reading notes and files`;
  if (structureLoading) {
    const notes = t`${noteCount.toLocaleString(displayLocale())} of ${total?.toLocaleString(displayLocale()) ?? "…"} notes`;
    const files = plural(fileCount, { one: "# file", other: "# files" });
    return fileCount ? t`${notes} · ${files}` : notes;
  }
  if (ranked) return t`${resultCount.toLocaleString(displayLocale())} found · relevance`;
  const summary = noteSortSummary(sort);
  if (searching) {
    const found = t`${resultCount.toLocaleString(displayLocale())} found`;
    return summary ? `${found} · ${summary}` : found;
  }
  return noteAndFileCount(noteCount, fileCount, summary);
}

function fileFolder(file: CollectionFile): string {
  return file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : t`Collection root`;
}

/** On touch, a held row opens its menu; an HTML drag would compete with it. */
function coarsePointer(): boolean {
  return typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
}

/** An undated entry renders no time element, so the flex gap cannot indent its folder. */
function Timestamp({ value }: { value: string }) {
  return value ? <time>{value}</time> : null;
}
