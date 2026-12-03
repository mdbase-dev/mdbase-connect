import type { FieldPatch } from "./property-edits";
import { t, plural } from "@lingui/core/macro";
import { useRef, useState, type RefObject } from "react";
import type { CollectionTypeDescriptor, JsonObject } from "./connect-types";
import { bulkFields, bulkFrontmatter, runNoteBatch, runPropertyBatch, type BatchResult, type BulkPropertyChange } from "./bulk-note-actions";
import type { CollectionIndexController } from "./collection-index-controller";
import { StaleCollectionOperationError, type CollectionMutationScope, type CollectionScopeToken } from "./collection-mutation-scope";
import { WriteResultUnavailable, gatewayError } from "./gateway";
import type { CollectionGateway, CollectionFile, DeletedNote, NoteDocument, NoteLocation, NoteSummary } from "./model";
import { noteTitle, safeRenamePath, summaryFromDocument } from "./note";
import { recoveredNote, type NoteSession, type NoteSessionStore, type Draft, type NoteActivity } from "./note-session";
import { updateMutationActivity } from "./note-mutation-presentation";
import { pendingNoteRequestId, type RenamePlan, type PendingRenameRecovery } from "./pending-note-mutation";
import { replaceDocumentFrontmatter } from "./record-source";
import { forgetRecentPath, rememberRecentPath } from "./recent-notes";
import { linkMention, type UnlinkedMention } from "./unlinked-mentions";
import { forgetInWorkspace, renameInWorkspace, type Workspace } from "./workspace";

function assertCanCopyOrDelete(session: NoteSession | undefined) {
  if (session && (session.awaitingChoice || session.propertyEdits.dirty || session.propertyEdits.raw?.schemaInvalid)) throw new Error(t`Recover the unsaved edits in this note before changing it.`);
}

interface Options {
  gateway: CollectionGateway;
  mutationScope: RefObject<CollectionMutationScope>;
  noteSessions: RefObject<NoteSessionStore>;
  indexController: CollectionIndexController;
  allNotes: NoteSummary[];
  noteOrder: string[];
  files: CollectionFile[];
  typeDescriptors: CollectionTypeDescriptor[];
  document?: NoteDocument;
  pathDraft: string;
  canCreateNotes: boolean;
  canEditNotes: boolean;
  canRenameNotes: boolean;
  canDeleteNotes: boolean;
  runNoteOperation<Value>(session: NoteSession | undefined, activity: NoteActivity, operation: (token: CollectionScopeToken) => Promise<Value>): Promise<Value>;
  syncAfterWrite(session: NoteSession | undefined): Promise<void>;
  touchSession(session: NoteSession): void;
  updateNoteSummary(document: NoteDocument, previousPath?: string): void;
  openNote(path: string, options?: { recordId?: string }): Promise<boolean>;
  navigateToNote(path: string): void;
  changeWorkspace(change: (current: Workspace) => Workspace): void;
  remapPin(from: string, to: string): void;
  setPin(path: string, pinned: boolean): void;
  pinnedPaths: string[];
  onRestore(path: string): void;
  clearSelection(): void;
  focusNoteList(): void;
  setDocument(document?: NoteDocument): void;
  setDraft(draft?: Draft): void;
  setPathDraft(path: string): void;
  editingPath?: NoteLocation;
  setEditingPath(note?: NoteLocation): void;
  setRenamePlan(plan?: RenamePlan): void;
  setRecentPaths(change: (current: string[]) => string[]): void;
  setNotice(message?: string, tone?: "info" | "success" | "error"): void;
}

type BatchUndo = { kind: "delete"; document: DeletedNote } | { kind: "properties"; document: NoteDocument; revision: string };

type UndoMove = { from: string; to: string; id: NoteDocument["id"] };

type RecoveryAction =
  | { kind: "pin"; id: string; path: string; pinned: boolean }
  | { kind: "mention"; id: string; path: string; before: string; after: string }
  | { kind: "batch"; changes: BatchUndo[]; message: string }
  | { kind: "delete"; document: NoteDocument; pending: true }
  | { kind: "delete"; document: DeletedNote; pending?: false }
  | ({ kind: "rename" } & UndoMove)
  | { kind: "move"; paths: UndoMove[]; references: number; message?: string };

