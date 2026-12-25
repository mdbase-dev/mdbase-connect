import { Trans } from "@lingui/react/macro";
import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { CollectionTypeDescriptor } from "./connect-types";
import type { CollectionGateway, NoteDocument, NoteSummary } from "./model";
import { markdownFragment } from "./markdown-fragments";
import { noteTitle } from "./note";
import { ReadOnlyMarkdown } from "./read-only-markdown";

export function NotePeekBody({ path, source, title, gateway }: { path: string; source?: string; title: string; gateway: CollectionGateway }) {
  const [loaded, setLoaded] = useState<{ path: string; body?: string; unavailable?: boolean }>();
  useEffect(() => {
    if (source !== undefined) return;
    let cancelled = false;
    void gateway.read(path).then((note) => {
      if (!cancelled) setLoaded({ path, body: note.body ?? "" });
    }).catch(() => { if (!cancelled) setLoaded({ path, unavailable: true }); });
    return () => { cancelled = true; };
  }, [gateway, path, source]);
  const body = source ?? (loaded?.path === path ? loaded.body : undefined);
  const loading = body === undefined;
  const unavailable = loading && loaded?.path === path && loaded.unavailable;
  const pages = useRef<HTMLDivElement>(null);
  const incoming = useRef<HTMLDivElement>(null);
  const current = useRef({ path, source: body, title });
  const [outgoing, setOutgoing] = useState<typeof current.current>();
  useLayoutEffect(() => {
    if (current.current.path !== path) setOutgoing(current.current);
    current.current = { path, source: body, title };
  }, [path, body, title]);
  useEffect(() => {
    if (!outgoing) return;
    const timeout = setTimeout(() => setOutgoing(undefined), 120);
    return () => clearTimeout(timeout);
  }, [outgoing]);
  useLayoutEffect(() => {
    if (!incoming.current || !pages.current) return;
    if (loading && !unavailable && pages.current.style.height) return;
    const resize = () => { if (pages.current && incoming.current) pages.current.style.height = `${incoming.current.getBoundingClientRect().height}px`; };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(incoming.current);
    return () => observer.disconnect();
  }, [path, body, loading, unavailable]);
  return <div ref={pages} className="note-peek-pages">
    {outgoing?.source !== undefined && <div key={`outgoing-${outgoing.path}`} className="note-peek-body is-outgoing" aria-hidden="true" inert><ReadOnlyMarkdown source={outgoing.source} previewTitle={outgoing.title} /></div>}
    <div ref={incoming} key={path} className="note-peek-body">{unavailable ? <p role="status"><Trans>Preview unavailable.</Trans></p> : body === undefined ? <p role="status"><Trans>Opening</Trans></p> : <ReadOnlyMarkdown source={body} previewTitle={title} />}</div>
  </div>;
}

// A text link opens above or below the line. A sidebar row opens beside the list.
export type NotePreviewAnchor = { top: number; bottom: number } & ({ left: number } | { right: number });

interface PreviewIntent {
  path: string;
  anchor: NotePreviewAnchor;
  fragment?: string;
}

interface NotePreviewState extends PreviewIntent {
  title: string;
  types: string[];
  frontmatter: Record<string, unknown>;
  content: { status: "loading" | "unavailable" | "missing" } | { status: "ready"; body: string };
}

export interface NotePreviewController {
  preview?: NotePreviewState;
  request: (path: string, anchor: NotePreviewAnchor, fragment?: string) => void;
  dismiss: (reason?: "leave") => void;
  keepOpen: () => void;
}

const previewDelay = 360;
const leaveDelay = 180;
const previewId = "note-preview-popover";

export function useNotePreview(
  gateway: CollectionGateway,
  notes: NoteSummary[],
  types: CollectionTypeDescriptor[] = []
): NotePreviewController {
  const notesRef = useRef(notes);
  const cache = useRef(new Map<string, NoteDocument>());
  const active = useRef<PreviewIntent | undefined>(undefined);
  // Crossing another link or row schedules a replacement. Reaching the card
  // cancels that replacement just like a pending close.
  const timer = useRef<number | undefined>(undefined);
  const [preview, setPreview] = useState<NotePreviewState>();

  notesRef.current = notes;

  const keepOpen = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  const dismiss = useCallback((reason?: "leave") => {
    keepOpen();
    const close = () => {
      timer.current = undefined;
      active.current = undefined;
      setPreview(undefined);
    };
    // Only an open card needs time to cross the gap from its link.
    if (reason === "leave" && active.current) timer.current = window.setTimeout(close, leaveDelay);
    else close();
  }, [keepOpen]);

  const request = useCallback((path: string, anchor: NotePreviewAnchor, fragment?: string) => {
    if (window.matchMedia?.("(hover: none)").matches) return;
    keepOpen();
    if (active.current?.path === path && active.current.fragment === fragment && active.current.anchor.top === anchor.top) return;
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      const note = notesRef.current.find((candidate) => candidate.path === path);
      if (!note) return dismiss();
      const next = { path, anchor, fragment };
      active.current = next;

      const show = (record: NoteSummary | NoteDocument, content: NotePreviewState["content"]) => {
        if (active.current !== next) return;
        setPreview({
          ...next,
          title: noteTitle(record, types),
          content,
          types: record.types,
          frontmatter: record.effectiveFrontmatter
        });
      };
      const section = (body: string): NotePreviewState["content"] => {
        const text = markdownFragment(body, fragment);
        return text === undefined ? { status: "missing" } : { status: "ready", body: text };
      };
      const cached = cache.current.get(path);
      const body = note.body ?? (cached && (!("revision" in note) || !note.revision || cached.revision === note.revision)
        ? cached.body : undefined);
      if (body !== undefined) return show(note, section(body));
      show(note, { status: "loading" });
      void gateway.read(path).then((document) => {
        if (active.current !== next) return;
        cache.current.set(path, document);
        show(document, section(document.body ?? ""));
      }, () => show(note, { status: "unavailable" }));
    }, previewDelay);
  }, [dismiss, gateway, keepOpen, types]);

  useLayoutEffect(() => {
    const hasPreview = () => active.current !== undefined || timer.current !== undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!hasPreview() || event.isComposing) return;
      if (event.key !== "Escape" && event.target instanceof Element && event.target.closest("#" + previewId)) return;
      if (event.key === "Escape" && active.current) {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    };
    const dismissOutside = (event: Event) => {
      if (hasPreview() && !(event.target instanceof Element && event.target.closest("#" + previewId))) dismiss();
    };
    const onResize = () => dismiss();
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", dismissOutside, true);
    window.addEventListener("pointerdown", dismissOutside, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", dismissOutside, true);
      window.removeEventListener("pointerdown", dismissOutside, true);
      window.removeEventListener("resize", onResize);
      dismiss();
    };
  }, [dismiss]);
  useEffect(() => {
    if (preview && !notes.some((note) => note.path === preview.path)) dismiss();
  }, [dismiss, notes, preview]);

  return { preview, request, dismiss, keepOpen };
}

