import { t, plural } from "@lingui/core/macro";
import { UploadProgress } from "@mdbase-dev/ui/upload-progress";
import { isMdbaseError } from "@mdbase-dev/sdk";
import { useRef, useState } from "react";
import { MdbaseConnectError, type MdbaseFileProgress } from "./connect-types";
import { trackMdbaseMarkProgress } from "@mdbase-dev/ui/mark-activity";
import { UnconfirmedFileUpload } from "./gateway";
import type { ActionMenuItem } from "./ContextMenu";
import { FilePlusIcon as FilePlus } from "./icons";
import type { FileInventoryController } from "./file-inventory-controller";
import type { CollectionFile, CollectionGateway } from "./model";
import { NOTE_SESSION_TIMEOUT_MS } from "./note";
import type { NoteSession } from "./note-session";
import { FrozenCollectionError, StaleCollectionOperationError, type CollectionMutationScope } from "./collection-mutation-scope";

export type AttachmentUploader = (file: File) => Promise<string>;

export interface AttachmentUploadFailure {
  message: string;
  retryable: boolean;
}

export class AttachmentUploadStopped extends Error {}

function unconfirmedUpload(name: string): string {
  return t`Couldn’t confirm whether ${name} was uploaded. Check the collection’s files before uploading again.`;
}

/** Translate transfer failures, never exposing provider/transport diagnostics in the note. */
export function attachmentUploadFailure(name: string, error: unknown): AttachmentUploadFailure {
  const sdk = error instanceof MdbaseConnectError ? error : undefined;
  const failure = error instanceof Error || error instanceof DOMException ? error : undefined;
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined;
  const diagnostic = [failure?.message ?? "", cause?.message ?? ""].join(" ");
  const status = sdk?.status ?? Number(diagnostic.match(/\bHTTP\s+(\d{3})\b/iu)?.[1]);
  const permanent = (message: string) => ({ message, retryable: false });
  if (status === 413 || /too large|per-file limit|exceed.*(?:size|limit)|size.*exceed/iu.test(diagnostic)) {
    // Current upload errors don't expose a typed byte limit. Use a limit only
    // when the service actually reports it; never assume a collection's quota.
    const amount = "(\\d+(?:\\.\\d+)?\\s*(?:bytes|[KMGT]i?B))";
    const limit = diagnostic.match(new RegExp(`${amount}\\s+(?:(?:file|upload|size)\\s+)?limit`, "iu"))?.[1]
      ?? diagnostic.match(new RegExp(`(?:limit|maximum file size)\\s*(?:of|is|:|=)?\\s*${amount}`, "iu"))?.[1];
    return permanent(limit ? t`${name} is larger than the ${limit.trim()} limit.` : t`${name} is too large to upload.`);
  }
  if (status === 415 || /(?:unsupported|invalid) (?:media|file|content) type|file type.*not supported/iu.test(diagnostic)) {
    return permanent(t`${name} is a file type that can’t be uploaded.`);
  }
  if (sdk?.problem.category === "authorization" || status === 401 || status === 403
      || /permission|not authorized|access denied|forbidden/iu.test(diagnostic)) {
    return permanent(t`You don’t have permission to upload ${name}.`);
  }
  // An uncertain mutation outcome must be resolved, not uploaded again.
  if (sdk?.outcomeUnknown || isMdbaseError(error, "outcome_unknown")) return permanent(unconfirmedUpload(name));
  const timedOut = sdk?.code === "timeout" || failure?.name === "TimeoutError"
    || /timed? out|timeout/iu.test(diagnostic);
  const network = /failed to fetch|network(?:error| request| connection| error)|connection (?:lost|reset)/iu.test(diagnostic);
  const retryable = timedOut || network || status === 408 || status === 429 || status >= 500 && status < 600 || Boolean(sdk?.retryable);
  if (timedOut) return { message: t`Uploading ${name} took too long. Try again.`, retryable };
  if (network) return { message: t`Couldn’t upload ${name}. Check your connection and try again.`, retryable };
  if (retryable) return { message: t`Couldn’t upload ${name} right now. Try again shortly.`, retryable };
  // Collections keep `.md` paths for notes, so the authority refuses them as attachments.
  if (/\.md$/iu.test(name)) return permanent(t`Couldn’t upload ${name}. Files ending in .md are notes, so they can’t be attached.`);
  return permanent(t`Couldn’t upload ${name}.`);
}

