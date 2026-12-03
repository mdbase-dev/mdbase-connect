import type { CommentAnchor, CommentAnchorCard } from "@mdbase-dev/ui/comment-anchors";
import { Trans } from "@lingui/react/macro";
import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { Suspense, useEffect, useLayoutEffect, useRef, type CSSProperties, type MutableRefObject, type ReactNode } from "react";
import type { FileAssetSnapshot } from "./file-asset-store";
import { SkeletonLines } from "./WorkspaceChrome";
import type { LinkTargets } from "./collection-links";
import type { CreateLinkedRecord } from "./LinkPropertyEditor";
import type { LinkSuggestion } from "./links";
import type { CollectionFile, NoteSummary } from "./model";
import type { ResolvedNoteEmbed } from "./note-embeds";
import type { Draft, NoteSession } from "./note-session";
import type { NotePreviewAnchor, NotePreviewSource } from "./NotePreview";
import type { EditorPreferences } from "./preferences";
import type { ResolvedFileReference } from "./use-file-assets";
import type { AttachmentUploadGesture } from "./AttachmentUpload";
import type { ParsedEmbeds } from "./code-editor-embed-positions";
import type { NotePassage } from "./code-editor-reveal";
import type { LinkOpening } from "./code-editor-writer-interactions";

import { headingBodyFrom } from "./note";
import { noteWriter } from "./workspace-chunks";

interface MarkdownNoteEditorProps {
  session?: NoteSession;
  editorKey: string;
  /** The title field's id, unique on the page: each editor pane has its own. */
  titleId?: string;
  footer: ReactNode;
  draft: Pick<Draft, "title" | "body">;
  preferences: EditorPreferences;
  documentId?: string;
  currentPath: string;
  linkTargets?: LinkTargets;
  recentPaths: string[];
  getLinkSuggestions: () => LinkSuggestion[];
  linkTypes: string[];
  onCreateLinked?: CreateLinkedRecord;
  embeddedFiles: ParsedEmbeds<ResolvedFileReference>;
  embeddedNotes: ParsedEmbeds<ResolvedNoteEmbed>;
  files: CollectionFile[];
  notes: NoteSummary[];
  insertion?: { id: number; text: string; block?: boolean };
  onUploadAttachment?: AttachmentUploadGesture;
  remoteApplyToken?: number;
  onTitleChange: (title: string, createRoomHeading?: boolean) => void;
  onTitleVisibilityChange: (visible: boolean) => void;
  onBodyChange: (body: string, pathTitle?: string) => void | boolean;
  onOpenLink: (path: string, options?: LinkOpening) => void;
  onCreateLink: (target: string, label: string | undefined, format: "wikilink" | "markdown") => void;
  onPreviewLink: (path: string, anchor: NotePreviewAnchor, source: NotePreviewSource) => void;
  onDismissLinkPreview: () => void;
  onOpenFile: (asset: Extract<FileAssetSnapshot, { status: "ready" }>) => void;
  onOpenFileLink: (file: CollectionFile) => void;
  onVisibleFileEmbeds: (keys: string[]) => void;
  onVisibleNoteEmbeds: (keys: string[]) => void;
  autoFocus?: boolean;
  readOnly?: boolean;
  provenance?: ReactNode;
  titlePlaceholder?: string;
  focusTitle?: string;
  titleProperties?: ReactNode;
  onTitleCommit?: (changed: boolean) => void;
  /** The note's open comment threads, shown on the passages they are about. */
  commentAnchors?: readonly CommentAnchor[];
  activeComment?: string | null;
  passage?: NotePassage;
  onPassageHandled?: (passage: NotePassage) => void;
  commentReveal?: { id: string; token: number };
  onCommentAnchor?: (id: string) => void;
  commentCard?: (id: string) => CommentAnchorCard | null;
}