type BatchVerb = "Updated" | "Deleted" | "Moved" | "Restored";
function batchMessage<Value>(verb: BatchVerb, result: BatchResult<Value>): string {
  const count = result.succeeded.length;
  const failures = result.failed.length ? t` ${result.failed.length} couldn’t be changed: ${result.failed.map(({ path, error }) => `${path} — ${gatewayError(error)}`).join("; ")}` : "";
  const summary = {
    Updated: () => plural(count, { one: "Updated # note.", other: "Updated # notes." }),
    Deleted: () => plural(count, { one: "Deleted # note.", other: "Deleted # notes." }),
    Moved: () => plural(count, { one: "Moved # note.", other: "Moved # notes." }),
    Restored: () => plural(count, { one: "Restored # note.", other: "Restored # notes." })
  }[verb]();
  return `${summary}${failures}`;
}

/** Coordinates explicit note actions through the existing collection scope and session queue.
 * This owns transient action/Undo state, not record documents, navigation or a second write pipeline. */
export function useNoteActions({ gateway, mutationScope, noteSessions, indexController, allNotes, noteOrder, files,
  typeDescriptors, document, pathDraft, canCreateNotes, canEditNotes, canRenameNotes, canDeleteNotes,
  runNoteOperation, syncAfterWrite, touchSession, updateNoteSummary,
  openNote, navigateToNote, changeWorkspace, remapPin, setPin, pinnedPaths, onRestore, clearSelection, focusNoteList,
  setDocument, setDraft, setPathDraft, editingPath, setEditingPath, setRenamePlan, setRecentPaths,
  setNotice }: Options) {
  const [bulkBusy, setBulkBusy] = useState(false);
  const batchRunning = useRef(false);
  const [pendingRenameRecovery, setPendingRenameRecovery] = useState<PendingRenameRecovery>();
  const [recoveryAction, setRecoveryAction] = useState<RecoveryAction>();
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [linkingMention, setLinkingMention] = useState(false);
  const mentionRequest = useRef(false);
  const renameRequest = useRef<string | undefined>(undefined);
  const deleteRequests = useRef(new Set<string>());
  const duplicateAttempt = useRef<{ key: string; id: string }>(undefined);

  async function actionDocument(path: string, id = allNotes.find(note => note.path === path)?.id) {
    const token = mutationScope.current.token();
    if (!id) throw new Error(t`This item changed elsewhere. Review the latest version before trying again.`);
    const session = noteSessions.current.byId(id);
    if (session && session.path !== path)
      throw new Error(t`This item changed elsewhere. Review the latest version before trying again.`);
    session?.assertDecided();
    const listed = allNotes.find(item => item.id === id && item.path === path);
    const shown = document?.id === id ? document : listed;
    if (session && shown?.revision) session.assertShown({ id, path, revision: shown.revision });
    const note = session ? await session.flushShown() : await gateway.read(path, id);
    if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
    if (note.id !== id || note.path !== path || (!session && shown?.revision && note.revision !== shown.revision))
      throw new Error(t`This item changed elsewhere. Review the latest version before trying again.`);
    return { session, note };
  }

  async function writeBody(session: NoteSession | undefined, note: NoteDocument, body: string) {
    if (session) {
      if (session.document.revision !== note.revision || session.document.path !== note.path || session.snapshot.body !== note.body || session.dirty)
        throw new Error(t`This item changed elsewhere. Review the latest version before trying again.`);
      session.setBody(body);
      await session.flush();
    } else {
      await gateway.update(note, { body });
    }
  }

  async function renameNote(path: string, id = allNotes.find(note => note.path === path)?.id) {
    if (!canRenameNotes) { setNotice(t`This application does not have permission to make that change.`, "info"); return; }
    if (mutationScope.current.isFrozen) return;
    if (id && await openNote(path, { recordId: id })) { setPathDraft(path); setEditingPath({ path, id }); }
  }

  async function duplicateNote(path: string, id?: string) {
    if (!canCreateNotes || mutationScope.current.isFrozen) return;
    const token = mutationScope.current.token();
    try {
      const { session, note } = await actionDocument(path, id);
      assertCanCopyOrDelete(session);
      if (!mutationScope.current.isCurrent(token)) return;
      const stem = path.replace(/\.md$/i, "");
      const occupied = new Set([...allNotes.map((note) => note.path), ...files.map((file) => file.path)]);
      let nextPath = `${stem} copy.md`;
      for (let suffix = 2; occupied.has(nextPath); suffix += 1) nextPath = `${stem} copy ${suffix}.md`;
      const key = JSON.stringify([note.id, path, note.revision]);
      if (duplicateAttempt.current?.key !== key) duplicateAttempt.current = { key, id: crypto.randomUUID() };
      const duplicated = await mutationScope.current.register(token, gateway.duplicate(note, nextPath, duplicateAttempt.current.id));
      if (duplicateAttempt.current?.key === key) duplicateAttempt.current = undefined;
      if (!mutationScope.current.isCurrent(token)) return;
      indexController.create(summaryFromDocument(duplicated));
      navigateToNote(duplicated.path);
      setNotice(t`Duplicated note.`, "success");
    } catch (error) { if (mutationScope.current.isCurrent(token)) setNotice(t`Couldn’t duplicate note. ${gatewayError(error)}`); }
  }

  async function linkUnlinkedMention(mention: UnlinkedMention) {
    if (!document || !canEditNotes || mutationScope.current.isFrozen || mentionRequest.current) return;
    const target = document.path;
    const token = mutationScope.current.token();
    mentionRequest.current = true;
    setLinkingMention(true);
    try {
      const { session, note } = await actionDocument(mention.note.path, mention.note.id);
      const linked = await runNoteOperation(session, "saving", async () => {
        const before = note.body ?? "";
        const next = linkMention(mention, target, before);
        await writeBody(session, note, next.body);
        return { before, after: next.body };
      });
      if (!mutationScope.current.isCurrent(token)) return;
      setRecoveryAction({ kind: "mention", id: note.id!, path: mention.note.path, ...linked });
    } catch (error) { if (mutationScope.current.isCurrent(token)) setNotice(t`Couldn’t link that mention. ${gatewayError(error)}`); }
    finally { mentionRequest.current = false; if (mutationScope.current.isCurrent(token)) setLinkingMention(false); }
  }

  async function executeBatch<Value>(paths: string[], operation: (path: string) => Promise<Value | undefined>, completed: (result: BatchResult<Value>) => void) {
    return withBatchState(token => runNoteBatch(paths, async path => {
      if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
      return operation(path);
    }), completed);
  }

  async function withBatchState<Value>(run: (token: CollectionScopeToken) => Promise<BatchResult<Value>>, completed: (result: BatchResult<Value>) => void) {
    if (batchRunning.current || recoveryBusy || mutationScope.current.isFrozen) return;
    const token = mutationScope.current.token();
    batchRunning.current = true; setBulkBusy(true); setNotice(undefined); setRecoveryAction(undefined);
    try {
      const result = await mutationScope.current.register(token, run(token));
      if (mutationScope.current.isCurrent(token)) { setNotice(undefined); completed(result); }
    } finally {
      batchRunning.current = false;
      if (mutationScope.current.isCurrent(token)) setBulkBusy(false);
    }
  }

  function completePropertyBatch(verb: BatchVerb, result: BatchResult<BatchUndo>) {
    const unavailable = result.failed.find(({ error }) => error instanceof WriteResultUnavailable);
    if (unavailable) { setNotice(gatewayError(unavailable.error), "error"); return; }
    const message = batchMessage(verb, result);
    if (result.succeeded.length) setRecoveryAction({ kind: "batch", changes: result.succeeded.map(({ value }) => value), message });
    else setNotice(message, result.failed.length ? "error" : "info");
  }

  async function applyBulkProperties(paths: string[], change: BulkPropertyChange) {
    if (!canEditNotes) return;
    await withBatchState<BatchUndo>(token => runPropertyBatch(paths, async (path, replace) => {
      if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
      const { session, note } = await actionDocument(path);
      return runNoteOperation(session, "properties", async () => {
        if (change.kind === "property" && !bulkFields([note], typeDescriptors).some(field => field.name === change.field && field.shared)) throw new Error(t`This property is not declared by the note’s type.`);
        const next = bulkFrontmatter(note, change);
        if (JSON.stringify(next) === JSON.stringify(note.frontmatter)) return;
        const updated = await replace({ id: note.id, path, revision: note.revision,
          document: replaceDocumentFrontmatter(note.document, next) });
        if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
        await syncAfterWrite(session);
        return { kind: "properties", document: note, revision: updated.revision };
      });
    }, changes => {
      if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
      return gateway.updateDocuments(changes);
    }, () => gateway.pendingNoteMutations().length > 0), result => completePropertyBatch("Updated", result));
  }

  async function deleteSelectedNotes(paths: string[]) {
    if (!canDeleteNotes) return;
    await executeBatch<BatchUndo>(paths, async (path) => {
      const { session, note } = await actionDocument(path);
      const deleted = await deleteNote(note, session, false);
      return deleted ? { kind: "delete", document: deleted } : undefined;
    }, (result) => { completePropertyBatch("Deleted", result); clearSelection(); });
  }

  async function onMoveNotes(notes: NoteLocation[], folder: string) {
    if (!canRenameNotes) return;
    const destination = folder ? safeRenamePath(folder) : "";
    if (folder && !destination) { setNotice(t`Choose a collection-relative folder.`); return; }
    let references = 0;
    const selected = new Map(notes.map(note => [note.path, note.id]));
    await executeBatch([...selected.keys()], async (path) => {
      const to = [destination, path.split("/").at(-1)!].filter(Boolean).join("/");
      if (to === path) return;
      const id = selected.get(path);
      if (!id) throw new Error(t`This item changed elsewhere. Review the latest version before trying again.`);
      const session = noteSessions.current.byId(id);
      const note = { path, id };
      const preflight = await runNoteOperation(session, "moving", () => gateway.preflightRename(note, to));
      const renamed = session
        ? await performRename({ session, from: path, to, affectedPaths: preflight.affectedPaths, warnings: preflight.warnings }, true, undefined, false)
        : await renameClosed(note, to);
      if (!renamed) throw new Error(t`The move did not complete.`);
      references += preflight.affectedPaths.length;
      return { from: path, to, id: renamed.id };
    }, (result) => {
      const links = references ? plural(references, { one: "Also updated links in # note.", other: "Also updated links in # notes." }) : "";
      const message = [batchMessage("Moved", result), links].filter(Boolean).join(" ");
      if (result.succeeded.length) setRecoveryAction({ kind: "move", paths: result.succeeded.map(({ value }) => value), references, message });
      else setNotice(message, result.failed.length ? "error" : "info");
      clearSelection();
    });
  }

  async function renameClosed(note: NoteLocation, to: string) {
    const token = mutationScope.current.token();
    const renamed = await mutationScope.current.register(token, gateway.rename(note, to, true));
    if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
    updateNoteSummary(renamed, note.path);
    setRecentPaths(current => rememberRecentPath(forgetRecentPath(current, note.path), renamed.path));
    changeWorkspace(current => renameInWorkspace(current, note.path, renamed.path));
    remapPin(note.path, renamed.path);
    return renamed;
  }

  /** Renames the open note to the path typed in the top bar, or to `path`. */
  async function requestRename(path = pathDraft, titleSession?: NoteSession) {
    if (mutationScope.current.isFrozen || !canRenameNotes) return;
    const token = mutationScope.current.token();
    const session = titleSession ?? (editingPath?.id ? noteSessions.current.byId(editingPath.id) : noteSessions.current.active);
    if (!session) return;
    const nextPath = safeRenamePath(path);
    if (!nextPath || !nextPath.toLocaleLowerCase().endsWith(".md")) {
      setNotice(t`Use a collection-relative path ending in .md.`);
      return;
    }
    const shown = titleSession ? session.document : editingPath ?? session.document;
    if (!titleSession) setEditingPath(undefined);
    if (nextPath === shown.path) return;
    const requestKey = `${shown.id}\n${shown.path}\n${nextPath}`;
    if (renameRequest.current === requestKey) return;
    renameRequest.current = requestKey;
    try {
      const from = shown.path;
      const preflight = await runNoteOperation(session, "moving", () => gateway.preflightRename(shown, nextPath));
      if (!mutationScope.current.isCurrent(token)) return;
      if (!titleSession && noteSessions.current.active !== session) {
        renameRequest.current = undefined;
        return;
      }
      const plan: RenamePlan = {
        session,
        from,
        to: nextPath,
        affectedPaths: preflight.affectedPaths,
        warnings: preflight.warnings
      };
      if (plan.affectedPaths.length > 0 || plan.warnings.length > 0) {
        setRenamePlan(plan);
        return;
      }
      await performRename(plan, true, undefined, !titleSession);
    } catch (error) {
      if (!mutationScope.current.isCurrent(token)) return;
      const message = gatewayError(error);
      session.error = message;
      if (noteSessions.current.active === session) setPathDraft(session.document.path);
      setNotice(noteSessions.current.active === session
        ? message
        : t`Couldn’t check the rename for “${session.draft.title || session.document.path}”. ${message}`);
      renameRequest.current = undefined;
      touchSession(session);
    }
  }

  async function performRename(plan: RenamePlan, updateRefs: boolean, requestId?: string, reportUndo = true) {
    if (mutationScope.current.isFrozen) return;
    const token = mutationScope.current.token();
    const { session, from, to } = plan;
    const controller = new AbortController();
    setRenamePlan(undefined);
    session.mutationController = controller;
    session.mutationCancellable = false;
    touchSession(session);
    try {
      const renamed = await runNoteOperation(session, updateRefs ? "renaming" : "moving", async token => {
        if (requestId) return recoveredNote(gateway, requestId);
        if (session.snapshot.room && session.dirty) await session.flush();
        if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
        const shown = { id: session.snapshot.record.id, path: from };
        return gateway.rename(shown, to, updateRefs, {
          signal: controller.signal,
          onProgress: progress => {
            if (mutationScope.current.isCurrent(token)) updateMutationActivity(session, progress, touchSession);
          }
        });
      });
      if (!mutationScope.current.isCurrent(token)) return;
      setPendingRenameRecovery(undefined);
      await syncAfterWrite(session);
      session.error = undefined;
      if (reportUndo) setRecoveryAction({ kind: "rename", from, to, id: renamed.id });
      touchSession(session);
      return renamed;
    } catch (error) {
      if (!mutationScope.current.isCurrent(token)) return;
      const message = gatewayError(error);
      session.error = message;
      const interruptedRequestId = pendingNoteRequestId(error) ??
        (requestId && gateway.pendingNoteMutations().some(operation => operation.requestId === requestId) ? requestId : undefined);
      setPendingRenameRecovery(interruptedRequestId ? { plan, updateRefs, requestId: interruptedRequestId } : undefined);
      if (interruptedRequestId) {
        if (noteSessions.current.active === session) {
          setPathDraft(to);
          setEditingPath({ path: from, id: session.snapshot.record.id });
        }
      } else if (noteSessions.current.active === session) {
        setPathDraft(session.document.path);
      }
      setNotice(noteSessions.current.active === session
        ? message
        : t`Couldn’t rename “${session.draft.title || session.document.path}”. ${message}`);
      touchSession(session);
      if (!reportUndo) throw error;
    } finally {
      if (!mutationScope.current.isCurrent(token)) return;
      if (session.mutationController === controller) {
        session.mutationController = undefined;
        session.mutationCancellable = false;
        touchSession(session);
      }
      renameRequest.current = undefined;
    }
  }

  function cancelRename() {
    setRenamePlan(undefined);
    renameRequest.current = undefined;
    const session = noteSessions.current.active;
    if (session) setPathDraft(session.document.path);
  }

  function saveProperties(session: NoteSession, patch: FieldPatch, against: JsonObject) {
    if (noteSessions.current.byId(session.snapshot.record.id) !== session || mutationScope.current.isFrozen) throw new StaleCollectionOperationError();
    if (!canEditNotes) throw new Error(t`You have view access, so changes can't be saved.`);
    const conflict = session.handoffFields(patch, against);
    if (conflict) return conflict;
    void session.save();
  }

  async function saveRecordSource(source: string, base: NoteDocument): Promise<NoteDocument | false> {
    if (mutationScope.current.isFrozen || !canEditNotes) return false;
    const token = mutationScope.current.token();
    const session = base.id ? noteSessions.current.byId(base.id) : undefined;
    if (!session || session.deleted) return false;
    try {
      // The Source input keeps the revision it opened on, even if the room flushes a newer one.
      await session.replacementBase();
      if (!mutationScope.current.isCurrent(token)) return false;
      const updated = await runNoteOperation(session, "properties", () => gateway.updateDocument(base, source, base.revision));
      if (!mutationScope.current.isCurrent(token)) return false;
      await syncAfterWrite(session);
      session.error = undefined;
      touchSession(session);
      return updated;
    } catch (error) {
      if (!mutationScope.current.isCurrent(token)) return false;
      const message = gatewayError(error);
      session.error = message;
      if (noteSessions.current.active !== session) setNotice(t`Couldn’t update source for “${session.draft.title || session.document.path}”. ${message}`);
      touchSession(session);
      throw new Error(message);
    }
  }

  /** Write an earlier version's text over the note once its pending edits have
   * saved. The text it replaces stays in history. */
  async function restoreVersion(target: NoteDocument, source: string): Promise<boolean> {
    if (mutationScope.current.isFrozen || !canEditNotes) return false;
    const token = mutationScope.current.token();
    const session = target.id && noteSessions.current.byId(target.id);
    if (!session || session.deleted) return false;
    try {
      const base = await session.replacementBase(target);
      if (!mutationScope.current.isCurrent(token)) return false;
      // Typing during the write would stay as a draft over the restored text and
      // autosave over it, so the note takes none until the restore lands.
      session.restoring = true;
      touchSession(session);
      try {
        await runNoteOperation(session, "saving", () => gateway.updateDocument(
          base,
          source,
          base.revision
        ));
        if (!mutationScope.current.isCurrent(token)) return false;
        await syncAfterWrite(session);
      } finally {
        session.restoring = false;
      }
      session.error = undefined;
      touchSession(session);
      return true;
    } catch (error) {
      if (!mutationScope.current.isCurrent(token)) return false;
      setNotice(t`Couldn’t restore “${session.draft.title || session.document.path}”. ${gatewayError(error)}`);
      touchSession(session);
      return false;
    }
  }

  async function validateNote() {
    if (mutationScope.current.isFrozen) return;
    const token = mutationScope.current.token();
    const session = noteSessions.current.active;
    if (!session) return;
    setNotice(undefined);
    try {
      await session.flush();
      const path = session.document.path;
      const diagnostics = await runNoteOperation(
        session,
        "validating",
        () => gateway.validate(path)
      );
      if (mutationScope.current.isCurrent(token) && noteSessions.current.active === session) {
        setNotice(diagnostics.length ? diagnostics.map((item) => item.message).join(" ") : t`No validation issues.`);
      }
    } catch (error) {
      if (!mutationScope.current.isCurrent(token)) return;
      const message = gatewayError(error);
      setNotice(noteSessions.current.active === session
        ? message
        : t`Couldn’t check “${session.draft.title || session.document.path}”. ${message}`);
    }
  }

  async function requestDelete(path: string, id?: string) {
    if (!path || batchRunning.current || mutationScope.current.isFrozen || !canDeleteNotes || deleteRequests.current.has(path)) return;
    const token = mutationScope.current.token();
    deleteRequests.current.add(path);
    try {
      const { session, note } = await actionDocument(path, id);
      if (mutationScope.current.isCurrent(token)) await deleteNote(note, session);
    } catch (error) { if (mutationScope.current.isCurrent(token)) setNotice(t`Couldn’t delete “${path}”. ${gatewayError(error)}`); }
    finally { deleteRequests.current.delete(path); }
  }

  async function deleteNote(note: NoteDocument, session: NoteSession | undefined, reportUndo = true) {
    if (mutationScope.current.isFrozen) return;
    const token = mutationScope.current.token();
    const path = note.path;
    assertCanCopyOrDelete(session);
    const position = noteOrder.indexOf(path);
    const next = position < 0 ? undefined : noteOrder[position + 1] ?? noteOrder[position - 1];
    if (session) session.deleted = true;
    const removal = indexController.stageRemoval(path);
    changeWorkspace((current) => forgetInWorkspace(current, path));
    if (session && noteSessions.current.active === session) {
      noteSessions.current.deactivate(session);
      setDocument(undefined);
      setDraft(undefined);
      clearSelection();
      if (next) void openNote(next);
    }
    // Acknowledge the delete at once: confirmation can take seconds, and the
    // note has already left the list. Undo becomes available once confirmed.
    const pendingRecovery: RecoveryAction | undefined = reportUndo ? { kind: "delete", document: note, pending: true } : undefined;
    if (pendingRecovery) setRecoveryAction(pendingRecovery);
    try {
      const deletedDocument = await runNoteOperation(session, "deleting", async (token) => {
        session?.assertShown(note);
        const snapshot = structuredClone(note);
        const recordId = await gateway.delete(note, note.revision, {
          onProgress: (progress) => {
            if (session && mutationScope.current.isCurrent(token)) updateMutationActivity(session, progress, touchSession);
          }
        });
        return { ...snapshot, recordId, restoreIntent: crypto.randomUUID() };
      });
      if (!mutationScope.current.owns(token)) return;
      const removed = session ?? (note.id ? noteSessions.current.byId(note.id) : noteSessions.current.get(path));
      if (removed) noteSessions.current.delete(removed);
      removal?.commit();
      setRecentPaths((current) => forgetRecentPath(current, path));
      if (pendingRecovery) setRecoveryAction((current) => current !== pendingRecovery ? current : { kind: "delete", document: deletedDocument });
      return deletedDocument;
    } catch (error) {
      if (pendingRecovery) setRecoveryAction((current) => current === pendingRecovery ? undefined : current);
      if (!mutationScope.current.owns(token)) return;
      if (session) session.deleted = false;
      removal?.rollback();
      if (session) { session.error = gatewayError(error); touchSession(session); }
      setNotice(t`Couldn’t delete “${path}”. ${gatewayError(error)}`);
      throw error;
    }
  }

  function restoreDeleted(note: DeletedNote) {
    const session = noteSessions.current.byId(note.recordId);
    return runNoteOperation(session, "saving", () => {
      session?.assertDecided();
      return gateway.restore(note);
    });
  }

  async function undoRecovery() {
    const action = recoveryAction;
    if (!action || recoveryBusy || mutationScope.current.isFrozen || (action.kind === "delete" && action.pending)) return;
    const token = mutationScope.current.token();
    setRecoveryBusy(true);
    setNotice(undefined);
    try {
      if (action.kind === "batch") {
        const result = await runNoteBatch(action.changes.map((change) => change.document.path), async (path) => {
          if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
          const change = action.changes.find((item) => item.document.path === path)!;
          if (change.kind === "delete") {
            const restored = await restoreDeleted(change.document);
            if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
            indexController.create(summaryFromDocument(restored)); onRestore(restored.path);
          } else {
            const { session, note } = await actionDocument(path, change.document.id);
            await runNoteOperation(session, "properties", () => gateway.updateDocument(note,
              replaceDocumentFrontmatter(note.document, change.document.frontmatter), change.revision));
            if (!mutationScope.current.isCurrent(token)) throw new StaleCollectionOperationError();
            await syncAfterWrite(session);
          }
          return path;
        });
        if (!mutationScope.current.isCurrent(token)) return;
        const failed = new Set(result.failed.map((item) => item.path));
        const remaining = action.changes.filter((change) => failed.has(change.document.path));
        setRecoveryAction((current) => {
          if (current !== action) return current;
          return remaining.length ? { ...action, changes: remaining, message: batchMessage("Restored", result) } : undefined;
        });
        if (!remaining.length) setNotice(t`Restored selected notes.`, "success");
        return;
      }
      if (action.kind === "pin") {
        setPin(action.path, action.pinned);
      } else if (action.kind === "mention") {
        const { session, note } = await actionDocument(action.path, action.id);
        await runNoteOperation(session, "saving", async () => {
          if (note.body !== action.after) throw new Error(t`That note changed after linking. Undo would overwrite its newer text.`);
          await writeBody(session, note, action.before);
        });
        if (!mutationScope.current.isCurrent(token)) return;
        setNotice(t`Restored unlinked mention.`, "success");
      } else if (action.kind === "delete") {
        const restored = await restoreDeleted(action.document);
        if (!mutationScope.current.isCurrent(token)) return;
        indexController.create(summaryFromDocument(restored));
        clearSelection();
        if (await openNote(restored.path, { recordId: restored.id })) { onRestore(restored.path); focusNoteList(); }
        if (!mutationScope.current.isCurrent(token)) return;
        setNotice(t`Restored ${noteTitle(restored, typeDescriptors)}`, "success");
      } else {
        const moves = action.kind === "move" ? [...action.paths] : [action];
        const result = await runNoteBatch([...moves].reverse().map((move) => move.to), async (path) => {
          const move = moves.find((move) => move.to === path)!;
          if (!move.id) throw new Error(t`This item changed elsewhere. Review the latest version before trying again.`);
          const session = noteSessions.current.byId(move.id);
          const target = { path: move.to, id: move.id };
          if (session) {
            await runNoteOperation(session, "renaming", () => gateway.rename(target, move.from));
            await syncAfterWrite(session);
          } else await renameClosed(target, move.from);
          return move;
        });
        if (!mutationScope.current.isCurrent(token)) return;
        if (result.failed.length) {
          const failed = new Set(result.failed.map((item) => item.path));
          if (action.kind === "move") setRecoveryAction((current) => current === action ? { ...action, paths: moves.filter((move) => failed.has(move.to)), message: batchMessage("Restored", result) } : current);
          else setNotice(batchMessage("Restored", result));
          return;
        }
        setNotice(t`Restored note paths.`, "success");
      }
      setRecoveryAction((current) => current === action ? undefined : current);
    } catch (error) {
      if (mutationScope.current.isCurrent(token)) setNotice(t`Couldn’t undo that change. ${gatewayError(error)}`);
    } finally {
      if (mutationScope.current.isCurrent(token)) setRecoveryBusy(false);
    }
  }

  function clearRenameRequest() { renameRequest.current = undefined; }

  function resetNoteActions() {
    setPendingRenameRecovery(undefined);
    setBulkBusy(false);
    setRecoveryAction(undefined);
    setRecoveryBusy(false);
    setLinkingMention(false);
    clearRenameRequest();
    deleteRequests.current.clear();
  }

  let recoveryMessage: string | undefined;
  if (recoveryAction) {
    switch (recoveryAction.kind) {
      case "pin": recoveryMessage = recoveryAction.pinned ? t`Unpinned` : t`Pinned`; break;
      case "mention": recoveryMessage = t`Linked mention.`; break;
      case "batch": recoveryMessage = recoveryAction.message; break;
      case "delete": {
        const title = noteTitle(recoveryAction.document, typeDescriptors);
        recoveryMessage = recoveryAction.pending ? t`Deleting ${title}…` : t`Deleted ${title}`;
        break;
      }
      case "move": {
        const moved = plural(recoveryAction.paths.length, { one: "Moved # note.", other: "Moved # notes." });
        const links = recoveryAction.references ? plural(recoveryAction.references, { one: "Also updated links in # note.", other: "Also updated links in # notes." }) : "";
        recoveryMessage = recoveryAction.message ?? [moved, links].filter(Boolean).join(" ");
        break;
      }
      case "rename": recoveryMessage = t`Renamed to “${recoveryAction.to}”.`; break;
    }
  }
  function togglePin(path: string) {
    const pinned = pinnedPaths.includes(path);
    setPin(path, !pinned);
    setRecoveryAction({ kind: "pin", id: crypto.randomUUID(), path, pinned });
  }
  return { recoveryMessage, togglePin, renameNote, duplicateNote, linkUnlinkedMention, applyBulkProperties, deleteSelectedNotes,
    onMoveNotes, requestRename, performRename, cancelRename, saveProperties, saveRecordSource, restoreVersion,
    validateNote, requestDelete, undoRecovery, pendingRenameRecovery,
    bulkBusy, recoveryAction, setRecoveryAction, recoveryBusy, setRecoveryBusy, linkingMention,
    clearRenameRequest, resetNoteActions };
}
