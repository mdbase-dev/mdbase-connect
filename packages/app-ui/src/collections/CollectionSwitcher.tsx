import { useId, useRef, useState, type JSX, type KeyboardEvent, type ReactNode, type RefObject } from "react";

import { Dialog } from "../Dialog.js";
import { RowDialogs, SignOutDialog } from "./dialogs.js";
import type { CollectionRow } from "./model.js";
import { AccountLine, ActionButton, CollectionMark, ItemCopy, ItemMore, NoticeBlock, PrivateMark, RowCopy, RowMore, type RowDialog } from "./parts.js";
import { useCollectionUi, type CollectionSection, type CollectionUi, type CollectionUiOptions } from "./use-collection-ui.js";

/** Collections worth a filter box; fewer fit at a glance. */
const FILTER_THRESHOLD = 7;

export type CollectionSwitcherProps = CollectionUiOptions & {
  readonly className?: string;
  /**
   * Shown under Sign in while no account is signed in, such as an app's
   * advanced way to open a collection without one.
   */
  readonly signedOutExtra?: ReactNode;
  /**
   * Leading content in the trigger: the app's icon, or "mark" for the open
   * collection's initials. In the "icon" variant it replaces the folder glyph.
   */
  readonly icon?: ReactNode | "mark";
  /**
   * Whether the switcher is open. Leave it out and the switcher keeps its own
   * state; pass it and the switcher only asks through `onOpenChange`.
   */
  readonly open?: boolean;
  /** Called whenever the switcher opens or closes itself, controlled or not. */
  readonly onOpenChange?: (open: boolean) => void;
} & ({
  /** "full": name and role; "compact": name only; "icon": a glyph for toolbars; "none": no trigger. */
  readonly variant?: "full" | "compact" | "icon";
  readonly anchorRef?: never;
} | {
  /**
   * No trigger of its own: the app opens the switcher with `open` and
   * `onOpenChange`, for instance from an item in its own menu.
   */
  readonly variant: "none";
  /**
   * The app's element the switcher belongs to, such as the button of the menu
   * that offered it. Focus returns to it on close. It must stay mounted while the switcher is open.
   */
  readonly anchorRef: RefObject<HTMLElement | null>;
});

/**
 * The in-app collection switcher: a trigger that opens the approved collections
 * (one click switches, no Connect window), "Add a collection…", "Manage access"
 * and the account in a modal collection chooser.
 *
 * Pass `open` and `onOpenChange` to control it. With `variant="none"` it has no
 * trigger, so an app can open it from its own control and pass that control's
 * element (or the menu button that held it) as `anchorRef`.
 */
