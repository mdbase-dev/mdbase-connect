// Loads with this lazy chunk: the live-preview and KaTeX styles only matter once a note editor
// opens, so they stay out of the first load.
import "@mdbase-dev/ui/live-preview.css";
import { useLingui } from "@lingui/react";
import { isLocale } from "@mdbase-dev/i18n";
import { englishCodeMirrorPhrases, loadCodeMirrorPhrases } from "@mdbase-dev/i18n/codemirror";
import { t } from "@lingui/core/macro";
import { commandShortcuts, matchesChord } from "./editor-commands";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyField, historyKeymap, indentLess, indentMore, insertTab, redo } from "@codemirror/commands";
import { deleteMarkupBackward, insertNewlineContinueMarkupCommand, markdown, markdownLanguage, pasteURLAsLink } from "@codemirror/lang-markdown";
import {
  bracketMatching,
  defaultHighlightStyle,
  HighlightStyle,
  indentOnInput,
  LanguageDescription,
  syntaxHighlighting
} from "@codemirror/language";
import { forEachDiagnostic, lintGutter, setDiagnosticsEffect, linter, lintKeymap, type Diagnostic } from "@codemirror/lint";
import { closeSearchPanel, highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { markdownAnchorLine } from "./markdown-fragments";
import { firstBodyMatch } from "./note-search";
import { paneAnchors, panePositions, registerActiveEditor, unregisterActiveEditor, type NotePassage, type PaneProjection } from "./code-editor-reveal";
import { changedSpan } from "./changed-span";
import { Compartment, EditorSelection, EditorState, Prec, StateEffect, StateField, Transaction, type Extension, type Text } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  placeholder as editorPlaceholder,
  scrollPastEnd,
  type DecorationSet,
  type KeyBinding
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { closeBracketsAtCaret, cycleHeading, exitEmptyQuote, insertNoteLink, newLineInListItem, outdentEmptyListItem, toggleBulletList, toggleTask, wrapSelectionOnType } from "./writing-commands";
import { WritingToolbar, type WritingAction } from "./writing-toolbar";
import { LinkIcon, ListBulletsIcon, ListChecksIcon, TextBIcon, TextHTwoIcon, TextIndentIcon, TextItalicIcon, TextOutdentIcon } from "./icons";
import { createPortal } from "react-dom";
import { parseDocument as parseYamlDocument } from "yaml";
import type { FileAssetSnapshot } from "./file-asset-store";
import type { ResolvedFileReference } from "./use-file-assets";
import { writerAutocomplete } from "./code-editor-completions";
import { attachmentCapture, blockAttachmentInsertion, fileEmbedPresentation, parsedFileEmbeds } from "./code-editor-file-embeds";
import type { AttachmentUploadGesture } from "./AttachmentUpload";
import { noteEmbedPresentation, parsedNoteEmbeds } from "./code-editor-note-embeds";
import type { ParsedEmbeds } from "./code-editor-embed-positions";
import { MISSING_REFERENCE_CLASS, referenceDiagnostics } from "./code-editor-reference-diagnostics";
import { writerInteractions, type LinkOpening } from "./code-editor-writer-interactions";
import type { LinkTargets } from "./collection-links";
import type { CreateLinkedRecord } from "./LinkPropertyEditor";
import type { LinkSuggestion } from "./links";
import type { ResolvedNoteEmbed } from "./note-embeds";
import type { NotePreviewController } from "./NotePreview";
import type { CollectionFile, NoteSummary } from "./model";
import { typewriterScrolling } from "./code-editor-typewriter";
import { htmlPaste } from "./html-paste";
import { commentAnchorRange, commentAnchors, showCommentAnchors, type CommentAnchor, type CommentAnchorCard } from "@mdbase-dev/ui/comment-anchors";
import { mdbasePopupTheme } from "@mdbase-dev/ui/codemirror";
import { indentListItem, livePreview, markdownMath, outdentListItem } from "@mdbase-dev/ui/live-preview";

type EditorLanguage = "markdown" | "json" | "yaml" | "yaml-frontmatter" | "plain";
type EditorVariant = "writer" | "source";
export type MarkdownFormat = "bold" | "italic" | "code" | "link";

interface CodeEditorProps {
  room?: import("./note-room").NoteRoom;
  projection?: PaneProjection;
  roomTextFrom?: (text: string) => number;
  value: string;
  onChange?: (value: string) => void | boolean;
  label: string;
  language?: EditorLanguage;
  variant?: EditorVariant;
  placeholder?: string;
  readOnly?: boolean;
  vimEnabled?: boolean;
  lineWrapping?: boolean;
  typewriter?: boolean;
  autoFocus?: boolean;
  quietMarkdown?: boolean;
  className?: string;
  documentId?: string;
  currentPath?: string;
  /** The collection's resolution of this note's links; without it, links are not checked. */
  linkTargets?: LinkTargets;
  recentPaths?: string[];
  getLinkSuggestions?: () => LinkSuggestion[];
  linkTypes?: string[];
  /** Makes a record to link to from the `[[` and `@` suggestions. */
  onCreateLinked?: CreateLinkedRecord;
  /** Opens a linked note, in a new tab when the click asked for one. */
  onOpenLink?: (path: string, options?: LinkOpening) => void;
  onCreateLink?: (target: string, label: string | undefined, format: "wikilink" | "markdown") => void;
  onPreviewLink?: NotePreviewController["request"];
  onDismissLinkPreview?: NotePreviewController["dismiss"];
  embeddedFiles?: ParsedEmbeds<ResolvedFileReference>;
  embeddedNotes?: ParsedEmbeds<ResolvedNoteEmbed>;
  onOpenFile?: (asset: Extract<FileAssetSnapshot, { status: "ready" }>) => void;
  files?: CollectionFile[];
  notes?: NoteSummary[];
  onOpenFileLink?: (file: CollectionFile) => void;
  onVisibleFileEmbeds?: (keys: string[]) => void;
  onVisibleNoteEmbeds?: (keys: string[]) => void;
  insertion?: { id: number; text: string; block?: boolean; applied(): void };
  onUploadAttachment?: AttachmentUploadGesture;
  onBlur?: () => void;
  remoteApplyToken?: number;
  /** The session can be ahead of a React render after a later edit or remote replacement. */
  valueIsCurrent?: (value: string, remoteApplyToken: number | undefined) => boolean;
  header?: ReactNode;
  footer?: ReactNode;
  /** The passages of the note's open comment threads. */
  commentAnchors?: readonly CommentAnchor[];
  activeComment?: string | null;
  passage?: NotePassage;
  onPassageHandled?: (passage: NotePassage) => void;
  /** Bring this thread's passage into view; a new token asks again. */
  commentReveal?: { id: string; token: number };
  onCommentAnchor?: (id: string) => void;
  commentCard?: (id: string) => CommentAnchorCard | null;
}

interface RememberedEditor {
  state: unknown;
  /** Held to a line of the text: pixels above it change as CodeMirror measures lines it had only estimated. */
  scroll: StateEffect<unknown>;
  separator: "\n" | "\r\n";
}

interface MarkdownEdit {
  from: number;
  to: number;
  insert: string;
  anchor: number;
  head: number;
}

const EMPTY_STRINGS: string[] = [];
const EMPTY_SUGGESTIONS: LinkSuggestion[] = [];
const emptySuggestions = () => EMPTY_SUGGESTIONS;
const EMPTY_FILES: CollectionFile[] = [];
const EMPTY_NOTES: NoteSummary[] = [];
const EMPTY_ANCHORS: readonly CommentAnchor[] = [];

const rememberedEditors = new Map<string, RememberedEditor>();
const rememberedEditorLimit = 40;
const EMPTY_HISTORY_STATE = EditorState.create({ extensions: [history()] }).field(historyField);
const remoteChange = StateEffect.define<DecorationSet>();
const remoteChangeLines = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (lines, transaction) => transaction.effects.find((effect) => effect.is(remoteChange))?.value
    ?? (transaction.docChanged ? Decoration.none : lines),
  provide: (field) => EditorView.decorations.from(field)
});