interface AttachmentUploadState {
  name: string;
  progress?: MdbaseFileProgress;
}

/** The foreground wait and the SDK transfer have independent lifetimes after submission. */
class AttachmentFileTransfer {
  readonly controller = new AbortController();
  confirming = false;
  constructor(readonly name: string) {}
  private endWait!: (reason: AttachmentUploadStopped) => void;
  readonly stopped = new Promise<AttachmentUploadStopped>(resolve => { this.endWait = resolve; });

  stop() {
    this.endWait(new AttachmentUploadStopped(this.confirming ? unconfirmedUpload(this.name) : t`The operation was cancelled.`));
    if (!this.confirming) this.controller.abort();
  }
}

/** Owns the foreground slot across all files in one selection. */
interface AttachmentOperation { file?: AttachmentFileTransfer }

export interface AttachmentUploadController {
  input: React.RefObject<HTMLInputElement | null>;
  uploadInput: React.RefObject<HTMLInputElement | null>;
  upload?: AttachmentUploadState;
  /** Links for the note editor whose key is `editorKey`; no other note may apply them. */
  insertion?: AttachmentInsertion;
  disabled: boolean;
  stop(): void;
  attach(files: readonly File[]): Promise<void>;
  /** Upload files directly into the collection without modifying any note. */
  uploadFiles(files: readonly File[], folder?: string): Promise<void>;
  /** Open the file picker to upload files directly into the collection. */
  pickFiles(mode?: "collection" | "note"): void;
  requestAccess(): Promise<boolean>;
  dropFiles(files: readonly File[], folder?: string): Promise<void>;
  uploadReference: AttachmentUploader;
  /** Drop a queued insertion unless it belongs to the editor now shown. */
  keepInsertionFor(editorKey: string | undefined): void;
  reset(): void;
}

export type AttachmentUploadGesture = Pick<AttachmentUploadController, "requestAccess" | "uploadReference">;

export interface AttachmentInsertion {
  id: number; editorKey: string; text: string; block: true;
  /** The editor that inserted the links says so: no other pane of the note inserts them again. */
  applied(): void;
}