export function CollectionSwitcher({ variant = "full", className, icon, open: openProp, onOpenChange, anchorRef, signedOutExtra, ...options }: CollectionSwitcherProps): JSX.Element {
  const ui = useCollectionUi(options);
  const [ownOpen, setOwnOpen] = useState(false);
  const open = openProp ?? ownOpen;
  const setOpen = (next: boolean): void => {
    if (next === open) return;
    if (openProp === undefined) setOwnOpen(next);
    onOpenChange?.(next);
  };
  const [dialog, setDialog] = useState<RowDialog>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const anchor = anchorRef ?? trigger;
  const { view, copy, say, busy } = ui;
  const app = ui.appOpen?.item ?? null;
  const current = app ? null : view.current;
  const currentName = app?.name ?? current?.name ?? null;
  const name = currentName ?? copy.switchCollectionNone;
  const markOf = app ?? current;
  const leading = icon === "mark" ? (markOf ? <CollectionMark row={markOf} /> : <CollectionsGlyph />) : icon;
  const close = (refocus: boolean): void => {
    setOpen(false);
    if (refocus) anchor.current?.focus();
  };
  const toDialog = (next: NonNullable<RowDialog>): void => { setOpen(false); setDialog(next); };
  const content = <SwitcherContent ui={ui} onDone={() => close(false)} onDialog={toDialog} signedOutExtra={signedOutExtra} />;
  return <span className={["mdbase-collections", "mdbase-collections-switcher", className].filter(Boolean).join(" ")} data-variant={variant}>
    {variant !== "none" && <button
      ref={trigger}
      type="button"
      className="mdbase-collections-trigger"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={variant === "icon" ? currentName ? say("switchCollection", { collection: currentName }) : copy.switchCollectionNone : undefined}
      title={name}
      onClick={() => setOpen(!open)}
    >
      {busy === "select" || busy === "add" || view.kind === "opening"
        ? <span className="mdbase-collections-spinner" aria-hidden="true" />
        : leading !== undefined && leading !== null
          ? <span className="mdbase-collections-trigger-icon" aria-hidden="true">{leading}</span>
          : variant === "icon" ? <CollectionsGlyph /> : null}
      {variant !== "icon" && <span className="mdbase-collections-trigger-name">{name}</span>}
      {variant === "full" && current && " "}
      {variant === "full" && current && <span className="mdbase-collections-trigger-role">{current.roleLabel}</span>}
      <svg className="mdbase-collections-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
    </button>}
    <Dialog open={open} returnFocusRef={anchor} title={copy.collectionsLabel} onClose={() => close(true)} className="mdbase-collections mdbase-collections-switcher-dialog">
      {content}
    </Dialog>
    <RowDialogs ui={ui} dialog={dialog} returnFocusRef={anchor} onClose={() => setDialog(null)} />
    <SignOutDialog ui={ui} />
  </span>;
}

