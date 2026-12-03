import { t } from "@lingui/core/macro";
import { BlockWidget, renderedBlocks } from "@mdbase-dev/ui/live-preview";
import { i18n } from "@lingui/core";
import { EditorSelection, EditorState, StateEffect, StateField, Transaction, type Extension, type Text } from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import { AttachmentUploadStopped, attachmentUploadFailure, type AttachmentUploadGesture, type AttachmentUploadFailure } from "./AttachmentUpload";
import { Decoration, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import type { FileAssetSnapshot } from "./file-asset-store";
import { formatFileSize } from "./collection-browser";
import { fileAssetKey, isInlinePreviewable, isTextPreviewable } from "./file-reference-resolution";
import { HTML_IFRAME_SANDBOX, isHtmlPreviewFile, MAX_HTML_PREVIEW_BYTES, prepareHtmlPreviewDocument } from "./html-preview";
import type { ResolvedFileReference } from "./use-file-assets";
import { embedActions, focusEmbedOnPointer } from "./embed-actions";
import { embedPositions, visibleEmbeds } from "./code-editor-embed-positions";

const fileEmbeds = embedPositions<ResolvedFileReference>();

/** Gives the editor a parse of the note's file embeds; see `embedPositions`. */
export const parsedFileEmbeds = fileEmbeds.parsed;

class FileEmbedWidget extends BlockWidget {
  readonly locale = i18n.locale;
  protected readonly heightKey: string;
  private unmountInlinePdf?: () => void;
  private textRequest?: AbortController;

  constructor(
    readonly reference: ResolvedFileReference,
    readonly open: ((asset: Extract<FileAssetSnapshot, { status: "ready" }>) => void) | undefined
  ) {
    super();
    this.heightKey = `file-embed:${fileAssetKey(reference.file)}`;
  }

  eq(other: FileEmbedWidget) {
    const current = this.reference.asset;
    const next = other.reference.asset;
    return this.locale === other.locale && Boolean(this.open) === Boolean(other.open)
      && current.file.fileId === next.file.fileId
      && current.file.revision === next.file.revision
      && current.status === next.status
      && (current.status !== "ready" || next.status !== "ready"
        || (current.url === next.url && current.sourceText === next.sourceText))
      && this.reference.label === other.reference.label;
  }

  protected draw(_view: EditorView, hold: () => () => void) {
    const { asset, label } = this.reference;
    const filename = asset.file.path.split("/").at(-1) ?? asset.file.path;
    const preview = document.createElement("figure");
    preview.className = `cm-file-embed cm-file-embed-${asset.file.mediaClass} ${asset.status}`;
    preview.tabIndex = 0;
    focusEmbedOnPointer(preview);
    preview.setAttribute("aria-label", t`Preview ${filename}`);

    if (!isInlinePreviewable(asset.file)) {
      const unavailable = document.createElement("div");
      unavailable.className = "cm-file-embed-status";
      unavailable.textContent = t`No inline preview is available for ${filename}.`;
      preview.append(unavailable);
    } else if (asset.status === "ready") {
      if (asset.file.mediaClass === "image") {
        const image = document.createElement("img");
        image.src = asset.url;
        image.alt = label ?? filename;
        image.loading = "lazy";
        const loaded = hold();
        image.addEventListener("load", loaded);
        image.addEventListener("error", loaded);
        preview.append(image);
      } else if (asset.file.mediaClass === "pdf") {
        const cover = document.createElement("button");
        cover.type = "button";
        cover.className = "cm-file-embed-pdf-cover";
        cover.setAttribute("aria-label", t`Open ${filename}`);
        const mark = document.createElement("span");
        mark.textContent = "PDF";
        const prompt = document.createElement("span");
        prompt.textContent = t`Open document`;
        cover.append(mark, prompt);
        cover.addEventListener("click", () => this.activatePdf(preview, cover, asset.url, filename));
        preview.append(cover);
      } else if (asset.file.mediaClass === "audio" || asset.file.mediaClass === "video") {
        const media = document.createElement(asset.file.mediaClass === "audio" ? "audio" : "video");
        media.src = asset.url;
        media.controls = true;
        media.preload = "metadata";
        if (asset.file.mediaClass === "video") {
          const loaded = hold();
          media.addEventListener("loadedmetadata", loaded);
          media.addEventListener("error", loaded);
        }
        preview.append(media);
      } else if (isHtmlPreviewFile(asset.file)) {
        if (asset.sourceText !== undefined) {
          const frame = document.createElement("iframe");
          frame.className = "cm-file-embed-html-frame";
          frame.title = t`HTML preview, ${filename}`;
          frame.setAttribute("sandbox", HTML_IFRAME_SANDBOX);
          frame.setAttribute("referrerpolicy", "no-referrer");
          frame.srcdoc = prepareHtmlPreviewDocument(asset.sourceText);
          preview.append(frame);
        } else {
          const status = document.createElement("div");
          status.className = "cm-file-embed-status";
          status.textContent = asset.file.size > MAX_HTML_PREVIEW_BYTES
            ? t`HTML preview is limited to ${formatFileSize(MAX_HTML_PREVIEW_BYTES)}.`
            : t`No inline preview is available for ${filename}.`;
          preview.append(status);
        }
      } else if (isTextPreviewable(asset.file)) {
        const pre = document.createElement("pre");
        const code = document.createElement("code");
        code.textContent = t`Opening text preview…`;
        pre.append(code);
        preview.append(pre);
        const request = new AbortController();
        this.textRequest = request;
        const loaded = hold();
        void fetch(asset.url, { signal: request.signal })
          .then((response) => response.text())
          .then((text) => {
            if (!request.signal.aborted && code.isConnected) code.textContent = text;
          })
          .catch((error: unknown) => {
            if (!request.signal.aborted && code.isConnected) {
              code.textContent = error instanceof Error ? error.message : t`The text preview could not be opened.`;
            }
          })
          .finally(loaded);
      }
    } else {
      // The file's preview takes this widget's place when it has opened.
      if (asset.status === "loading" || asset.status === "idle") hold();
      const status = document.createElement("div");
      status.className = "cm-file-embed-status";
      status.setAttribute("role", "status");
      status.textContent = asset.status === "loading" || asset.status === "idle"
        ? t`Opening ${filename}`
        : asset.error;
      preview.append(status);
    }

    const caption = document.createElement("figcaption");
    caption.textContent = label || filename;
    caption.title = asset.file.path;
    preview.append(caption, embedActions(asset.file.path, filename,
      asset.status === "ready" && asset.file.mediaClass !== "pdf" && this.open
        ? () => this.open?.(asset) : undefined));
    return preview;
  }

  ignoreEvent(event: Event) {
    return event.target instanceof Element && Boolean(event.target.closest(".cm-file-embed"));
  }

  protected discard() {
    this.textRequest?.abort("Text embed released");
    this.unmountInlinePdf?.();
  }

  private activatePdf(preview: HTMLElement, cover: HTMLElement, src: string, filename: string) {
    if (preview.classList.contains("cm-file-embed-active")) return;
    preview.classList.add("cm-file-embed-active");
    preview.setAttribute("aria-label", t`PDF embed, ${filename}`);
    const viewer = document.createElement("div");
    viewer.className = "cm-file-embed-pdf-viewer";
    viewer.tabIndex = 0;
    viewer.setAttribute("role", "region");
    viewer.setAttribute("aria-label", t`Embedded PDF, ${filename}`);
    cover.replaceWith(viewer);
    viewer.focus({ preventScroll: true });
    void import("./inline-pdf-viewer").then(({ mountInlinePdfViewer }) => {
      if (!viewer.isConnected) return;
      const root = mountInlinePdfViewer(viewer, src, filename);
      this.unmountInlinePdf = () => root.unmount();
    });
  }
}

interface PendingAttachment {
  id: number;
  position: number;
  file: File;
  error?: AttachmentUploadFailure;
  retry: () => void;
  remove: () => void;
}

const changeAttachment = StateEffect.define<PendingAttachment>();
const removeAttachment = StateEffect.define<number>();
const pendingAttachments = StateField.define<readonly PendingAttachment[]>({
  create: () => [],
  update(jobs, transaction) {
    // These are view-local anchors, never placeholder text in a saved note.
    const completed = transaction.effects.find((effect) => effect.is(removeAttachment))?.value;
    let next = jobs.filter((job) => {
      let deleted = false;
      transaction.changes.iterChangedRanges((from, to) => {
        if (from !== to && from <= job.position && to >= job.position) deleted = true;
      });
      return !deleted;
    }).map((job) => ({ ...job, position: transaction.changes.mapPos(job.position,
      typeof completed === "number" && job.id < completed ? -1 : 1) }));
    for (const effect of transaction.effects) {
      if (effect.is(removeAttachment)) next = next.filter((job) => job.id !== effect.value);
      if (effect.is(changeAttachment)) {
        next = next.filter((job) => job.id !== effect.value.id);
        next.push(effect.value);
      }
    }
    return next;
  }
});

interface AttachmentStatus { readonly locale: string; readonly job: PendingAttachment; readonly disabled: boolean }

function sameAttachment(a: AttachmentStatus, b: AttachmentStatus) {
  return a.locale === b.locale && a.job.id === b.job.id && a.job.error?.message === b.job.error?.message
    && a.job.error?.retryable === b.job.error?.retryable && a.disabled === b.disabled;
}

function attachmentStatus({ job, disabled }: AttachmentStatus, block: boolean) {
  const widget = document.createElement(block ? "div" : "span");
  widget.className = `cm-attachment-upload${block ? " is-block" : ""}${job.error ? " is-error" : ""}`;
  const label = document.createElement("span");
  label.setAttribute("role", "status");
  label.textContent = job.error
    ? job.error.message
    : t`Uploading ${job.file.name}…`;
  widget.append(label);
  for (const [text, action] of job.error?.retryable
    ? [[t`Retry`, job.retry], [t`Remove`, job.remove]] as const
    : [[t`Remove`, job.remove]] as const) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "mdbase-button is-tertiary";
    button.textContent = text;
    button.setAttribute("aria-label", t`${text} upload of ${job.file.name}`);
    button.disabled = disabled;
    button.addEventListener("click", action);
    widget.append(button);
  }
  return widget;
}