export function useAttachmentUpload(input: {
  gateway: CollectionGateway;
  inventory: FileInventoryController;
  activeSession: () => NoteSession | undefined;
  scope: CollectionMutationScope;
  setNotice: (message?: string, tone?: "info" | "success" | "error") => void
}): AttachmentUploadController {
  const activeSession = useRef(input.activeSession);
  activeSession.current = input.activeSession;
  const pickerSession = useRef<NoteSession>(undefined);
  const fileInput = useRef<HTMLInputElement>(null);
  const directUploadInput = useRef<HTMLInputElement>(null);
  const sequence = useRef(0);
  const activeTransfer = useRef<AttachmentOperation | undefined>(undefined);
  // A submitted file may still claim its path after the foreground wait ends.
  const reservedPaths = useRef(new Map<string | undefined, Set<string>>());
  const [upload, setUpload] = useState<AttachmentUploadState>();
  const [insertion, setInsertion] = useState<AttachmentInsertion>();

  function startTransfer() {
    if (activeTransfer.current) {
      input.setNotice(t`Uploading files…`, "info");
      return;
    }
    const transfer: AttachmentOperation = {};
    activeTransfer.current = transfer;
    return transfer;
  }

  function finishTransfer(transfer: AttachmentOperation) {
    if (activeTransfer.current !== transfer) return;
    activeTransfer.current = undefined;
    setUpload(undefined);
  }

  function stop() {
    const transfer = activeTransfer.current;
    if (!transfer) return;
    transfer.file?.stop();
    finishTransfer(transfer);
  }

  function attach(files: readonly File[]): Promise<void> {
    if (input.scope.isFrozen) {
      input.setNotice(new FrozenCollectionError().message);
      return Promise.resolve();
    }
    const token = input.scope.token();
    return input.scope.register(token, performAttach(files, token));
  }

  async function uploadFiles(files: readonly File[], folder?: string): Promise<void> {
    if (files.length === 0) return;
    if (input.scope.isFrozen) {
      input.setNotice(new FrozenCollectionError().message);
      return;
    }
    const token = input.scope.token();
    try {
      await input.scope.register(token, uploadBatch(files, token, undefined, folder));
    } catch (error) {
      input.setNotice(error instanceof StaleCollectionOperationError ? error.message : attachmentUploadFailure(files[0]!.name, error).message);
    }
  }

  async function requestAccess(): Promise<boolean> {
    if (input.scope.isFrozen) return false;
    if (activeTransfer.current) {
      input.setNotice(t`Uploading files…`, "info");
      return false;
    }
    const token = input.scope.token();
    try {
      const status = await input.gateway.requestAttachmentAccess?.();
      if (!input.scope.isCurrent(token)) return false;
      if (status === "declined") input.setNotice(t`Attachment access was declined.`, "error");
      if (status === "cancelled") input.setNotice(t`Attachment access request cancelled.`, "info");
      return status !== "declined" && status !== "cancelled";
    } catch {
      if (input.scope.isCurrent(token)) input.setNotice(t`Couldn’t request attachment access. Try again.`, "error");
      return false;
    }
  }

  async function dropFiles(files: readonly File[], folder?: string) {
    if (files.length && await requestAccess()) await uploadFiles(files, folder);
  }

  async function pickFiles(mode: "collection" | "note" = "collection") {
    const picker = mode === "note" ? fileInput.current : directUploadInput.current;
    if (input.scope.isFrozen || picker?.disabled) {
      input.setNotice(new FrozenCollectionError().message);
      return;
    }
    if (!picker) {
      input.setNotice(t`Couldn’t open the file picker.`);
      return;
    }
    const session = mode === "note" ? input.activeSession() : undefined;
    if (mode === "note" && !session) return;
    if (!await requestAccess() || (mode === "note" && session !== activeSession.current())) return;
    // Connect can consume the click that opened its window. A picker needs a
    // fresh user activation once the person returns from approval.
    if (navigator.userActivation && !navigator.userActivation.isActive) {
      input.setNotice(t`Attachment access granted. Choose files again to open the file picker.`, "success");
      return;
    }
    if (mode === "note") {
      pickerSession.current = session;
      picker.oncancel = () => { pickerSession.current = undefined; };
    }
    picker.click();
  }

  async function performAttach(files: readonly File[], token: ReturnType<CollectionMutationScope["token"]>) {
    const session = pickerSession.current ?? input.activeSession();
    pickerSession.current = undefined;
    if (!files.length) return;
    if (!session || (!session.roomReady && !await session.waitForRoom(NOTE_SESSION_TIMEOUT_MS)) ||
        activeSession.current() !== session || !input.scope.isCurrent(token) || session.deleted) {
      input.setNotice(files.map(file => attachmentUploadFailure(file.name, undefined).message).join(" "), "error");
      return;
    }
    await uploadBatch(files, token, session);
  }

  async function uploadBatch(
    files: readonly File[],
    token: ReturnType<CollectionMutationScope["token"]>,
    session?: NoteSession,
    folder = "Attachments"
  ) {
    const transfer = startTransfer();
    if (!transfer) return;
    const uploadedFiles: CollectionFile[] = [];
    const references: string[] = [];
    const failures: string[] = [];
    let stopMessage: string | undefined;
    const markProgress = trackMdbaseMarkProgress();
    input.setNotice(undefined);
    try {
      for (const [index, source] of files.entries()) {
        if (!input.scope.isCurrent(token)) {
          failures.push(new FrozenCollectionError().message);
          break;
        }
        try {
          const uploaded = await uploadOne(transfer, source, session, folder, token, fraction =>
            markProgress.update((index + fraction) / files.length));
          if (uploaded instanceof AttachmentUploadStopped) {
            stopMessage = uploaded.message;
            break;
          }
          if (!input.scope.owns(token)) return;
          uploadedFiles.push(uploaded);
          if (session) references.push(attachmentReference(uploaded, session.document.path));
        } catch (error) {
          if (!input.scope.owns(token)) return;
          failures.push(attachmentUploadFailure(source.name, error).message);
        }
        markProgress.update((index + 1) / files.length);
      }
      if (!input.scope.owns(token)) return;
      const announce = (...args: Parameters<typeof input.setNotice>) => {
        if (!activeTransfer.current || activeTransfer.current === transfer) input.setNotice(...args);
      };
      const summary = [...failures, stopMessage].filter(Boolean).join(" ");
      const announceProblem = (message: string) => failures.length ? announce(message) : announce(message, "info");
      const uploaded = uploadedFiles.length;
      const total = files.length;
      if (!uploaded) {
        announceProblem(summary);
        return;
      }
      if (session) {
        if (input.scope.isFrozen || activeSession.current() !== session || session.deleted) {
          const changed = plural(references.length, { one: `The file was uploaded, but the note changed before its link could be inserted.`, other: `The files were uploaded, but the note changed before its link could be inserted.` });
          if (summary) announceProblem(`${changed} ${summary}`);
          else announce(changed, "success");
          return;
        }
        const id = ++sequence.current;
        setInsertion({
          id, editorKey: session.editorSessionKey, text: references.join("\n"), block: true,
          applied: () => setInsertion(current => current?.id === id ? undefined : current)
        });
      }
      if (summary) {
        announceProblem(`${t`Uploaded ${uploaded} of ${total} files.`} ${summary}`);
      } else if (session) {
        announce(total === 1
          ? t`Uploaded “${files[0]!.name}”. The collection file is committed; the note link is saving separately.`
          : plural(files.length, { one: "Uploaded # file. The collection file is committed; the note link is saving separately.", other: "Uploaded # files. The collection file is committed; the note link is saving separately." }), "success");
      } else {
        announce(uploaded === 1
          ? t`Uploaded “${uploadedFiles[0]!.path}”.`
          : plural(uploadedFiles.length, { one: "Uploaded # file.", other: "Uploaded # files." }), "success");
      }
    } finally {
      finishTransfer(transfer);
      markProgress.cancel();
    }
  }

  function uploadReference(source: File): Promise<string> {
    const transfer = input.scope.run(async (token): Promise<{ reference: string } | { error: unknown }> => {
      const session = activeSession.current();
      if (!session || session.deleted) throw new Error(t`The note is no longer editable.`);
      const owner = startTransfer();
      if (!owner) return { error: new AttachmentUploadStopped(t`Uploading files…`) };
      const markProgress = trackMdbaseMarkProgress();
      try {
        const file = await uploadOne(owner, source, session, "Attachments", token, markProgress.update);
        if (file instanceof AttachmentUploadStopped) {
          if (input.scope.owns(token) && !activeTransfer.current) input.setNotice(file.message, "info");
          return { error: file };
        }
        if (input.scope.isFrozen || activeSession.current() !== session || session.deleted) {
          throw new Error(t`The file was uploaded, but the note changed before its link could be inserted.`);
        }
        return { reference: attachmentReference(file, session.document.path) };
      } catch (error) {
        // Like menu uploads, a failed attachment must not block collection switching.
        // Publication/errors still belong to this widget, outside the scope's drain.
        return { error };
      } finally {
        finishTransfer(owner);
        markProgress.cancel();
      }
    });
    return transfer.then((outcome) => {
      if ("error" in outcome) throw outcome.error;
      return outcome.reference;
    });
  }

  function uploadOne(
    transfer: AttachmentOperation,
    source: File,
    session: NoteSession | undefined,
    folder: string,
    token: ReturnType<CollectionMutationScope["token"]>,
    reportFraction: (fraction: number) => void
  ): Promise<CollectionFile | AttachmentUploadStopped> {
    const file = new AttachmentFileTransfer(source.name);
    transfer.file = file;
    setUpload({ name: source.name });
    const owner = token.collectionId;
    const reserved = reservedPaths.current.get(owner) ?? new Set<string>();
    reservedPaths.current.set(owner, reserved);
    const occupied = new Set([...reserved, ...input.inventory.getSnapshot().files.map((file) => normalizedFilePath(file.path))]);
    const path = session ? availableAttachmentPath(session.document.path, source.name, occupied)
      : availableFilePath(folder, source.name, occupied);
    const key = normalizedFilePath(path);
    reserved.add(key);
    const releasePath = () => {
      reserved.delete(key);
      if (!reserved.size) reservedPaths.current.delete(owner);
    };
    const accept = (uploaded: CollectionFile) => {
      releasePath();
      if (input.scope.owns(token)) input.inventory.upsert(uploaded);
      return uploaded;
    };
    const commit = input.gateway.uploadFile(path, source, {
      signal: file.controller.signal,
      onProgress: progress => {
        if (activeTransfer.current?.file !== file || !input.scope.owns(token)) return;
        // Once all bytes are sent, a later transport notification cannot undo submission.
        if (file.confirming) return;
        file.confirming = progress.phase === "confirming" || (progress.phase === "uploading"
          && progress.totalBytes > 0 && progress.transferredBytes >= progress.totalBytes);
        setUpload({ name: source.name, progress });
        if (progress.totalBytes > 0) reportFraction(Math.min(1, progress.transferredBytes / progress.totalBytes));
      }
    }).then(accept, error => {
      if (error instanceof UnconfirmedFileUpload) {
        void error.confirmation.then(accept, releasePath);
      } else {
        releasePath();
      }
      throw error;
    });
    // The original promise keeps its path and publishes its verified readback even after Stop waiting.
    return Promise.race([file.stopped, commit]);
  }

  function keepInsertionFor(editorKey: string | undefined) {
    setInsertion((current) => current?.editorKey === editorKey ? current : undefined);
  }

  function reset() {
    sequence.current += 1;
    activeTransfer.current = undefined;
    setUpload(undefined);
    setInsertion(undefined);
    if (fileInput.current) fileInput.current.value = "";
    if (directUploadInput.current) directUploadInput.current.value = "";
  }

  return {
    input: fileInput,
    uploadInput: directUploadInput,
    upload,
    insertion,
    disabled: input.scope.isFrozen,
    stop,
    attach,
    uploadFiles,
    pickFiles,
    requestAccess,
    dropFiles,
    uploadReference,
    keepInsertionFor,
    reset
  };
}