export { internalLinkAt } from "./code-editor-writer-interactions";
export { linkCompletion, mentionScope } from "./code-editor-completions";

export function CodeEditor({
  room, roomTextFrom, projection,
  value,
  onChange,
  label,
  language = "plain",
  variant = "source",
  placeholder,
  readOnly = false,
  vimEnabled = false,
  lineWrapping = true,
  typewriter = false,
  autoFocus = false,
  quietMarkdown = true,
  className = "",
  documentId,
  currentPath,
  linkTargets,
  recentPaths = EMPTY_STRINGS,
  getLinkSuggestions = emptySuggestions,
  linkTypes = EMPTY_STRINGS,
  onCreateLinked,
  onOpenLink,
  onCreateLink,
  onPreviewLink,
  onDismissLinkPreview,
  embeddedFiles,
  embeddedNotes,
  onOpenFile,
  files = EMPTY_FILES,
  notes = EMPTY_NOTES,
  onOpenFileLink,
  onVisibleFileEmbeds,
  onVisibleNoteEmbeds,
  insertion,
  onUploadAttachment,
  onBlur,
  remoteApplyToken,
  valueIsCurrent,
  header,
  footer,
  commentAnchors: proseAnchors = EMPTY_ANCHORS,
  activeComment = null,
  commentReveal,
  passage,
  onPassageHandled,
  onCommentAnchor,
  commentCard
}: CodeEditorProps) {
  const { i18n } = useLingui();
  const parentRef = useRef<HTMLDivElement>(null);
  const [footerHost, setFooterHost] = useState<HTMLDivElement>();
  // Created during render so the header paints in the same frame as the editor it joins.
  const [headerHost] = useState(() => {
    if (!header) return undefined;
    const host = document.createElement("div");
    host.className = "note-header";
    return host;
  });
  const viewRef = useRef<EditorView | undefined>(undefined);
  const shownScroll = useRef<StateEffect<unknown> | undefined>(undefined);
  const paneProjection = useRef(projection);
  paneProjection.current = projection;
  const points = panePositions(projection, viewRef.current?.state.doc.length ?? value.replace(/\r\n?/g, "\n").length).points;
  const anchors = useMemo(() => paneAnchors(proseAnchors, points), [proseAnchors, points]);
  const appliedRemoteToken = useRef<number | null>(null);
  const onChangeRef = useRef(onChange);
  const valueIsCurrentRef = useRef(valueIsCurrent);
  valueIsCurrentRef.current = valueIsCurrent;
  const lastChange = useRef<{ doc: Text; value: string } | undefined>(undefined);
  const syncing = useRef(false);
  const roomMode = useRef(new Compartment());
  const roomText = room?.text;
  const bound = useRef<typeof room>(undefined);
  const historyMode = useRef(new Compartment());
  const vimMode = useRef(new Compartment());
  const wrapping = useRef(new Compartment());
  const typewriterMode = useRef(new Compartment());
  const completions = useRef(new Compartment());
  const languageMode = useRef(new Compartment());
  const writerPresentation = useRef(new Compartment());
  const fileEmbeds = useRef(new Compartment());
  const noteEmbeds = useRef(new Compartment());
  const writerLint = useRef(new Compartment());
  const interactionMode = useRef(new Compartment());
  const editorAttributes = useRef(new Compartment());
  const placeholderMode = useRef(new Compartment());
  const phraseMode = useRef(new Compartment());
  const getLinkSuggestionsRef = useRef(getLinkSuggestions);
  const linkTypesRef = useRef(linkTypes);
  const createLinkedRef = useRef(onCreateLinked);
  const recentPathsRef = useRef(recentPaths);
  const currentPathRef = useRef(currentPath);
  const linkTargetsRef = useRef(linkTargets);
  const onOpenLinkRef = useRef(onOpenLink);
  const onCreateLinkRef = useRef(onCreateLink);
  const onPreviewLinkRef = useRef(onPreviewLink);
  const onDismissLinkPreviewRef = useRef(onDismissLinkPreview);
  const onOpenFileRef = useRef(onOpenFile);
  // Widgets capture callbacks during decoration creation; retained DOM must
  // forward to the latest prop rather than capture that render's callback.
  const openEmbeddedNote = useRef((path: string) => onOpenLinkRef.current?.(path)).current;
  const openEmbeddedFile = useRef((asset: Extract<FileAssetSnapshot, { status: "ready" }>) => onOpenFileRef.current?.(asset)).current;
  const writingActions = useMemo((): WritingAction[] => [
    { label: t`Heading`, icon: TextHTwoIcon, run: cycleHeading },
    { label: t`Bold`, icon: TextBIcon, run: markdownFormatCommand("bold") },
    { label: t`Italic`, icon: TextItalicIcon, run: markdownFormatCommand("italic") },
    { label: t`Link to note`, icon: LinkIcon, run: insertNoteLink },
    { label: t`Bulleted list`, icon: ListBulletsIcon, run: toggleBulletList },
    { label: t`Task`, icon: ListChecksIcon, run: toggleTask },
    { label: t`Outdent`, icon: TextOutdentIcon, run: (view) => outdentListItem(view) || indentLess(view) },
    { label: t`Indent`, icon: TextIndentIcon, run: (view) => indentListItem(view) || indentMore(view) }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- labels follow the locale
  ], [i18n.locale]);
  const canOpenEmbeddedNote = Boolean(onOpenLink);
  const canOpenEmbeddedFile = Boolean(onOpenFile);
  const filesRef = useRef(files);
  const notesRef = useRef(notes);
  const onOpenFileLinkRef = useRef(onOpenFileLink);
  const onVisibleFileEmbedsRef = useRef(onVisibleFileEmbeds);
  const onVisibleNoteEmbedsRef = useRef(onVisibleNoteEmbeds);
  const appliedInsertion = useRef<number | undefined>(undefined);
  const onCommentAnchorRef = useRef(onCommentAnchor);
  const commentCardRef = useRef(commentCard);
  const shownComments = useRef({ anchors, active: activeComment });
  const revealedComment = useRef(commentReveal?.token);
  onCommentAnchorRef.current = onCommentAnchor;
  commentCardRef.current = commentCard;
  const onUploadAttachmentRef = useRef(onUploadAttachment);
  onUploadAttachmentRef.current = variant === "writer" && language === "markdown" ? onUploadAttachment : undefined;
  const [lineSeparator] = useState(() => lineSeparatorFor(value));
  const [focused, setFocused] = useState(false);
  const [touch] = useState(() => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches);
  // The bottom of the screen the touch formatting bar and keyboard cover; the caret scrolls clear of it.
  const covered = useRef(0);
  const reserve = useCallback((bottom: number) => {
    covered.current = bottom;
    // Let the end of the note scroll up past the bar too.
    viewRef.current?.scrollDOM.style.setProperty("padding-bottom", bottom ? `${bottom}px` : "");
  }, []);

  getLinkSuggestionsRef.current = getLinkSuggestions;
  linkTypesRef.current = linkTypes;
  createLinkedRef.current = onCreateLinked;
  recentPathsRef.current = recentPaths;
  currentPathRef.current = currentPath;
  linkTargetsRef.current = linkTargets;
  onOpenLinkRef.current = onOpenLink;
  onCreateLinkRef.current = onCreateLink;
  onPreviewLinkRef.current = onPreviewLink;
  onDismissLinkPreviewRef.current = onDismissLinkPreview;
  onOpenFileRef.current = onOpenFile;
  filesRef.current = files;
  notesRef.current = notes;
  onOpenFileLinkRef.current = onOpenFileLink;
  onVisibleFileEmbedsRef.current = onVisibleFileEmbeds;
  onVisibleNoteEmbedsRef.current = onVisibleNoteEmbeds;

  useEffect(() => { onChangeRef.current = onChange; }, [onChange]);

  const markdownWriter = variant === "writer" && language === "markdown";
  const completionExtension = useMemo(() => markdownWriter ? writerAutocomplete(
    () => getLinkSuggestionsRef.current(),
    () => linkTypesRef.current,
    () => currentPathRef.current,
    () => recentPathsRef.current,
    () => filesRef.current,
    () => notesRef.current,
    () => linkTargetsRef.current,
    () => createLinkedRef.current
  ) : [], [markdownWriter]);
  // These inputs can change the verdict without touching the document.
  const lintExtension = useMemo(() => markdownWriter ? referenceDiagnostics(
    () => linkTargetsRef.current,
    () => getLinkSuggestionsRef.current(),
    () => notesRef.current
  ) : [], [markdownWriter, currentPath, getLinkSuggestions, linkTargets, notes]);
  const presentationExtension = useMemo(() => writerPresentationFor(variant, quietMarkdown), [variant, quietMarkdown, i18n.locale]);
  const fileEmbedExtension = useMemo(() => markdownWriter ? fileEmbedPresentation(
    () => onOpenFileRef.current ? openEmbeddedFile : undefined,
    () => onVisibleFileEmbedsRef.current
  ) : [], [markdownWriter, canOpenEmbeddedFile, openEmbeddedFile, i18n.locale]);
  const noteEmbedExtension = useMemo(() => markdownWriter ? noteEmbedPresentation(
    () => onOpenLinkRef.current ? openEmbeddedNote : undefined,
    () => onVisibleNoteEmbedsRef.current
  ) : [], [markdownWriter, canOpenEmbeddedNote, openEmbeddedNote, i18n.locale]);

  const interactionExtension = useMemo(() => [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)], [readOnly]);
  const attributeExtension = useMemo(() => EditorView.contentAttributes.of(contentAttributes(label, variant, language)), [label, variant, language]);
  const placeholderExtension = useMemo(() => placeholder ? editorPlaceholder(placeholder) : emptyExtension, [placeholder]);
  const wrappingExtension = lineWrapping ? EditorView.lineWrapping : emptyExtension;
  const typewriterExtension = typewriter && variant === "writer" ? typewriterScrolling : emptyExtension;

  // A layout effect keeps the title and body in one paint when notes change.
  useLayoutEffect(() => {
    if (!parentRef.current) return;
    const extensions: Extension[] = [
      remoteChangeLines,
      roomMode.current.of(emptyExtension),
      vimMode.current.of(emptyExtension),
      historyMode.current.of([history()]),
      Prec.highest(attachmentCapture(() => onUploadAttachmentRef.current)),
      editorSetup(variant, Boolean(footer)),
      // CodeMirror cannot see the header, so caret moves at the top of the note reveal it explicitly.
      headerHost ? EditorState.transactionExtender.of((transaction) => {
        if (!transaction.scrollIntoView) return null;
        const head = transaction.newSelection.main.head;
        if (transaction.newDoc.lineAt(head).number > 1) return null;
        return { effects: EditorView.scrollIntoView(head, { y: "nearest", yMargin: headerHost.offsetHeight }) };
      }) : [],
      syntaxHighlighting(mdbaseHighlightStyle),
      mdbasePopupTheme,
      languageMode.current.of(language === "markdown" ? markdownMode : emptyExtension),
      wrapping.current.of(wrappingExtension),
      typewriterMode.current.of(typewriterExtension),
      completions.current.of(completionExtension),
      writerLint.current.of(lintExtension),
      writerPresentation.current.of(presentationExtension),
      fileEmbeds.current.of(fileEmbedExtension),
      noteEmbeds.current.of(noteEmbedExtension),
      variant === "writer" ? writerInteractions(
        () => linkTargetsRef.current,
        () => filesRef.current,
        () => onOpenLinkRef.current,
        () => onOpenFileLinkRef.current,
        () => onCreateLinkRef.current,
        () => onPreviewLinkRef.current,
        () => onDismissLinkPreviewRef.current
      ) : [],
      variant === "writer" && language === "markdown" ? commentAnchors(
        (id) => onCommentAnchorRef.current?.(id),
        (id) => commentCardRef.current?.(id) ?? null
      ) : [],
      variant === "writer" && language === "markdown" ? [wrapSelectionOnType, closeBracketsAtCaret] : [],
      interactionMode.current.of(interactionExtension),
      editorAttributes.current.of(attributeExtension),
      placeholderMode.current.of(placeholderExtension),
      phraseMode.current.of(englishPhrases),
      EditorView.scrollMargins.of(() => ({ bottom: covered.current })),
      // The note's own focus events: CodeMirror drops its focus update when another
      // transaction follows a tap before the update is dispatched.
      touch ? EditorView.domEventHandlers({ focus: () => { setFocused(true); }, blur: () => { setFocused(false); } }) : [],

    ];
    const remembered = documentId ? rememberedEditors.get(documentId) : undefined;
    const config = { extensions };
    const state = remembered && rememberedValue(remembered) === value
      ? EditorState.fromJSON(remembered.state, config, { history: historyField })
      : EditorState.create({ doc: value, extensions });
    const focusBeforeMount = parentRef.current.ownerDocument.activeElement;
    const view = new EditorView({ parent: parentRef.current, state, ...(remembered && { scrollTo: remembered.scroll }),
      dispatchTransactions(transactions, editor) {
        if (bound.current && editor.state.readOnly && transactions.some(tr => tr.docChanged && !tr.annotation(Transaction.remote))) return;
        if (bound.current?.text && !editor.state.doc.length && bound.current.startParagraph(editor, transactions)) return;
        if (!bound.current?.text && !syncing.current && transactions.some(transaction => transaction.docChanged)) {
          const doc = transactions[transactions.length - 1].newDoc;
          const next = doc.sliceString(0, doc.length, lineSeparator);
          if (onChangeRef.current?.(next) === false) return;
          lastChange.current = { doc, value: next };
        }
        editor.update(transactions);
      }
    });
    viewRef.current = view;
    if (headerHost) view.scrollDOM.prepend(headerHost);
    if (variant === "writer" && footer) {
      const host = view.dom.ownerDocument.createElement("div");
      host.className = "note-footer";
      view.scrollDOM.append(host);
      setFooterHost(host);
    }
    // A phone hides the note behind its list, which loses the scroll position: keep the last one shown, and return to it.
    let hidden = false;
    shownScroll.current = view.scrollSnapshot();
    const readScroll = () => {
      if (!hidden && view.scrollDOM.clientHeight) shownScroll.current = view.scrollSnapshot();
      return shownScroll.current!;
    };
    view.scrollDOM.addEventListener("scroll", readScroll, { passive: true });
    const visibility = new ResizeObserver(() => {
      const wasHidden = hidden;
      hidden = !view.scrollDOM.clientHeight;
      if (wasHidden && !hidden) view.dispatch({ effects: shownScroll.current! });
    });
    visibility.observe(view.scrollDOM);
    if (documentId) registerActiveEditor(documentId, view, () => panePositions(paneProjection.current, view.state.doc.length));
    if (anchors.length) showCommentAnchors(view, anchors, activeComment);
    requestAnimationFrame(() => {
      if (viewRef.current !== view) return;
      const ownerDocument = view.dom.ownerDocument;
      const activeElement = ownerDocument.activeElement;
      const HTMLElement = ownerDocument.defaultView?.HTMLElement;
      const editableOwner = HTMLElement && activeElement instanceof HTMLElement
        && (activeElement.matches("input, textarea, select") || activeElement.isContentEditable
          || activeElement.closest('[contenteditable]:not([contenteditable="false"])'));
      // Preserve another control's focus, including focus moved after mounting
      // but before this frame, and keep dialogs in charge of their own focus.
      if (autoFocus && activeElement === focusBeforeMount
          && (!editableOwner || view.dom.contains(activeElement))
          && !activeElement?.closest("[role='dialog'], [role='alertdialog'], [role='combobox']")) view.focus();
    });
    return () => {
      visibility.disconnect();
      if (documentId) rememberEditor(documentId, view, readScroll(), lineSeparator);
      if (documentId) unregisterActiveEditor(documentId, view);
      onDismissLinkPreviewRef.current?.();
      view.destroy();
      viewRef.current = undefined;
    };
    // The editor is recreated when its document identity changes via React's key.
    // Runtime preferences are reconfigured by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || !room || !roomText) return;
    bound.current = room;
    const stop = room.bind(view, roomMode.current, roomTextFrom);
    return () => {
      stop();
      if (viewRef.current === view) view.dispatch({ effects: roomMode.current.reconfigure(emptyExtension) });
      bound.current = undefined;
    };
  }, [room, roomText, roomTextFrom]);

  useEffect(() => {
    let cancelled = false;
    const apply = (phrases: Record<string, string>) => {
      const view = viewRef.current;
      const extension = phrases === englishCodeMirrorPhrases ? englishPhrases : EditorState.phrases.of(phrases);
      if (!cancelled && view && phraseMode.current.get(view.state) !== extension) view.dispatch({ effects: phraseMode.current.reconfigure(extension) });
    };
    if (i18n.locale === "en") apply(englishCodeMirrorPhrases);
    else if (isLocale(i18n.locale)) void loadCodeMirrorPhrases(i18n.locale).then(apply).catch((error) => {
      console.warn("CodeMirror language could not be loaded; retaining current phrases.", error);
    });
    return () => { cancelled = true; };
  }, [i18n.locale]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (!vimEnabled || readOnly) {
      if (vimMode.current.get(view.state) !== emptyExtension) view.dispatch({ effects: vimMode.current.reconfigure(emptyExtension) });
      return;
    }
    let cancelled = false;
    void import("@replit/codemirror-vim").then(({ Vim, getCM, vim }) => {
      if (!cancelled && viewRef.current === view) {
        const exitVimFromSearch = Prec.highest(keymap.of([{
          key: "Escape",
          scope: "search-panel",
          run: (activeView) => {
            if (!closeSearchPanel(activeView)) return false;
            const cm = getCM(activeView);
            if (cm) Vim.handleKey(cm, "<Esc>", "user");
            activeView.focus();
            return true;
          }
        }]));
        view.dispatch({ effects: vimMode.current.reconfigure([vim(), exitVimFromSearch]) });
      }
    });
    return () => { cancelled = true; };
  }, [readOnly, vimEnabled]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    // The editor already has these extensions on mount. Reconfigure only
    // the compartments that changed, together in one transaction.
    const configurations: [Compartment, Extension][] = [
      [interactionMode.current, interactionExtension],
      [editorAttributes.current, attributeExtension],
      [placeholderMode.current, placeholderExtension],
      [wrapping.current, wrappingExtension],
      [typewriterMode.current, typewriterExtension],
      [completions.current, completionExtension],
      [writerLint.current, lintExtension],
      [writerPresentation.current, presentationExtension],
      [fileEmbeds.current, fileEmbedExtension],
      [noteEmbeds.current, noteEmbedExtension]
    ];
    const effects = configurations.flatMap(([compartment, extension]) =>
      compartment.get(view.state) === extension ? [] : [compartment.reconfigure(extension)]);
    if (effects.length) view.dispatch({ effects });
  }, [interactionExtension, attributeExtension, placeholderExtension, wrappingExtension, typewriterExtension, completionExtension, lintExtension, presentationExtension, fileEmbedExtension, noteEmbedExtension]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const effects = [
      ...(embeddedFiles ? [parsedFileEmbeds.of(embeddedFiles)] : []),
      ...(embeddedNotes ? [parsedNoteEmbeds.of(embeddedNotes)] : [])
    ];
    if (effects.length) view.dispatch({ effects });
  }, [embeddedFiles, embeddedNotes, language, variant]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (language === "markdown" || language === "plain") {
      const extension = language === "markdown" ? markdownMode : emptyExtension;
      if (languageMode.current.get(view.state) !== extension) view.dispatch({ effects: languageMode.current.reconfigure(extension) });
      return;
    }
    let cancelled = false;
    const load = language === "json"
      ? import("@codemirror/lang-json").then(({ json, jsonParseLinter }) => [
        json(),
        variant === "source" ? linter(jsonParseLinter()) : []
      ] as Extension)
      : import("@codemirror/lang-yaml").then(({ yaml }) => [
        yaml(),
        variant === "source" ? linter(language === "yaml-frontmatter" ? yamlFrontmatterLinter : yamlLinter) : []
      ] as Extension);
    void load.then((extension) => {
      if (!cancelled && viewRef.current === view) {
        view.dispatch({ effects: languageMode.current.reconfigure(extension) });
      }
    });
    return () => { cancelled = true; };
  }, [language, variant]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || bound.current) return;
    if (valueIsCurrentRef.current && !valueIsCurrentRef.current(value, remoteApplyToken)) return;
    let externalReset = false;
    if (remoteApplyToken !== undefined && appliedRemoteToken.current !== remoteApplyToken) {
      externalReset = appliedRemoteToken.current !== null;
      appliedRemoteToken.current = remoteApplyToken;
    }
    const doc = view.state.doc;
    if (!externalReset && lastChange.current?.doc === doc && lastChange.current.value === value) return;
    const current = doc.toString();
    if (!externalReset && restoreLineSeparators(current, lineSeparator) === value) return;
    const before = current.split("\n");
    const after = value.replace(/\r\n?/g, "\n").split("\n");
    let first = 0;
    let last = after.length;
    while (first < Math.min(before.length, after.length) && before[first] === after[first]) first++;
    while (last > first && before[before.length - (after.length - last) - 1] === after[last - 1]) last--;
    syncing.current = true;
    // Replace only the changed span, so the selection, folds and rendering elsewhere map through it.
    view.dispatch({
      changes: changedSpan(current, after.join("\n")),
      effects: externalReset ? historyMode.current.reconfigure([history(), historyField.init(() => EMPTY_HISTORY_STATE)]) : undefined,
      annotations: externalReset ? Transaction.addToHistory.of(false) : undefined
    });
    syncing.current = false;
    // Replacing the text collapses every anchor; place them in the new text.
    if (shownComments.current.anchors.length) showCommentAnchors(view, shownComments.current.anchors, shownComments.current.active);
    if (externalReset && !view.hasFocus && first < last) {
      const lines = after.slice(first, last).map((_, index) => Decoration.line({ class: "cm-remote-change" }).range(view.state.doc.line(first + index + 1).from));
      view.dispatch({ effects: remoteChange.of(Decoration.set(lines)) });
      const timeout = setTimeout(() => { if (viewRef.current === view) view.dispatch({ effects: remoteChange.of(Decoration.none) }); }, 900);
      return () => clearTimeout(timeout);
    }
  }, [value, remoteApplyToken, roomText]);

  useEffect(() => {
    const view = viewRef.current;
    const shown = shownComments.current;
    if (!view || (shown.anchors === anchors && shown.active === activeComment)) return;
    shownComments.current = { anchors, active: activeComment };
    showCommentAnchors(view, anchors, activeComment);
  }, [anchors, activeComment]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !passage) return;
    // Mount restores the tab's scroll position on its first frame. Navigate after that.
    const frame = requestAnimationFrame(() => {
      const doc = view.state.doc;
      let range;
      if ("anchor" in passage) {
        const line = markdownAnchorLine(doc.toString().split("\n"), passage.anchor);
        if (line >= 0) range = doc.line(line + 1);
      } else {
        range = firstBodyMatch(doc.toString(), passage.query);
      }
      if (range) {
        // A phone can still be hiding the note, which goes here once it shows.
        shownScroll.current = EditorView.scrollIntoView(range.from, { y: "center" });
        view.dispatch({ selection: EditorSelection.range(range.from, range.to), effects: shownScroll.current });
      }
      onPassageHandled?.(passage);
    });
    return () => cancelAnimationFrame(frame);
  }, [passage, onPassageHandled]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !commentReveal || revealedComment.current === commentReveal.token) return;
    revealedComment.current = commentReveal.token;
    const range = commentAnchorRange(view, commentReveal.id);
    if (range) view.dispatch({ selection: EditorSelection.cursor(range.from), effects: EditorView.scrollIntoView(range.from, { y: "center" }) });
  }, [commentReveal]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || readOnly || !insertion || appliedInsertion.current === insertion.id) return;
    appliedInsertion.current = insertion.id;
    const selection = view.state.selection.main;
    const insert = insertion.block
      ? blockAttachmentInsertion(view.state.doc, selection.from, selection.to, insertion.text)
      : insertion.text;
    view.dispatch({
      changes: { from: selection.from, to: selection.to, insert },
      selection: EditorSelection.cursor(selection.from + insert.length),
      scrollIntoView: true
    });
    view.focus();
    insertion.applied();
  }, [insertion, readOnly]);

  return <div
    ref={parentRef}
    className={`code-editor code-editor-${variant}${footer ? " has-note-footer" : ""} ${className}`.trim()}
    onBlur={(event) => {
      const next = event.relatedTarget;
      if (next instanceof Node && event.currentTarget.contains(next)) return;
      onBlur?.();
    }}
  >{headerHost && createPortal(header, headerHost)}{footerHost && footer && createPortal(footer, footerHost)}
    {touch && focused && variant === "writer" && language === "markdown" && !readOnly && viewRef.current
      && <WritingToolbar view={viewRef.current} actions={writingActions} reserve={reserve} />}
  </div>;
}