/** The switcher's list and actions, also shown inline by `CollectionPanel`. */
export function SwitcherContent({ ui, onDone, onDialog, signedOutExtra }: {
  readonly ui: CollectionUi;
  readonly onDone: () => void;
  /** Open a row's dialog (remove from list, delete), for an SDK collection or an app section item. */
  readonly onDialog: (dialog: NonNullable<RowDialog>) => void;
  readonly signedOutExtra?: ReactNode;
}): JSX.Element {
  const { view, copy, say, busy, actions } = ui;
  const [query, setQuery] = useState("");
  const [focused, setFocused] = useState<string | null>(null);
  const lists = useRef<HTMLDivElement>(null);
  const listLabel = useId();
  const app = ui.appOpen;
  const sections = (ui.options.sections ?? []).filter((section) => section.items.length > 0 || section.empty);
  const needle = query.trim().toLocaleLowerCase();
  const matches = (name: string): boolean => !needle || name.toLocaleLowerCase().includes(needle);
  const total = view.collections.length + sections.reduce((sum, section) => sum + section.items.length, 0);
  const signIn = view.signedIn ? null : <>
    <p className="mdbase-collections-lead">{say("signedOutLead")}</p>
    <div className="mdbase-collections-actions">
      <ActionButton tone="primary" progress={busy === "sign_in" ? copy.addingCollection : null} inert={busy !== null}
        onClick={() => { actions.signIn(); onDone(); }}>{copy.signIn}</ActionButton>
    </div>
    {signedOutExtra}
  </>;
  const appSections = sections.map((section) => <SwitcherSection key={section.id} ui={ui} section={section} matches={matches}
    focused={focused} onFocusItem={setFocused} onDone={onDone} onDialog={onDialog} />);
  if (!view.signedIn) {
    return <div className="mdbase-collections-switcher-content">
      {signIn}
      {appSections.length > 0 && <div ref={lists} className="mdbase-collections-switcher-lists" onKeyDown={moveAmongRadios}>{appSections}</div>}
    </div>;
  }
  const rows = view.collections.filter((row) => matches(row.name));
  const isCurrent = (row: CollectionRow): boolean => row.current && !app;
  const sdkKey = (row: CollectionRow): string => `sdk:${row.id}`;
  const rovingId = rows.some((row) => sdkKey(row) === focused) ? focused : (rows.find(isCurrent) ?? rows[0]) ? sdkKey(rows.find(isCurrent) ?? rows[0]!) : null;
  const shown = rows.length + sections.reduce((sum, section) => sum + section.items.filter((item) => matches(item.name)).length, 0);
  return <div className="mdbase-collections-switcher-content">
    <div className="mdbase-collections-switcher-header">
      <span className="mdbase-collections-eyebrow">{copy.collectionLabel}</span>
      {app
        ? <span className="mdbase-collections-switcher-current">
          <strong>{app.item.name}</strong>
          {app.item.detail && <span className="mdbase-collections-row-meta">{app.item.detail}</span>}
        </span>
        : view.current
          ? <span className="mdbase-collections-switcher-current">
            <strong>{view.current.name}</strong>
            {view.current.private && <PrivateMark copy={copy} />}
            <span className="mdbase-collections-chip">{view.current.roleLabel}</span>
            {view.current.status && <span className="mdbase-collections-row-meta">{view.current.status}</span>}
          </span>
          : <span className="mdbase-collections-row-meta">{view.heading}</span>}
    </div>
    {total >= FILTER_THRESHOLD && <input
      className="mdbase-collections-field mdbase-collections-filter"
      type="search"
      inputMode="search"
      aria-label={copy.findCollection}
      placeholder={copy.findCollection}
      value={query}
      onChange={(event) => setQuery(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          lists.current?.querySelector<HTMLElement>('[role="radio"][tabindex="0"]')?.focus();
        }
      }}
    />}
    <div ref={lists} className="mdbase-collections-switcher-lists" onKeyDown={moveAmongRadios}>
      {rows.length > 0 && <>
        <span id={listLabel} className="mdbase-collections-visually-hidden">{copy.yourCollections}</span>
        <div role="radiogroup" aria-labelledby={listLabel} className="mdbase-collections-switcher-list">
          {rows.map((row) => {
            const detailId = row.statusDetail ? `${listLabel}-${row.id}` : undefined;
            const checked = isCurrent(row);
            return <div key={row.id} className="mdbase-collections-item">
              <button
                type="button"
                role="radio"
                aria-checked={checked}
                data-autofocus={sdkKey(row) === rovingId || undefined}
                aria-disabled={!row.available || busy !== null || undefined}
                aria-describedby={detailId}
                tabIndex={sdkKey(row) === rovingId ? 0 : -1}
                className="mdbase-collections-row"
                onFocus={() => setFocused(sdkKey(row))}
                onClick={() => {
                  if (!row.available || busy !== null) return;
                  actions.select(row.id);
                  onDone();
                }}
              >
                <CollectionMark row={row} />
                <RowCopy row={row} copy={copy} rowDetail={ui.options.rowDetail} current={checked} {...(detailId ? { detailId } : {})} />
                {checked && <CheckGlyph />}
              </button>
              <RowMore row={row} copy={copy} say={say} allowDelete={ui.options.allowDelete} onDialog={onDialog} tabbable={sdkKey(row) === rovingId} />
            </div>;
          })}
        </div>
      </>}
      {appSections}
      {needle && shown === 0 && <p className="mdbase-collections-empty">{say("noMatches", { query: query.trim() })}</p>}
    </div>
    {ui.error && <NoticeBlock notice={ui.error} ui={ui} variant="inline" />}
    <div className="mdbase-collections-switcher-actions">
      {app && <ActionButton tone="quiet" inert={busy !== null} onClick={() => { actions.chooseAnother(); onDone(); }}>{copy.chooseAnother}</ActionButton>}
      <ActionButton tone="quiet" className="is-add" inert={busy !== null && busy !== "add"} progress={busy === "add" ? copy.addingCollection : null}
        onClick={() => { actions.addCollection(); onDone(); }}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>{copy.addCollection}
      </ActionButton>
      {view.links && <a className="mdbase-collections-link" href={view.links.manageAccess} target="_blank" rel="noopener noreferrer">{copy.manageAccess}</a>}
    </div>
    <div className="mdbase-collections-switcher-footer"><AccountLine ui={ui} /></div>
  </div>;
}