export function attachmentMenuItem(
  controller: AttachmentUploadController,
  canAttach: boolean,
  enabled: boolean
): ActionMenuItem {
  return {
    label: controller.upload ? t`Attaching file…` : canAttach ? t`Attach file…` : t`Request attachment access`,
    icon: <FilePlus aria-hidden="true" />,
    disabled: !enabled || Boolean(controller.upload) || controller.disabled,
    onSelect: () => controller.pickFiles("note")
  };
}

export function AttachmentProgress({ controller }: { controller: AttachmentUploadController }) {
  const upload = controller.upload;
  if (!upload) return null;
  const progress = upload.progress;
  return <UploadProgress name={upload.name} onStop={controller.stop} state={
    progress?.phase === "uploading"
      ? { phase: "transferring", transferredBytes: progress.transferredBytes, totalBytes: progress.totalBytes }
      : { phase: progress?.phase === "confirming" ? "confirming" : "preparing" }
  } />;
}

export function CollectionFileUploadInput({
  controller,
  folder
}: {
  controller: AttachmentUploadController;
  folder?: string;
}) {
  return <input
    ref={controller.uploadInput}
    className="attachment-input"
    type="file"
    multiple
    tabIndex={-1}
    aria-hidden="true"
    disabled={controller.disabled}
    onChange={(event) => {
      const files = [...(event.currentTarget.files ?? [])];
      event.currentTarget.value = "";
      void controller.uploadFiles(files, folder);
    }}
  />;
}

