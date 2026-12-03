import type { CommentAnchor } from "@mdbase-dev/ui/comment-anchors";
import type { EditorView } from "@codemirror/view";

export type NotePassage = { anchor: string } | { query: string };

/**
 * Tracks the live writer view per document so lightweight UI (like the document
 * outline) can scroll the lazily loaded CodeMirror instance without importing
 * the editor bundle.
 */
const activeViews = new Map<string, { view: EditorView; heading: () => string }>();

/** External positions count prose. A pane can also display the title above it. */
export function paneAnchors(anchors: readonly CommentAnchor[], heading: string) {
  if (!heading) return anchors;
  const offset = Array.from(heading).length;
  return anchors.map(anchor => {
    const position = anchor.target.text_position;
    return position ? { ...anchor, target: { ...anchor.target, text_position: {
      ...position, start: position.start + offset, end: position.end + offset
    } } } : anchor;
  });
}

export function registerActiveEditor(documentId: string, view: EditorView, heading: () => string): void {
  activeViews.set(documentId, { view, heading });
}

export function unregisterActiveEditor(documentId: string, view: EditorView): void {
  if (activeViews.get(documentId)?.view === view) activeViews.delete(documentId);
}

/** Scrolls to a 1-based line of prose, including in a pane that shows the title. */
export function revealMarkdownLine(documentId: string | undefined, line: number): void {
  const pane = documentId && activeViews.get(documentId);
  if (!pane) return;
  const { view } = pane;
  const offset = pane.heading().split("\n").length - 1;
  const target = view.state.doc.line(Math.min(Math.max(1, line + offset), view.state.doc.lines));
  view.dispatch({ selection: { anchor: target.from }, scrollIntoView: true });
  view.focus();
}

/** A selection touching the title has no prose passage. */
export function activeEditorSelection(documentId: string | undefined): { from: number; to: number } | undefined {
  const pane = documentId && activeViews.get(documentId);
  if (!pane) return;
  const { from, to } = pane.view.state.selection.main;
  const offset = pane.heading().length;
  if (from >= offset) return { from: from - offset, to: to - offset };
}