/** An upload in a line of text. */
class AttachmentWidget extends WidgetType {
  readonly locale = i18n.locale;
  constructor(readonly job: PendingAttachment, readonly disabled: boolean) { super(); }
  eq(other: AttachmentWidget) { return sameAttachment(this, other); }
  toDOM() { return attachmentStatus(this, false); }
  ignoreEvent() { return true; }
}

/** An image's upload, on its own line as the image will be. */
class BlockAttachmentWidget extends BlockWidget {
  readonly locale = i18n.locale;
  protected readonly heightKey = "attachment-upload";
  constructor(readonly job: PendingAttachment, readonly disabled: boolean) { super(); }
  eq(other: BlockAttachmentWidget) { return sameAttachment(this, other); }
  protected draw() { return attachmentStatus(this, true); }
  ignoreEvent() { return true; }
}

function isImageAttachment(file: File): boolean {
  return file.type.startsWith("image/") || !file.type && /\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico)$/iu.test(file.name);
}

export function blockAttachmentInsertion(doc: Text, from: number, to: number, reference: string): string {
  const before = doc.sliceString(Math.max(0, from - 1), from);
  const after = doc.sliceString(to, to + 1);
  return `${before && before !== "\n" ? "\n\n" : ""}${reference}${after && after !== "\n" ? "\n\n" : ""}`;
}