interface NoteHeaderProps {
  title: string;
  titleId: string;
  readOnly: boolean;
  provenance?: ReactNode;
  /** What an empty title asks for: a new note of a type names its title field. */
  titlePlaceholder?: string;
  /** Names a new note; its title takes the focus when the note opens. */
  focusTitle?: string;
  /** Fields shown under the title: what a new note's type requires before it can be saved. */
  properties?: ReactNode;
  onTitleChange: (title: string) => void;
  /** Focus left the title and the fields under it. */
  onTitleCommit?: () => void;
  onTitleVisibilityChange: (visible: boolean) => void;
  /** Where the caret was in a title that had the focus, held while the header moves into the loaded editor. */
  caret: MutableRefObject<TitleCaret | undefined>;
  /** The editor the title belongs to: a held caret is for the same note only. */
  editorKey: string;
}

interface TitleCaret { editorKey: string; start: number; end: number }

function NoteHeader({ title, titleId, readOnly, provenance, titlePlaceholder, focusTitle, properties, onTitleChange, onTitleCommit, onTitleVisibilityChange, caret, editorKey }: NoteHeaderProps) {
  const field = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    // Without a root, the observer also sees the title clipped by the editor's scroller.
    const observer = new IntersectionObserver(([entry]) => onTitleVisibilityChange(entry.isIntersecting));
    observer.observe(field.current!);
    return () => {
      observer.disconnect();
      onTitleVisibilityChange(true);
    };
  }, [onTitleVisibilityChange]);
  // The header is drawn once beside the loading editor and again inside the loaded one: typing in the title carries on where it was.
  useLayoutEffect(() => {
    const element = input.current!;
    const held = caret.current;
    caret.current = undefined;
    if (held?.editorKey === editorKey) {
      element.focus({ preventScroll: true });
      element.setSelectionRange(held.start, held.end);
    }
    return () => {
      if (globalThis.document.activeElement === element) caret.current = { editorKey, start: element.selectionStart, end: element.selectionEnd };
    };
  }, [caret, editorKey]);
  useEffect(() => { if (focusTitle) input.current!.focus({ preventScroll: true }); }, [focusTitle]);
  /** Enter finishes the title: on to the first field under it, or into the body. */
  const leaveTitle = (heading: HTMLElement) => {
    const next = heading.querySelector<HTMLElement>(".note-heading-properties :is(input, select, textarea, button, [tabindex]):not([disabled], [tabindex='-1'])")
      ?? heading.closest(".cm-editor")?.querySelector<HTMLElement>(".cm-content");
    next?.focus();
  };
  const placeholder = titlePlaceholder ?? t`Untitled`;
  return <>
    {provenance && <div className="note-provenance">{provenance}</div>}
    <div className="note-heading" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) onTitleCommit?.(); }}>
      <label className="sr-only" htmlFor={titleId}><Trans>Note title</Trans></label>
      <div className="note-title-field" ref={field}>
        <span className="note-title-measure" aria-hidden="true">{title || placeholder}{" "}</span>
        <textarea id={titleId} className="title-input" rows={1} value={title} ref={input}
          onChange={(event) => onTitleChange(event.target.value.replace(/[\r\n]+/g, " "))}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            leaveTitle(event.currentTarget.closest<HTMLElement>(".note-heading")!);
          }}
          placeholder={placeholder} spellCheck="true" readOnly={readOnly} aria-readonly={readOnly} />
      </div>
      {properties && <div className="note-heading-properties">{properties}</div>}
    </div>
  </>;
}

