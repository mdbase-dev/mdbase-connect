import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { MdbaseMark } from "@mdbase-dev/ui/brand";
import { ConfirmDialog } from "@mdbase-dev/ui/confirm-dialog";
import { useMdbaseMarkActivity, useMdbaseMarkBusy } from "@mdbase-dev/ui/mark-activity";
import { useLayoutEffect, useRef, useState, type JSX } from "react";
import { editorRecordLink, useCollection, useEditorLink } from "./collection";
import type { Host } from "./host";
import { appendPage, failureOf, recordTitle, rowAfter, rowOf, sortedBy, type Changes, type Failure, type Json, type RecordDocument, type Row, type Shown } from "./model";
import { NewRecord } from "./NewRecord";
import { Problem } from "./Problem";
import { RecordCard } from "./RecordCard";
import { GroupsTable, RecordsTable, resultCount } from "./RecordsTable";

/** A record on its way: what is known of it, in the height of the screen it was opened from. */
interface Loading {
  readonly kind: "loading";
  readonly title: string;
  readonly path: string;
  readonly height: number;
}

/** What one screen of the view shows, and the call that produced it. */
export interface Screen {
  readonly id: number;
  readonly connectionId: string;
  readonly args: Json;
  readonly shown: Shown | Loading | { readonly kind: "new"; readonly type: string };
  /** Whether the person unfolded these results or opened this record. */
  readonly open?: boolean | undefined;
  /** What the model's update changed in the record shown. */
  readonly changes?: Changes | undefined;
}

/** How the host is showing the view: whether it fills the screen, and whether it could. */
export interface Display {
  readonly full: boolean;
  readonly canFill: boolean;
}

/**
 * The view a tool call opens: query results or a record. Opening a record, or making one, shows
 * it over the results, which stay as they were left underneath for the way back.
 */