/** Paste/drop shares the menu's uploader, but owns only editor-local insertion anchors. */
export function attachmentCapture(uploader: () => AttachmentUploadGesture | undefined): Extension {
  return [pendingAttachments, EditorView.decorations.compute([pendingAttachments, EditorState.readOnly], (state) =>
    Decoration.set(state.field(pendingAttachments).map((job) => {
      const block = isImageAttachment(job.file);
      return Decoration.widget({
        side: 1, block, widget: block ? new BlockAttachmentWidget(job, state.readOnly) : new AttachmentWidget(job, state.readOnly)
      }).range(job.position);
    }), true)
  ), ViewPlugin.fromClass(class {
    private sequence = 0;
    private destroyed = false;
    constructor(readonly view: EditorView) {}
    destroy() {
      this.destroyed = true;
      this.view.dom.classList.remove("is-file-drag-over");
    }
    update() {
      if (!this.enabled()) this.view.dom.classList.remove("is-file-drag-over");
    }
    enabled() { return !this.view.state.readOnly && Boolean(uploader()); }
    add(files: readonly File[], position: number) {
      const jobs = files.map((file): PendingAttachment => {
        const id = ++this.sequence;
        return { id, file, position, retry: () => void this.uploadJobs([id]), remove: () => {
          if (!this.destroyed && this.enabled()) this.view.dispatch({ effects: removeAttachment.of(id) });
        } };
      });
      this.view.dispatch({ effects: jobs.map((job) => changeAttachment.of(job)) });
      // Preserve ordering for files dropped at the same anchor.
      void this.uploadJobs(jobs.map(job => job.id));
    }
    async uploadJobs(ids: number[]) {
      const gesture = uploader();
      if (!gesture || !await gesture.requestAccess()) {
        if (!this.destroyed) this.view.dispatch({ effects: ids.map(id => removeAttachment.of(id)) });
        return;
      }
      for (const [index, id] of ids.entries()) {
        try {
          await this.run(id, gesture);
        } catch (error) {
          if (!(error instanceof AttachmentUploadStopped)) throw error;
          if (!this.destroyed) this.view.dispatch({ effects: ids.slice(index).map(pending => removeAttachment.of(pending)) });
          break;
        }
      }
    }
    async run(id: number, gesture: AttachmentUploadGesture) {
      if (this.destroyed || !this.enabled()) return;
      const job = this.view.state.field(pendingAttachments).find((job) => job.id === id);
      if (!job) return;
      this.view.dispatch({ effects: changeAttachment.of({ ...job, error: undefined }) });
      try {
        const reference = await gesture.uploadReference(job.file);
        if (this.destroyed) return;
        const current = this.view.state.field(pendingAttachments).find((job) => job.id === id);
        if (!current) return; // Removal/navigation must never insert a late reference.
        if (!this.enabled()) throw new Error(t`The note is no longer editable.`);
        const insert = blockAttachmentInsertion(this.view.state.doc, current.position, current.position, reference);
        const selection = this.view.state.selection.main;
        this.view.dispatch({
          changes: { from: current.position, insert },
          // Normal paste advances a caret still at the insertion point. A caret
          // moved elsewhere during upload remains owned by the writer.
          selection: selection.empty && selection.head === current.position
            ? EditorSelection.cursor(current.position + insert.length) : undefined,
          effects: removeAttachment.of(id),
          annotations: [Transaction.userEvent.of("input.attachment"), isolateHistory.of("full")]
        });
      } catch (error) {
        if (error instanceof AttachmentUploadStopped) throw error;
        if (this.destroyed) return;
        const current = this.view.state.field(pendingAttachments).find((job) => job.id === id);
        if (current) this.view.dispatch({ effects: changeAttachment.of({
          ...current, error: attachmentUploadFailure(current.file.name, error)
        }) });
      }
    }
  }, { eventHandlers: {
    paste(event) {
      if (!this.enabled() || !event.clipboardData) return false;
      const files = clipboardAttachments(event.clipboardData);
      if (!files.length) return false;
      event.preventDefault();
      this.add(files, this.view.state.selection.main.from);
      return true;
    },
    dragover(event) {
      if (!this.enabled() || !event.dataTransfer?.types.includes("Files")) return false;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      this.view.dom.classList.add("is-file-drag-over");
      return true;
    },
    dragleave(event) {
      if (!(event.relatedTarget instanceof Node) || !this.view.dom.contains(event.relatedTarget)) {
        this.view.dom.classList.remove("is-file-drag-over");
      }
    },
    drop(event) {
      this.view.dom.classList.remove("is-file-drag-over");
      if (!this.enabled() || !event.dataTransfer?.files.length) return false;
      const position = this.view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (position === null) return false;
      event.preventDefault();
      this.add([...event.dataTransfer.files], position);
      return true;
    }
  } })];
}