export function lineSeparatorFor(value: string): "\n" | "\r\n" {
  return value.includes("\r\n") ? "\r\n" : "\n";
}

export function restoreLineSeparators(value: string, separator: "\n" | "\r\n"): string {
  const normalized = value.replace(/\r\n/g, "\n");
  return separator === "\r\n" ? normalized.replace(/\n/g, "\r\n") : normalized;
}

export function markdownEdit(doc: string, from: number, to: number, format: MarkdownFormat): MarkdownEdit {
  const selected = doc.slice(from, to);
  if (format === "link") {
    const label = selected || "link";
    const insert = `[${label}](https://)`;
    return selected
      ? { from, to, insert, anchor: from + label.length + 3, head: from + label.length + 11 }
      : { from, to, insert, anchor: from + 1, head: from + 1 + label.length };
  }

  const [before, after, fallback] = format === "bold"
    ? ["**", "**", "bold"]
    : format === "italic"
      ? ["*", "*", "italic"]
      : ["`", "`", "code"];
  if (selected && doc.slice(from - before.length, from) === before && doc.slice(to, to + after.length) === after) {
    return {
      from: from - before.length,
      to: to + after.length,
      insert: selected,
      anchor: from - before.length,
      head: to - before.length
    };
  }
  const content = selected || fallback;
  return {
    from,
    to,
    insert: `${before}${content}${after}`,
    anchor: from + before.length,
    head: from + before.length + content.length
  };
}