export function MarkdownNoteEditor({ session, editorKey, titleId = "note-title", draft, preferences, documentId, currentPath, linkTargets, recentPaths,
  getLinkSuggestions, linkTypes, onCreateLinked, embeddedFiles, embeddedNotes, files, notes, insertion, onUploadAttachment, remoteApplyToken, onTitleChange, onTitleVisibilityChange, onBodyChange,
  onOpenLink, onCreateLink, onPreviewLink, onDismissLinkPreview, onOpenFile, onOpenFileLink,
  onVisibleFileEmbeds, onVisibleNoteEmbeds, footer, autoFocus = true, readOnly = false, provenance,
  titlePlaceholder, focusTitle, titleProperties, onTitleCommit,
  commentAnchors, activeComment, commentReveal, onCommentAnchor, commentCard, passage, onPassageHandled }: MarkdownNoteEditorProps) {
  useLingui();
  const titleCaret = useRef<TitleCaret | undefined>(undefined);
  // A title can autosave before blur. Only committing a net edit may name the file.
  const titleEdit = useRef<{ key: string; before: string }>(undefined);
  const room = session?.roomEditor;
  const projection = useRef<{ session?: NoteSession; pathTitle?: string }>({});
  if (projection.current.session !== session) projection.current = { session };
  // The body range belongs to this pane until it leaves the note, including
  // a room hand-back. Parsing the person's typing never moves their caret.
  const source = session?.draft.source;
  if (room?.text && source?.kind === "path") projection.current.pathTitle = draft.title;
  if (source?.kind === "frontmatter") projection.current.pathTitle = undefined;
  const pathTitle = projection.current.pathTitle;
  const shownTitle = pathTitle ?? draft.title;
  const currentBody = () => pathTitle !== undefined && session
    ? room?.text?.toString() ?? session.snapshot.body : session?.draft.body;
  const header = <NoteHeader title={shownTitle} titleId={titleId} readOnly={readOnly} provenance={provenance} titlePlaceholder={titlePlaceholder} focusTitle={focusTitle} caret={titleCaret} editorKey={editorKey}
    properties={titleProperties} onTitleChange={value => {
      if (titleEdit.current?.key !== editorKey) titleEdit.current = { key: editorKey, before: shownTitle };
      projection.current.pathTitle = undefined;
      onTitleChange(value, pathTitle !== undefined);
    }} onTitleCommit={() => {
      const edit = titleEdit.current;
      titleEdit.current = undefined;
      onTitleCommit?.(edit?.key === editorKey && edit.before.trim() !== shownTitle.trim());
    }} onTitleVisibilityChange={onTitleVisibilityChange} />;
  return <article className="writing-surface" style={{ "--editor-font-size": `${preferences.fontSize}px` } as CSSProperties}>
    <Suspense fallback={<div className="note-loading"><div className="note-header">{header}</div><div className="body-editor code-editor-loading" role="status" aria-label={t`Loading note editor`} aria-busy="true"><span className="sr-only"><Trans>Preparing editor…</Trans></span><SkeletonLines count={5} /></div></div>}>
      <noteWriter.Component room={room} roomTextFrom={pathTitle === undefined && source?.kind === "heading" ? headingBodyFrom : undefined} key={editorKey} value={pathTitle === undefined ? draft.body : currentBody() ?? draft.body} onChange={body => onBodyChange(body, pathTitle)} label={t`Note body`} language="markdown" readOnly={readOnly}
        variant="writer" placeholder={t`Start writing`} vimEnabled={preferences.vim} lineWrapping={preferences.lineWrapping}
        typewriter={preferences.focusMode && preferences.typewriterScrolling} quietMarkdown={preferences.quietMarkdown} autoFocus={autoFocus} className="body-editor" documentId={documentId}
        currentPath={currentPath} linkTargets={linkTargets} recentPaths={recentPaths} getLinkSuggestions={getLinkSuggestions} linkTypes={linkTypes} onCreateLinked={onCreateLinked}
        onOpenLink={onOpenLink} onCreateLink={onCreateLink} onPreviewLink={onPreviewLink}
        onDismissLinkPreview={onDismissLinkPreview} embeddedFiles={embeddedFiles} embeddedNotes={embeddedNotes}
        onOpenFile={onOpenFile} files={files} notes={notes} onOpenFileLink={onOpenFileLink}
        onVisibleFileEmbeds={onVisibleFileEmbeds} onVisibleNoteEmbeds={onVisibleNoteEmbeds} insertion={insertion}
        remoteApplyToken={remoteApplyToken} valueIsCurrent={session && ((body, token) => currentBody() === body && session.replaced === token)} header={header} footer={footer} onUploadAttachment={onUploadAttachment}
        passage={passage} onPassageHandled={onPassageHandled} commentAnchors={commentAnchors} activeComment={activeComment} commentReveal={commentReveal}
        onCommentAnchor={onCommentAnchor} commentCard={commentCard} />
    </Suspense>
  </article>;
}