/** One app section as its own labelled radio group. */
function SwitcherSection({ ui, section, matches, focused, onFocusItem, onDone, onDialog }: {
  ui: CollectionUi;
  section: CollectionSection;
  matches: (name: string) => boolean;
  focused: string | null;
  onFocusItem: (key: string) => void;
  onDone: () => void;
  onDialog: (dialog: NonNullable<RowDialog>) => void;
}): JSX.Element | null {
  const label = useId();
  const items = section.items.filter((item) => matches(item.name));
  if (section.items.length > 0 && items.length === 0) return null;
  const key = (id: string): string => `${section.id}:${id}`;
  const roving = items.some((item) => key(item.id) === focused) ? focused : key((items.find((item) => item.current) ?? items[0])?.id ?? "");
  return <div className="mdbase-collections-switcher-section">
    <span id={label} className="mdbase-collections-section-title">{section.title}</span>
    {items.length === 0
      ? <p className="mdbase-collections-empty">{section.empty}</p>
      : <div role="radiogroup" aria-labelledby={label} className="mdbase-collections-switcher-list">
        {items.map((item) => <div key={item.id} className="mdbase-collections-item">
          <button
            type="button"
            role="radio"
            aria-checked={item.current === true}
            data-autofocus={key(item.id) === roving || undefined}
            aria-disabled={item.disabled || ui.busy !== null || undefined}
            tabIndex={key(item.id) === roving ? 0 : -1}
            className="mdbase-collections-row"
            onFocus={() => onFocusItem(key(item.id))}
            onClick={() => {
              if (item.disabled || ui.busy !== null) return;
              ui.actions.selectItem(section, item);
              onDone();
            }}
          >
            <CollectionMark row={item} />
            <ItemCopy item={item} ui={ui} />
            {item.current && <CheckGlyph />}
          </button>
          <ItemMore item={item} ui={ui} onDialog={onDialog} tabbable={key(item.id) === roving} />
        </div>)}
      </div>}
  </div>;
}

/** Arrow keys within the focused row's radio group; Right and Left between a row and its menu button. */
function moveAmongRadios(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.defaultPrevented) return;
  const target = event.target as HTMLElement;
  const radio = target.getAttribute("role") === "radio";
  const moreButton = target.classList.contains("mdbase-collections-more");
  if (!radio && !moreButton) return;
  if (event.key === "ArrowRight" && radio) {
    const more = target.parentElement?.querySelector<HTMLElement>(".mdbase-collections-more");
    if (more) { more.focus(); event.preventDefault(); }
    return;
  }
  if (event.key === "ArrowLeft" && moreButton) {
    target.parentElement?.querySelector<HTMLElement>('[role="radio"]')?.focus();
    event.preventDefault();
    return;
  }
  const group = target.closest<HTMLElement>('[role="radiogroup"]');
  if (!group || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const radios = [...group.querySelectorAll<HTMLElement>('[role="radio"]')];
  if (radios.length === 0) return;
  event.preventDefault();
  const index = radios.indexOf(target);
  const from = index >= 0 ? index : radios.findIndex((radio) => radio.parentElement?.contains(target));
  const next = event.key === "Home" ? 0 : event.key === "End" ? radios.length - 1
    : (from + (event.key === "ArrowDown" ? 1 : -1) + radios.length) % radios.length;
  radios[next]?.focus();
}

/** Where focus starts in the list: the open collection, else the first group's row. */
function CheckGlyph(): JSX.Element {
  return <svg className="mdbase-collections-check" viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7" /></svg>;
}

function CollectionsGlyph(): JSX.Element {
  return <svg className="mdbase-collections-glyph" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5h4l1.2 1.5h5.8v6.5h-11z" /></svg>;
}