/** Prose gets the platform's spelling, autocorrect and sentence capitals
 * (CodeMirror turns the last two off by default); source text gets none. */
function contentAttributes(label: string, variant: EditorVariant, language: string): Record<string, string> {
  const prose = variant === "writer" && language === "markdown";
  return {
    "aria-label": label,
    "aria-multiline": "true",
    tabindex: "0",
    spellcheck: prose ? "true" : "false",
    autocorrect: prose ? "on" : "off",
    autocapitalize: prose ? "sentences" : "off"
  };
}

// The language's own keymap, except that Enter on an empty item or quoted line
// ends the list or quote, however loose the list, Backspace on an empty nested
// item lifts it a level, and Shift-Enter stays in the item.
const markdownKeymap: KeyBinding[] = [
  { key: "Enter", run: exitEmptyQuote },
  { key: "Enter", run: insertNewlineContinueMarkupCommand({ nonTightLists: false }) },
  { key: "Shift-Enter", run: newLineInListItem },
  { key: "Backspace", run: outdentEmptyListItem },
  { key: "Backspace", run: deleteMarkupBackward }
];

const fencedCodeLanguages = [
  LanguageDescription.of({ name: "JSON", alias: ["json5", "jsonc"], extensions: ["json"], load: () => import("@codemirror/lang-json").then((module) => module.json()) }),
  LanguageDescription.of({ name: "YAML", alias: ["yml"], extensions: ["yaml", "yml"], load: () => import("@codemirror/lang-yaml").then((module) => module.yaml()) })
];
/** GitHub-flavoured Markdown (tables, strikethrough, autolinks, task lists),
 * matching the read-only renderer and the reference parser, with JSON and YAML
 * highlighting inside fenced code, and `$…$`/`$$…$$` math for the live preview. */
