import { i18n } from "@lingui/core";
import { Trans } from "@lingui/react/macro";
import { t, plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import {
  ArrowLeftIcon as ArrowLeft,
  ArrowRightIcon as ArrowRight,
  CheckIcon as Check,
  CopyIcon as Copy,
  DotsThreeIcon as MoreHorizontal,
  FolderIcon as Folder,
  KeyboardIcon as Keyboard,
  ListBulletsIcon as ListBullets,
  FilePlusIcon as FilePlus2,
  MagnifyingGlassIcon as Search,
  InfoIcon as Info,
  ChatTextIcon as ChatText,
  ClockCounterClockwiseIcon as ClockCounterClockwise,
  LinkIcon as Link2,
  PencilSimpleIcon as Pencil,
  TrashIcon as Trash2,
  TagIcon as Tag,
  PushPinIcon as Pin,
  WarningCircleIcon as CircleAlert,
  XIcon as X,
  BrowsersIcon as Browsers, ColumnsIcon as Columns,
  SquareSplitHorizontalIcon as SplitHorizontal,
  SquareSplitVerticalIcon as SplitVertical
} from "./icons";
import { type CollectionDescription, type CollectionTypeDescriptor } from "./connect-types";
import { isMdbaseError, MdbaseError, type JsonObject, type RecordSessionSnapshot } from "@mdbase-dev/sdk";
import {
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  lazy,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  Suspense,
  Fragment,
  type CSSProperties,
  type Ref,
  type ReactNode
} from "react";
import type { ActionMenuItem } from "./ContextMenu";
import { Menu, useMenuTrigger } from "@mdbase-dev/ui/menu";
import { MoveNoteDialog } from "./MoveNoteDialog";
import { QuickCreateRecord } from "./QuickCreateRecord";
import { bulkFields, type BulkPropertyChange } from "./bulk-note-actions";
import { useNoteActions } from "./use-note-actions";
import { AttachmentProgress, NoteAttachmentInput, CollectionFileUploadInput, attachmentMenuItem, useAttachmentUpload } from "./AttachmentUpload";
import { collectionFileTitle, useCollectionBrowserEntries } from "./collection-browser";
import { CollectionRail, ConnectionStatus, connectWorkspaceUrl, type ShownConnectionState } from "./CollectionRail";
import { folderChangeMoves, type FolderChangePlan, type FolderChangeProgress, type FolderChangeResult } from "./folder-change";
import { useFeedback } from "@mdbase-dev/ui/feedback";
import { offlineShell } from "./offline-shell";
import { ConnectScreen } from "./ConnectionScreens";
import type { LeaveIntent } from "@mdbase-dev/ui/collections";
import type { EditorCollectionSwitcher } from "./editor-collections";
import { ConflictResolver } from "./ConflictResolver";
import { frontmatterPatch, newNoteEditorKey } from "./note";
import { ConfirmDialog } from "@mdbase-dev/ui/confirm-dialog";
import { CommandPalette, shortcutLabel, type Command } from "@mdbase-dev/ui/command-palette";
import { Toaster, type ToastItem } from "@mdbase-dev/ui/toast";
import {
  loadContractCatalog,
  type ContractCatalogPack
} from "./contract-catalog";
import { reviewCatalogPackInstallation } from "./catalog-pack-installation";
import { isMobileHistoryState, type AppPhase, type ConnectionState, type ContractCatalogLoadState, type MobileHistoryState, type MobilePane, type Surface } from "./app-state-types";
import { editorPermissions, gatewayError, isSessionBudgetRefusal, missingCoreCapabilities, OccupiedCreatePath } from "./gateway";
import { CollectionMutationScope, StaleCollectionOperationError, type CollectionScopeToken } from "./collection-mutation-scope";
import { useTypeDefinitionLifecycle } from "./use-type-definition-lifecycle";
import { OpeningScreen, TypeWorkspaceLoading } from "./LoadingScreens";
import { MarkdownNoteEditor } from "./MarkdownNoteEditor";
import { linkSuggestions, unresolvedNoteTarget } from "./links";
import { useNoteComments } from "./use-note-comments";
import {
  COLLECTION_WIDTH,
  INSPECTOR_WIDTH,
  LIST_WIDTH,
  loadLayoutPreferences,
  saveLayoutPreferences,
  type LayoutPreferences
} from "./layout-preferences";
import type {
  CollectionGateway,
  CollectionFile,
  CollectionSessionSnapshot,
  ConnectionSummary,
  ImportedNoteDraft,
  NoteLocation,
  NoteDocument
} from "./model";
import {
  LARGE_NOTE_LENGTH,
  createdBody,
  editableNote,
  notesByPath,
  noteHasType,
  noteTitle,
  noteNeedsBodyTitle,
  summaryFromDocument,
  tags as collectionTags,
  typeDisplayName,
  types as collectionTypes
} from "./note";
import { pendingNoteRequestId, pendingNoteToasts, recoverPendingNoteOperation, type RenamePlan } from "./pending-note-mutation";
import {
  displayedRecord,
  NoteSession,
  NoteSessionStore,
  type Draft,
  type NoteActivity,
  type SaveState
} from "./note-session";
import { filterLabel, filterScopeLabel, loadPinnedNotes, savePinnedNotes, noteViewCommands, type NoteFilter, type NoteRowStatus, type NoteSelection } from "./note-list-view";
import { defaultNoteSort, loadNoteSort, resolveNoteSort, saveNoteSort, sortableFields, type NoteSortPreference } from "./note-sort";
import { isObject } from "./field-reference";
import { NoteList } from "./NoteList";
import {
  beginNewNote,
  changedNewNote,
  newNoteBlocker,
  newNoteContext,
  newNoteForm,
  newNoteInput,
  newNotePath,
  newNoteStarted,
  occupiedPaths,
  titledPath,
  type NewNote,
  type NewNoteContext
} from "./new-note";
import { StructuredPropertiesEditor } from "./StructuredPropertiesEditor";
import type { LinkCreation, NewLinkTarget, RecordLinking } from "./LinkPropertyEditor";
import { recordLinkProperties } from "./record-links";
import { noteRowStatus } from "./note-mutation-presentation";
import {
  NotePreviewCard,
  NotePeekBody,
  useNotePreview
} from "./NotePreview";
import {
  IncrementalNoteSearchIndex,
  searchNoteResults
} from "./note-search";
import { BodySearch, bodySearchTerms, EXCERPT_READS, searchBudgetExceeded } from "./body-search";
import { parseSearchQuery } from "./search-query";
import { initialEditorSurface, loadPreferences, savePreferences, type EditorPreferences } from "./preferences";
import { takeQuickCapture } from "./quick-capture";
import { activeEditorSelection, revealMarkdownLine, type NotePassage } from "./code-editor-reveal";
import { forgetRecentPath, rememberRecentPath, useRecentPaths } from "./recent-notes";
import { buildEditorCommands, command, commandDefinitions, commandShortcuts, isCommandId, matchesCommandShortcut, sequencePrefixes, useShortcuts, type CommandDefinition, type CommandId, type EditorCommand } from "./editor-commands";
import { unlinkedMentions } from "./unlinked-mentions";
import { loadThemePreference, saveThemePreference } from "@mdbase-dev/ui/theme";
import { quickOpenResults, ShortcutHelp } from "./QuickOpen";
import { SettingsView } from "./settings/SettingsView";
import { buildToastItems } from "./Toasts";
type ToastTone = NonNullable<ToastItem["tone"]>;
import { NEW_TYPE_SOURCE } from "./type-presentation";
import { useCollectionIndex } from "./use-collection-index";
import { CollectionSaveWarning } from "@mdbase-dev/ui/collections";
import { signalMdbaseMark } from "@mdbase-dev/ui/mark-activity";
import { useCollectionWatch } from "./use-collection-watch";
import { useCollectionTransition } from "./use-collection-transition";
import { useFileInventory } from "./use-file-inventory";
import { useFileAssetStore } from "./use-file-assets";
import { useFileWorkspace } from "./use-file-workspace";
import { Workspace as PanelWorkspace } from "@mdbase-dev/panels/react";
import "@mdbase-dev/panels/styles.css";
import { PaneSurface } from "./PaneSurface";
import type { FileAssetSnapshot } from "./file-asset-store";
import { useLinkTargets } from "./collection-links";
import type { NoteSurface } from "./use-note-surface";
import { useSessionLifecycle } from "./use-session-lifecycle";
import { recordUrl, validId } from "../../portal/src/record-link";
import { connectServerUrl } from "./connect-endpoint";
import { takeRequestedNote } from "./requested-note";
import {
  activeTab, adjacentTab, changeActiveHistory, closePane, closeTab, emptyWorkspace, focusedPane, focusPane, historyStep, loadWorkspace, nextPane, openBeside, openTab,
  paneTab, renameInWorkspace, returnToNote, saveWorkspace, selectTab, splitPane, tabNote, useWorkspace, visitNote, type NoteTab, type Pane, type SplitDirection,
  type Workspace
} from "./workspace";
import {
  BacklinksPanel,
  EmptyEditor,
  InspectorPanelLoading,
  InspectorFrame,
  NoteSkeleton,
  OutlinePanel,
  PaneControl,
  PaneResizeHandle,
  PaneSkeleton,
  SaveIndicator,
  PathLabel
} from "./WorkspaceChrome";
import { noteProperties } from "./workspace-chunks";

const BulkNoteProperties = lazy(() => import("./BulkNoteProperties").then((module) => ({ default: module.BulkNoteProperties })));
const TypeList = lazy(() => import("./TypeBrowser").then((module) => ({ default: module.TypeList })));
const TypeInspector = lazy(() => import("./TypeBrowser").then((module) => ({ default: module.TypeInspector })));
const TypePackBrowser = lazy(() => import("./TypeBrowser").then((module) => ({ default: module.TypePackBrowser })));
const NoteCommentsPanel = lazy(() => import("./NoteCommentsPanel").then((module) => ({ default: module.NoteCommentsPanel })));
const NoteHistoryPanel = lazy(() => import("./NoteHistoryPanel").then((module) => ({ default: module.NoteHistoryPanel })));
const FileViewer = lazy(() => import("./FileViewer").then((module) => ({ default: module.FileViewer })));
const FileWorkspace = lazy(() => import("./FileViewer").then((module) => ({ default: module.FileWorkspace })));
const emptyTypeDescriptors: CollectionTypeDescriptor[] = [];
const noop = () => undefined;

type InspectorKind = "properties" | "comments" | "history";

function inspectorLabel(kind: InspectorKind | undefined): string {
  return kind === "comments" ? t`Comments` : kind === "history" ? t`Version history` : t`Note properties`;
}

interface Confirmation {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: "default" | "danger";
  initialFocus?: "confirm" | "cancel";
  onConfirm: () => void | Promise<void>;
  /** Called whenever the dialog closes, also after confirming. */
  onDismiss?: () => void;
}

interface NoteNavigationOptions {
  recordId?: string;
  passage?: NotePassage;
  keepList?: boolean;
  historyIndex?: number;
}

interface CollectionAppProps {
  linkedNote?: { path: string; id: string };
  gateway: CollectionGateway;
  /** The shared collection switcher for the rail header (SDK mode). */
  collectionSwitcher?: EditorCollectionSwitcher;
  onFeedbackContext?(surface: Surface, collectionName?: string): void;
}
/** The editor over a collection gateway: Connect by default, or the native
 * SDK gateway supplied by `SdkEditorRoot` once its scope is ready. */
export function App({ gateway, collectionSwitcher, onFeedbackContext, linkedNote }: CollectionAppProps) {
  const initialNote = useRef(linkedNote);
  useLingui();
  const noteMenu = useMenuTrigger();
  const selectionMenu = useMenuTrigger();
  const { reportError } = useFeedback();
  const { controller: indexController, state: collectionIndex } = useCollectionIndex(gateway);
  const { controller: fileController, state: fileInventory } = useFileInventory(gateway);
  const fileAssetStore = useFileAssetStore(gateway);
  const {
    notes: allNotes,
    total: collectionTotal,
    listLoading,
    structureLoading: foldersLoading,
    structureComplete, structureError,
    contentComplete,
    contentIndexing,
    contentError, revision: collectionRevision
  } = collectionIndex;
  const [phase, setPhase] = useState<AppPhase>("starting");
  const [description, setDescription] = useState<CollectionDescription>();
  const [sessionSnapshot, setSessionSnapshot] = useState<CollectionSessionSnapshot>(() => gateway.sessionSnapshot());
  const connectionSummary = sessionSnapshot.status === "ready" ? sessionSnapshot.connection : null;
  /** A viewer's grant can never include `history.read` (policy.md §5), so asking for it again can't help. */
  const noteHistory = connectionSummary?.role === "viewer" ? undefined : gateway.noteHistory;
  const [connectionState, setConnectionState] = useState<ConnectionState>("connected");
  const [connectionIssue, setConnectionIssue] = useState<string>();
  const subscribeSyncState = useCallback((listener: () => void) => gateway.onSyncState?.(listener) ?? noop, [gateway]);
  const syncState = useSyncExternalStore(subscribeSyncState, () => gateway.syncState?.() ?? "synced");
  // Keep a write problem visible while a broken watch offers a retry.
  const writeNeedsAttention = syncState === "sync_delayed" || syncState === "outcome_unknown" || syncState === "attention";
  const shownConnection: ShownConnectionState = syncState !== "synced" && (connectionState === "connected" || writeNeedsAttention)
    ? syncState : connectionState;
  const retryConnection = connectionState !== "connected" || syncState === "reconnecting"
    ? () => void refreshAfterConnectionGap() : undefined;
  const [directAccessBusy, setDirectAccessBusy] = useState(false);
  const [selection, setSelection] = useState<NoteSelection>();
  // Touch selection mode, started from a held note's Select action.
  const [selectingNotes, setSelectingNotes] = useState(false);
  const [pinnedPaths, setPinnedPaths] = useState<string[]>([]);
  const [bulkPropertyKind, setBulkPropertyKind] = useState<BulkPropertyChange["kind"]>();
  const [document, setDocument] = useState<NoteDocument>();
  const selectedPath = document?.path;
  const [draft, setDraft] = useState<Draft>();
  const [noteLoading, setNoteLoading] = useState(false);
  const [noteTitleVisible, setNoteTitleVisible] = useState(true);
  const [pendingNotePath, setPendingNotePath] = useState<string>();
  const [requestedPassage, setRequestedPassage] = useState<{ path: string; passage: NotePassage }>();
  const passageHandled = useCallback((passage: NotePassage) => {
    setRequestedPassage(current => current?.passage === passage ? undefined : current);
  }, []);
  const [noteOpenFailure, setNoteOpenFailure] = useState<{ path: string; options: NoteNavigationOptions; message: string }>();
  /** Notes not written yet: the one open in the editor, and any left before they could be saved. */
  const newNoteState = useRef<{ notes: NewNote[]; open?: string }>({ notes: [] });
  const [newNotes, setNewNotes] = useState(newNoteState.current);
  /** A new note's create: in flight, or refused and waiting for a retry. */
  const newNoteWrites = useRef(new Map<string, {
    status: "saving" | "importing" | "failed";
    sent: NewNote;
    input: ReturnType<typeof newNoteInput>;
    landed?: NoteDocument;
  }>());
  const openNew = newNotes.notes.find((note) => note.id === newNotes.open);
  /** The saved note in the editor; a new note has no record yet. */
  const notePath = openNew ? undefined : document?.path;
  const noteBody = openNew ? openNew.body : draft?.body ?? "";
  const [arrivingNotePath, setArrivingNotePath] = useState<string>();
  useEffect(() => {
    if (!arrivingNotePath) return;
    const timer = setTimeout(() => setArrivingNotePath(undefined), 900);
    return () => clearTimeout(timer);
  }, [arrivingNotePath]);
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const [noteFilter, setNoteFilter] = useState<NoteFilter>();
  const [changingFolder, setChangingFolder] = useState(false);
  const [surface, setSurface] = useState<Surface>(initialEditorSurface);
  useEffect(() => { setSelection((current) => current?.anchor === selectedPath ? current : undefined); setBulkPropertyKind(undefined); }, [selectedPath]);
  useEffect(() => { setSelection(undefined); setBulkPropertyKind(undefined); }, [search, noteFilter, surface]);
  useEffect(() => { setPinnedPaths(description ? loadPinnedNotes(description.collectionId) : []); }, [description?.collectionId]);
  useEffect(() => { onFeedbackContext?.(surface, description?.displayName); }, [surface, description?.displayName, onFeedbackContext]);
  useEffect(() => { if (noteOpenFailure) reportError({ code: "source_open_failed" }); }, [noteOpenFailure, reportError]);
  const [selectedTypeName, setSelectedTypeName] = useState<string>();
  const [typeWorkspace, setTypeWorkspace] = useState<"definition" | "packs">("definition");
  const [contractCatalog, setContractCatalog] = useState<ContractCatalogLoadState>({ status: "idle" });
  const [contractCatalogReload, setContractCatalogReload] = useState(0);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [mutationsFrozen, setMutationsFrozen] = useState(false);
  const { canCreateNotes, canEditNotes, canRenameNotes, canDeleteNotes, canManageTypes, canInstallTypes, canAttachFiles } = editorPermissions(connectionSummary);
  const [syncIssue, setSyncIssue] = useState<string>();
  const [notice, setNoticeState] = useState<{ message: string; tone: ToastTone } | undefined>();
  const [inspector, setInspector] = useState<InspectorKind>();
  const [mentionsOpen, setMentionsOpen] = useState(false);
  const [editingPath, setEditingPath] = useState<NoteLocation>();
  const [pathDraft, setPathDraft] = useState("");
  const [moveNotes, setMoveNotes] = useState<NoteLocation[]>();
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [renamePlan, setRenamePlan] = useState<RenamePlan>();
  const palette = useRef<WorkspacePaletteHandle>(null);
  const [peekPath, setPeekPath] = useState<string>();
  const [editorAutoFocus, setEditorAutoFocus] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const shortcutPrefix = useRef<{ key: string; at: number }>(undefined);
  // The palette's commands as last rendered, for custom shortcuts on commands without a built-in one.
  const paletteCommands = useRef<() => EditorCommand[]>(() => []);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [recentPaths, setRecentPaths] = useRecentPaths(description?.collectionId);
  const { workspace, latest: latestWorkspace, changeWorkspace, onUserChange, store: panelStore } = useWorkspace();
  const [mobilePane, setMobilePane] = useState<MobilePane>("notes");
  const [preferences, setPreferences] = useState<EditorPreferences>(loadPreferences);
  // Labels and palette shortcuts follow this device's shortcuts as Settings changes them.
  const shortcuts = useShortcuts();
  const [layout, setLayout] = useState<LayoutPreferences>(loadLayoutPreferences);
  const [noteSortPreference, setNoteSortPreference] = useState<NoteSortPreference>({ key: defaultNoteSort.key, direction: defaultNoteSort.direction });
  const [resizingPane, setResizingPane] = useState<"collection" | "list" | "inspector">();
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [, setSessionTick] = useState(0);
  const documentGeneration = useRef(0);
  const navigationGeneration = useRef(0);
  const collectionEpoch = useRef(0), startGeneration = useRef(0);
  const mutationScope = useRef(new CollectionMutationScope());
  const typeDescriptorsRef = useRef<CollectionTypeDescriptor[]>(emptyTypeDescriptors);
  const workspaceCollectionId = useRef<string | undefined>(undefined);
  const noteSessions = useRef(new NoteSessionStore(id => {
    const write = newNoteWrites.current.get(id);
    return !!write && write.status !== "failed";
  }));
  function savedNoteReadOnly(session?: NoteSession) {
    return mutationScope.current.isFrozen || !canEditNotes ||
      !!(session && !session.roomReady) ||
      !!(session?.reviewingDraft || session?.deleted || session?.deletedElsewhere || session?.restoring);
  }
  const noteReadOnly = savedNoteReadOnly(noteSessions.current.active);
  const linkCreations = useRef(new Set<string>());
  /** The record being filled in beside the link that will point at it. */
  const [quickCreate, setQuickCreate] = useState<{ note: NewNote; creation: LinkCreation }>();
  /** One record ID per link target until its create is confirmed: following the
   * same link after a lost reply reuses it as the intent, so the note lands once. */
  const linkCreationIds = useRef(new Map<string, string>());
  const searchIndexCache = useRef(new IncrementalNoteSearchIndex());
  useEffect(() => () => {
    collectionEpoch.current += 1;
    noteSessions.current.clear();
  }, []);
  const mobileHistoryInitialized = useRef(false);
  const mobileLayout = viewportWidth <= 760;
  const typeDescriptors = description?.types ?? emptyTypeDescriptors;
  const tagFacets = useMemo(() => collectionTags(allNotes), [allNotes, i18n.locale]);
  const typeFacets = useMemo(() => collectionTypes(allNotes, typeDescriptors.map((type) => type.name)), [allNotes, typeDescriptors, i18n.locale]);
  const setNotice = useCallback((message?: string, tone: ToastTone = "error") => {
    setNoticeState(message ? { message, tone } : undefined);
    if (message && tone !== "info") signalMdbaseMark(tone === "error" ? "error" : "saved");
  }, []);
  const folderInventoryReady = structureComplete && !foldersLoading && !structureError && fileInventory.complete;
  useLayoutEffect(() => {
    if (noteFilter?.kind !== "folder" || !folderInventoryReady || changingFolder) return;
    const prefix = `${noteFilter.value}/`;
    if (allNotes.some(note => note.path.startsWith(prefix)) || fileInventory.files.some(file => file.path.startsWith(prefix))) return;
    // Remote events identify individual records and files, not the directory they belonged to.
    setNoteFilter(undefined);
    setNotice(t`The folder “${noteFilter.value}” is no longer listed. Folder filter cleared.`, "info");
  }, [noteFilter, folderInventoryReady, changingFolder, allNotes, fileInventory.files, setNotice]);
  const publishTypeDescription = useCallback((next: CollectionDescription) => {
    workspaceCollectionId.current = next.collectionId;
    typeDescriptorsRef.current = next.types;
    setDescription(next);
  }, []);
  const typeLifecycle = useTypeDefinitionLifecycle({ gateway, publishDescription: publishTypeDescription,
    selectName: setSelectedTypeName, notify: setNotice });
  const { document: typeDocument, source: typeSource, creating: typeCreating, loading: typeLoading,
    saving: typeSaving, error: typeError, load: loadTypeSource, save: saveType, reset: resetTypeLifecycle,
    clear: clearTypeLifecycle, beginCreate: beginTypeLifecycleCreate, setSource: setTypeSource,
    discardChanges: discardTypeChanges, setError: setTypeError } = typeLifecycle;
  // A URL-restored Types surface does not go through finishSelectSurface.
  // Read its selected definition once the collection is ready, without replacing
  // a loaded/dirty draft or repeatedly retrying a failed request.
  useEffect(() => {
    if (phase === "ready" && surface === "types" && typeWorkspace === "definition"
      && selectedTypeName && !typeDocument && !typeCreating && !typeLoading && !typeError) {
      void loadTypeSource(selectedTypeName);
    }
  }, [loadTypeSource, phase, selectedTypeName, surface, typeCreating, typeDocument, typeError, typeLoading, typeWorkspace]);

  const notePreviewController = useNotePreview(gateway, allNotes, typeDescriptors);
  // Each pane's editor has its own surface (see PaneSurface). The focused pane shows the editor's note;
  // every other pane, its own tab's.
  const embedOwner = { collectionId: workspaceCollectionId.current, epoch: collectionEpoch.current };
  const focusedLinkTargets = useLinkTargets(gateway, notePath, collectionRevision, fileInventory.files);
  const fileWorkspace = useFileWorkspace(fileAssetStore, fileInventory.files, notePath);
  const { selectedFile: selectedCollectionFile, setSelectedFile: setSelectedCollectionFile, selectedAsset: selectedFileAsset,
    pendingFilePath, openAsset: openFileAsset, setOpenAsset: setOpenFileAsset } = fileWorkspace;
  /** The file a pane without the focus shows over its active tab, by tab, kept while another pane has the focus. */
  const [backgroundFiles, setBackgroundFiles] = useState<Readonly<Record<string, CollectionFile>>>({});
  const backgroundFile = (pane: Pane) => {
    const held = backgroundFiles[pane.active];
    return held && fileInventory.files.find((file) => file.fileId === held.fileId);
  };
  const backgroundPaths = surface !== "notes" ? [] : workspace.panes.flatMap((pane, index) =>
    index !== workspace.focused && !backgroundFile(pane) ? tabNote(paneTab(pane)) ?? [] : []);
  /** Why a pane without the focus could not read its note, by path. */
  const [backgroundFailures, setBackgroundFailures] = useState<Readonly<Record<string, string>>>({});
  const attachments = useAttachmentUpload({ gateway, inventory: fileController, scope: mutationScope.current,
    activeSession: () => savedNoteReadOnly(noteSessions.current.active) ? undefined : noteSessions.current.active, setNotice });
  useEffect(() => { savePreferences(preferences); }, [preferences]);
  useEffect(() => { saveLayoutPreferences(layout); }, [layout]);
  useEffect(() => { if (description) setNoteSortPreference(loadNoteSort(description.collectionId)); }, [description?.collectionId]);
  useEffect(() => {
    if (phase !== "ready" || surface !== "types") return;
    const controller = new AbortController();
    let active = true;
    setContractCatalog({ status: "loading" });
    void loadContractCatalog({ signal: controller.signal }).then(
      (catalog) => {
        if (active) setContractCatalog({ status: "ready", catalog });
      },
      (error: unknown) => {
        if (!active || controller.signal.aborted) return;
        setContractCatalog({
          status: "error",
          message: error instanceof Error ? error.message : t`The contract catalog could not be loaded.`
        });
      }
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [contractCatalogReload, phase, surface]);
  useEffect(() => {
    const updateViewportWidth = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", updateViewportWidth);
    return () => window.removeEventListener("resize", updateViewportWidth);
  }, []);
  useEffect(() => {
    if (phase !== "ready" || !mobileLayout) {
      mobileHistoryInitialized.current = false;
      return;
    }
    const onPopState = (event: PopStateEvent) => heardPopState.current(event);
    window.addEventListener("popstate", onPopState);
    if (!mobileHistoryInitialized.current) {
      const collectionState: MobileHistoryState = { mdbaseEditor: true, pane: "collections", surface: "notes" };
      history.replaceState(collectionState, "");
      if (mobilePane !== "collections") {
        const listSurface = surface === "settings" ? "settings" : surface;
        const listPane: MobilePane = surface === "settings" ? "editor" : "notes";
        history.pushState({ mdbaseEditor: true, pane: listPane, surface: listSurface } satisfies MobileHistoryState, "");
      }
      if (mobilePane === "editor" && surface !== "settings") {
        history.pushState({ mdbaseEditor: true, pane: "editor", surface } satisfies MobileHistoryState, "");
      }
      mobileHistoryInitialized.current = true;
    }
    return () => window.removeEventListener("popstate", onPopState);
  }, [mobileLayout, phase]);
  const { id: shownTab, history: { index: shownVisit } } = activeTab(workspace);
  const noteShown = surface === "notes" && mobilePane === "editor" && !newNotes.open && !selectedCollectionFile && !noteLoading && !noteOpenFailure;
  useEffect(() => {
    if (phase !== "ready" || !mobileLayout || !mobileHistoryInitialized.current) return;
    const current: MobileHistoryState | undefined = isMobileHistoryState(history.state) ? history.state : undefined;
    const arrived = current?.pane !== mobilePane || current.surface !== surface;
    const visit = noteShown && shownVisit >= 0 ? { tab: shownTab, index: shownVisit } : undefined;
    const left = arrived ? undefined : current.visit;
    if (!arrived && (!visit || left?.tab === visit.tab && left.index === visit.index)) return;
    // A note followed from another one adds an entry, so Back returns to the note before it.
    const followed = left !== undefined && visit !== undefined && left.tab === visit.tab && left.index < visit.index;
    const depth = arrived ? 1 : (current.depth ?? 1) + (followed ? 1 : 0);
    const next: MobileHistoryState = { mdbaseEditor: true, pane: mobilePane, surface, ...(mobilePane === "editor" && { depth }), ...(visit && { visit }) };
    if (arrived || followed) history.pushState(next, "");
    else history.replaceState(next, "");
  }, [mobileLayout, mobilePane, noteShown, phase, shownTab, shownVisit, surface]);

  const loadIndex = useCallback(async () => {
    await indexController.reload();
  }, [indexController]);

  const loadContentIndex = useCallback(() => indexController.hydrate(), [indexController]);
  const bodySearch = useMemo(() => new BodySearch(gateway), [gateway]);
  const bodySearchState = useSyncExternalStore(bodySearch.subscribe, bodySearch.getSnapshot, bodySearch.getSnapshot);
  useEffect(() => () => { bodySearch.reset(); }, [bodySearch]);

  const refreshDescription = useCallback(async (isCurrent: () => boolean = () => true) => {
    const epoch = collectionEpoch.current;
    const next = await gateway.describe({ fresh: true });
    if (epoch !== collectionEpoch.current || !isCurrent()) return undefined;
    workspaceCollectionId.current = next.collectionId;
    typeDescriptorsRef.current = next.types;
    setDescription(next);
    setSelectedTypeName((current) => next.types.some((type) => type.name === current) ? current : next.types[0]?.name);
    return next;
  }, [gateway]);

  const refreshAfterConnectionGap = useCallback(async () => {
    setConnectionState("reconnecting");
    setConnectionIssue(t`Refreshing collection state before reconnecting.`);
    try {
      await Promise.all([loadIndex(), fileController.reload(), refreshDescription()]);
      setConnectionState("connected");
      setConnectionIssue(undefined);
    } catch (error) {
      setConnectionState("stopped");
      setConnectionIssue(gatewayError(error));
    }
  }, [fileController, loadIndex, refreshDescription]);

  const updateNoteSummary = useCallback((next: NoteDocument, previousPath = next.path) =>
    indexController.upsert(summaryFromDocument(next), previousPath), [indexController]);

  const publishNewNotes = useCallback((next: { notes: NewNote[]; open?: string }) => {
    newNoteState.current = next;
    setNewNotes(next);
  }, []);

  /** Puts the open new note away: dropped if nothing was written in it, kept as a draft otherwise. */
  const closeNewNote = useCallback(() => {
    const { notes, open } = newNoteState.current;
    if (!open) return;
    publishNewNotes({ notes: notes.filter((note) => note.id !== open || newNoteStarted(note) || newNoteWrites.current.has(note.id)) });
  }, [publishNewNotes]);

  /** Records a note opened in the active tab: a new visit, or the one Back, Forward or the tab itself was going to. */
  const recordNoteNavigation = useCallback((path: string, historyIndex?: number) => {
    changeWorkspace((current) => changeActiveHistory(current, (history) => historyIndex === undefined ? visitNote(history, path) : returnToNote(history, historyIndex, path)));
  }, [changeWorkspace]);

  const touchSession = useCallback((session: NoteSession) => {
    if (noteSessions.current.active === session) setSaveState(session.activity === "saving" ? "saving" : session.saveState);
    setSessionTick((value) => value + 1);
  }, []);

  const sessionChanged = (session: NoteSession, previous: RecordSessionSnapshot) => {
    const snapshot = session.snapshot;
    const from = displayedRecord(previous).path;
    const path = session.path;
    if (noteSessions.current.byId(snapshot.record.id) !== session) return;
    const active = noteSessions.current.active === session;
    if (from !== path) {
      setRecentPaths(current => rememberRecentPath(forgetRecentPath(current, from), path));
      changeWorkspace(current => renameInWorkspace(current, from, path));
      remapPin(from, path);
      if (active) {
        if (!editingPath) setPathDraft(path);
        const url = new URL(location.href);
        const fragment = new URLSearchParams(url.hash.slice(1));
        if (fragment.get("note") === from) {
          fragment.set("note", path);
          url.hash = fragment.toString();
          history.replaceState(history.state, "", url);
        }
      }
    }
    if (from !== path || displayedRecord(previous).revision !== displayedRecord(snapshot).revision ||
        previous.record.state.state !== snapshot.record.state.state ||
        (previous.state === "saved_on_device") !== (snapshot.state === "saved_on_device")) {
      updateNoteSummary(session.document, from !== path ? from : undefined);
      if (active) setDocument(session.document);
    }
    if (session.reproject(from !== path)) {
      if (!snapshot.room && !previous.room) session.replaced += 1;
      if (active) setDraft(session.draft);
    }
    if (!session.reviewingDraft && snapshot.state === "conflict" && snapshot.remote && previous.state !== "conflict") {
      session.error = t`“${session.draft.title || path}” changed elsewhere. Your edits are still here.`;
      if (active) setNotice(session.error);
    } else if (snapshot.problem && snapshot.problem.message !== previous.problem?.message && !session.reviewingDraft) {
      reportError({ code: "save_failed" });
      const message = gatewayError(new MdbaseError(snapshot.problem));
      session.error = message;
      if (active) setNotice(undefined);
      else setNotice(t`Couldn’t save “${session.draft.title || path}”. ${message}`);
    } else if (snapshot.state === "saved" && previous.state !== "saved") {
      session.error = undefined;
    }
    touchSession(session);
  };
  const onSessionChange = useRef(sessionChanged);
  onSessionChange.current = sessionChanged;
  const opening = useRef(new Map<string, Promise<NoteSession>>());
  const createSession = useCallback((path: string, id = notesByPath(indexController.getSnapshot().notes).get(path)?.id, importDraft?: ImportedNoteDraft) => {
    const existing = id ? noteSessions.current.byId(id) : noteSessions.current.get(path);
    if (existing) return Promise.resolve(existing);
    const key = id ?? path;
    const pending = opening.current.get(key);
    if (pending) return pending;
    const epoch = collectionEpoch.current;
    const opened = gateway.openNote(path, id, importDraft).then(lease => {
      if (epoch !== collectionEpoch.current) { lease.release(); throw new StaleCollectionOperationError(); }
      const shared = noteSessions.current.byId(lease.session.getSnapshot().record.id);
      if (shared) { lease.release(); return shared; }
      const session = new NoteSession(lease, () => typeDescriptorsRef.current);
      let previous = session.snapshot;
      noteSessions.current.set(session);
      session.subscribe(() => {
        const before = previous;
        previous = session.snapshot;
        onSessionChange.current(session, before);
      });
      return session;
    }).finally(() => { if (opening.current.get(key) === opened) opening.current.delete(key); });
    opening.current.set(key, opened);
    return opened;
  }, [gateway, indexController]);

  const activateSession = useCallback((session: NoteSession) => {
    noteSessions.current.activate(session);
    setDocument(session.document);
    setDraft(session.draft);
    setPathDraft(session.document.path);
    setSaveState(session.activity === "saving" ? "saving" : session.saveState);
    setNoteLoading(false);
    setPendingNotePath(undefined);
    setNoteOpenFailure(undefined);
    closeNewNote();
    setEditingPath(undefined);
    if (session.error && (session.saveState !== "error" || session.remoteDocument)) setNotice(session.error);
    setRecentPaths((current) => rememberRecentPath(current, session.document.path));
  }, [closeNewNote]);

  // A pane without the focus reads its note itself; it becomes the editor's when the pane takes the focus.
  // A note that is no longer in such a pane when its read arrives is left unread.
  const unreadBackground = backgroundPaths.filter((path) => !noteSessions.current.has(path) && !Object.hasOwn(backgroundFailures, path)).join("\n");
  useEffect(() => {
    if (phase !== "ready" || !unreadBackground) return;
    const epoch = collectionEpoch.current;
    const wanted = () => epoch === collectionEpoch.current;
    for (const path of unreadBackground.split("\n")) {
      createSession(path).then(() => {
        if (!wanted()) return;
        setSessionTick((value) => value + 1);
      }, (error: unknown) => {
        if (wanted()) setBackgroundFailures((current) => ({ ...current, [path]: t`Couldn’t open “${path}”. ${gatewayError(error)}` }));
      });
    }
  }, [createSession, phase, unreadBackground]);

  async function syncAfterWrite(session: NoteSession | undefined) {
    if (!session) return;
    const token = mutationScope.current.token();
    try { await session.sync(); }
    catch (error) {
      if (mutationScope.current.owns(token)) setSyncIssue(t`The change was applied, but syncing the note failed. ${gatewayError(error)}`);
    }
    if (!mutationScope.current.owns(token)) throw new StaleCollectionOperationError();
  }

  const refreshChangedNote = useCallback(async (path: string) => {
    const session = noteSessions.current.get(path);
    if (session) { await syncAfterWrite(session); return; }
    const epoch = collectionEpoch.current;
    const next = await gateway.read(path);
    if (epoch === collectionEpoch.current) updateNoteSummary(next);
  }, [gateway, updateNoteSummary]);

  const openNote = useCallback(async (path: string, options: NoteNavigationOptions = {}, descriptionReady?: Promise<CollectionDescription | undefined>): Promise<boolean> => {
    const epoch = collectionEpoch.current;
    const generation = ++documentGeneration.current;
    const navigation = navigationGeneration.current;
    const current = () => epoch === collectionEpoch.current
      && generation === documentGeneration.current && navigation === navigationGeneration.current;
    const id = options.recordId ?? notesByPath(indexController.getSnapshot().notes).get(path)?.id;
    const cached = id ? noteSessions.current.byId(id) : noteSessions.current.get(path);
    if (cached?.deleted) return false;
    setNotice(undefined);
    const leaving = noteSessions.current.active;
    if (leaving && leaving !== cached && leaving.propertyEdits.dirty && leaving.propertyEdits.finish) {
      if (!await leaving.propertyEdits.finish() || !current()) return false;
    }
    closeNewNote();
    setSelectedCollectionFile(undefined);
    setNoteOpenFailure(undefined);
    if (mobileLayout) {
      closeSidePanels();
    }
    setMoveNotes(undefined);
    setOutlineOpen(false);
    endRename();
    if (!options.keepList) setMobilePane("editor");
    try {
      if (cached && !cached.deleted) {
        if (descriptionReady) await descriptionReady;
        if (!current()) return false;
        activateSession(cached);
        recordNoteNavigation(path, options.historyIndex);
        return true;
      }
      const previous = noteSessions.current.active;
      const background = latestWorkspace.current.panes.flatMap((pane, index) =>
        index !== latestWorkspace.current.focused ? tabNote(paneTab(pane)) ?? [] : []);
      if (previous && noteSessions.current.releaseIfUnused(previous, background)) {
        setDocument(undefined);
        setDraft(undefined);
      }
      // Startup may fetch early, but title/body projection needs the type metadata.
      setPendingNotePath(path);
      setNoteLoading(true);
      const [session] = await Promise.all([createSession(path, id), descriptionReady]);
      if (!current()) { setSessionTick(value => value + 1); return false; }
      session.reproject(!!descriptionReady);
      activateSession(session);
      recordNoteNavigation(session.document.path, options.historyIndex);
      return true;
    } catch (error) {
      if (current()) {
        setSelection(undefined);
        setNoteOpenFailure({ path, options, message: t`Couldn’t open “${path}”. ${gatewayError(error)}` });
      }
      return false;
    } finally {
      if (current()) {
        setNoteLoading(false);
        setPendingNotePath(undefined);
      }
    }
  }, [
    activateSession,
    createSession,
    closeNewNote,
    gateway,
    mobileLayout,
    recordNoteNavigation
  ]);

  const coveredPath = useRef<string | undefined>(undefined);
  const renderedSession = noteSessions.current.active;
  useEffect(() => {
    const store = noteSessions.current;
    // Navigation can finish between rendering this pane and running its effects.
    if (store.active !== renderedSession || openNew?.id !== newNoteState.current.open) return;
    if (surface !== "notes" || openNew || selectedCollectionFile) {
      if (store.active) {
        coveredPath.current = store.active.document.path;
        // The list still owns its selected path while the editor is covered.
        // Reopening its lease must not swallow an Enter pressed in the list.
        store.deactivate();
      }
    } else if (coveredPath.current) {
      const path = tabNote(activeTab(latestWorkspace.current)) ?? coveredPath.current;
      coveredPath.current = undefined;
      if (!store.active && !noteLoading && !pendingNotePath) void openNote(path, { keepList: true });
    }
    const shown = [...backgroundPaths];
    if (pendingNotePath) shown.push(pendingNotePath);
    if (pendingRenameRecovery) shown.push(pendingRenameRecovery.plan.session.document.path);
    store.releaseHidden(shown);
  });

  const start = useCallback(async () => {
    const epoch = collectionEpoch.current, generation = ++startGeneration.current;
    const navigation = navigationGeneration.current;
    const current = () => epoch === collectionEpoch.current && generation === startGeneration.current;
    const fileLoad = fileController.reload().catch(() => []);
    const indexOutcome = indexController.reload().then(
      (result) => ({ result } as const),
      (error: unknown) => ({ error } as const)
    );
    setPhase("loading");
    setConnectionState("connected");
    setConnectionIssue(undefined);
    setNoteLoading(true);
    let descriptionLoaded = false;
    try {
      const descriptionLoad = refreshDescription(current);
      const restored = loadWorkspace(mutationScope.current.token().collectionId!);
      changeWorkspace(() => restored);
      // A record another app linked to comes first, then the active tab's note.
      const linked = initialNote.current;
      const requested = takeRequestedNote(mutationScope.current.token().collectionId!);
      const remembered = linked?.path ?? requested ?? tabNote(activeTab(restored));
      // Open that note alongside description; otherwise query the newest.
      const rememberedNote = remembered ? openNote(remembered, { recordId: linked?.id }, descriptionLoad) : Promise.resolve(false);
      const [nextDescription, newestPath] = await Promise.all([
        descriptionLoad, remembered ? undefined : gateway.mostRecentNote().catch(() => undefined)
      ]);
      if (!current() || !nextDescription) return;
      descriptionLoaded = true;
      setNotice(undefined);
      setPhase("ready");
      let opened = await rememberedNote;
      if (!current() || navigation !== navigationGeneration.current) return;
      initialNote.current = undefined;
      if (!opened && !linked && !requested) {
        setNoteLoading(true);
        const initial = remembered ? await gateway.mostRecentNote().catch(() => undefined) : newestPath;
        if (!current() || navigation !== navigationGeneration.current) return;
        if (initial) opened = await openNote(initial);
      }
      if (!opened) setNoteLoading(false);
      const outcome = await indexOutcome;
      await fileLoad;
      if (!current()) return;
      if ("error" in outcome) throw outcome.error;
      if (outcome.result.cancelled) return;
      if (!nextDescription.types.length) setSelectedTypeName(undefined);
    } catch (error) {
      if (!current()) return;
      setNoteLoading(false);
      setNotice(gatewayError(error));
      if (!descriptionLoaded) ++documentGeneration.current;
      setPhase(descriptionLoaded && gateway.sessionSnapshot().status === "ready" ? "ready" : "disconnected");
    }
  }, [changeWorkspace, fileController, gateway, indexController, openNote, refreshDescription]);

  const { transition: transitionCollection, authorize: authorizeCollection, acceptSnapshot } = useCollectionTransition({
    gateway, scope: mutationScope.current, currentOwner: () => mutationScope.current.token().collectionId,
    drain: flushCollectionWork, clear: clearCollectionWorkspace, start,
    setFrozen: setMutationsFrozen, setPhase, setSnapshot: setSessionSnapshot
  });

  const { retrySessionStart } = useSessionLifecycle({ gateway, acceptSnapshot, setNotice });

  useEffect(() => {
    if (phase !== "ready" || !structureComplete || listLoading || contentComplete || contentError) return;
    if (mentionsOpen) { void loadContentIndex(); return; }
    const ids: string[] = [];
    for (const note of allNotes) if (note.id && noteNeedsBodyTitle(note, typeDescriptors)) ids.push(note.id);
    if (ids.length) void indexController.hydrate(ids);
  }, [allNotes, mentionsOpen, contentComplete, contentError, indexController, listLoading, loadContentIndex, phase, structureComplete, typeDescriptors]);

  // The list's body matches and tag filters are the runtime's, asked again
  // whenever a record changes: record views carry no inline tags.
  const filterTag = noteFilter?.kind === "tag" ? noteFilter.value : undefined;
  useEffect(() => {
    if (phase !== "ready") return;
    const tags = parseSearchQuery(search).tags;
    bodySearch.search(bodySearchTerms(search), tags, collectionRevision, structureComplete, filterTag);
  }, [bodySearch, collectionRevision, search, filterTag, phase, structureComplete]);

  useEffect(() => {
    if (phase !== "ready" || !connectionSummary) return;
    void gateway.checkDirectAccess()
      .then(() => undefined)
      .catch(() => undefined);
  }, [connectionSummary?.collectionId, gateway, phase]);

  useCollectionWatch({ phase, index: indexController, files: fileController, assets: fileAssetStore,
    refreshDescription, setConnectionState, setConnectionIssue, setNotice });

  /** An edit in the editor: to the open new note, or to the active note's session. Routed when it happens, not when it rendered. */
  function editNote(change: Partial<Pick<Draft, "title" | "body">>) {
    const open = newNoteState.current.open;
    if (!open) return changeSessionDraft(noteSessions.current.active, change);
    else if (!mutationScope.current.isFrozen && canCreateNotes) {
      editNewNote(open, change);
      // Writing in the body is what first saves a note; a refused create waits for a deliberate retry.
      if (change.body !== undefined && !newNoteWrites.current.has(open)) void writeNewNote(open);
    }
  }

  /** An edit to a saved note, from whichever pane shows it. */
  function changeSessionDraft(session: NoteSession | undefined, change: Partial<Pick<Draft, "title" | "body">> | string) {
    if (!session || savedNoteReadOnly(session)) return false;
    try {
      if (typeof change === "string") session.setBody(change);
      else session.edit({ ...session.draft, ...change });
    } catch (error) {
      if (isMdbaseError(error, "cancelled")) return false;
      if (!isSessionBudgetRefusal(error)) throw error;
      setNotice(gatewayError(error));
      return false;
    }
    if (!session.remoteDocument) session.error = undefined;
    if (session === noteSessions.current.active) {
      setDraft(session.draft);
      setSaveState(session.saveState);
    }
    touchSession(session);
  }

  async function resolveConflict(keep: "mine" | "theirs") {
    const session = noteSessions.current.active;
    const seen = session?.remoteDocument;
    if (!session || !seen || savedNoteReadOnly(session)) return;
    try {
      const text = session.markdown;
      try { session.resolve(keep); }
      catch (error) {
        // An automatic save can still be checking the note. It sent nothing, so
        // the choice waits for it, and stands only for the version it was made on.
        if (!(isMdbaseError(error) && error.reason === "record_recovery_required") || session.snapshot.recovery) throw error;
        await session.save();
        if (noteSessions.current.active !== session || savedNoteReadOnly(session) || session.remoteDocument?.revision !== seen.revision ||
          (keep === "theirs" && session.markdown !== text)) return;
        session.resolve(keep);
      }
    } catch (error) { setNotice(gatewayError(error)); return; }
    if (keep === "theirs") {
      setNotice(t`Loaded the latest version.`, "success");
    } else {
      session.error = undefined;
      setNotice(undefined);
      touchSession(session);
      void session.save();
    }
  }

  function navigateToNote(path: string, options: NoteNavigationOptions = {}) {
    setRequestedPassage(options.passage && { path, passage: options.passage });
    const focusEditor = !options.keepList && (!matchMedia("(pointer: coarse)").matches || Boolean(globalThis.document.querySelector(".app-shell[data-keyboard]")));
    setEditorAutoFocus(focusEditor);
    closeNewNote();
    const generation = ++navigationGeneration.current;
    setNoteOpenFailure(undefined);
    const active = noteSessions.current.active;
    if (active?.path === path && (!options.recordId || active.snapshot.record.id === options.recordId) && !noteLoading && !selectedCollectionFile) {
      setPendingNotePath(undefined);
      if (!options.keepList) {
        setMobilePane("editor");
        if (focusEditor) requestAnimationFrame(focusPaneEditor);
      }
      if (options.historyIndex !== undefined) recordNoteNavigation(path, options.historyIndex);
      return;
    }

    setPendingNotePath(path);
    void openNote(path, options).then((opened) => {
      if (generation !== navigationGeneration.current) return;
      if (!opened) setPendingNotePath(undefined);
      else if (focusEditor) requestAnimationFrame(() => {
        // The list can request the same note whose editor just mounted behind it.
        const { activeElement, body } = globalThis.document;
        if (generation === navigationGeneration.current && (activeElement === body || activeElement?.closest(".note-scroll"))) focusPaneEditor();
      });
    });
  }

  /** Puts the caret in the focused pane's editor. */
  function focusPaneEditor() {
    globalThis.document.querySelector<HTMLElement>(".editor-pane[data-focused] .code-editor-writer .cm-content")?.focus();
  }

  /** Abandons the note being opened, if any: a read that arrives later is not shown. */
  function cancelNoteNavigation() {
    setRequestedPassage(undefined);
    navigationGeneration.current += 1;
    setNoteLoading(false);
    setNoteOpenFailure(undefined);
    setPendingNotePath(undefined);
  }

  function navigateToFile(file: CollectionFile) {
    if (finishPanelBefore(() => navigateToFile(file))) return;
    cancelNoteNavigation();

    closeNewNote();
    closeSidePanels();
    setSelectedCollectionFile(file);
    setMobilePane("editor");
    setNotice(undefined);
  }

  const heardPopState = useRef(mobileHistoryPopped);
  useEffect(() => { heardPopState.current = mobileHistoryPopped; });
  /** The browser's Back or Forward arrived at another of the phone's panes, or at another note in the editor. */
  function mobileHistoryPopped(event: PopStateEvent) {
    const state: unknown = event.state;
    if (!isMobileHistoryState(state) || finishPanelBefore(() => mobileHistoryPopped(event))) return;
    setSurface(state.surface);
    setMobilePane(state.pane);
    if (state.surface === "notes" && state.pane === "notes") focusNoteList();
    closeSidePanels();
    const tab = activeTab(latestWorkspace.current);
    const path = state.visit?.tab === tab.id && state.visit.index !== tab.history.index ? tab.history.paths[state.visit.index] : undefined;
    if (path !== undefined) navigateToNote(path, { historyIndex: state.visit!.index });
  }

  function navigateNoteHistory(direction: -1 | 1) {
    const step = historyStep(activeTab(latestWorkspace.current).history, direction);
    if (step) navigateToNote(step.path, { historyIndex: step.index });
  }

  /** Puts away whatever the editor shows, for a tab with no note in it. */
  function showNoNote() {
    if (finishPanelBefore(() => showNoNote())) return;
    cancelNoteNavigation();

    closeNewNote();
    noteSessions.current.deactivate();
    setDocument(undefined);
    setDraft(undefined);
    setSelectedCollectionFile(undefined);
  }

  /** Changes the tabs or panes, and shows what the focused pane's active tab holds if that changed. A file
   * open in a pane stays there while another pane has the focus. */
  function changeTabs(change: (current: Workspace) => Workspace, passage?: NotePassage) {
    if (finishPanelBefore(() => changeTabs(change, passage))) return;
    const previous = latestWorkspace.current;
    changeWorkspace(change);
    tabsChanged(previous, latestWorkspace.current, passage);
  }

  /** Shows what the focused pane's active tab holds after the tabs or panes changed, here or in the
   * panel workspace (a tab clicked, dragged or closed there). */
  function tabsChanged(previous: Workspace, next: Workspace, passage?: NotePassage) {
    const leaving = activeTab(previous), arriving = activeTab(next);
    const paneChanged = !focusedPane(previous).tabs.some((tab) => tab.id === arriving.id);
    const restored = leaving.id !== arriving.id && paneChanged ? backgroundFiles[arriving.id] : undefined;
    // Only the active tab of a pane without the focus keeps a file; the pane the focus leaves hands its own over.
    const behind = new Set(next.panes.filter((_, index) => index !== next.focused).map((pane) => pane.active));
    setBackgroundFiles((current) => {
      const held = Object.entries(current).filter(([tab]) => behind.has(tab));
      const handed = leaving.id !== arriving.id && paneChanged && selectedCollectionFile && behind.has(leaving.id);
      if (!handed && held.length === Object.keys(current).length) return current;
      return { ...Object.fromEntries(held), ...(handed ? { [leaving.id]: selectedCollectionFile } : {}) };
    });
    if (leaving.id === arriving.id) return;
    const path = tabNote(arriving);
    const cached = path ? noteSessions.current.get(path) : undefined;
    // A pane that gains the focus shows its own note, never another pane's while its own loads.
    if (!path || paneChanged && (!cached || cached.deleted)) showNoNote();
    if (path) navigateToNote(path, { historyIndex: arriving.history.index, keepList: paneChanged, passage });
    if (restored) setSelectedCollectionFile(restored);
  }

  function switchTab(tab: NoteTab) {
    changeTabs((current) => selectTab(current, tab.id));
  }

  function closeNoteTab(tab: NoteTab) {
    changeTabs((current) => closeTab(current, tab.id));
  }

  // A tab clicked, dragged or closed in the panel workspace changes it there; the editor follows.
  const heardTabChange = useRef(tabsChanged);
  useEffect(() => { heardTabChange.current = tabsChanged; });
  useEffect(() => onUserChange((previous, next) => heardTabChange.current(previous, next)), [onUserChange]);
  // Tabs show once there is more than one, or more than one pane. A phone shows the focused pane alone.
  const tabsShown = !mobileLayout && (workspace.panes.length > 1 || workspace.panes[0]!.tabs.length > 1);
  const panelLayout = useMemo(() => ({ compactBelow: mobileLayout ? Number.MAX_SAFE_INTEGER : 0, compactHeaderHeight: 0, headerHeight: tabsShown ? 37 : 0 }), [mobileLayout, tabsShown]);

  /** Phones show one note at a time, so a note asked for in a new tab opens in place there. */
  function openInNewTab(path: string, passage?: NotePassage) {
    if (mobileLayout) {
      navigateToNote(path, { passage });
      return;
    }
    changeTabs((current) => openTab(current, path), passage);
  }

  /** Opens a note in the next pane, splitting the editor if it has one pane, and focuses it. */
  function openNoteBeside(path: string, passage?: NotePassage) {
    if (mobileLayout) {
      navigateToNote(path, { passage });
      return;
    }
    changeTabs((current) => openBeside(current, path), passage);
  }

  /** A click or the keyboard reaching a pane gives it the focus. */
  function focusEditorPane(index: number) {
    if (index !== latestWorkspace.current.focused) changeTabs((current) => focusPane(current, index));
  }

  /** Splits the given (or focused) pane right or down onto `path` (or its active note). */
  function splitEditorPane(direction: SplitDirection, paneId?: string, path?: string) {
    if (mobileLayout) return;
    changeTabs((current) => {
      const target = (paneId ? current.panes.find((pane) => pane.id === paneId) : undefined) ?? focusedPane(current);
      return splitPane(current, direction, path ?? tabNote(paneTab(target)), target.id);
    });
  }

  /** Tabs and panes are for notes, on screens wide enough to show them. */
  function tabCommands(): Partial<Record<CommandId, () => void>> {
    if (surface !== "notes" || mobileLayout) return {};
    const { panes, focused } = latestWorkspace.current;
    const splitTo = (direction: SplitDirection) => () => splitEditorPane(direction);
    return {
      "new-tab": () => { setShortcutsOpen(false); palette.current?.show("tab"); },
      ...(panes[focused]!.tabs.length > 1 || panes.length > 1 ? { "close-tab": () => closeNoteTab(activeTab(latestWorkspace.current)) } : {}),
      ...(panes[focused]!.tabs.length > 1 ? {
        "next-tab": () => switchTab(adjacentTab(latestWorkspace.current, 1)),
        "previous-tab": () => switchTab(adjacentTab(latestWorkspace.current, -1))
      } : {}),
      "split-right": splitTo("right"),
      "split-down": splitTo("down"),
      ...(panes.length > 1 ? {
        "focus-other-pane": () => {
          focusEditorPane(nextPane(latestWorkspace.current));
          requestAnimationFrame(focusPaneEditor);
        },
        "close-pane": () => changeTabs((current) => closePane(current, current.focused))
      } : {})
    };
  }

  // This device reopens the collection's tabs where they stood. Leaving a collection clears its
  // description with its tabs, so the empty tabs that follow are not saved over them.
  const collectionDescribed = Boolean(description);
  useEffect(() => {
    if (collectionDescribed) saveWorkspace(mutationScope.current.token().collectionId!, workspace);
  }, [collectionDescribed, workspace]);

  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if ([...noteSessions.current.values()].some((session) => session.windowWriting)
          || newNoteState.current.notes.some(newNoteStarted)
          || typeCreating
          || Boolean(typeDocument && typeSource !== typeDocument.document)) {
        event.preventDefault();
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [typeCreating, typeDocument, typeSource]);

  // A note left with something in it is written as soon as it can be; a refused create waits for a retry.
  useEffect(() => {
    for (const note of newNotes.notes) {
      if (note.id !== newNotes.open && !newNoteWrites.current.has(note.id)) void writeNewNote(note.id);
    }
  }, [newNotes]);

  const getSearchIndex = useMemo(() => {
    // Browsing recent notes and invoking commands need no search index.
    let index: ReturnType<IncrementalNoteSearchIndex["build"]> | undefined;
    return () => index ??= searchIndexCache.current.build(allNotes, typeDescriptors);
  }, [allNotes, typeDescriptors, i18n.locale]);
  const searchedResults = useMemo(() => {
    return deferredSearch.trim() ? searchNoteResults(getSearchIndex(), deferredSearch, undefined, undefined, bodySearch) : undefined;
  }, [bodySearch, bodySearchState.matchesVersion, deferredSearch, getSearchIndex, i18n.locale]);
  // Leading body matches show an excerpt, so their text is read when the page lacks it.
  useEffect(() => {
    if (searchedResults) bodySearch.readTexts(searchedResults.slice(0, EXCERPT_READS).filter((result) => result.context.kind === "body").map((result) => result.note));
  }, [bodySearch, searchedResults]);
  const searchedNotes = useMemo(() => searchedResults
    ? searchedResults.map((result) => result.note)
    : allNotes, [allNotes, searchedResults, i18n.locale]);
  const searchContexts = useMemo(() => new Map(
    searchedResults?.map((result) => [result.note.path, result]) ?? []
  ), [searchedResults, i18n.locale]);
  const searchPassage = (path: string) => searchContexts.get(path)?.context.kind === "body" ? { query: deferredSearch } : undefined;
  const taggedPaths = noteFilter?.kind === "tag" ? bodySearch.tagged(noteFilter.value) : undefined;
  const visibleNotes = useMemo(() => {
    if (!noteFilter) return searchedNotes;
    if (noteFilter.kind === "folder") {
      const prefix = `${noteFilter.value}/`;
      return searchedNotes.filter((note) => note.path === noteFilter.value || note.path.startsWith(prefix));
    }
    if (noteFilter.kind === "tag") return taggedPaths ? searchedNotes.filter((note) => taggedPaths.has(note.path)) : [];
    return searchedNotes.filter((note) => noteHasType(note, noteFilter.value));
  }, [taggedPaths, noteFilter, searchedNotes, i18n.locale]);
  const getSortFields = useMemo(() => {
    let fields: ReturnType<typeof sortableFields> | undefined;
    return () => fields ??= sortableFields(visibleNotes, typeDescriptors);
  }, [visibleNotes, typeDescriptors, i18n.locale]);
  const noteSort = useMemo(() => resolveNoteSort(noteSortPreference, getSortFields), [getSortFields, noteSortPreference]);
  const chooseNoteSort = useCallback((preference: NoteSortPreference) => {
    setNoteSortPreference(preference);
    if (description) saveNoteSort(description.collectionId, preference);
  }, [description?.collectionId]);
  const { visibleFiles, entries: browserEntries } = useCollectionBrowserEntries(
    visibleNotes, fileInventory.files, noteFilter, deferredSearch, noteSort, typeDescriptors);
  const visibleBrowserEntries = useMemo(() => {
    const pins = new Set(!deferredSearch.trim() && !noteFilter ? pinnedPaths : []);
    return pins.size ? [...browserEntries.filter((entry) => entry.kind === "note" && pins.has(entry.path)), ...browserEntries.filter((entry) => entry.kind !== "note" || !pins.has(entry.path))] : browserEntries;
  }, [browserEntries, deferredSearch, noteFilter, pinnedPaths]);
  const visibleNoteIds = useMemo(() => {
    const ids = new Map<string, string | undefined>();
    for (const entry of visibleBrowserEntries) if (entry.kind === "note") ids.set(entry.path, entry.note.id);
    return ids;
  }, [visibleBrowserEntries]);
  const noteOrder = useMemo(() => [...visibleNoteIds.keys()], [visibleNoteIds]);
  const listSelection = useMemo(() => selectedCollectionFile || openNew ? { paths: [] } : selection ? { ...selection, paths: selection.paths.filter((path) => visibleNoteIds.has(path)) } : { paths: selectedPath && visibleNoteIds.has(selectedPath) ? [selectedPath] : [], anchor: selectedPath, focus: selectedPath }, [openNew, selectedCollectionFile, selectedPath, selection, visibleNoteIds, i18n.locale]);
  // Selection mode ends with its selection: after a bulk action, or when the last note is deselected.
  const selectionEmpty = listSelection.paths.length === 0;
  useEffect(() => { if (selectionEmpty) setSelectingNotes(false); }, [selectionEmpty]);
  const selectionFields = useMemo(() => {
    if (listSelection.paths.length < 2 && !selectingNotes) return [];
    const paths = new Set(listSelection.paths);
    return bulkFields(allNotes.filter((note) => paths.has(note.path)), typeDescriptors);
  }, [allNotes, listSelection.paths, selectingNotes, typeDescriptors, i18n.locale]);
  const linkTypeNames = useMemo(() => description?.types.map((type) => type.name) ?? [], [description, i18n.locale]);
  const getLinkOptions = useMemo(() => {
    let options: ReturnType<typeof linkSuggestions> | undefined;
    return () => options ??= linkSuggestions(allNotes, linkTypeNames, typeDescriptors);
  }, [allNotes, linkTypeNames, typeDescriptors, i18n.locale]);
  const getTakenPaths = useMemo(() => {
    let occupied: Set<string> | undefined;
    return () => occupied ??= occupiedPaths([...allNotes.map((note) => note.path), ...fileInventory.files.map((file) => file.path)]);
  }, [allNotes, fileInventory.files]);
  const mentionTitle = draft?.title ?? (document ? noteTitle(document, typeDescriptors) : "");
  const mentionInput = useMemo(() => ({ notes: allNotes, path: selectedPath, title: mentionTitle, types: typeDescriptors, locale: i18n.locale }),
    [allNotes, selectedPath, mentionTitle, typeDescriptors, i18n.locale]);
  const deferredMentions = useDeferredValue(mentionInput);
  const mentions = useMemo(() => deferredMentions.path && deferredMentions.path === selectedPath
    ? unlinkedMentions(deferredMentions.notes, deferredMentions.path, deferredMentions.title, deferredMentions.types)
    : [], [deferredMentions, selectedPath]);
  const noteComments = useNoteComments({ gateway, description, notes: allNotes, path: document?.path, draft, markdown: renderedSession?.markdown, indexController, surface: {
    panelOpen: inspector === "comments", openPanel: () => showInspector("comments"),
    canWrite: canCreateNotes && !noteReadOnly && surface === "notes" && !openNew && !selectedCollectionFile,
    selection: () => activeEditorSelection(paneDocumentId(focusedPane(latestWorkspace.current), noteSessions.current.active?.editorSessionKey)),
    sessionFor: path => noteSessions.current.get(path),
    applyBody: (body, against) => !!renderedSession && renderedSession.markdown === against &&
      changeSessionDraft(renderedSession, { body }) !== false
  } });
  // What every link property and link suggestion of this collection works with.
  const linking: RecordLinking = {
    getSuggestions: getLinkOptions,
    types: typeDescriptors,
    recentPaths,
    onOpen: (path) => navigateToNote(path),
    ...(canCreateNotes && !mutationsFrozen ? { onCreate: createLinkedRecord } : {})
  };
  const focusMode = preferences.focusMode && surface === "notes" && Boolean(document || openNew) && !selectedCollectionFile;

  function finishPanelBefore(proceed: () => void) {
    const edits = noteSessions.current.active?.propertyEdits;
    if (!edits?.dirty || !edits.finish) return false;
    void edits.finish().then(ok => { if (ok) proceed(); });
    return true;
  }

  function confirmDiscardPanelInput() {
    return new Promise<boolean>(resolve => setConfirmation({
      title: t`Discard unsaved text`, body: null, confirmLabel: t`Discard changes`,
      initialFocus: "cancel", onConfirm: () => resolve(true), onDismiss: () => resolve(false)
    }));
  }
  function closeSidePanels() { setInspector(undefined); setMentionsOpen(false); }
  function endRename() { setRenamePlan(undefined); clearRenameRequest(); }
  /** Shows an inspector panel beside the note; `toggle` closes the one already showing. */
  function showInspector(kind: InspectorKind, toggle = false) {
    if (finishPanelBefore(() => showInspector(kind, toggle))) return;
    if (focusMode) toggleFocus();
    setMentionsOpen(false);
    setInspector((current) => toggle && current === kind ? undefined : kind);
  }
  function toggleFocus() {
    if (!finishPanelBefore(toggleFocus)) setPreferences(current => ({ ...current, focusMode: !current.focusMode }));
  }
  function switchTheme() {
    const current = loadThemePreference();
    const next = current === "system" ? "light" : current === "light" ? "dark" : "system";
    saveThemePreference(next);
  }

  const outsideWrites = useRef(new WeakMap<NoteSession, Promise<unknown>>());
  const runNoteOperation = useCallback(async <Result,>(
    session: NoteSession | undefined,
    activity: NoteActivity,
    operation: (token: CollectionScopeToken) => Promise<Result>
  ): Promise<Result> => {
    if (mutationScope.current.isFrozen) throw new Error(t`Collection mutations are temporarily disabled.`);
    const token = mutationScope.current.token();
    if (!session) return mutationScope.current.register(token, operation(token));
    const previous = outsideWrites.current.get(session);
    const run = async () => {
      if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
      if ((activity === "moving" || activity === "renaming") && session.awaitingChoice)
        throw new Error(t`Recover unsaved edits before moving this note.`);
      if (activity === "deleting") session.assertDecided();
      session.activity = activity;
      session.activityDetail = undefined;
      touchSession(session);
      try {
        return await operation(token);
      } finally {
        if (session.activity === activity) session.activity = undefined;
        session.activityDetail = undefined;
        if (mutationScope.current.isCurrent(token)) touchSession(session);
      }
    };
    const work = previous ? previous.then(run, run) : run();
    outsideWrites.current.set(session, work);
    return mutationScope.current.register(token, work.finally(() => {
      if (outsideWrites.current.get(session) === work) outsideWrites.current.delete(session);
    }));
  }, [touchSession]);

  const { recoveryMessage, togglePin, renameNote, duplicateNote, linkUnlinkedMention, applyBulkProperties, deleteSelectedNotes,
    onMoveNotes, requestRename, performRename, cancelRename, saveProperties, saveRecordSource, restoreVersion,
    validateNote, requestDelete, undoRecovery, pendingRenameRecovery,
    bulkBusy, recoveryAction, setRecoveryAction, recoveryBusy, setRecoveryBusy, linkingMention,
    clearRenameRequest, resetNoteActions } = useNoteActions({
    gateway, mutationScope, noteSessions, indexController, allNotes, files: fileInventory.files,
    noteOrder,
    typeDescriptors, document, pathDraft, canCreateNotes, canEditNotes, canRenameNotes, canDeleteNotes,
    runNoteOperation, syncAfterWrite, touchSession, updateNoteSummary,
    openNote, navigateToNote, changeWorkspace, remapPin, setPin, pinnedPaths, onRestore: setArrivingNotePath,
    clearSelection: () => { setSelection(undefined); setBulkPropertyKind(undefined); },
    focusNoteList,
    setDocument, setDraft, setPathDraft, editingPath, setEditingPath, setRenamePlan, setRecentPaths, setNotice
  });
  const recoveryToastId = useMemo(() => `recovery:${recoveryAction?.kind === "pin" ? recoveryAction.id : crypto.randomUUID()}`, [recoveryAction]);

  const requestTypeAccess = connectionSummary?.role !== "viewer" && connectionSummary?.missingCapabilities?.includes("definitions.manage")
    ? () => void connectCollection() : undefined;

  async function connectCollection() {
    setNotice(undefined);
    try { await authorizeCollection("selected"); } catch (error) { setNotice(gatewayError(error)); }
  }

  async function connectFromConnectScreen() {
    setNotice(undefined);
    try {
      const snapshot = gateway.sessionSnapshot();
      if (snapshot.status === "unavailable"
        || (snapshot.status === "ready" && missingCoreCapabilities(snapshot.connection).length > 0)) {
        await authorizeCollection("selected");
      }
      else await authorizeCollection("choose");
    } catch (error) {
      setNotice(gatewayError(error));
    }
  }

  async function requestDirectAccess() {
    setDirectAccessBusy(true);
    setNotice(undefined);
    try {
      const connection = await gateway.requestDirectAccess();
      if (connection?.directAccess === "available") {
        setNotice(t`mdbase editor can now use mdbase on this computer.`, "success");
      } else if (connection?.directAccess === "denied") {
        setNotice(t`Local network access is blocked in this browser. Allow it in the site settings, then try again.`);
      } else if (connection?.directAccess === "unavailable") {
        setNotice(t`mdbase could not be reached on this computer. Editing will continue through mdbase.`);
      }
    } catch (error) {
      setNotice(gatewayError(error));
    } finally {
      setDirectAccessBusy(false);
    }
  }

  async function flushCollectionWork(finishScheduled = true) {
    // A create owns its open and the transfer of later typing. Its lease may
    // only enter the store while the collection is draining.
    await mutationScope.current.drain();
    await Promise.all([...noteSessions.current.values()].map(async session => {
      if (!(finishScheduled && session.saveDue) && !session.windowWriting) return;
      if (session.propertyEdits.dirty) throw new Error(t`Recover the unsaved edits in this note before changing it.`);
      let result;
      do { result = await session.save(); } while (finishScheduled && result.ok && session.saveDue);
      if (session.windowWriting) {
        if (!result.ok) throw new MdbaseError(result.problem);
        throw new Error(t`Unsaved edits cannot be backed up in this browser. Keep this tab open until saving finishes.`);
      }
    }));
    await mutationScope.current.drain();
  }

  function clearCollectionWorkspace() {
    collectionEpoch.current += 1; startGeneration.current += 1;
    indexController.reset();
    bodySearch.reset();
    fileController.reset();
    fileAssetStore.reset();
    attachments.reset();
    searchIndexCache.current.clear();
    navigationGeneration.current += 1;
    documentGeneration.current += 1;
    noteSessions.current.clear();
    opening.current.clear();
    coveredPath.current = undefined;
    changeWorkspace(() => emptyWorkspace());
    linkCreations.current.clear();
    linkCreationIds.current.clear();
    typeDescriptorsRef.current = emptyTypeDescriptors;
    workspaceCollectionId.current = undefined;
    setDescription(undefined);
    setDocument(undefined);
    setDraft(undefined);
    setRequestedPassage(undefined);
    setPendingNotePath(undefined);
    setNoteOpenFailure(undefined);
    setSelectedCollectionFile(undefined);
    setOpenFileAsset(undefined);
    setBackgroundFiles({});
    setBackgroundFailures({});
    newNoteWrites.current.clear();
    publishNewNotes({ notes: [] });
    closeSidePanels();
    setEditingPath(undefined);
    setPathDraft("");
    setMoveNotes(undefined);
    setSelection(undefined);
    setBulkPropertyKind(undefined);
    resetNoteActions();
    setOutlineOpen(false);
    setRenamePlan(undefined);
    palette.current?.close();
    setConfirmation(undefined);
    setPeekPath(undefined);
    setEditorAutoFocus(false);
    setSelectedTypeName(undefined);
    resetTypeLifecycle();
    setSaveState("saved");
    setSyncIssue(undefined);
    setNotice(undefined);
    setSearch("");
    setNoteFilter(undefined);
    setSurface(initialEditorSurface()); // Consume the URL after SDK authorization restoration.
    setMobilePane(initialEditorSurface() === "settings" ? "editor" : "notes");
  }

  async function openSavedCollection(collectionId: string) {
    setNotice(undefined);
    try {
      await transitionCollection(async () => {
        const selected = gateway.selectConnection(collectionId);
        if (missingCoreCapabilities(selected).length > 0) {
          await gateway.authorize("selected", { presentation: "popup" });
        }
      });
    } catch (error) { setNotice(gatewayError(error)); }
  }

  /** The shared switcher asks before leaving: unsaved type drafts and new notes that
   * could not be saved are confirmed, and switching drains saves and mutations first. Adding a collection
   * resolves inside the click so its Connect window keeps the gesture. */
  function beforeCollectionLeave(intent: LeaveIntent): boolean | Promise<boolean> {
    const panel = noteSessions.current.active?.propertyEdits;
    if (panel?.dirty && !panel.source && panel.finish) {
      return panel.finish().then(ok => ok && beforeCollectionLeave(intent));
    }
    const drain = intent === "switch" || intent === "choose_another" || intent === "sign_out";
    // Leaving writes a new note like any other way out of it; a create on its way is drained with the other writes.
    for (const note of newNoteState.current.notes) void writeNewNote(note.id);
    if (!drain && [...noteSessions.current.values()].some(session => session.windowWriting)) {
      setNotice(t`Recover the unsaved edits in this note before changing it.`);
      return false;
    }
    if (!drain && [...newNoteWrites.current.values()].some(write => write.status !== "failed")) {
      setNotice(t`Saving…`, "info");
      return false;
    }
    const unsavedNewNote = newNoteState.current.notes.some(note => {
      const write = newNoteWrites.current.get(note.id);
      return newNoteStarted(note) && (!write || write.status === "failed");
    });
    if (!typeDraftDirty() && !unsavedNewNote) return drain ? drainBeforeLeave(intent) : true;
    const copy = intent === "add"
      ? { title: t`Connect another collection?`, body: t`Unsaved type or creation changes will be discarded when the new collection opens. Note and property changes will finish saving first.`, confirmLabel: t`Continue` }
      : intent === "sign_out"
        ? { title: t`Sign out?`, body: t`Unsaved type or creation changes will be discarded.`, confirmLabel: t`Sign out` }
        : { title: t`Switch collections?`, body: unsavedNewNote
          ? t`The note that hasn’t been saved will be discarded. Saved note and property changes will finish first.`
          : t`Unsaved type definition changes will be discarded. Saved note and property changes will finish first.`, confirmLabel: t`Switch collection` };
    return new Promise<boolean>((resolve) => setConfirmation({
      title: copy.title,
      body: <p>{copy.body}</p>,
      confirmLabel: copy.confirmLabel,
      onConfirm: () => { resolve(drain ? drainBeforeLeave(intent) : true); },
      onDismiss: () => resolve(false)
    }));
  }

  async function drainBeforeLeave(intent: LeaveIntent): Promise<boolean> {
    mutationScope.current.freeze();
    setMutationsFrozen(true);
    try {
      await flushCollectionWork(intent !== "sign_out");
      return true;
    } catch (error) {
      setNotice(gatewayError(error));
      return false;
    } finally {
      mutationScope.current.unfreeze();
      setMutationsFrozen(false);
    }
  }

  /** New note, with its type chosen first. A collection without types has nothing to choose. */
  function chooseNewNoteType() {
    if (!typeDescriptors.length) { openNewNote(); return; }
    if (!canCreateNotes) { setNotice(t`This application does not have permission to make that change.`); return; }
    setShortcutsOpen(false);
    palette.current?.show("new-note");
  }

  function openNewNoteInFolder(folder: string) {
    openNewNote(newNoteContext({ kind: "folder", value: folder }, typeDescriptors));
  }

  function openCollectionSwitcher() {
    if (layout.collectionCollapsed) setLayout((current) => ({ ...current, collectionCollapsed: false }));
    requestAnimationFrame(() => window.document.querySelector<HTMLButtonElement>(".collection-rail .mdbase-collections-trigger")?.click());
  }

  /** Opens a new note in the editor. Nothing is written until it has something to keep. */
  function openNewNote(context: NewNoteContext = newNoteContext(noteFilter, typeDescriptors)) {
    if (!canCreateNotes) { setNotice(t`This application does not have permission to make that change.`); return; }
    if (mutationScope.current.isFrozen) return;
    // The list stays where the note will appear: on its folder when that exists, and never on a type it is not.
    const listed = noteFilter?.kind === "folder" ? noteFilter.value : undefined;
    if (context.folder !== undefined && context.folder !== listed) {
      if (allNotes.some((note) => note.path.startsWith(`${context.folder}/`))) setNoteFilter({ kind: "folder", value: context.folder });
      // A folder with nothing in it yet has no list of its own; one above it will show the note.
      else if (listed === undefined || !context.folder.startsWith(`${listed}/`)) setNoteFilter(undefined);
    } else if (noteFilter?.kind === "type" && noteFilter.value !== context.type) setNoteFilter(undefined);
    setSearch("");
    showNewNote(beginNewNote(context, typeDescriptors));
  }

  /** The type picker's choice: the list's folder or tag still applies, the type is the one chosen. */
  function openNewNoteOfType(type?: string) {
    const { type: _suggested, ...context } = newNoteContext(noteFilter, typeDescriptors);
    openNewNote(type ? { ...context, type } : context);
  }

  /** Shows a new note, or one left as a draft, in the editor. */
  function showNewNote(note: NewNote) {
    if (finishPanelBefore(() => showNewNote(note))) return;
    if (newNoteState.current.open !== note.id) {
      closeNewNote();
      cancelNoteNavigation();
      setSelectedCollectionFile(undefined);
      setNotice(undefined);

      setSurface("notes");
      closeSidePanels();
      setOutlineOpen(false);
      endRename();
      const held = newNoteState.current.notes;
      publishNewNotes({ notes: held.includes(note) ? held : [...held, note], open: note.id });
      // A note that already has its title starts in the body.
      setEditorAutoFocus(Boolean(note.title.trim()));
    }
    setMobilePane("editor");
    // One that arrives with its title, from a search that found nothing, is written at once.
    if (!newNoteWrites.current.has(note.id)) void writeNewNote(note.id);
  }

  // A capture link or the share sheet starts a new note once the collection and its first note have loaded.
  // What it carries comes from another page or app, so nothing is written until the person agrees.
  useEffect(() => {
    if (phase !== "ready" || !description || noteLoading) return;
    const capture = takeQuickCapture();
    if (!capture) return;
    if (capture === "too_long") { setNotice(t`What was shared is too long to create a note from. Paste it into a new note instead.`); return; }
    if (capture.title === undefined && capture.body === undefined) { openNewNote(); return; }
    // The whole text, not an excerpt: the person sees everything the note will hold.
    setConfirmation({
      title: t`Create a note from what was shared?`,
      body: <>
        {capture.title && <p><strong>{capture.title}</strong></p>}
        {capture.body && <pre className="capture-preview" role="region" tabIndex={0} aria-label={t`Shared text`}>{capture.body}</pre>}
      </>,
      confirmLabel: t`Create note`,
      onConfirm: () => openNewNote({ ...newNoteContext(noteFilter, typeDescriptors), ...capture })
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once the collection is ready; the capture is consumed from the URL
  }, [phase, description, noteLoading]);

  function editNewNote(id: string, change: Partial<NewNote>) {
    if (newNoteWrites.current.get(id)?.status === "importing") return;
    const state = newNoteState.current;
    const note = state.notes.find((candidate) => candidate.id === id);
    const next = note && changedNewNote(note, change);
    if (next && next !== note) publishNewNotes({ ...state, notes: state.notes.map((candidate) => candidate === note ? next : candidate) });
  }

  function discardNewNote(id: string) {
    const note = newNoteState.current.notes.find((candidate) => candidate.id === id);
    if (!note) return;
    const discard = () => {
      const { notes, open } = newNoteState.current;
      newNoteWrites.current.delete(id);
      publishNewNotes({ notes: notes.filter((candidate) => candidate.id !== id), ...(open && open !== id ? { open } : {}) });
      if (open === id) focusNoteList();
    };
    if (!newNoteStarted(note)) { discard(); return; }
    setConfirmation({
      title: t`Discard this note?`,
      body: newNoteWrites.current.get(id)?.landed ? <p><Trans>Discard unsaved text</Trans></p> : <p><Trans>The unfinished note hasn’t been created.</Trans></p>,
      confirmLabel: t`Discard note`,
      tone: "danger",
      onConfirm: discard
    });
  }

  /**
   * Writes a new note once it has something to keep and its type's required
   * fields are filled. Until the create answers, the note stays a new note and
   * keeps taking edits; they follow the create as an ordinary save.
   */
  async function writeNewNote(id: string) {
    const previousWrite = newNoteWrites.current.get(id);
    if (mutationScope.current.isFrozen || !canCreateNotes || (previousWrite && previousWrite.status !== "failed")) return;
    const find = () => newNoteState.current.notes.find((note) => note.id === id);
    const initial = find();
    if (!initial) return;
    const form = newNoteForm(initial.type, typeDescriptorsRef.current);
    if (!newNoteStarted(initial) || newNoteBlocker(initial, form)) return;
    const token = mutationScope.current.token();
    const occupied = new Set(getTakenPaths());
    // A retry replays the submitted create, even after the watch has indexed its path.
    const write = previousWrite ?? { status: "saving" as const, sent: initial, input: newNoteInput(initial, form, occupied) };
    if (write.status === "failed") setNotice(undefined);
    write.status = "saving";
    newNoteWrites.current.set(id, write);
    setSessionTick((value) => value + 1);
    const finish = async () => {
      for (let attempt = 1; !write.landed; attempt += 1) {
        try {
          write.landed = await gateway.create(write.input);
          break;
        } catch (error) {
          if (!mutationScope.current.owns(token)) return;
          if (attempt >= 5 || !(error instanceof OccupiedCreatePath)) throw error;
          // Only a definite path refusal permits trying another name.
          const holder = await gateway.read(write.input.path).catch(() => undefined);
          if (!mutationScope.current.owns(token)) return;
          if (!holder || holder.id === id) throw error;
          updateNoteSummary(holder);
          occupied.add(write.input.path.toLocaleLowerCase());
          write.sent = find() ?? write.sent;
          write.input = newNoteInput(write.sent, form, occupied);
        }
      }
      if (!mutationScope.current.owns(token)) return;
      let { landed: created, sent: submitted, input: original } = write;
      indexController.create(summaryFromDocument(created));
      setArrivingNotePath(created.path);
      const persistBuffered = async (latest: NewNote) => {
        const next = newNoteInput(latest, form, occupied);
        const patch = frontmatterPatch(original.properties, next.properties);
        created = await gateway.update(created, { body: createdBody(next), patch });
        if (!mutationScope.current.owns(token)) return;
        submitted = latest;
        original = next;
        write.landed = created;
        write.sent = submitted;
        write.input = original;
      };
      while (newNoteState.current.open !== id) {
        const latest = find();
        if (!latest || latest === submitted) {
          const state = newNoteState.current;
          publishNewNotes({ ...state, notes: state.notes.filter(note => note.id !== id) });
          return;
        }
        await persistBuffered(latest);
        if (!mutationScope.current.owns(token)) return;
      }
      const openCreated = async (draft?: ImportedNoteDraft) => {
        try { return await createSession(created.path, id, draft); }
        catch (error) {
          throw new Error(t`“${created.path}” was created, but could not be opened. ${gatewayError(error)}`);
        }
      };
      let session = await openCreated();
      while (!await session.waitForRoom()) {
        if (!mutationScope.current.owns(token)) return;
        const buffered = find();
        if (buffered && buffered !== submitted) await persistBuffered(buffered);
        if (!mutationScope.current.owns(token)) return;
        if (noteSessions.current.byId(id) === session) noteSessions.current.delete(session);
        session = await openCreated();
      }
      if (!mutationScope.current.owns(token)) return;
      const latest = find();
      if (latest && latest !== submitted) {
        const next = newNoteInput(latest, form, occupied);
        const body = createdBody(next);
        const baseBody = createdBody(original);
        const fields = frontmatterPatch(original.properties, next.properties);
        const opened = session.snapshot.record;
        // Include newly typed fields: a peer may already have set a previously absent title.
        const createdFields = new Set([...Object.keys(created.frontmatter), ...Object.keys(fields)]);
        const sameFields = [...createdFields].every(key =>
          JSON.stringify(opened.frontmatter[key]) === JSON.stringify(created.frontmatter[key]));
        if ((session.roomEditor?.text?.toString() ?? opened.body) === baseBody && sameFields && !session.dirty && !session.reviewingDraft && !session.snapshot.recovery) {
          session.setBody(body);
          if (Object.keys(fields).length) session.patchFrontmatter(fields);
          session.reproject();
        } else {
          // Only a fresh SDK lease can import a draft. Keep the editor's copy
          // until the checkpoint contains precisely the writing we handed over.
          const keepForCopy = () => new Error(t`The note changed elsewhere. Copy your text before reopening it.`);
          if (!session.snapshot.checkpoint || session.dirty || session.reviewingDraft || session.snapshot.recovery) throw keepForCopy();
          write.status = "importing";
          setSessionTick(value => value + 1);
          noteSessions.current.delete(session);
          session = await openCreated({
            body, fields, baseBody, baseRevision: created.revision, baseFrontmatter: created.frontmatter as JsonObject
          });
          if (!mutationScope.current.owns(token)) return;
          const { checkpoint, frontmatter } = session.snapshot;
          if (!checkpoint?.stored || !checkpoint.needsReview || checkpoint.problem || checkpoint.baseRevision !== created.revision
            || session.snapshot.body !== body || Object.entries(fields).some(([key, value]) =>
              JSON.stringify(frontmatter[key]) !== JSON.stringify(value))) throw keepForCopy();
        }
      }
      const { notes, open } = newNoteState.current;
      publishNewNotes({ notes: notes.filter((note) => note.id !== id), ...(open && open !== id ? { open } : {}) });
      if (open !== id) return;
      // The editor the note was written in carries on as the saved note's editor.
      documentGeneration.current += 1;
      activateSession(session);
      recordNoteNavigation(session.document.path);
      // The saved note can take its title from a pasted heading or from the title input.
      if (globalThis.document.activeElement?.id !== paneIds(latestWorkspace.current.focused).title) void nameUntitledNote(session);
    };
    try {
      await mutationScope.current.register(token, finish());
    } catch (error) {
      if (!mutationScope.current.owns(token)) return;
      write.status = "failed";
      reportError({ code: "save_failed" });
      setNotice(write.landed ? gatewayError(error) : t`Couldn’t create “${write.input.path}”. ${gatewayError(error)}`);
    } finally {
      if (newNoteWrites.current.get(id) === write && write.status !== "failed") newNoteWrites.current.delete(id);
      setSessionTick((value) => value + 1);
    }
  }

  /** A note still on its placeholder file name takes its name from the first title it is given. */
  async function nameUntitledNote(session: NoteSession) {
    if (session.deleted || session.reviewingDraft || mutationScope.current.isFrozen || !canRenameNotes) return;
    const from = session.path, title = session.draft.title;
    const path = titledPath(from, title, getTakenPaths());
    if (!path) return;
    const token = mutationScope.current.token();
    try {
      const saved = await runNoteOperation(session, "saving", () => session.save());
      if (saved.ok && !saved.saved && mutationScope.current.isCurrent(token) && session.path === from && session.draft.title === title)
        await requestRename(path, session);
    } catch (error) {
      if (mutationScope.current.isCurrent(token)) setNotice(gatewayError(error));
    }
  }

  function copyFacet(value: string, label: string) {
    if (!navigator.clipboard) { setNotice(t`Couldn’t copy ${label}.`); return; }
    void navigator.clipboard.writeText(value)
      .then(() => setNotice(t`Copied ${label}.`, "success"))
      .catch(() => setNotice(t`Couldn’t copy ${label}.`));
  }

  /**
   * Makes a record to link to without leaving the note the link is written in.
   * One that needs only its name is written and linked at once. One whose type
   * requires more opens a short form beside the link, and is linked when that
   * form is submitted.
   */
  function createLinkedRecord(typeName: string | undefined, title: string, creation: LinkCreation) {
    if (mutationScope.current.isFrozen || !canCreateNotes) return;
    const types = typeDescriptorsRef.current;
    const note = beginNewNote({ ...(typeName ? { type: typeName } : {}), title }, types);
    const form = newNoteForm(note.type, types);
    // A required number or checkbox starts filled in (0, off), which nobody chose: the form shows it.
    if (!form.required.length && !newNoteBlocker(note, form)) creation.link(writeLinkedRecord(note));
    else if (!quickCreate) setQuickCreate({ note, creation });
    else {
      // One form at a time: a link inside the form is to a record that exists, or one that needs only a name.
      const typeLabel = typeDisplayName(note.type ?? "");
      setNotice(t`${typeLabel} notes need more than a name. Create one from New note, then link to it.`);
    }
  }

  /** Writes `note` in the background and says where it will be, so the link to it can be written first. */
  function writeLinkedRecord(note: NewNote): NewLinkTarget {
    const occupied = new Set(getTakenPaths());
    for (const path of linkCreations.current) occupied.add(path.toLocaleLowerCase());
    const input = newNoteInput(note, newNoteForm(note.type, typeDescriptorsRef.current), occupied);
    linkCreations.current.add(input.path);
    const token = mutationScope.current.token();
    void mutationScope.current.register(token, gateway.create(input)).then((created) => {
      if (mutationScope.current.isCurrent(token)) indexController.create(summaryFromDocument(created));
    }).catch((error: unknown) => {
      if (mutationScope.current.isCurrent(token)) setNotice(t`Couldn’t create “${input.path}”. ${gatewayError(error)}`);
    }).finally(() => {
      if (mutationScope.current.isCurrent(token)) linkCreations.current.delete(input.path);
    });
    return { path: input.path, title: input.title };
  }

  function closeQuickCreate(refocus: boolean) {
    if (refocus) quickCreate?.creation.restoreFocus();
    setQuickCreate(undefined);
  }

  /** The form's record, linked where the form was opened from, unless that place has gone meanwhile. */
  function submitQuickCreate(note: NewNote) {
    const creation = quickCreate?.creation;
    setQuickCreate(undefined);
    if (!creation?.anchor() || mutationScope.current.isFrozen || !canCreateNotes) return;
    creation.link(writeLinkedRecord(note));
    creation.restoreFocus();
  }

  function createLinkedNote(target: string, label: string | undefined, format: "wikilink" | "markdown") {
    if (mutationScope.current.isFrozen || !canCreateNotes) return;
    const open = newNoteState.current.notes.find((note) => note.id === newNoteState.current.open);
    const sourcePath = open ? newNotePath(open, newNoteForm(open.type, typeDescriptors), getTakenPaths()) : noteSessions.current.active?.document.path;
    const linked = unresolvedNoteTarget(target, label, sourcePath, format);
    if (!linked) {
      setNotice(t`That link does not point to a Markdown note that can be created.`);
      return;
    }
    if (linkCreations.current.has(linked.path)) return;
    linkCreations.current.add(linked.path);
    cancelNoteNavigation();
    const navigation = navigationGeneration.current;

    setPendingNotePath(linked.path);
    setNotice(undefined);
    const token = mutationScope.current.token();
    let id = linkCreationIds.current.get(linked.path);
    if (!id) linkCreationIds.current.set(linked.path, id = crypto.randomUUID());
    void mutationScope.current.register(token, gateway.create({
      id,
      title: linked.title,
      body: "",
      path: linked.path,
      properties: {}
    })).then(async (created) => {
      if (linkCreationIds.current.get(linked.path) === id) linkCreationIds.current.delete(linked.path);
      if (!mutationScope.current.isCurrent(token)) return;
      indexController.create(summaryFromDocument(created));
      // Creation still belongs to the collection, but only the latest navigation
      // may adopt its result. A slow create must not replace a later choice.
      if (navigation !== navigationGeneration.current) return;
      documentGeneration.current += 1;
      setMobilePane("editor");
      await openNote(created.path);
    }).catch(async (error) => {
      if (!mutationScope.current.isCurrent(token)) return;
      if (navigation !== navigationGeneration.current) {
        setNotice(t`Couldn’t create “${linked.path}”. ${gatewayError(error)}`);
        return;
      }
      const opened = await openNote(linked.path);
      if (!opened && navigation === navigationGeneration.current) setNotice(gatewayError(error));
    }).finally(() => {
      if (!mutationScope.current.isCurrent(token)) return;
      linkCreations.current.delete(linked.path);
      if (navigation === navigationGeneration.current) setPendingNotePath((current) => current === linked.path ? undefined : current);
    });
  }

  async function planFolderChange(from: string, to: string): Promise<FolderChangePlan> {
    if (mutationScope.current.isFrozen || !canRenameNotes) throw new Error(t`Moving notes is not available with this collection’s current access.`);
    if (!folderInventoryReady) {
      throw new Error(t`Wait for the complete note and attachment index before changing a folder.`);
    }
    const token = mutationScope.current.token();
    const moves = folderChangeMoves(from, to, allNotes, fileInventory.files.map((file) => file.path));
    return mutationScope.current.register(token, (async () => {
      let referenceCount = 0;
      const warnings = new Set<string>();
      for (const move of moves) {
        const session = noteSessions.current.byId(move.id);
        const preview = await runNoteOperation(session, "moving", () => gateway.preflightRename({ path: move.from, id: move.id }, move.to));
        if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
        referenceCount += preview.operation.referencesAffected?.length ?? preview.affectedPaths.length;
        preview.warnings.forEach((warning) => warnings.add(warning));
      }
      return { from, to, moves, referenceCount, warnings: [...warnings], ...token };
    })());
  }

  async function changeFolder(plan: FolderChangePlan, onProgress: (progress: FolderChangeProgress) => void): Promise<FolderChangeResult> {
    const token = mutationScope.current.token();
    if (mutationScope.current.isFrozen || !canRenameNotes || token.epoch !== plan.epoch || token.collectionId !== plan.collectionId) {
      throw new Error(t`The collection changed. Review the folder change again.`);
    }
    if (!folderInventoryReady) {
      throw new Error(t`The note or attachment index is refreshing. Wait for it to finish, then review the folder change again.`);
    }
    const latestMoves = folderChangeMoves(plan.from, plan.to, allNotes, fileInventory.files.map((file) => file.path));
    if (JSON.stringify(latestMoves) !== JSON.stringify(plan.moves)) throw new Error(t`The folder’s notes changed. Review the folder change again.`);
    setChangingFolder(true);
    return mutationScope.current.register(token, (async () => {
      const result: FolderChangeResult = { moved: 0, failures: [] };
      for (const [index, move] of plan.moves.entries()) {
        if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
        onProgress({ completed: index, total: plan.moves.length, path: move.from });
        try {
          const session = noteSessions.current.byId(move.id);
          const note = { path: move.from, id: move.id };
          const renamed = await runNoteOperation(session, "renaming", () => {
            return gateway.rename(note, move.to, true, {
              onProgress: (progress) => {
                if (mutationScope.current.isCurrent(token)) onProgress({ completed: index, total: plan.moves.length, path: move.from,
                  detail: progress.completedUnits === undefined ? undefined : t`${progress.completedUnits} changes applied` });
              }
            });
          });
          if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
          if (session) await syncAfterWrite(session);
          else {
            updateNoteSummary(renamed, move.from);
            setRecentPaths(current => rememberRecentPath(forgetRecentPath(current, move.from), renamed.path));
            changeWorkspace(current => renameInWorkspace(current, move.from, renamed.path));
            remapPin(move.from, renamed.path);
          }
          result.moved += 1;
        } catch (error) {
          if (!mutationScope.current.isCurrent(token)) throw error;
          result.failures.push({ path: move.from, message: gatewayError(error) });
          // An uncertain mutation must be recovered before issuing more writes.
          if (pendingNoteRequestId(error)) {
            result.failures.at(-1)!.message += t` The move may still be applying; recover the pending operation before retrying.`;
            result.failures.push(...plan.moves.slice(index + 1).map((remaining) => ({ path: remaining.from, message: t`Not attempted because an earlier move needs recovery.` })));
            break;
          }
        }
        onProgress({ completed: index + 1, total: plan.moves.length, path: move.from });
      }
      const warnings: string[] = [];
      try { await loadIndex(); } catch (error) { warnings.push(t`Folder changes were applied, but refreshing the index failed. ${gatewayError(error)}`); }
      if (warnings.length) result.warnings = warnings;
      if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
      if (noteFilter?.kind === "folder" && result.moved > 0) setNoteFilter({ kind: "folder", value: result.failures.length ? plan.from : plan.to });
      return result;
    })()).finally(() => setChangingFolder(false));
  }

  function menuCommand(id: CommandId, icon: ReactNode, run: () => void, disabled = false, label?: string, shortcutCommandId?: CommandId): ActionMenuItem {
    const entry = command(id, run, label);
    const chord = entry.shortcut ?? (shortcutCommandId ? commandShortcuts(shortcutCommandId)[0] : undefined);
    const shortcut = chord ? shortcutLabel(chord) : undefined;
    return { label: entry.label, icon, onSelect: entry.run, disabled, ...(shortcutCommandId && shortcut ? { shortcut } : {}), title: shortcut ? `${entry.label} · ${shortcut}` : undefined };
  }
  function setPin(path: string, pinned: boolean) { updatePins(current => pinned ? [...new Set([...current, path])] : current.filter(value => value !== path)); }
  function remapPin(from: string, to: string) {
    updatePins(current => [...new Set(current.map(path => path === from ? to : path))]);
    setRecoveryAction(current => current?.kind === "pin" && current.path === from ? { ...current, path: to } : current);
  }
  function updatePins(update: (paths: string[]) => string[]) {
    if (!description) return;
    setPinnedPaths((current) => {
      const next = update(current);
      savePinnedNotes(description.collectionId, next);
      return next;
    });
  }
  function discardNewNoteItem(id: string, disabled: boolean): ActionMenuItem {
    return { label: t`Discard note`, icon: <Trash2 aria-hidden="true" />, onSelect: () => discardNewNote(id), disabled, tone: "danger", separatorBefore: true };
  }

  function selectedLocations(paths: string[]): NoteLocation[] {
    return paths.map(path => ({ path, id: visibleNoteIds.get(path) }));
  }

  function recordActions(path: string, id?: string) {
    // Only a connected SDK collection has an identity another app can use.
    if (!collectionSwitcher || syncState === "unsynced" || !description || !id || !validId(id) || !validId(description.collectionId)) return;
    const types = document?.id === id ? document.types : notesByPath(allNotes).get(path)?.types;
    const manuscript = description.contracts.some(contract => contract.id === "dev.mdbase.writer.manuscript"
      && ["1.0.0-beta.2", "1.0.0-beta.3"].includes(contract.version)
      && contract.implementations.some(binding => types?.includes(binding.typeName)));
    const link = { collection: description.collectionId, id, manuscript };
    const origin = connectServerUrl();
    return {
      "copy-record-link": () => copyFacet(recordUrl(origin, link), t`record link`),
      "open-with": () => { window.open(recordUrl(origin, link, true), "_blank", "noopener,noreferrer"); }
    };
  }

  function noteActions(path: string, renameLabel?: string, id = visibleNoteIds.get(path)): ActionMenuItem[] {
    const actions = recordActions(path, id);
    return [
      menuCommand("rename", <Pencil aria-hidden="true" />, () => void renameNote(path, id), mutationsFrozen || !canRenameNotes, renameLabel),
      menuCommand("move", <Folder aria-hidden="true" />, () => setMoveNotes([{ path, id }]), mutationsFrozen || !canRenameNotes),
      menuCommand("duplicate", <Copy aria-hidden="true" />, () => void duplicateNote(path, id), mutationsFrozen || !canCreateNotes),
      ...(actions ? [
        { ...menuCommand("open-with", <Browsers aria-hidden="true" />, actions["open-with"]), separatorBefore: true },
        menuCommand("copy-record-link", <Link2 aria-hidden="true" />, actions["copy-record-link"])
      ] : []),
      menuCommand("copy-link", <Link2 aria-hidden="true" />, () => copyFacet(`[[${path.replace(/\.md$/i, "")}]]`, t`note link`)),
      menuCommand("copy-path", <Copy aria-hidden="true" />, () => copyFacet(path, t`note path`)),
      menuCommand(pinnedPaths.includes(path) ? "unpin" : "pin", <Pin aria-hidden="true" />, () => togglePin(path)),
      { ...menuCommand("delete", <Trash2 aria-hidden="true" />, () => void requestDelete(path, id), mutationsFrozen || !canDeleteNotes || bulkBusy), tone: "danger" }
    ];
  }
  function openBulkProperty(kind: BulkPropertyChange["kind"]) {
    setBulkPropertyKind(kind);
    setLayout((current) => ({ ...current, listCollapsed: false }));
    setMobilePane("notes");
    if (focusMode) toggleFocus();
  }
  function bulkActions(paths: string[]): ActionMenuItem[] {
    const disabled = mutationsFrozen || bulkBusy || recoveryBusy;
    return [
      menuCommand("move-selected", <Folder aria-hidden="true" />, () => setMoveNotes(selectedLocations(paths)), disabled || !canRenameNotes),
      menuCommand("add-tag", <Tag aria-hidden="true" />, () => openBulkProperty("add-tag"), disabled || !canEditNotes),
      menuCommand("remove-tag", <Tag aria-hidden="true" />, () => openBulkProperty("remove-tag"), disabled || !canEditNotes),
      menuCommand("set-property", <Pencil aria-hidden="true" />, () => openBulkProperty("property"), disabled || !canEditNotes || !selectionFields.some((field) => field.shared)),
      { ...menuCommand("delete-selected", <Trash2 aria-hidden="true" />, () => void deleteSelectedNotes(paths), disabled || !canDeleteNotes), tone: "danger" }
    ];
  }

  const recoverPendingNote = (requestId: string) => recoverPendingNoteOperation(requestId, {
    busy: recoveryBusy, scope: mutationScope.current, sessions: noteSessions.current, gateway,
    save: async session => { await session.sync(); }, rename: pendingRenameRecovery,
    resumeRename: async (...args) => { await performRename(...args); }, refresh: refreshChangedNote, reload: loadIndex,
    setBusy: setRecoveryBusy, onError: (message) => setNotice(message)
  });

  function cancelActiveMutation() {
    noteSessions.current.active?.mutationController?.abort("Cancelled in mdbase editor");
  }

  function selectType(name: string) {
    if (name === selectedTypeName && typeDocument?.name === name && !typeLoading) {
      setTypeWorkspace("definition");
      setMobilePane("editor");
      return;
    }
    const select = () => {
      setTypeWorkspace("definition");
      setSelectedTypeName(name);
      setMobilePane("editor");
      void loadTypeSource(name);
    };
    if (!typeDraftDirty()) {
      select();
      return;
    }
    setConfirmation({
      title: t`Discard type changes?`,
      body: <p><Trans>Your unsaved changes to this type definition won’t be kept.</Trans></p>,
      confirmLabel: t`Discard changes`,
      tone: "danger",
      onConfirm: select
    });
  }

  function beginTypeCreate() {
    if (!canManageTypes) { setNotice(t`This application does not have permission to make that change.`); return; }
    const begin = () => {
      setTypeWorkspace("definition");
      setSelectedTypeName(undefined);
      beginTypeLifecycleCreate(NEW_TYPE_SOURCE);
      setMobilePane("editor");
    };
    if (!typeDraftDirty()) {
      begin();
      return;
    }
    setConfirmation({
      title: t`Discard type changes?`,
      body: <p><Trans>Your unsaved changes to this type definition won’t be kept.</Trans></p>,
      confirmLabel: t`Discard changes`,
      tone: "danger",
      onConfirm: begin
    });
  }

  function openTypePacks() {
    setTypeWorkspace("packs");
    setMobilePane("editor");
  }

  function cancelTypeCreate() {
    if (typeDraftDirty()) {
      setConfirmation({
        title: t`Discard this type?`,
        body: <p><Trans>The new type definition hasn’t been saved.</Trans></p>,
        confirmLabel: t`Discard type`,
        tone: "danger",
        onConfirm: finishCancelTypeCreate
      });
      return;
    }
    finishCancelTypeCreate();
  }

  function finishCancelTypeCreate() {
    const next = description?.types[0]?.name;
    if (next) {
      setSelectedTypeName(next);
      void loadTypeSource(next);
    } else {
      clearTypeLifecycle();
      setMobilePane("notes");
    }
  }

  async function installCatalogPack(pack: ContractCatalogPack) {
    if (!canInstallTypes) { setNotice(t`This application does not have permission to make that change.`); return; }
    await reviewCatalogPackInstallation(pack, gateway, {
      installedTypeNames: description?.types.map(({ name }) => name) ?? [],
      confirm: (confirmation) => setConfirmation(confirmation),
      refreshDescription: async () => refreshDescription().then((next) => {
        if (!next) throw new Error(t`Collection changed before the type pack finished.`); return next;
      }),
      isTypeDraftDirty: typeDraftDirty,
      openType: async (name) => {
        setTypeWorkspace("definition");
        setSelectedTypeName(name);
        setMobilePane("editor");
        await loadTypeSource(name);
      },
      notify: setNotice,
      onError: (error) => setTypeError(gatewayError(error))
    });
  }

  function typeDraftDirty() {
    return typeCreating || Boolean(typeDocument && typeSource !== typeDocument.document);
  }

  function selectSurface(next: Surface) {
    if (finishPanelBefore(() => selectSurface(next))) return;
    setPeekPath(undefined);
    cancelNoteNavigation();

    setSurface(next);
    closeSidePanels();
    endRename();
    if (next === "notes") focusNoteList();
    else setMobilePane(next === "settings" ? "editor" : "notes");
    if (next === "types" && !typeCreating) {
      const name = selectedTypeName ?? description?.types[0]?.name;
      if (name && (typeDocument?.name !== name || !typeSource)) {
        setSelectedTypeName(name);
        void loadTypeSource(name);
      }
    }
  }

  function focusNoteList() {
    setEditorAutoFocus(false);
    setLayout((current) => ({ ...current, listCollapsed: false }));
    if (mobileLayout && isMobileHistoryState(history.state) && history.state.surface === "notes" && history.state.pane === "editor") {
      history.go(-(history.state.depth ?? 1));
      return;
    }
    setMobilePane("notes");
    requestAnimationFrame(() => globalThis.document.querySelector<HTMLElement>(".note-scroll")?.focus({ preventScroll: true }));
  }

  function closePeek() { setPeekPath(undefined); setSelection(undefined); }
  function returnToMobilePane(fallback: MobilePane) {
    if (mobileLayout && isMobileHistoryState(history.state)) {
      history.back();
      return;
    }
    setMobilePane(fallback);
  }

  async function forgetConnection(collectionId: string) {
    const active = connectionSummary?.collectionId === collectionId;
    try {
      if (active) await transitionCollection(() => gateway.forgetConnection(collectionId));
      else await gateway.forgetConnection(collectionId);
      setNotice(undefined);
    } catch (error) { setNotice(gatewayError(error)); }
  }

  function requestForgetConnection(connection: ConnectionSummary, displayName?: string) {
    const name = displayName ?? connection.displayName ?? t`this collection`;
    setConfirmation({
      title: t`Forget “${name}” from this browser?`,
      body: <p><Trans>This removes the saved connection from this browser. It does not delete the collection or its files, and it does not revoke mdbase editor’s access in mdbase connect.</Trans></p>,
      confirmLabel: t`Forget from this browser`,
      tone: "danger",
      onConfirm: () => forgetConnection(connection.collectionId)
    });
  }

  const requestForgetCurrentCollection = () => { if (connectionSummary) requestForgetConnection(connectionSummary, description?.displayName); };

  // Native shortcuts must see the committed selection before the first key
  // after navigation, rather than the previous render's passive effect.
  useLayoutEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      globalThis.document.querySelector<HTMLElement>(".app-shell")?.setAttribute("data-keyboard", "true");
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key === "Control" || event.key === "Meta" || event.key === "Alt" || event.key === "Shift") return;
      // Settings is recording a new shortcut from this key.
      if (event.target instanceof Element && event.target.closest("[data-shortcut-recorder]")) return;
      const modifier = event.metaKey || event.ctrlKey;
      const key = event.key.toLocaleLowerCase();
      const typing = event.target instanceof HTMLElement && (event.target.isContentEditable
        || Boolean(event.target.closest("input, textarea, select, [role='textbox'], [contenteditable='true']")));
      const pending = shortcutPrefix.current;
      const prefix = !typing && pending && event.timeStamp - pending.at < 1000 ? pending.key : "";
      shortcutPrefix.current = undefined;
      if (event.key === "Escape" && (palette.current?.open || shortcutsOpen)) {
        event.preventDefault();
        palette.current?.close(); setShortcutsOpen(false);
        return;
      }
      // The unshifted command chord belongs to link insertion in the note body.
      const writing = event.target instanceof Element && event.target.closest(".code-editor-writer .cm-content");
      const commands = matchesCommandShortcut("command-palette", event) && (!writing || event.shiftKey);
      if (commands || matchesCommandShortcut("quick-open", event)) {
        event.preventDefault();
        setShortcutsOpen(false);
        palette.current?.show(commands ? "commands" : "notes");
        return;
      }
      if (palette.current?.open || shortcutsOpen) return;
      if (phase !== "ready") return;
      if (!typing && surface === "notes" && liveUndo && !liveUndo.busy
          && event.target instanceof Element && event.target.closest(".note-scroll")
          && matchesCommandShortcut("undo", event)) {
        event.preventDefault();
        liveUndo.onAction();
        return;
      }
      // Escape puts away a new note nothing was written in, from its title or its body.
      if (event.key === "Escape" && openNew && !newNoteStarted(openNew) && surface === "notes"
          && event.target instanceof Element && event.target.closest(".editor-pane")
          && !event.target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')
          && !globalThis.document.querySelector(".cm-panels, .cm-tooltip")
          && !(preferences.vim && event.target.closest(".cm-content"))) {
        event.preventDefault();
        closeNewNote();
        focusNoteList();
        return;
      }
      if (event.key === "Escape" && !preferences.vim && !focusMode
          && event.target instanceof Element && event.target.closest(".code-editor-writer .cm-content")
          && !event.target.closest('[role="dialog"], [role="alertdialog"], [role="menu"]')
          && !globalThis.document.querySelector(".cm-panels, .cm-tooltip")) {
        event.preventDefault();
        focusNoteList();
        return;
      }
      // Keys without a modifier are text inside fields; chords work everywhere.
      const chord = modifier || event.altKey;
      if ((!typing || chord) && !(event.target instanceof Element && event.target.closest('[role="dialog"], [role="alertdialog"], [role="menu"]'))) {
        const navigation = buildEditorCommands({
          notes: () => selectSurface("notes"),
          types: () => selectSurface("types"),
          settings: () => selectSurface("settings"),
          "focus-search": () => { selectSurface("notes"); requestAnimationFrame(() => globalThis.document.querySelector<HTMLInputElement>(".search-field input")?.focus()); },
          ...tabCommands()
        }).find(entry => matchesCommandShortcut(entry.id as CommandId, event, prefix));
        if (navigation) { event.preventDefault(); navigation.run(); return; }
        if (!typing && !chord && !event.shiftKey && sequencePrefixes().has(key)) { shortcutPrefix.current = { key, at: event.timeStamp }; return; }
      }
      if (event.key === "Escape" && focusMode && !(event.target instanceof Element && event.target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], .cm-panels, .cm-tooltip'))) {
        event.preventDefault();
        setPreferences((current) => ({ ...current, focusMode: false }));
        return;
      }
      if (matchesCommandShortcut("focus", event) && surface === "notes" && (document || openNew) && !selectedCollectionFile) {
        event.preventDefault();
        toggleFocus();
        return;
      }
      if (matchesCommandShortcut("rename", event) && (!typing || event.key === "F2") && (selectedPath || selectedCollectionFile) && surface === "notes" && !openNew
          && !(event.target instanceof Element && event.target.closest('#note-path, [role="dialog"], [role="alertdialog"], [role="menu"]'))) {
        event.preventDefault();
        if (selectedCollectionFile) setNotice(t`Files can’t be renamed in the Editor.`, "info");
        else void renameNote(selectedPath!);
        return;
      }
      const pickType = matchesCommandShortcut("new-note-of-type", event);
      if ((matchesCommandShortcut("new-note", event) || pickType) && (!typing || modifier) && !(event.target instanceof Element && event.target.closest('[role="dialog"], [role="alertdialog"], [role="menu"]'))) {
        event.preventDefault();
        if (pickType) chooseNewNoteType();
        else openNewNote();
        return;
      }
      if (matchesCommandShortcut("toggle-list", event)) {
        event.preventDefault();
        setLayout((current) => ({ ...current, listCollapsed: !current.listCollapsed }));
        return;
      }
      if ((matchesCommandShortcut("history-back", event) || matchesCommandShortcut("history-forward", event))
          && surface === "notes") {
        event.preventDefault();
        navigateNoteHistory(matchesCommandShortcut("history-back", event) ? -1 : 1);
        return;
      }
      if ((matchesCommandShortcut("next-note", event) || matchesCommandShortcut("previous-note", event)) && surface === "notes") {
        event.preventDefault();
        const selectedIndex = visibleBrowserEntries.findIndex((entry) => entry.kind === "note"
          ? !selectedCollectionFile && entry.path === selectedPath
          : entry.path === selectedCollectionFile?.path);
        const direction = matchesCommandShortcut("next-note", event) ? 1 : -1;
        const fallback = direction > 0 ? 0 : visibleNotes.length - 1;
        const nextIndex = selectedIndex < 0
          ? fallback
          : Math.min(visibleBrowserEntries.length - 1, Math.max(0, selectedIndex + direction));
        const next = visibleBrowserEntries[nextIndex];
        if (next?.kind === "note") navigateToNote(next.path);
        else if (next) navigateToFile(next.file);
        return;
      }
      if (matchesCommandShortcut("shortcuts", event) && !typing) {
        event.preventDefault();
        palette.current?.close();
        setShortcutsOpen(true);
        return;
      }
      // A shortcut someone gave a command that has no built-in one runs it wherever the palette could.
      const custom = Object.keys(shortcuts).length && (!typing || chord) && !(event.target instanceof Element && event.target.closest('[role="dialog"], [role="alertdialog"], [role="menu"]'))
        ? paletteCommands.current().find((entry) => isCommandId(entry.id) && !(commandDefinitions[entry.id] as CommandDefinition).shortcut && matchesCommandShortcut(entry.id, event))
        : undefined;
      if (custom) {
        event.preventDefault();
        custom.run();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [canCreateNotes, canRenameNotes, description, document, focusMode, newNotes, getTakenPaths, mobileLayout, mutationsFrozen, noteFilter, noteLoading, openNote, phase, preferences.vim, recoveryAction, recoveryBusy, selectedCollectionFile, selectedPath, shortcuts, shortcutsOpen, surface, visibleBrowserEntries]);
  const usable = phase === "ready" && Boolean(description);
  // First usable render: only now may the offline shell install and precache.
  useEffect(() => { if (usable) offlineShell.ready(); }, [usable]);
  const hasOpenNote = usable && surface === "notes" && Boolean(document);
  useEffect(() => {
    if (!hasOpenNote) return;
    const preload = () => { void noteProperties.preload().catch(() => {}); };
    // Keep the optional panel off the opening frame and ready for its first click.
    if (typeof window.requestIdleCallback === "function") {
      const idle = window.requestIdleCallback(preload, { timeout: 1000 });
      return () => window.cancelIdleCallback(idle);
    }
    const timer = window.setTimeout(preload, 200);
    return () => window.clearTimeout(timer);
  }, [hasOpenNote]);
  const dismissToast = useCallback((id: string) => {
    if (id === "notice") setNoticeState(undefined);
    else if (id === "note-sync") setSyncIssue(undefined);
    else if (id === "note-open") setNoteOpenFailure(undefined);
    else if (id === recoveryToastId) setRecoveryAction(undefined);
  }, [recoveryToastId]);
  // A queued attachment link belongs to the note it was uploaded for; leaving that note drops it.
  const shownEditorKey = openNew ? newNoteEditorKey(openNew) : document ? noteSessions.current.active?.editorSessionKey : undefined;
  useEffect(() => { attachments.keepInsertionFor(shownEditorKey); }, [shownEditorKey]);
  const confirmationDialog = confirmation && <ConfirmDialog open role="alertdialog" title={confirmation.title}
    pendingLabel={t`Working…`}
    confirmLabel={confirmation.confirmLabel}
    cancelLabel={confirmation.cancelLabel}
    tone={confirmation.tone}
    initialFocus={confirmation.initialFocus ?? (confirmation.tone === "danger" ? "cancel" : "confirm")}
    onConfirm={async () => { await confirmation.onConfirm(); confirmation.onDismiss?.(); setConfirmation(undefined); }}
    onClose={() => { confirmation.onDismiss?.(); setConfirmation(undefined); }}
  >{confirmation.body}</ConfirmDialog>;
  if (phase === "starting") return <OpeningScreen />;
  if (phase === "disconnected") return <>
    <ConnectScreen
      notice={sessionSnapshot.status === "start_failed"
        ? sessionSnapshot.problem.message
        : sessionSnapshot.status === "destroyed"
          ? t`This editor session has been closed. Reload the editor to start a new session.`
          : notice?.message}
      missingCapabilities={missingCoreCapabilities(connectionSummary)}
      connections={sessionSnapshot.connections}
      onConnect={() => void (sessionSnapshot.status === "start_failed"
        ? retrySessionStart()
        : connectFromConnectScreen())}
      actionLabel={sessionSnapshot.status === "start_failed" ? t`Retry opening editor` : undefined}
      hideSavedConnections={sessionSnapshot.status === "start_failed"}
      fatal={sessionSnapshot.status === "destroyed"}
      onOpen={(collectionId) => void openSavedCollection(collectionId)}
      onForget={requestForgetConnection}
    />
    {confirmationDialog}
  </>;
  if (phase === "loading" || !description) return <OpeningScreen />;

  const selectedType = description.types.find((type) => type.name === selectedTypeName);
  const hasListPane = surface !== "settings";
  const inspectorOverlay = viewportWidth <= 1120;
  const editorMinimum = inspectorOverlay ? 320 : 380;
  const collectionLimit = inspectorOverlay ? 176 : COLLECTION_WIDTH.max;
  const listLimit = inspectorOverlay ? 278 : LIST_WIDTH.max;
  const preferredCollectionTrack = focusMode || layout.collectionCollapsed ? 0 : Math.min(layout.collectionWidth, collectionLimit);
  const preferredListTrack = hasListPane && !focusMode && !layout.listCollapsed ? Math.min(layout.listWidth, listLimit) : 0;
  const inspectorVisible = Boolean(inspector) && !focusMode && !openNew;
  const inspectorResizeMax = Math.max(INSPECTOR_WIDTH.min, Math.min(
    INSPECTOR_WIDTH.max,
    viewportWidth - editorMinimum - (inspectorOverlay ? 0 : preferredCollectionTrack + preferredListTrack)
  ));
  const inspectorTrack = Math.min(layout.inspectorWidth, inspectorResizeMax);
  const reservedInspectorWidth = inspectorVisible && !inspectorOverlay ? inspectorTrack : 0;
  const sidebarSpace = viewportWidth - editorMinimum - reservedInspectorWidth;
  const collectionResizeMax = Math.max(COLLECTION_WIDTH.min, Math.min(collectionLimit, sidebarSpace - preferredListTrack));
  const listResizeMax = Math.max(LIST_WIDTH.min, Math.min(listLimit, sidebarSpace - preferredCollectionTrack));
  const collectionTrack = Math.min(preferredCollectionTrack, collectionResizeMax);
  const listTrack = Math.min(preferredListTrack, listResizeMax);
  const activeRemoteDocument = noteSessions.current.active?.remoteDocument;
  const activeRemoteDraft = activeRemoteDocument && noteSessions.current.active?.saveState === "conflict" ? editableNote(activeRemoteDocument, typeDescriptors) : undefined;
  const activePendingRename = pendingRenameRecovery?.plan.session === noteSessions.current.active ? pendingRenameRecovery : undefined;
  const multipleSelected = surface === "notes" && listSelection.paths.length > 1;
  const newNoteTypes = [
    { id: "new-note:", name: t`General note`, type: undefined, detail: t`No type` },
    ...description.types.map((type) => ({ id: `new-note:${type.name}`, name: typeDisplayName(type.name), type: type.name, detail: type.description }))
  ];
  const willAskForAdd = !canAttachFiles && canCreateNotes && Boolean(gateway.requestAttachmentAccess) && Boolean(connectionSummary?.fileActions?.includes("list"));
  const canStartUpload = canAttachFiles || willAskForAdd;
  const attachFileAction = attachmentMenuItem(attachments, canAttachFiles, canStartUpload && !noteReadOnly);
  const uploadLabel = willAskForAdd ? t`Upload files (asks for access)…` : undefined;
  const uploadFolder = noteFilter?.kind === "folder" ? noteFilter.value : undefined;
  const canUploadDirectFiles = canStartUpload && !mutationsFrozen && !attachments.disabled;
  const activeToasts = buildToastItems({ notice, recoveryId: recoveryToastId, recoveryMessage, recoveryPending: recoveryAction?.kind === "delete" && recoveryAction.pending, recoveryBusy, onUndo: () => void undoRecovery(), hasPendingRename: Boolean(activePendingRename), onResumeRename: () => { if (activePendingRename) void performRename(activePendingRename.plan, activePendingRename.updateRefs, activePendingRename.requestId); } });
  const liveUndo = activeToasts.find(toast => toast.id === recoveryToastId)?.action;
  let commands: EditorCommand[] | undefined;
  const getPaletteCommands = () => {
    if (commands) return commands;
    const quickOpenCommands = buildEditorCommands({
      "new-note": canCreateNotes && !mutationsFrozen ? () => openNewNote() : undefined,
      "new-note-of-type": canCreateNotes && !mutationsFrozen && description.types.length > 0 ? chooseNewNoteType : undefined,
      "upload-files": canUploadDirectFiles && !attachments.upload ? () => attachments.pickFiles() : undefined,
      "new-note-in-folder": canCreateNotes && !mutationsFrozen ? () => openNewNoteInFolder(notePath?.split("/").slice(0, -1).join("/") ?? (noteFilter?.kind === "folder" ? noteFilter.value : "")) : undefined,
      "toggle-list": () => setLayout((current) => ({ ...current, listCollapsed: !current.listCollapsed })),
      shortcuts: () => setShortcutsOpen(true),
      vim: () => setPreferences((current) => ({ ...current, vim: !current.vim })),
      theme: switchTheme,
      types: () => selectSurface("types"),
      settings: () => selectSurface("settings"),
      notes: () => selectSurface("notes"),
      connect: () => { location.href = connectWorkspaceUrl(description.collectionId); },
      "switch-collection": collectionSwitcher ? openCollectionSwitcher : undefined,
      ...tabCommands(),
      ...(multipleSelected && !mutationsFrozen && !bulkBusy && !recoveryBusy ? {
        "move-selected": canRenameNotes ? () => setMoveNotes(selectedLocations(listSelection.paths)) : undefined,
        "delete-selected": canDeleteNotes ? () => void deleteSelectedNotes(listSelection.paths) : undefined,
        "add-tag": canEditNotes ? () => openBulkProperty("add-tag") : undefined,
        "remove-tag": canEditNotes ? () => openBulkProperty("remove-tag") : undefined,
        "set-property": canEditNotes && selectionFields.some((field) => field.shared) ? () => openBulkProperty("property") : undefined
      } : {}),
      ...(multipleSelected ? { "clear-selection": () => { setSelection({ ...listSelection, paths: [] }); setBulkPropertyKind(undefined); } } : {}),
      ...(document && draft && surface === "notes" && !openNew && !selectedCollectionFile ? {
        rename: canRenameNotes && !mutationsFrozen ? () => void renameNote(document.path, document.id) : undefined,
        "open-in-new-tab": mobileLayout ? undefined : () => openInNewTab(document.path),
        "open-beside": mobileLayout ? undefined : () => openNoteBeside(document.path),
        move: canRenameNotes && !mutationsFrozen && !multipleSelected ? () => setMoveNotes([document]) : undefined,
        duplicate: canCreateNotes && !mutationsFrozen ? () => void duplicateNote(document.path, document.id) : undefined,
        delete: canDeleteNotes && !mutationsFrozen && !bulkBusy && !multipleSelected ? () => void requestDelete(document.path, document.id) : undefined,
        ...recordActions(document.path, document.id),
        "copy-link": () => copyFacet(`[[${document.path.replace(/\.md$/i, "")}]]`, t`note link`),
        "copy-path": () => copyFacet(document.path, t`note path`),
        "attach-file": !attachFileAction.disabled ? attachFileAction.onSelect : undefined,
        ...(pinnedPaths.includes(document.path) ? { unpin: () => togglePin(document.path) } : { pin: () => togglePin(document.path) }),
        focus: toggleFocus,
        properties: () => showInspector("properties", true),
        comments: noteComments.available ? () => showInspector("comments", true) : undefined,
        "version-history": noteHistory ? () => showInspector("history", true) : undefined,
        comment: noteComments.canWrite ? noteComments.start : undefined,
        outline: () => setOutlineOpen((value) => !value),
        backlinks: () => { window.document.getElementById(paneIds(workspace.focused).backlinks)?.focus(); },
        "check-note": !mutationsFrozen ? () => void validateNote() : undefined
      } : {})
    }, { focus: focusMode ? t`Exit focus mode` : t`Focus mode`, "attach-file": attachFileAction.label, ...(uploadLabel && { "upload-files": uploadLabel }) }).concat(canCreateNotes && !mutationsFrozen ? newNoteTypes.slice(1).map(({ id, name, type, detail }) => ({
      id, label: t`New ${name}`, hint: detail, run: () => openNewNoteOfType(type)
    })) : [], noteViewCommands(chooseNoteSort, setNoteFilter, () => { setSearch(""); setNoteFilter(undefined); }, tagFacets, typeFacets, getSortFields()));
    const commandContext = multipleSelected ? t`Selected notes` : document && !openNew ? noteTitle(document, typeDescriptors) : undefined;
    const noteCommandIds = new Set(["rename", "open-in-new-tab", "open-beside", "move", "duplicate", "delete", "copy-link", "copy-record-link", "open-with", "copy-path", "attach-file", "pin", "unpin", "focus", "properties", "comments", "comment", "outline", "backlinks", "check-note", "move-selected", "delete-selected", "add-tag", "remove-tag", "set-property", "clear-selection"]);
    for (const entry of quickOpenCommands) if (noteCommandIds.has(entry.id)) entry.context = commandContext;
    if (liveUndo && !liveUndo.busy) quickOpenCommands.unshift({ ...command("undo", liveUndo.onAction, liveUndo.label), context: recoveryAction?.kind === "pin" ? recoveryAction.path : recoveryAction?.kind === "delete" ? noteTitle(recoveryAction.document, typeDescriptors) : recoveryMessage });
    return commands = quickOpenCommands;
  };
  paletteCommands.current = getPaletteCommands;
  const pendingNoteMutations = [...gateway.pendingNoteMutations(), ...Array.from(noteSessions.current.values())
    .flatMap(session => session.pendingRequestId ? [{ requestId: session.pendingRequestId }] : [])];
  const peekNote = peekPath === undefined ? undefined : notesByPath(allNotes).get(peekPath);
  const peekTitle = peekNote ? noteTitle(peekNote, typeDescriptors) : undefined;
  activeToasts.push(...pendingNoteToasts(pendingNoteMutations, activePendingRename?.requestId, recoveryBusy, recoverPendingNote));
  if (syncIssue) activeToasts.push({ id: "note-sync", message: syncIssue, tone: "error" });
  if (noteOpenFailure && document) activeToasts.push({
    id: "note-open", message: noteOpenFailure.message, tone: "error", sticky: true,
    action: { label: t`Retry note`, onAction: () => navigateToNote(noteOpenFailure.path, noteOpenFailure.options) }
  });
  const editorLeadingActions = layout.listCollapsed ? <>
    {layout.collectionCollapsed && <PaneControl pane="collections" label={t`Show collections sidebar`} visibility="show" onClick={() => setLayout((current) => ({ ...current, collectionCollapsed: false }))} />}
    <PaneControl pane="list" label={surface === "types" ? t`Show types sidebar` : t`Show notes sidebar`} visibility="show" onClick={() => setLayout((current) => ({ ...current, listCollapsed: false }))} />
  </> : undefined;
  const revealNoteTitle = () => {
    const title = window.document.getElementById(paneIds(workspace.focused).title);
    title?.closest(".cm-scroller")?.scrollTo({ top: 0 });
    title?.focus({ preventScroll: true });
  };
  const openNewForm = openNew && newNoteForm(openNew.type, typeDescriptors);
  const openNewWrite = openNew && newNoteWrites.current.get(openNew.id)?.status;
  /** What the editor pane shows: the open new note, or the active saved note. */
  const editing = openNew && openNewForm
    ? { key: newNoteEditorKey(openNew), path: newNoteWrites.current.get(openNew.id)?.input.path ?? newNotePath(openNew, openNewForm, getTakenPaths()), title: openNew.title, body: openNew.body }
    : renderedSession && document && draft ? { key: renderedSession.editorSessionKey, path: document.path, title: draft.title, body: draft.body } : undefined;
  /** A tab is named for its note; a pane's active one for whatever the pane shows instead, a file or a new note. */
  const tabLabel = (pane: Pane, tab: NoteTab): string => {
    const focused = pane === workspace.panes[workspace.focused];
    if (tab.id === pane.active && focused && selectedCollectionFile) return collectionFileTitle(selectedCollectionFile);
    if (tab.id === pane.active && focused && openNew) return openNew.title.trim() || t`New note`;
    const behind = tab.id === pane.active && !focused ? backgroundFile(pane) : undefined;
    if (behind) return collectionFileTitle(behind);
    const path = tabNote(tab);
    if (!path) return t`No note`;
    if (path === document?.path && draft?.title.trim()) return draft.title;
    const note = allNotes.find((candidate) => candidate.path === path);
    return note ? noteTitle(note, typeDescriptors) : path.split("/").at(-1)!.replace(/\.md$/i, "");
  };
  const notePathControl = openNew ? <p className={mobileLayout ? "mobile-note-path" : "note-path-pending"} title={editing!.path}><PathLabel path={editing!.path} /></p> : document && (editingPath ? <form onSubmit={(event) => { event.preventDefault(); void requestRename(); }} onKeyDown={(event) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    setEditingPath(undefined);
    setPathDraft(document.path);
    requestAnimationFrame(focusNoteList);
  }}>
    <label className="sr-only" htmlFor="note-path"><Trans>Markdown path</Trans></label>
    <input id="note-path" className="path-input" value={pathDraft} onChange={(event) => setPathDraft(event.target.value)} onBlur={() => void requestRename()} disabled={mutationsFrozen || !canRenameNotes} spellCheck="false" autoCapitalize="none" autoCorrect="off" autoFocus />
  </form> : mobileLayout ? <p className="mobile-note-path" title={document.path}><PathLabel path={document.path} /></p>
    : <button className="path-button" disabled={!canRenameNotes || mutationsFrozen} onClick={() => setEditingPath(document)} title={t`Rename Markdown path`} aria-label={document.path}><PathLabel path={document.path} /><Pencil aria-hidden="true" /></button>);
  // A new note says why it is not in the collection yet: nothing to keep, a required field, or a create that was refused.
  const noteSaveIndicator = openNew && openNewForm ? openNewWrite
    ? <SaveIndicator identity={editing!.key} state={openNewWrite === "failed" ? "error" : "saving"} retryLabel={newNoteWrites.current.get(openNew.id)?.landed ? t`Retry opening note` : undefined} onRetry={() => void writeNewNote(openNew.id)} />
    : <span className="note-unsaved" role="status">{newNoteBlocker(openNew, openNewForm) ?? t`Not saved yet`}</span>
    : <><CollectionSaveWarning /><SaveIndicator
    identity={noteSessions.current.active?.editorSessionKey ?? document?.path}
    onRetry={canEditNotes ? () => { void noteSessions.current.active?.save(); } : undefined}
    state={pendingNoteMutations.length > 0 ? "recovery" : saveState}
    savedOnDevice={document?.pendingSync === true}
    activity={noteSessions.current.active?.activity}
    detail={noteSessions.current.active?.activityDetail}
    onCancel={noteSessions.current.active?.mutationCancellable ? cancelActiveMutation : undefined}
  /></>;
  const panelTitle = (panel: { id: string }) => {
    const pane = workspace.panes.find((candidate) => candidate.tabs.some((tab) => tab.id === panel.id));
    return pane ? tabLabel(pane, pane.tabs.find((tab) => tab.id === panel.id)!) : "";
  };
  /** The note a pane without the focus shows: its active tab's, once read. */
  const backgroundSession = (pane: Pane) => {
    const path = tabNote(paneTab(pane));
    return path ? noteSessions.current.get(path) : undefined;
  };
  /** One editor pane, with the surface and the file its editor reads for itself. */
  const editorPane = (pane: Pane, index: number) => {
    const focused = index === workspace.focused;
    const session = focused ? undefined : backgroundSession(pane);
    return <PaneSurface key={pane.id} file={focused ? undefined : backgroundFile(pane)} assets={fileAssetStore} surface={{
      gateway, assets: fileAssetStore, owner: embedOwner, revision: collectionRevision, files: fileInventory.files, notes: allNotes, types: typeDescriptors,
      ...(focused ? { path: notePath, documentKey: shownEditorKey, source: noteBody }
        : { path: session?.document.path, documentKey: session?.editorSessionKey, source: session?.draft.body ?? "" })
    }}>{(around, backgroundAsset) => paneBody(pane, index, around, backgroundAsset)}</PaneSurface>;
  };
  /** The name of the file in the focused pane, when it shows one. */
  const filename = selectedCollectionFile && selectedFileAsset ? collectionFileTitle(selectedCollectionFile) : undefined;
  /** What a pane shows. The focused one shows the editor's note, file or new note; any other, its own tab's note or file. */
  const paneBody = (pane: Pane, index: number, around: NoteSurface, backgroundAsset: FileAssetSnapshot | undefined) => {
    const focused = index === workspace.focused;
    const session = focused ? noteSessions.current.active : backgroundSession(pane);
    const backgroundPath = focused ? undefined : tabNote(paneTab(pane));
    const backgroundFileShown = focused ? undefined : backgroundFile(pane);
    const ids = paneIds(index);
    const isNew = focused ? openNew : undefined;
    const { history } = paneTab(pane);
    const historyBackPath = historyStep(history, -1)?.path, historyForwardPath = historyStep(history, 1)?.path;
    const file = focused
      ? selectedCollectionFile && selectedFileAsset && { file: selectedCollectionFile, asset: selectedFileAsset }
      : backgroundFileShown && backgroundAsset && { file: backgroundFileShown, asset: backgroundAsset };
    const shown = focused ? editing : session && !session.deleted
      ? { key: session.editorSessionKey, path: session.document.path, title: session.draft.title, body: session.draft.body } : undefined;
    const backgroundFailure = backgroundPath === undefined ? undefined : backgroundFailures[backgroundPath];
    const loading = focused ? noteLoading : Boolean(backgroundPath && !session && backgroundFailure === undefined);
    const deletedElsewhere = !isNew && Boolean(session?.deletedElsewhere);
    const readOnly = isNew ? mutationsFrozen || !canCreateNotes || openNewWrite === "importing" : savedNoteReadOnly(session);
    const leadingActions = index === 0 ? editorLeadingActions : undefined;
    const panelActions = [
      ...(noteComments.available ? [menuCommand("comments", <ChatText aria-hidden="true" />, () => showInspector("comments"))] : []),
      ...(noteHistory ? [menuCommand("version-history", <ClockCounterClockwise aria-hidden="true" />, () => showInspector("history"))] : [])
    ];
    /** An edit reaches the note this pane shows, even one that arrives before the pane has the focus. */
    const editPane = (change: Partial<Pick<Draft, "title" | "body">>) => {
      if (focused) return editNote(change);
      else if (session) return changeSessionDraft(session, change);
    };
    // A click or the keyboard reaching a pane gives it the focus first, so what follows acts in it.
    return <div className="editor-slot" onPointerDownCapture={() => focusEditorPane(index)} onFocusCapture={() => focusEditorPane(index)}>
      {file ? <Suspense fallback={<PaneSkeleton label={t`Loading file viewer`} leadingActions={leadingActions} variant="canvas" />}><FileWorkspace
        file={file.file}
        gateway={gateway}
        asset={file.asset}
        background={!focused}
        leadingActions={leadingActions}
        onBack={() => returnToMobilePane("notes")}
        onRetry={() => void fileAssetStore.retry(file.file)}
      /></Suspense> : <section className="editor-pane" data-focused={focused || undefined}
        data-save-reason={isNew ? undefined : session?.saveReason}
        data-save-state={isNew ? "saved" : focused ? saveState : session?.saveState ?? "saved"}>
        {loading && !shown ? <NoteSkeleton leadingActions={leadingActions} /> : shown ? <>
          <header className="editor-bar mdbase-settle-host">
            <button className="mobile-back icon-button" aria-label={t`Back to notes`} onClick={() => { closeNewNote(); focusNoteList(); }}><ArrowLeft aria-hidden="true" /></button>
            {leadingActions}
            <div className="note-history" role="group" aria-label={t`Note history`}>
              <button
                className="icon-button"
                aria-label={t`Back in note history`}
                title={historyBackPath ? t`Back to ${historyBackPath} · Alt+Left` : t`No earlier note`}
                disabled={!historyBackPath}
                onClick={() => navigateNoteHistory(-1)}
              ><ArrowLeft aria-hidden="true" /></button>
              <button
                className="icon-button"
                aria-label={t`Forward in note history`}
                title={historyForwardPath ? t`Forward to ${historyForwardPath} · Alt+Right` : t`No later note`}
                disabled={!historyForwardPath}
                onClick={() => navigateNoteHistory(1)}
              ><ArrowRight aria-hidden="true" /></button>
            </div>
            <button className={`note-bar-title${!focused || noteTitleVisible ? "" : " is-shown"}`} title={t`Go to note title`} onClick={revealNoteTitle}>{shown.title || t`Untitled`}</button>
            {!mobileLayout && <div className="path-wrap">{focused ? notePathControl : <button className="path-button" disabled={!canRenameNotes || mutationsFrozen} onClick={() => setEditingPath({ id: session?.snapshot.record.id, path: shown.path })} title={t`Rename Markdown path`} aria-label={shown.path}><PathLabel path={shown.path} /><Pencil aria-hidden="true" /></button>}</div>}
            {!mobileLayout && focused && noteLoading && <span role="status" className="note-opening-status" title={pendingNotePath}><Trans>Opening “{pendingNotePath}”…</Trans></span>}
            {!mobileLayout && !isNew && !canEditNotes && <span className="connect-muted"><Trans>Read only</Trans></span>}
            {!mobileLayout && (focused ? noteSaveIndicator : session && <SaveIndicator identity={session.editorSessionKey} state={session.activity === "saving" ? "saving" : session.saveState}
              savedOnDevice={session.document.pendingSync === true} activity={session.activity} detail={session.activityDetail} />)}
            {/* Once work is saved only in this browser, the line above the workspace says so. */}
            {mobileLayout && shownConnection !== "connected" && shownConnection !== "unsynced" && <div className="mobile-connection">
              <ConnectionStatus state={shownConnection} issue={connectionIssue} onReconnect={retryConnection} />
            </div>}
            {!isNew && <button className={`icon-button${focused && inspector === "properties" ? " active" : ""}`} aria-label={t`Note properties`} aria-keyshortcuts="Enter Space" aria-pressed={focused && inspector === "properties"} onClick={() => showInspector("properties", true)}><Info aria-hidden="true" /></button>}
            {!mobileLayout && !isNew && noteComments.available && <button className={`icon-button panel-action comments-toggle${focused && inspector === "comments" ? " active" : ""}`} aria-label={t`Comments`} aria-keyshortcuts="Enter Space" aria-pressed={focused && inspector === "comments"} onClick={() => showInspector("comments", true)}><ChatText aria-hidden="true" />{focused && noteComments.openCount > 0 && <span className="comments-toggle-count">{noteComments.openCount}</span>}</button>}
            {!mobileLayout && !isNew && noteHistory && <button className={`icon-button panel-action${focused && inspector === "history" ? " active" : ""}`} aria-label={t`Version history`} aria-keyshortcuts="Enter Space" aria-pressed={focused && inspector === "history"} onClick={() => showInspector("history", true)}><ClockCounterClockwise aria-hidden="true" /></button>}
            {!mobileLayout && !isNew && <button className="icon-button split-action" aria-label={commandDefinitions["split-right"].label} title={commandDefinitions["split-right"].label} onClick={() => splitEditorPane("right", pane.id, shown.path)}><SplitHorizontal aria-hidden="true" /></button>}
            {!mobileLayout && !isNew && <button className="icon-button split-action" aria-label={commandDefinitions["split-down"].label} title={commandDefinitions["split-down"].label} onClick={() => splitEditorPane("down", pane.id, shown.path)}><SplitVertical aria-hidden="true" /></button>}
            {focused && focusMode && <button className="mdbase-button is-tertiary focus-exit" onClick={toggleFocus}><Trans>Exit focus mode</Trans></button>}
            {mobileLayout && canCreateNotes && <button className="icon-button" aria-label={t`New note`} aria-keyshortcuts="C Control+Shift+N Meta+Shift+N" disabled={mutationsFrozen} onClick={() => openNewNote()}><FilePlus2 aria-hidden="true" /></button>}
            <div className="note-actions">
              {/* The pane takes the focus before the click arrives, so its button is the menu's by then. */}
              <button {...(focused ? noteMenu.triggerProps : {})} className="icon-button" aria-label={t`More note actions`} aria-keyshortcuts="Enter Space ArrowDown ArrowUp"><MoreHorizontal aria-hidden="true" /></button>
              {focused && <Menu open={noteMenu.open} id={noteMenu.id} label={t`More note actions`} triggerRef={noteMenu.trigger} onClose={noteMenu.close}>
              {(isNew ? [
              ...(mobileLayout ? [menuCommand("quick-open", <Search aria-hidden="true" />, () => { palette.current?.show("notes"); })] : []),
              menuCommand("focus", <ListBullets aria-hidden="true" />, toggleFocus, false, focusMode ? t`Exit focus mode` : undefined),
              menuCommand("shortcuts", <Keyboard aria-hidden="true" />, () => setShortcutsOpen(true)),
              discardNewNoteItem(isNew.id, !!openNewWrite && openNewWrite !== "failed")
              ] : [
              ...(mobileLayout ? [
                menuCommand("properties", <Info aria-hidden="true" />, () => showInspector("properties")),
                ...panelActions,
                menuCommand("quick-open", <Search aria-hidden="true" />, () => { palette.current?.show("notes"); })
              ] : []),
              ...noteActions(shown.path, mobileLayout ? t`Rename path` : undefined, session?.snapshot.record.id).map((item, actionIndex) => mobileLayout && actionIndex === 0 ? { ...item, separatorBefore: true } : item),
              { ...menuCommand("outline", <ListBullets aria-hidden="true" />, () => setOutlineOpen(true)), separatorBefore: true },
              menuCommand("backlinks", <Link2 aria-hidden="true" />, () => { window.document.getElementById(ids.backlinks)?.focus(); }),
              menuCommand("focus", <ListBullets aria-hidden="true" />, toggleFocus, false, focusMode ? t`Exit focus mode` : undefined),
              ...(mobileLayout ? [] : [
                ...panelActions,
                menuCommand("split-right", <SplitHorizontal aria-hidden="true" />, () => splitEditorPane("right", pane.id, shown.path)),
                menuCommand("split-down", <SplitVertical aria-hidden="true" />, () => splitEditorPane("down", pane.id, shown.path))
              ]),
              { ...attachFileAction, separatorBefore: true },
              { ...menuCommand("shortcuts", <Keyboard aria-hidden="true" />, () => setShortcutsOpen(true)), separatorBefore: true },
              menuCommand("check-note", <Check aria-hidden="true" />, () => void validateNote(), mutationsFrozen)
              ]).map(item => <Fragment key={item.label}>
                {item.separatorBefore && <div role="separator" className="action-menu-separator" />}
                <button role="menuitem" className={`mdbase-menu-item${item.tone === "danger" ? " is-danger" : ""}`} disabled={item.disabled} title={item.title} onClick={() => { noteMenu.close(true); item.onSelect(); }}>{item.icon}{item.label}</button>
              </Fragment>)}
              </Menu>}
            </div>
          </header>
          {focused && connectionSummary?.role === "viewer" && <p role="status"><Trans>You have view access, so changes can't be saved.</Trans></p>}
          {!isNew && session?.saveState === "error" && session.error && !session.remoteDocument && <div className="notice save-error-notice" role="alert">
            <CircleAlert aria-hidden="true" />
            <span>{session.error}</span>
            <code>{session.saveReason}</code>
          </div>}
          {focused && !isNew && session?.snapshot.checkpoint?.problem && <p role="alert">{recoveryUnavailable()}</p>}
          {focused && !isNew && session?.reviewingDraft && <section className="conflict-resolver draft-recovery" role="status" aria-label={t`Unsaved draft found`}>
            <strong><Trans>Unsaved edits from an earlier session are available.</Trans></strong>
            <p><Trans>Compare your edits with the latest version before choosing which one to save.</Trans></p>
            <details><summary><Trans>Review recovered text</Trans></summary>
              <strong><Trans>Your edits</Trans></strong><pre>{session.snapshot.body}</pre>
              <pre>{JSON.stringify(session.snapshot.frontmatter, null, 2)}</pre>
              {session.remoteDocument && <><strong><Trans>Latest version</Trans></strong><pre>{session.remoteDocument.body}</pre><pre>{JSON.stringify(session.remoteDocument.frontmatter, null, 2)}</pre></>}
            </details>
            <div className="conflict-actions"><button disabled={!canEditNotes || mutationsFrozen || pendingNoteMutations.length > 0 || !!session.snapshot.recovery}
              onClick={() => void session.reviewDraft("mine").catch(error => setNotice(gatewayError(error)))}><Trans>Restore unsaved edits</Trans></button>
            <button disabled={!!session.snapshot.recovery} onClick={() => void session.reviewDraft("theirs").catch(error => setNotice(gatewayError(error)))}><Trans>Discard recovered edits</Trans></button></div>
          </section>}
          {deletedElsewhere && session && <section className="conflict-resolver" role="status" aria-label={t`Note deleted elsewhere`}>
            <strong><Trans>This note was deleted in another app or on another device.</Trans></strong>
            <p><Trans>It is no longer in the collection. Its last text is shown here so you can copy it.</Trans></p>
            <button onClick={() => void navigator.clipboard.writeText(session.snapshot.body)
              .then(() => setNotice(t`Copied the note’s text.`, "success"), () => setNotice(t`The note’s text could not be copied. Select it in the editor instead.`))}><Trans>Copy text</Trans></button>
          </section>}
          {focused && <NoteAttachmentInput controller={attachments} />}
          {focused && !isNew && session && draft && activeRemoteDraft && activeRemoteDocument && <ConflictResolver disabled={readOnly} local={{ ...draft, frontmatter: session.snapshot.frontmatter }} remote={{ ...activeRemoteDraft, frontmatter: activeRemoteDocument.frontmatter }} onUseRemote={() => void resolveConflict("theirs")} onKeepLocal={() => void resolveConflict("mine")} />}
          {focused && !isNew && renamePlan && renamePlan.session === noteSessions.current.active && <div className="rename-confirm" role="alert">
            <div><strong><Trans>Rename this note?</Trans></strong><span>{plural(renamePlan.affectedPaths.length, { one: "# note contains links that will change.", other: "# notes contain links that will change." })}{renamePlan.warnings.length > 0 ? plural(renamePlan.warnings.length, { one: ` # link needs attention and won’t be changed automatically.`, other: ` # links need attention and won’t be changed automatically.` }) : ""}</span></div>
            <button onClick={cancelRename}><Trans>Cancel</Trans></button>
            <button className="primary-confirm-action mdbase-button is-primary" onClick={() => void performRename(renamePlan, true)}><Trans>Rename and update links</Trans></button>
          </div>}
          {/* A new note and the saved note it becomes share this editor: same place, same key, so the caret stays where it is. */}
          <MarkdownNoteEditor footer={deletedElsewhere ? undefined : <BacklinksPanel key={shown.path} id={ids.backlinks} mentions={isNew || !focused ? [] : mentions} onLinkMention={focused && !isNew && canEditNotes && !mutationsFrozen ? (mention) => void linkUnlinkedMention(mention) : undefined} linking={linkingMention} notes={around.backlinks.notes} types={typeDescriptors} loading={around.backlinks.loading} error={around.backlinks.error} onRetry={around.backlinks.retry} mentionsLoading={contentIndexing || (!isNew && focused && deferredMentions !== mentionInput)} mentionsError={contentError} onFindMentions={focused && !isNew && !contentComplete && !contentIndexing && !contentError ? () => setMentionsOpen(true) : undefined} onRetryMentions={() => void loadContentIndex()} onOpen={navigateToNote} />} editorKey={shown.key} titleId={ids.title}
            passage={focused && requestedPassage && requestedPassage.path === shown.path ? requestedPassage.passage : undefined} onPassageHandled={passageHandled}
            draft={shown} preferences={preferences} documentId={paneDocumentId(pane, shown.key)} readOnly={readOnly}
            provenance={mobileLayout ? <>
              {notePathControl}
              {!isNew && !canEditNotes && <span className="connect-muted"><Trans>Read only</Trans></span>}
              {noteSaveIndicator}
              {noteLoading && <span role="status" className="note-opening-status"><Trans>Opening “{pendingNotePath}”…</Trans></span>}
            </> : undefined}
            titlePlaceholder={isNew ? openNewForm?.titleLabel : undefined} focusTitle={isNew && !editorAutoFocus ? isNew.id : undefined}
            titleProperties={isNew && openNewForm && openNewForm.required.length > 0 ? <section aria-label={t`Required properties`}>
              <StructuredPropertiesEditor value={isNew.properties} contract={{ properties: openNewForm.properties, required: openNewForm.required }}
                propertyNames={openNewForm.required} links={{ ...linking, targets: around.linkTargets, properties: recordLinkProperties(isNew.type ? [isNew.type] : [], typeDescriptors) }} initializeRequired allowAdd={false} allowCustom={false} emptyMessage=""
                readOnly={readOnly}
                onChange={(properties) => editNewNote(isNew.id, { properties })}
                onValidityChange={(propertiesValid) => editNewNote(isNew.id, { propertiesValid })} />
            </section> : undefined}
            session={isNew ? undefined : session}
            onTitleCommit={isNew ? () => void writeNewNote(isNew.id) : focused && session ? changed => { if (changed) void nameUntitledNote(session); } : undefined}
            remoteApplyToken={session?.replaced} autoFocus={focused && editorAutoFocus}
            currentPath={shown.path} linkTargets={around.linkTargets} recentPaths={recentPaths} getLinkSuggestions={getLinkOptions} linkTypes={linkTypeNames} onCreateLinked={linking.onCreate}
            embeddedFiles={around.embeddedFiles} embeddedNotes={around.embeddedNotes} files={fileInventory.files} notes={allNotes}
            onUploadAttachment={focused && !isNew && !readOnly && canStartUpload && !attachments.disabled ? attachments : undefined}
            insertion={focused && !isNew && attachments.insertion?.editorKey === shown.key ? attachments.insertion : undefined} onTitleVisibilityChange={focused ? setNoteTitleVisible : noop}
            onTitleChange={title => editPane({ title })} onBodyChange={(body, wholeBody) => {
              const change = () => wholeBody && session ? changeSessionDraft(session, body) : editPane({ body });
              if (isNew || !session || body.length < LARGE_NOTE_LENGTH) return change();
              let accepted = false;
              startTransition(() => { accepted = change() !== false; });
              return accepted;
            }}
            onOpenLink={(path, options) => {
              const passage = options?.anchor ? { anchor: options.anchor } : undefined;
              if (options?.where === "tab") openInNewTab(path, passage);
              else if (options?.where === "beside") openNoteBeside(path, passage);
              else navigateToNote(path, { passage });
            }}
            onCreateLink={createLinkedNote} onPreviewLink={notePreviewController.request}
            onDismissLinkPreview={notePreviewController.dismiss} onOpenFile={setOpenFileAsset} onOpenFileLink={navigateToFile}
            onVisibleFileEmbeds={around.updateVisibleFiles} onVisibleNoteEmbeds={around.updateVisibleNotes} {...(focused && !isNew ? noteComments.editor : {})} />
          {focused && outlineOpen && <OutlinePanel body={shown.body} onClose={() => setOutlineOpen(false)} onReveal={(line) => revealMarkdownLine(paneDocumentId(pane, shown.key), line)} />}
        </> : focused ? <EmptyEditor
          leadingActions={leadingActions}
          notice={noteOpenFailure?.message ?? (activeRemoteDocument ? undefined : notice?.message)}
          onCreate={canCreateNotes ? () => openNewNote() : undefined}
          onRetry={() => noteOpenFailure ? navigateToNote(noteOpenFailure.path, noteOpenFailure.options) : void start()}
        /> : <EmptyEditor
          leadingActions={leadingActions}
          notice={backgroundFailure}
          onCreate={canCreateNotes ? () => openNewNote() : undefined}
          onRetry={() => setBackgroundFailures(({ [backgroundPath ?? ""]: _failed, ...others }) => others)}
        />}
      </section>}
    </div>;
  };
  const noteStatuses = new Map<string, NoteRowStatus>();
  for (const session of noteSessions.current.values()) {
    const status = noteRowStatus(session);
    if (status) noteStatuses.set(session.document.path, status);
  }
  const workspaceShell = <div onKeyDownCapture={(event) => { event.currentTarget.dataset.keyboard = "true"; }}
    onPointerDownCapture={(event) => { delete event.currentTarget.dataset.keyboard; }}
    className={`app-shell surface-${surface} pane-${mobilePane}${focusMode ? " focus-mode" : ""}${focusMode && preferences.typewriterScrolling ? " typewriter-mode" : ""}${inspectorVisible ? " inspector-visible" : ""}${layout.collectionCollapsed ? " collection-pane-collapsed" : ""}${hasListPane && layout.listCollapsed ? " list-pane-collapsed" : ""}${hasListPane ? "" : " no-list-pane"}${resizingPane ? " resizing-pane" : ""}`}
    style={{
      "--collection-track": `${collectionTrack}px`,
      "--list-track": `${listTrack}px`,
      "--inspector-track": `${inspectorTrack}px`
    } as CSSProperties}
  >
    {!focusMode && (!layout.collectionCollapsed || mobileLayout) && <CollectionRail
      collectionId={description.collectionId}
      name={description.displayName}
      count={collectionTotal ?? allNotes.length}
      types={description.types}
      activeFilter={noteFilter}
      notes={allNotes}
      files={fileInventory.files}
      foldersLoading={foldersLoading || fileInventory.loading}
      surface={surface}
      onFilter={(filter) => { setNoteFilter(filter); selectSurface("notes"); }}
      onCreateNoteInFolder={canCreateNotes && !mutationsFrozen ? openNewNoteInFolder : undefined}
      onPlanFolderChange={canRenameNotes && !mutationsFrozen ? planFolderChange : undefined}
      onChangeFolder={canRenameNotes && !mutationsFrozen ? changeFolder : undefined}
      onMoveNotes={canRenameNotes && !mutationsFrozen ? (paths, folder) => void onMoveNotes(selectedLocations(paths), folder) : undefined}
      onCopyFacet={copyFacet}
      onTypes={() => selectSurface("types")}
      onSettings={() => selectSurface("settings")}
      onCommands={() => { palette.current?.show("commands"); }}
      connectionState={shownConnection}
      connectionIssue={connectionIssue}
      directAccess={connectionSummary?.directAccess}
      directAccessBusy={directAccessBusy}
      onRequestDirectAccess={() => void requestDirectAccess()}
      onReconnect={retryConnection}
      switcher={collectionSwitcher?.(beforeCollectionLeave)}
      onCollapse={() => setLayout((current) => ({ ...current, collectionCollapsed: true }))}
    />}

    {surface === "notes" && <>
      {!focusMode && (!layout.listCollapsed || mobileLayout) && <NoteList
        entries={visibleBrowserEntries}
        selection={listSelection}
        onSelection={setSelection}
        selecting={selectingNotes}
        onStartSelecting={() => setSelectingNotes(true)}
        pinnedPaths={pinnedPaths}
        selectionBar={(listSelection.paths.length > 1 || selectingNotes) && <div className="note-selection" role="group" aria-label={t`Selected notes`} aria-busy={bulkBusy}>
          <div className="note-selection-bar"><span role="status"><Trans>{listSelection.paths.length} selected</Trans></span>
            <div className="note-actions">
              <button {...selectionMenu.triggerProps} className="icon-button" aria-label={t`Selection actions`}><MoreHorizontal aria-hidden="true" /></button>
              <Menu open={selectionMenu.open} id={selectionMenu.id} label={t`Selection actions`} triggerRef={selectionMenu.trigger} onClose={selectionMenu.close}>
                {bulkActions(listSelection.paths).map(item => <button key={item.label} role="menuitem" className={`mdbase-menu-item${item.tone === "danger" ? " is-danger" : ""}`} disabled={item.disabled} title={item.title} onClick={() => { selectionMenu.close(true); item.onSelect(); }}>{item.icon}{item.label}</button>)}
              </Menu>
            </div>
            <button className="mdbase-button is-tertiary" aria-label={selectingNotes ? undefined : t`Clear selection`} onClick={() => { setSelection({ ...listSelection, paths: [] }); setSelectingNotes(false); setBulkPropertyKind(undefined); }}>{selectingNotes ? <Trans>Done</Trans> : <Trans>Clear</Trans>}</button></div>
          {bulkPropertyKind && <Suspense fallback={<p><Trans>Loading properties…</Trans></p>}><BulkNoteProperties key={bulkPropertyKind} kind={bulkPropertyKind} fields={selectionFields} busy={bulkBusy} onApply={(change) => applyBulkProperties(listSelection.paths, change)} onClose={() => setBulkPropertyKind(undefined)} /></Suspense>}
        </div>}
        noteCount={visibleNotes.length}
        fileCount={visibleFiles.length}
        types={description.types}
        loading={listLoading}
        structureLoading={foldersLoading} structureError={structureError}
        filesLoading={fileInventory.loading}
        fileError={fileInventory.error}
        searchPending={bodySearchState.pending}
        searchError={bodySearchState.error === undefined ? undefined : gatewayError(bodySearchState.error)}
        contentError={contentError}
        total={noteFilter ? undefined : collectionTotal}
        selectedPath={selectedCollectionFile || openNew ? undefined : selectedPath}
        drafts={newNotes.notes.map((note) => {
          const write = newNoteWrites.current.get(note.id)?.status;
          return { id: note.id, title: note.title.trim(), selected: note.id === newNotes.open,
            status: write === "saving" ? t`Saving…` : write === "failed" ? t`Needs attention` : t`Not saved yet` };
        })}
        onOpenDraft={(id) => { const note = newNotes.notes.find((candidate) => candidate.id === id); if (note) showNewNote(note); }}
        selectedFilePath={selectedCollectionFile?.path}
        pendingPath={pendingNotePath}
        pendingFilePath={pendingFilePath}
        statuses={noteStatuses}
        arrivingPath={arrivingNotePath}
        search={search}
        searchQuery={deferredSearch}
        searchContexts={searchContexts}
        sort={noteSort}
        getSortFields={getSortFields}
        scopeLabel={filterScopeLabel(noteFilter)}
        collectionName={filterLabel(noteFilter, t`All notes`)}
        onSearch={setSearch}
        onSort={chooseNoteSort}
        compact={layout.compactList}
        onCompact={(compactList) => setLayout((current) => ({ ...current, compactList }))}
        onClearScope={() => setNoteFilter(undefined)}
        onRetryStructure={() => void loadIndex().catch(() => undefined)}
        onRetrySearch={searchBudgetExceeded(bodySearchState.error) ? undefined : () => bodySearch.retry()}
        onRetryContent={() => void loadContentIndex()}
        onRetryFiles={() => void fileController.reload().catch(() => undefined)}
        onSelect={(path, options) => {
          if (peekPath && options?.keyboard) { setPeekPath(path); return; }
          setPeekPath(undefined);
          navigateToNote(path, { recordId: visibleNoteIds.get(path), keepList: options?.keyboard, passage: searchPassage(path) });
        }}
        onSelectFile={navigateToFile}
        onOpenInNewTab={mobileLayout ? undefined : path => openInNewTab(path, searchPassage(path))}
        filter={noteFilter}
        tags={tagFacets}
        filterTypes={typeFacets}
        onFilter={setNoteFilter}
        noteActions={(path) => listSelection.paths.length > 1 && listSelection.paths.includes(path) ? bulkActions(listSelection.paths)
          : mobileLayout ? noteActions(path) : [
            menuCommand("open-in-new-tab", <Browsers aria-hidden="true" />, () => openInNewTab(path), false, undefined, "new-tab"),
            menuCommand("open-beside", <Columns aria-hidden="true" />, () => openNoteBeside(path)),
            ...noteActions(path)
          ]}
        onRename={(path) => void renameNote(path)}
        hoverPreview={mobileLayout ? undefined : notePreviewController}
        onPeek={(path) => { if (peekPath) closePeek(); else setPeekPath(path); }}
        onClosePeek={closePeek}
        peekTitle={peekTitle}
        peek={peekNote && peekTitle ? <>
          <header><h2 aria-live="polite">{peekTitle}</h2><button className="icon-button" aria-label={t`Close note peek`} onClick={() => { closePeek(); focusNoteList(); }}><X aria-hidden="true" /></button></header>
          <NotePeekBody path={peekNote.path} source={peekPath === document?.path ? draft?.body : peekNote.body} title={peekTitle} gateway={gateway} />
        </> : undefined}
        onDelete={(path) => { if (peekPath) { closePeek(); focusNoteList(); } if (listSelection.paths.length > 1 && listSelection.paths.includes(path)) void deleteSelectedNotes(listSelection.paths); else void requestDelete(path); }}
        onCreate={canCreateNotes ? () => openNewNote() : undefined}
        onCreateOfType={canCreateNotes && description.types.length > 0 ? chooseNewNoteType : undefined}
        uploadLabel={uploadLabel}
        onUploadFiles={canUploadDirectFiles ? () => attachments.pickFiles() : undefined}
        onDropFiles={canUploadDirectFiles ? (files) => void attachments.dropFiles(files, uploadFolder) : undefined}
        uploadingFiles={Boolean(attachments.upload)}
        onCollections={() => returnToMobilePane("collections")}
        leadingActions={layout.collectionCollapsed && <PaneControl pane="collections" label={t`Show collections sidebar`} visibility="show" onClick={() => setLayout((current) => ({ ...current, collectionCollapsed: false }))} />}
        trailingActions={<PaneControl pane="list" label={t`Hide notes sidebar`} visibility="hide" onClick={() => setLayout((current) => ({ ...current, listCollapsed: true }))} />}
      />}
      {/* The panes are the page's main content, named and marked for what the focused one shows. Each pane is the panel of its tab, which names it. */}
      <main className="editor-panels" aria-label={filename === undefined ? t`Note editor` : t`File viewer, ${filename}`}
        data-save-state={openNew ? "saved" : saveState}>
        <PanelWorkspace
          store={panelStore}
          layout={panelLayout}
          renderPanel={(panel, info) => {
            // A pane draws its active tab; the editor behind another tab is not kept.
            const index = workspace.panes.findIndex((pane) => pane.id === info.stack);
            const pane = workspace.panes[index];
            return info.visible && pane?.active === panel.id ? editorPane(pane, index) : null;
          }}
          tabTitle={panelTitle}
          tabMenu={(panel, info) => {
            const paneIndex = workspace.panes.findIndex((candidate) => candidate.id === info.stack);
            const pane = workspace.panes[paneIndex];
            const tab = pane?.tabs.find((candidate) => candidate.id === panel.id);
            const path = tab ? tabNote(tab) : undefined;
            return [
              { label: commandDefinitions["split-right"].label, action: () => splitEditorPane("right", info.stack, path) },
              { label: commandDefinitions["split-down"].label, action: () => splitEditorPane("down", info.stack, path) },
              { label: commandDefinitions["close-tab"].label, separated: true, action: () => info.close() },
              ...(workspace.panes.length > 1 && paneIndex >= 0
                ? [{ label: commandDefinitions["close-pane"].label, action: () => changeTabs((current) => closePane(current, paneIndex)) }]
                : [])
            ];
          }}
          renderTab={(panel, info) => <>
            <span className="mp-tab-label">{panelTitle(panel)}</span>
            {/* Delete on the tab and the Close tab command close it from the keyboard. */}
            <span className="mp-tab-close" aria-hidden="true" title={t`Close tab`} onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => { event.stopPropagation(); info.close(); }}><X aria-hidden="true" /></span>
          </>}
          onRequestClose={(tabs) => { for (const tab of tabs) changeTabs((current) => closeTab(current, tab)); }}
          labels={{ workspace: t`Editor panes`, tabs: t`Open tabs`, resize: t`Resize panes`, closeTab: t`Close tab` }}
        />
      </main>
      {inspectorVisible && <InspectorFrame overlay={inspectorOverlay} label={inspectorLabel(inspector)} width={inspectorTrack} onClose={() => { if (!finishPanelBefore(() => setInspector(undefined))) setInspector(undefined); }}>{document && renderedSession ? <Suspense fallback={<InspectorPanelLoading label={inspectorLabel(inspector)} />}>
        {inspector === "comments" ? <NoteCommentsPanel key={document.path} title={draft?.title || t`Untitled`} comments={noteComments}
          onOpenRecord={navigateToNote} onOpenSettings={() => selectSurface("settings")} onClose={() => setInspector(undefined)} />
        : inspector === "history" && noteHistory ? <NoteHistoryPanel key={document.path} history={noteHistory} gateway={gateway}
          path={document.path} title={draft?.title || t`Untitled`} current={document.document}
          onRestore={noteReadOnly ? undefined : (source) => restoreVersion(document, source)}
          onAuthorize={() => void connectCollection()} onClose={() => setInspector(undefined)} />
        : <noteProperties.Component
          key={document.id ?? document.path}
          note={document}
          body={draft?.body}
          types={description.types}
          linking={{ ...linking, targets: focusedLinkTargets, currentPath: document.path }}
          readOnly={savedNoteReadOnly(renderedSession)}
          onClose={() => setInspector(undefined)}
          edits={renderedSession.propertyEdits}
          values={renderedSession.snapshot.frontmatter}
          confirmDiscard={confirmDiscardPanelInput}
          onDiscardInvalid={() => setNotice(t`Invalid property edits were discarded.`, "info")}
          onSave={(patch, against) => saveProperties(renderedSession, patch, against)}
          onSaveDocument={saveRecordSource}
        />}
      </Suspense> : noteLoading ? <InspectorPanelLoading label={inspectorLabel(inspector)} /> : null}</InspectorFrame>}
    </>}

    {surface === "types" && <Suspense fallback={<TypeWorkspaceLoading />}>
      {(!layout.listCollapsed || mobileLayout) && <TypeList
        types={description.types}
        selectedName={typeWorkspace === "definition" ? selectedTypeName : undefined}
        packsSelected={typeWorkspace === "packs"}
        leadingActions={layout.collectionCollapsed && <PaneControl pane="collections" label={t`Show collections sidebar`} visibility="show" onClick={() => setLayout((current) => ({ ...current, collectionCollapsed: false }))} />}
        trailingActions={<PaneControl pane="list" label={t`Hide types sidebar`} visibility="hide" onClick={() => setLayout((current) => ({ ...current, listCollapsed: true }))} />}
        onSelect={selectType}
        onRequestAccess={requestTypeAccess}
        onPacks={openTypePacks}
        onCreate={canManageTypes ? beginTypeCreate : undefined}
        onCollections={() => returnToMobilePane("collections")}
      />}
      {typeWorkspace === "packs" ? <TypePackBrowser
        types={description.types}
        contracts={description.contracts}
        catalog={contractCatalog.status === "ready" ? contractCatalog.catalog : undefined}
        loading={contractCatalog.status === "loading"}
        error={contractCatalog.status === "error" ? contractCatalog.message : undefined}
        canInstall={canInstallTypes}
        leadingActions={editorLeadingActions}
        onCreate={canManageTypes ? beginTypeCreate : undefined}
        onInstall={installCatalogPack}
        onOpenType={selectType}
        onRequestAccess={requestTypeAccess}
        onReload={() => setContractCatalogReload((value) => value + 1)}
        onBack={() => returnToMobilePane("notes")}
      /> : <TypeInspector
        readOnly={!canManageTypes}
        type={selectedType}
        availableTypes={description.types}
        contracts={description.contracts}
        document={typeDocument}
        source={typeSource}
        notes={allNotes}
        explicitTypeKeys={collectionExplicitTypeKeys(description.configuration)}
        creating={typeCreating}
        loading={typeLoading || Boolean(selectedType && !typeDocument && !typeCreating && !typeError)}
        saving={typeSaving}
        error={typeError}
        leadingActions={editorLeadingActions}
        onSourceChange={setTypeSource}
        onSave={() => { if (canManageTypes) void saveType(); }}
        onRevert={discardTypeChanges}
        onCancel={cancelTypeCreate}
        onCreate={canManageTypes ? beginTypeCreate : undefined}
        onBrowsePacks={openTypePacks}
        onOpenSettings={() => selectSurface("settings")}
        onBack={() => returnToMobilePane("notes")}
      />}
    </Suspense>}

    {surface === "settings" && <SettingsView gateway={gateway} onRefreshDescription={refreshDescription}
      description={description}
      connection={connectionSummary}
      noteCount={allNotes.length}
      preferences={preferences}
      directAccessBusy={directAccessBusy}
      leadingActions={layout.collectionCollapsed && <PaneControl pane="collections" label={t`Show collections sidebar`} visibility="show" onClick={() => setLayout((current) => ({ ...current, collectionCollapsed: false }))} />}
      onChange={setPreferences}
      onBack={() => returnToMobilePane("collections")}
      onForget={requestForgetCurrentCollection}
      onRequestDirectAccess={() => void requestDirectAccess()}
    />}

    {!focusMode && (!layout.collectionCollapsed || (hasListPane && !layout.listCollapsed) || (inspectorVisible && !mobileLayout)) && <aside className="pane-resizers" aria-label={t`Sidebar layout controls`}>
      {!layout.collectionCollapsed && <PaneResizeHandle
        className="collection-resizer"
        label={t`Resize collections sidebar`}
        value={collectionTrack}
        min={COLLECTION_WIDTH.min}
        max={collectionResizeMax}
        onChange={(collectionWidth) => setLayout((current) => ({ ...current, collectionWidth }))}
        onReset={() => setLayout((current) => ({ ...current, collectionWidth: COLLECTION_WIDTH.default }))}
        onDragChange={(dragging) => setResizingPane(dragging ? "collection" : undefined)}
      />}
      {hasListPane && !layout.listCollapsed && <PaneResizeHandle
        className="list-resizer"
        label={surface === "types" ? t`Resize types sidebar` : t`Resize notes sidebar`}
        value={listTrack}
        min={LIST_WIDTH.min}
        max={listResizeMax}
        onChange={(listWidth) => setLayout((current) => ({ ...current, listWidth }))}
        onReset={() => setLayout((current) => ({ ...current, listWidth: LIST_WIDTH.default }))}
        onDragChange={(dragging) => setResizingPane(dragging ? "list" : undefined)}
      />}
      {inspectorVisible && !inspectorOverlay && <PaneResizeHandle
        className="inspector-resizer"
        label={t`Resize note inspector`}
        value={inspectorTrack}
        min={INSPECTOR_WIDTH.min}
        max={inspectorResizeMax}
        direction="reverse"
        onChange={(inspectorWidth) => setLayout((current) => ({ ...current, inspectorWidth }))}
        onReset={() => setLayout((current) => ({ ...current, inspectorWidth: INSPECTOR_WIDTH.default }))}
        onDragChange={(dragging) => setResizingPane(dragging ? "inspector" : undefined)}
      />}
    </aside>}
    <WorkspacePalette ref={palette} getResults={(mode, query) => {
      if (mode === "new-note") {
        const wanted = query.trim().toLocaleLowerCase();
        return newNoteTypes
          .filter(({ name, type }) => !wanted || name.toLocaleLowerCase().includes(wanted) || type?.toLocaleLowerCase().includes(wanted))
          .map(({ id, name, type, detail }) => ({ id, label: name, detail, group: t`New note`, run: () => openNewNoteOfType(type) }));
      }
      return mode === "tab"
        ? quickOpenResults({ notes: allNotes, getSearchIndex, recentPaths, types: typeDescriptors, commands: [], onSelect: openInNewTab }, query)
        : quickOpenResults({ notes: allNotes, getSearchIndex, recentPaths, types: typeDescriptors,
          commands: getPaletteCommands(),
          onCreate: canCreateNotes && !mutationsFrozen ? title => openNewNote({ ...newNoteContext(noteFilter, typeDescriptors), title }) : undefined,
          onSelect: (path, passage) => { setSearch(""); setNoteFilter(undefined); setSurface("notes"); navigateToNote(path, { passage }); },
          onOpenInNewTab: mobileLayout ? undefined : (path, passage) => { setSearch(""); setNoteFilter(undefined); setSurface("notes"); openInNewTab(path, passage); }
        }, query);
    }} />
    {shortcutsOpen && <ShortcutHelp canRename={canRenameNotes && !mutationsFrozen && Boolean(selectedPath) && !selectedCollectionFile && !openNew} onClose={() => setShortcutsOpen(false)} onCustomize={() => {
      setShortcutsOpen(false);
      selectSurface("settings");
      requestAnimationFrame(() => globalThis.document.getElementById("keyboard-shortcuts")?.scrollIntoView({ block: "start" }));
    }} />}
    {quickCreate && <QuickCreateRecord key={quickCreate.note.id} note={quickCreate.note} types={typeDescriptors}
      linking={{ ...linking, targets: focusedLinkTargets }} anchor={quickCreate.creation.anchor}
      onCreate={submitQuickCreate} onClose={closeQuickCreate} />}
    {moveNotes && <MoveNoteDialog notes={moveNotes} folders={[...new Set([...allNotes.map((note) => note.path), ...fileInventory.files.map((file) => file.path)].flatMap((path) => { const parts = path.split("/"); return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/")); }))].sort()} onMove={onMoveNotes} onClose={() => setMoveNotes(undefined)} />}
    {confirmationDialog}
    {openFileAsset && <Suspense fallback={null}><FileViewer asset={openFileAsset} onClose={() => setOpenFileAsset(undefined)} /></Suspense>}
    <CollectionFileUploadInput controller={attachments} folder={uploadFolder} />
    <NotePreviewCard {...notePreviewController} />
    <Toaster items={activeToasts} onDismiss={dismissToast} />
  </div>;
  return <div className="editor-workspace-frame">
    <AttachmentProgress controller={attachments} />
    {workspaceShell}
  </div>;
}

type PaletteMode = "notes" | "commands" | "new-note" | "tab";
interface WorkspacePaletteHandle {
  open: boolean;
  show: (mode: PaletteMode) => void;
  close: () => void;
}

/** Opening the palette updates the dialog alone. Workspace actions still see the current selection. */
function WorkspacePalette({ ref, getResults }: {
  ref: Ref<WorkspacePaletteHandle>;
  getResults: (mode: PaletteMode, query: string) => Command[];
}) {
  useLingui();
  const [mode, setMode] = useState<PaletteMode>("notes");
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  useImperativeHandle(ref, () => ({ open, show(next) { setMode(next); setOpen(true); }, close }), [open]);
  const labels = mode === "new-note"
    ? { label: t`New note`, inputLabel: t`Choose a type for the new note`, placeholder: t`Choose a type` }
    : mode === "tab"
      ? { label: t`Open in new tab`, inputLabel: t`Find a note to open in a new tab`, placeholder: t`Find a note by title or path` }
      : { label: t`Quick open`, inputLabel: t`Find a note or action`, placeholder: t`Find a note by title or path, or type > for actions` };
  return <CommandPalette key={mode} open={open} commands={[]} initialQuery={mode === "commands" ? ">" : ""}
    {...labels} getResults={query => getResults(mode, query)} onClose={close} />;
}

function recoveryUnavailable(): string {
  return t`Unsaved edits cannot be backed up in this browser. Keep this tab open until saving finishes.`;
}

function collectionExplicitTypeKeys(configuration: unknown): string[] {
  const settings = isObject(configuration) ? configuration.settings : undefined;
  const configured = isObject(settings) ? settings.explicit_type_keys : undefined;
  return Array.isArray(configured) ? configured.filter((key): key is string => typeof key === "string") : ["type", "types"];
}

/** The ids of a pane's title field and backlinks, unique on the page. */
function paneIds(index: number): { title: string; backlinks: string } {
  return index === 0 ? { title: "note-title", backlinks: "linked-from" } : { title: `note-title-${index + 1}`, backlinks: `linked-from-${index + 1}` };
}

/** An editor's identity in its tab: the same note open in two tabs keeps a place in each, wherever the tabs go. */
function paneDocumentId(pane: Pane, editorKey: string | undefined): string | undefined {
  return editorKey && `${pane.active}/${editorKey}`;
}