export function View({ host, first, display }: { readonly host: Host; readonly first: Screen; readonly display: Display }): JSX.Element {
  useLingui();
  const [stack, setStack] = useState<readonly Screen[]>([first]);
  const ids = useRef(first.id);
  const screen = stack[stack.length - 1]!;
  const root = useRef<HTMLDivElement>(null);
  const place = usePlaces(root, stack.length);
  /** The screens that hold something typed and not saved. */
  const unsaved = useRef(new Set<number>());
  const [leaving, setLeaving] = useState(false);
  const push = (next: Omit<Screen, "id">): Screen => {
    const pushed = { ...next, id: ++ids.current };
    place.leave();
    setStack((current) => [...current, pushed]);
    return pushed;
  };
  /** Changes one screen, wherever it is in the stack now; one Back has taken away is left gone. */
  const change = (id: number, next: (screen: Screen) => Screen) => setStack((current) => current.map((item) => item.id === id ? next(item) : item));
  const back = () => {
    unsaved.current.delete(screen.id);
    setLeaving(false);
    setStack((current) => current.slice(0, -1));
  };

  function open(path: string, title: string): void {
    const args = { connection_id: screen.connectionId, path };
    const loading = push({ connectionId: screen.connectionId, args, shown: { kind: "loading", title, path, height: root.current!.offsetHeight }, open: true });
    void host.show("read_record", args).then((shown) => change(loading.id, (item) => ({ ...item, shown })));
  }

  /** The next page, after the rows shown. One that does not come leaves them as they are. */
  async function more(from: Screen): Promise<Failure | undefined> {
    if (from.shown.kind !== "records" || !from.shown.cursor) return undefined;
    const page = await host.show("query_records", { ...from.args, cursor: from.shown.cursor });
    if (page.kind !== "records") return failureOf(page);
    // The page goes to the results it extends, even if a record was opened while it loaded.
    change(from.id, (item) => item.shown.kind === "records" ? { ...item, shown: appendPage(item.shown, page) } : item);
    return undefined;
  }

  /** The results in another order. An order that does not come leaves the ones shown. */
  async function sort(from: Screen, field: string): Promise<Failure | undefined> {
    const args = sortedBy(from.args, field);
    const shown = await host.show("query_records", args);
    if (shown.kind !== "records") return failureOf(shown);
    change(from.id, (item) => ({ ...item, args, shown }));
    return undefined;
  }

  /** A row the table changed, in the results it belongs to. */
  function setRow(id: number, row: Row): void {
    change(id, (item) => item.shown.kind === "records"
      ? { ...item, shown: { ...item.shown, rows: item.shown.rows.map((each) => each.path === row.path ? row : each) } }
      : item);
  }

  /**
   * A record saved in one card, in every other screen that shows it. A card with text not saved
   * keeps it: saving that is refused, as for any change made elsewhere.
   */
  function saved(id: number, record: RecordDocument): void {
    setStack((current) => current.map((item) => {
      if (item.id !== id && !unsaved.current.has(item.id) && item.shown.kind === "record" && item.shown.record.path === record.path) {
        return { ...item, shown: { ...item.shown, record }, changes: undefined, open: true };
      }
      if (item.shown.kind !== "records") return item;
      const results = item.shown;
      return { ...item, shown: { ...results, rows: results.rows.map((row) => row.path === record.path ? rowAfter(row, results.columns, record) : row) } };
    }));
  }

  /** A record made here: shown in place of the form, and first in the results it was made from. */
  function created(id: number, record: RecordDocument): void {
    // It is the first row, not beside the button that made it.
    place.returnToTop();
    setStack((current) => current.map((item, index) => {
      if (item.id === id) return { ...item, args: { connection_id: item.connectionId, path: record.path }, shown: { kind: "record", record, renamedFrom: undefined }, open: true };
      const above = current[index + 1];
      return above?.id === id && item.shown.kind === "records"
        ? { ...item, shown: { ...item.shown, rows: [rowOf(record, item.shown.columns), ...item.shown.rows] } }
        : item;
    }));
  }

  const shown = screen.shown;
  const summary = !display.full && (shown.kind === "groups" || (shown.kind === "records" && shown.rows.length > 0))
    ? resultCount(shown) : undefined;
  const folded = summary !== undefined && !screen.open;
  return <div
    ref={root}
    className={display.full ? "view is-full" : "view"}
    style={shown.kind === "loading" ? { minBlockSize: shown.height } : undefined}
    onClickCapture={place.pressed}
  >
    <ViewHeader
      host={host}
      connectionId={screen.connectionId}
      recordPath={shown.kind === "record" ? shown.record.path : undefined}
      display={display}
      summary={summary}
      folded={folded}
      onToggle={() => change(screen.id, (item) => ({ ...item, open: !item.open }))}
      onBack={stack.length > 1 ? () => unsaved.current.has(screen.id) ? setLeaving(true) : back() : undefined}
    />
    {stack.map((item) => <div key={item.id} hidden={item !== screen}>{content(item)}</div>)}
    <ConfirmDialog
      open={leaving}
      title={t`Discard unsaved text`}
      confirmLabel={t`Discard changes`}
      pendingLabel={t`Discard changes`}
      onConfirm={back}
      onClose={() => setLeaving(false)}
    />
  </div>;

  function content(item: Screen): JSX.Element {
    const { shown } = item;
    const onUnsaved = (now: boolean) => {
      if (now) unsaved.current.add(item.id);
      else unsaved.current.delete(item.id);
    };
    switch (shown.kind) {
      case "loading":
        return <Opening title={shown.title} path={shown.path} />;
      case "records":
        return <RecordsTable
          host={host}
          connectionId={item.connectionId}
          folded={item === screen && folded}
          args={item.args}
          shown={shown}
          onOpen={(row) => open(row.path, recordTitle(row))}
          onMore={() => more(item)}
          onSort={(field) => sort(item, field)}
          onRow={(row) => setRow(item.id, row)}
          onCreate={(type) => push({ connectionId: item.connectionId, args: {}, shown: { kind: "new", type } })}
        />;
      case "groups":
        return <>{!folded && <GroupsTable shown={shown} />}</>;
      case "record":
        return <RecordCard
          // Saved in another card, the record is shown afresh.
          key={shown.record.revision}
          host={host}
          connectionId={item.connectionId}
          record={shown.record}
          renamedFrom={shown.renamedFrom}
          changes={item.changes}
          open={item.open === true}
          full={display.full}
          onOpen={(path) => open(path, path.slice(path.lastIndexOf("/") + 1))}
          onSaved={(record) => saved(item.id, record)}
          onUnsaved={onUnsaved}
        />;
      case "new":
        return <NewRecord
          host={host}
          connectionId={item.connectionId}
          type={shown.type}
          onCreated={(record) => {
            unsaved.current.delete(item.id);
            created(item.id, record);
          }}
          onCancel={back}
          onUnsaved={onUnsaved}
        />;
      case "error":
        return <Problem host={host} failure={shown} />;
      case "unsupported":
        return <p className="view-empty">{t`There is nothing here to show.`}</p>;
    }
  }
}

/** A record's name and path where its card will have them, while it is read. */
function Opening({ title, path }: { readonly title: string; readonly path: string }): JSX.Element {
  useMdbaseMarkBusy("scan");
  return <div className="view-record" aria-busy="true">
    <header className="view-record-head">
      <div className="view-record-title"><h1>{title}</h1></div>
      <p className="view-record-path">{path}</p>
    </header>
    <p className="view-empty" role="status">{t`Opening ${title}`}</p>
  </div>;
}