const markdownMode = [
  markdown({ base: markdownLanguage, codeLanguages: fencedCodeLanguages, extensions: [markdownMath], addKeymap: false }),
  Prec.high(keymap.of(markdownKeymap))
];
const emptyExtension: Extension = [];
const englishPhrases = EditorState.phrases.of(englishCodeMirrorPhrases);

const editorSetup = (variant: EditorVariant, hasFooter = false): Extension => [
  highlightSpecialChars(),
  search({ top: true }),
  highlightSelectionMatches({ minSelectionLength: 2 }),
  bracketMatching(),
  variant === "writer" ? [hasFooter ? [] : scrollPastEnd(), pasteURLAsLink, htmlPaste] : [
    lineNumbers(),
    indentOnInput(),
    closeBrackets(),
    lintGutter()
  ],
  syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
  keymap.of([
    ...(variant === "writer" ? writerKeymap : []),
    ...(variant === "source" ? closeBracketsKeymap : []),
    ...searchKeymap,
    ...defaultKeymap,
    // Ctrl Shift Z redoes on Windows too; CodeMirror binds it only on macOS and Linux,
    // and elsewhere the Shift falls through to undo.
    { key: "Mod-Shift-z", run: redo, preventDefault: true },
    ...historyKeymap,
    ...lintKeymap
  ])
];