export function NoteAttachmentInput({ controller }: { controller: AttachmentUploadController }) {
  return <input
    ref={controller.input}
    className="attachment-input"
    type="file"
    multiple
    tabIndex={-1}
    aria-hidden="true"
    disabled={controller.disabled}
    onChange={(event) => {
      const files = [...(event.currentTarget.files ?? [])];
      event.currentTarget.value = "";
      void controller.attach(files);
    }}
  />;
}

export function availableAttachmentPath(notePath: string, sourceName: string, occupied: ReadonlySet<string>): string {
  const folderIndex = notePath.lastIndexOf("/");
  const noteFolder = folderIndex >= 0 ? notePath.slice(0, folderIndex) : "";
  const attachmentFolder = noteFolder ? `${noteFolder}/Attachments` : "Attachments";
  return availableFilePath(attachmentFolder, sourceName, occupied);
}

export function availableFilePath(folder: string, sourceName: string, occupied: ReadonlySet<string>): string {
  const targetFolder = folder.replace(/^\/+|\/+$/gu, "") || "Attachments";
  const safeName = safeAttachmentName(sourceName);
  const extensionIndex = safeName.lastIndexOf(".");
  const hasExtension = extensionIndex > 0;
  const stem = hasExtension ? safeName.slice(0, extensionIndex) : safeName;
  const extension = hasExtension ? safeName.slice(extensionIndex) : "";
  let candidate = `${targetFolder}/${safeName}`;
  let copy = 2;
  while (occupied.has(normalizedFilePath(candidate))) candidate = `${targetFolder}/${stem} (${copy++})${extension}`;
  return candidate;
}