/**
 * Where each screen underneath was left: how far it was scrolled and the button pressed there.
 * A new screen starts at its top; Back returns to the button. The host may scroll the
 * conversation rather than the view, and sizes the view to its screen only after it is shown,
 * so the button is brought into view again once that has happened.
 */
function usePlaces(root: { readonly current: HTMLElement | null }, depth: number) {
  const pressed = useRef<HTMLElement | null>(null);
  const places = useRef<{ readonly top: number; readonly from: HTMLElement | null }[]>([]);
  const was = useRef(depth);
  useLayoutEffect(() => {
    const deeper = depth > was.current;
    const same = depth === was.current;
    was.current = depth;
    if (same) return undefined;
    const { top, from } = deeper ? { top: 0, from: null } : places.current.pop()!;
    document.documentElement.scrollTop = top;
    from?.focus({ preventScroll: true });
    // A screen seen from its top is seen from its header, which need not move when it is in view.
    const target = from ?? root.current?.firstElementChild;
    const reveal = () => target?.scrollIntoView?.({ block: "nearest" });
    reveal();
    if (!from) return undefined;
    window.addEventListener("resize", reveal, { once: true });
    const settled = setTimeout(() => window.removeEventListener("resize", reveal), 1_000);
    return () => {
      clearTimeout(settled);
      window.removeEventListener("resize", reveal);
    };
  }, [depth, root]);
  return {
    pressed: (event: { readonly target: EventTarget }) => { pressed.current = event.target instanceof Element ? event.target.closest("button") : null; },
    leave: () => { places.current.push({ top: document.documentElement.scrollTop, from: pressed.current }); },
    returnToTop: () => { places.current[places.current.length - 1] = { top: 0, from: null }; },
  };
}

function ViewHeader({ host, connectionId, recordPath, display, summary, folded, onToggle, onBack }: {
  readonly host: Host;
  readonly connectionId: string;
  /** The record shown, which the Editor opens to; otherwise it opens the collection. */
  readonly recordPath: string | undefined;
  readonly display: Display;
  readonly summary: string | undefined;
  readonly folded: boolean;
  readonly onToggle: () => void;
  readonly onBack: (() => void) | undefined;
}): JSX.Element {
  const activity = useMdbaseMarkActivity();
  // The name and the Editor link are niceties: without them the header shows the mark alone.
  const name = useCollection(host, connectionId)?.name;
  const collectionLink = useEditorLink(host, connectionId);
  const editor = collectionLink && recordPath ? editorRecordLink(collectionLink, recordPath) : collectionLink;
  const brand = <span className="view-brand">
    <MdbaseMark className="view-mark" motion={activity.busy ?? undefined} signal={activity.signal} progress={activity.progress} />
    <span>{name || "mdbase"}</span>
  </span>;
  return <header className="view-head">
    {onBack && <button type="button" className="mdbase-button is-tertiary view-back" onClick={onBack}>
      <span className="mdbase-button-label">{t({ message: "Back", context: "Returns from a record to the query results" })}</span>
    </button>}
    {summary ? <button type="button" className="view-disclosure" aria-expanded={!folded} onClick={onToggle}>
      {brand}
      <span className="view-muted">{summary}</span>
      <span aria-hidden="true">{folded ? "▸" : "▾"}</span>
    </button> : brand}
    <span className="view-head-actions">
      {editor && <HeaderAction
        label={t({ message: "Open in Editor", context: "Opens the record or collection in the mdbase Editor" })}
        drawing="M9.5 3H13v3.5M13 3 7.5 8.5M11.5 9.5V12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1h2.5"
        onClick={() => host.openLink(editor)}
      />}
      {display.canFill && <HeaderAction
        label={display.full
          ? t({ message: "Exit full screen", context: "Returns the view to its place in the conversation" })
          : t({ message: "Full screen", context: "Shows the view over the whole conversation" })}
        drawing={display.full ? "M13 6.5H9.5V3M3 9.5h3.5V13" : "M9.5 3H13v3.5M6.5 13H3V9.5"}
        onClick={() => host.display(display.full ? "inline" : "fullscreen")}
      />}
    </span>
  </header>;
}

/** An action named in words where there is room for them, and by its drawing in a narrow view. */
function HeaderAction({ label, drawing, onClick }: { readonly label: string; readonly drawing: string; readonly onClick: () => void }): JSX.Element {
  return <button type="button" className="mdbase-button is-tertiary view-action" title={label} onClick={onClick}>
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={drawing} /></svg>
    <span className="mdbase-button-label">{label}</span>
  </button>;
}
