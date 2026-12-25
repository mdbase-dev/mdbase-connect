import type { CommentAnchor } from "@mdbase-dev/ui/comment-anchors";
import type { EditorView } from "@codemirror/view";

export interface PaneProjection { markdown: string; proseStart: number }

export type NotePassage = { anchor: string } | { query: string };

/**
 * Tracks the live writer view per document so lightweight UI (like the document
 * outline) can scroll the lazily loaded CodeMirror instance without importing
 * the editor bundle.
 */
const activeViews = new Map<string, { view: EditorView; positions: () => ReturnType<typeof panePositions> }>();

/** Both projections end at the end of the Markdown. Their starts can differ
 * even in a pane hiding the title, e.g. after Enter at the first body position. */
export function panePositions(projection: PaneProjection | undefined, paneLength: number) {
  const markdown = projection?.markdown.replace(/\r\n?/g, "\n") ?? "";
  const hidden = Math.max(0, markdown.length - paneLength);
  const prose = projection?.markdown.slice(0, projection.proseStart).replace(/\r\n?/g, "\n").length ?? 0;
  const units = prose - hidden;
  const between = markdown.slice(Math.min(hidden, prose), Math.max(hidden, prose));
  const direction = Math.sign(units);
  const firstBreak = markdown.indexOf("\n");
  return { units, points: direction * Array.from(between).length, lines: direction * (between.split("\n").length - 1),
    titleEnd: Math.max(0, (firstBreak < 0 ? prose : Math.min(prose, firstBreak)) - hidden) };
}

export function paneAnchors(anchors: readonly CommentAnchor[], offset: number) {
  if (!offset) return anchors;
  return anchors.map(anchor => {
    const position = anchor.target.text_position;
    return position ? { ...anchor, target: { ...anchor.target, text_position: {
      ...position, start: position.start + offset, end: position.end + offset
    } } } : anchor;
  });
}

export function registerActiveEditor(documentId: string, view: EditorView, positions: () => ReturnType<typeof panePositions>): void {
  activeViews.set(documentId, { view, positions });
}

export function unregisterActiveEditor(documentId: string, view: EditorView): void {
  if (activeViews.get(documentId)?.view === view) activeViews.delete(documentId);
}

/** Scrolls to a 1-based line of prose, including in a pane that shows the title. */
export function revealMarkdownLine(documentId: string | undefined, line: number): void {
  const pane = documentId && activeViews.get(documentId);
  if (!pane) return;
  const { view } = pane;
  const offset = pane.positions().lines;
  const target = view.state.doc.line(Math.min(Math.max(1, line + offset), view.state.doc.lines));
  view.dispatch({ selection: { anchor: target.from }, scrollIntoView: true });
  view.focus();
}

/** A selection touching the title has no prose passage. */
export function activeEditorSelection(documentId: string | undefined): { from: number; to: number } | undefined {
  const pane = documentId && activeViews.get(documentId);
  if (!pane) return;
  const { from, to } = pane.view.state.selection.main;
  const { units, titleEnd } = pane.positions();
  if (from >= titleEnd) return { from: Math.max(0, from - units), to: Math.max(0, to - units) };
}