// Formatting follows this device's shortcuts as they change. A link takes the palette's first
// chord, which the palette leaves to text; its other chords open the palette from text too.
const writerFormats = [["bold", "bold"], ["italic", "italic"], ["command-palette", "link"], ["code", "code"]] as const;
const writerKeymap: KeyBinding[] = [
  { any: (view, event) => {
    const match = writerFormats.find(([id]) => {
      const chord = commandShortcuts(id)[0];
      return chord !== undefined && matchesChord(chord, event);
    });
    return match ? markdownFormatCommand(match[1])(view) : false;
  } },
  { key: "Tab", run: indentListItem },
  { key: "Shift-Tab", run: outdentListItem },
  // Outside a list, Tab types a tab; Escape then Tab still leaves the editor.
  { key: "Tab", run: insertTab },
  { key: "Shift-Tab", run: indentLess }
];

const mdbaseHighlightStyle = HighlightStyle.define([
  { tag: [tags.comment, tags.meta], color: "var(--syntax-comment)" },
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier, tags.typeName, tags.bool, tags.null], color: "var(--syntax-keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.escape], color: "var(--syntax-string)" },
  { tag: [tags.number, tags.atom, tags.annotation, tags.namespace], color: "var(--syntax-number)" },
  { tag: [tags.link, tags.url], color: "var(--syntax-link)", textDecoration: "underline" },
  { tag: [tags.heading, tags.strong], color: "var(--syntax-heading)", fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.quote, color: "var(--muted)" },
  { tag: tags.monospace, fontFamily: "var(--mono)", fontSize: "0.9em" },
  { tag: tags.invalid, color: "var(--danger)" }
]);