function safeAttachmentName(name: string): string {
  const cleaned = name.normalize("NFC")
    .replace(/[\\/\u0000-\u001f\u007f<>[\]]+/gu, "-")
    .replace(/^\.+|\s+$/gu, "").trim();
  return cleaned || "attachment";
}

function normalizedFilePath(path: string): string {
  return path.normalize("NFC").toLocaleLowerCase();
}

/** A link to `file` from the note at `notePath`. A Markdown link's path is
 * read from the note's folder; a wikilink path is read from the collection root. */
function attachmentReference(file: CollectionFile, notePath: string): string {
  const label = file.path.slice(file.path.lastIndexOf("/") + 1).replace(/[\]\\]/gu, "-");
  const mediaType = file.mediaType?.toLocaleLowerCase() ?? "";
  if (mediaType === "application/pdf" || mediaType.startsWith("audio/") || mediaType.startsWith("video/")) return `![[${file.path}]]`;
  const link = `[${label}](<${pathFromNote(notePath, file.path)}>)`;
  return mediaType.startsWith("image/") ? `!${link}` : link;
}

function pathFromNote(notePath: string, path: string): string {
  const from = notePath.split("/").slice(0, -1);
  const to = path.split("/");
  let shared = 0;
  while (shared < from.length && shared < to.length - 1 && from[shared] === to[shared]) shared += 1;
  return [...from.slice(shared).map(() => ".."), ...to.slice(shared)].join("/");
}