function PreviewContent({ content, title }: NotePreviewState) {
  useLingui();
  switch (content.status) {
    case "loading":
      return <div className="note-preview-loading" aria-label={t`Loading preview`} aria-busy="true"><Trans>Loading preview…</Trans></div>;
    case "unavailable":
      return <p className="note-preview-empty"><Trans>Preview unavailable.</Trans></p>;
    case "missing":
      return <p className="note-preview-empty"><Trans>That heading or block does not exist in this note.</Trans></p>;
    case "ready":
      return content.body.trim()
        ? <ReadOnlyMarkdown source={content.body} previewTitle={title} />
        : <p className="note-preview-empty"><Trans>No text preview.</Trans></p>;
  }
}

export function NotePreviewCard({ preview, keepOpen, dismiss }: NotePreviewController) {
  useLingui();
  if (!preview) return null;
  const properties = previewProperties(preview.frontmatter);

  return createPortal(
    <aside
      key={JSON.stringify([preview.path, preview.fragment])}
      id={previewId}
      className="note-preview"
      role="region"
      aria-label={t`Preview of ${preview.title}`}
      style={previewPosition(preview.anchor)}
      // React synthesizes mouseenter from mouseout, before CodeMirror's native
      // mouseleave schedules dismissal. Mouseover runs after both.
      onMouseOver={keepOpen}
      onMouseLeave={() => dismiss("leave")}
    >
      <header>
        <strong>{preview.title}</strong>
        <span>{preview.path}</span>
      </header>
      <PreviewContent {...preview} />
      {(preview.types.length > 0 || properties.length > 0) && <footer>
        {preview.types.length > 0 && <div className="note-preview-types" aria-label={t`Note types`}>
          {preview.types.slice(0, 3).map((type) => <span key={type}>{type}</span>)}
          {preview.types.length > 3 && <span>+{preview.types.length - 3}</span>}
        </div>}
        {properties.length > 0 && <dl>
          {properties.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}
        </dl>}
      </footer>}
    </aside>,
    document.body
  );
}

export function previewProperties(frontmatter: Record<string, unknown>): Array<[string, string]> {
  const hidden = new Set(["title", "name", "subject", "type", "types", "aliases", "alias", "tags"]);
  return Object.entries(frontmatter)
    .filter(([name]) => !hidden.has(name.toLocaleLowerCase()))
    .flatMap(([name, value]): Array<[string, string]> => {
      if (typeof value === "string" && value.trim()) return [[name, compactValue(value)]];
      if (typeof value === "number" || typeof value === "boolean") return [[name, String(value)]];
      return [];
    })
    .slice(0, 3);
}

function compactValue(value: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > 72 ? `${compact.slice(0, 69).trimEnd()}…` : compact;
}

function previewPosition(anchor: NotePreviewAnchor): CSSProperties {
  const gap = 8;
  const margin = 12;
  const width = Math.min(440, window.innerWidth - margin * 2);
  if ("right" in anchor && window.innerWidth - anchor.right - gap - margin >= 280) {
    const alignBottom = anchor.top > window.innerHeight - anchor.bottom;
    const inset = Math.max(margin, alignBottom ? window.innerHeight - anchor.bottom : anchor.top);
    return {
      left: anchor.right + gap,
      ...(alignBottom ? { bottom: inset } : { top: inset }),
      width: Math.min(width, window.innerWidth - anchor.right - gap - margin),
      maxHeight: Math.min(480, window.innerHeight - inset - margin)
    };
  }
  const below = window.innerHeight - anchor.bottom - gap;
  const above = anchor.top - gap;
  const openAbove = above > below;
  return {
    left: Math.max(margin, Math.min("left" in anchor ? anchor.left - 24 : anchor.right - width, window.innerWidth - width - margin)),
    ...(openAbove ? { bottom: window.innerHeight - above } : { top: anchor.bottom + gap }),
    maxHeight: Math.min(480, Math.max(above, below) - margin),
    width
  };
}