function writerPresentationFor(variant: EditorVariant, quietMarkdown: boolean): Extension {
  if (variant !== "writer") return [];
  return quietMarkdown ? livePreviewPresentation : syntaxHighlighting(writerHighlightStyle);
}

const writerHighlightStyle = HighlightStyle.define([
  { tag: tags.heading1, fontSize: "1.42em" },
  { tag: tags.heading2, fontSize: "1.24em" },
  { tag: tags.heading3, fontSize: "1.1em" },
  { tag: tags.heading4, fontSize: "1.04em" },
  { tag: [tags.heading5, tags.heading6], color: "var(--muted)" }
]);

function markdownFormatCommand(format: MarkdownFormat) {
  return (view: EditorView) => {
    if (view.state.readOnly) return true;
    const transaction = view.state.changeByRange((range) => {
      const edit = markdownEdit(view.state.doc.toString(), range.from, range.to, format);
      return {
        changes: { from: edit.from, to: edit.to, insert: edit.insert },
        range: EditorSelection.range(edit.anchor, edit.head)
      };
    });
    view.dispatch({
      ...transaction,
      scrollIntoView: true,
      userEvent: "input"
    });
    return true;
  };
}

/** Live preview; missing links reuse the reference linter's verdict. It sizes headings by line, so
 * the plain writer's per-token heading sizes stay out: both together scale a heading twice. */