export function clipboardAttachments(data: Pick<DataTransfer, "files" | "items">, now = new Date()): File[] {
  const files = data.files.length ? [...data.files]
    : [...data.items].flatMap((item) => {
      const file = item.kind === "file" ? item.getAsFile() : null;
      return file ? [file] : [];
    });
  return files.map((file) => {
    if (!file.type.startsWith("image/")) return file;
    const pad = (value: number) => String(value).padStart(2, "0");
    const timestamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}.${pad(now.getMinutes())}`;
    const extension = file.name.match(/\.([a-z0-9]+)$/iu)?.[1]
      ?? ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/svg+xml": "svg" }[file.type] ?? "img");
    return new File([file], `Pasted image ${timestamp}.${extension}`, { type: file.type, lastModified: file.lastModified });
  });
}

export function fileEmbedPresentation(
  onOpen: () => ((asset: Extract<FileAssetSnapshot, { status: "ready" }>) => void) | undefined,
  onVisible: () => ((keys: string[]) => void) | undefined = () => undefined
): Extension {
  return [
    fileEmbeds.field,
    renderedBlocks.compute([fileEmbeds.field], (state) => state.field(fileEmbeds.field).flatMap((reference) => reference.block
      ? [{ from: reference.from, to: reference.from, widget: new FileEmbedWidget(reference, onOpen()) }] : [])),
    visibleEmbeds(fileEmbeds.field, (reference) => fileAssetKey(reference.file), onVisible)
  ];
}