const livePreviewPresentation = [
  livePreview({
    linkMissing: (state, link) => missingReferenceStarts(state).has(link.from),
    refresh: (update) => update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(setDiagnosticsEffect)))
  })
];

const missingReferences = new WeakMap<EditorState, Set<number>>();
function missingReferenceStarts(state: EditorState): Set<number> {
  let starts = missingReferences.get(state);
  if (!starts) {
    const found = new Set<number>();
    forEachDiagnostic(state, (diagnostic, from) => { if (diagnostic.markClass === MISSING_REFERENCE_CLASS) found.add(from); });
    missingReferences.set(state, starts = found);
  }
  return starts;
}

function yamlLinter(view: EditorView): readonly Diagnostic[] {
  const source = view.state.doc.toString();
  return yamlDiagnostics(source, 0, source.length);
}

function yamlFrontmatterLinter(view: EditorView): readonly Diagnostic[] {
  return yamlFrontmatterDiagnostics(view.state.doc.toString());
}

export function yamlFrontmatterDiagnostics(source: string): readonly Diagnostic[] {
  const opening = /^(?:\uFEFF)?---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!opening) {
    return [{
      from: 0,
      to: Math.min(source.length, Math.max(1, source.indexOf("\n") < 0 ? source.length : source.indexOf("\n"))),
      severity: "error",
      message: t`Type definitions need YAML frontmatter between --- markers.`
    }];
  }

  const contentFrom = opening[0].length;
  const closing = /^---[ \t]*\r?$/m.exec(source.slice(contentFrom));
  if (!closing) {
    return [{
      from: Math.max(0, source.length - 1),
      to: source.length,
      severity: "error",
      message: t`Type definitions need a closing --- frontmatter marker.`
    }];
  }

  return yamlDiagnostics(source.slice(contentFrom, contentFrom + closing.index), contentFrom, source.length);
}

function yamlDiagnostics(source: string, offset: number, documentLength: number): readonly Diagnostic[] {
  const parsed = parseYamlDocument(source, { prettyErrors: false });
  return parsed.errors.map((error) => {
    const [start = 0, end = start + 1] = error.pos ?? [];
    const from = Math.min(documentLength, Math.max(0, offset + start));
    const to = Math.min(documentLength, Math.max(from + 1, offset + end));
    return {
      from,
      to,
      severity: "error" as const,
      message: error.message
    };
  });
}

function rememberEditor(documentId: string, view: EditorView, scroll: StateEffect<unknown>, separator: "\n" | "\r\n") {
  rememberedEditors.delete(documentId);
  rememberedEditors.set(documentId, {
    state: view.state.toJSON({ history: historyField }),
    scroll,
    separator
  });
  while (rememberedEditors.size > rememberedEditorLimit) {
    const oldest = rememberedEditors.keys().next().value;
    if (typeof oldest !== "string") break;
    rememberedEditors.delete(oldest);
  }
}

function rememberedValue(remembered: RememberedEditor): string | undefined {
  if (!remembered.state || typeof remembered.state !== "object" || !("doc" in remembered.state)) return undefined;
  const doc = (remembered.state as { doc?: unknown }).doc;
  if (typeof doc !== "string") return undefined;
  return restoreLineSeparators(doc, remembered.separator);
}
