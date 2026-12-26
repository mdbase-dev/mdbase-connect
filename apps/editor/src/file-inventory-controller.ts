import { t } from "@lingui/core/macro";
import type {
  CollectionFile,
  CollectionGateway,
  FileListProgress
} from "./model";

export type FileInventorySource = Pick<CollectionGateway, "listFiles">;

export interface FileInventoryState {
  files: CollectionFile[];
  loading: boolean;
  complete: boolean;
  error?: string;
}

const EMPTY_STATE: FileInventoryState = {
  files: [],
  loading: false,
  complete: false
};

/** Owns the collection file descriptor inventory independently from React. */
export class FileInventoryController {
  private state: FileInventoryState = EMPTY_STATE;
  private readonly listeners = new Set<() => void>();
  private request?: {
    controller: AbortController;
    changes: Map<string, CollectionFile | null>;
  };

  constructor(
    private readonly source: FileInventorySource,
    private readonly errorMessage: (error: unknown) => string = defaultErrorMessage
  ) {}

  getSnapshot = (): FileInventoryState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  async reload(): Promise<CollectionFile[]> {
    this.request?.controller.abort("A newer file inventory request started");
    const controller = new AbortController();
    const changes = new Map<string, CollectionFile | null>();
    this.request = { controller, changes };
    this.publish({ ...this.state, loading: true, complete: false, error: undefined });

    const acceptProgress = (progress: FileListProgress) => {
      if (!this.isCurrent(controller)) return;
      this.publish({
        // Partial inventories are usable in source order. Sort only the final
        // result, rather than re-sorting every cumulative pagination snapshot.
        files: reconcileFiles(progress.files, changes),
        loading: !progress.complete,
        complete: progress.complete,
        error: undefined
      });
    };

    try {
      const files = await this.source.listFiles({
        signal: controller.signal,
        onProgress: acceptProgress
      });
      if (!this.isCurrent(controller)) return [];
      const ordered = stableFileOrder(reconcileFiles(files, changes));
      this.publish({ files: ordered, loading: false, complete: true });
      return ordered;
    } catch (error) {
      if (!this.isCurrent(controller)) return [];
      this.publish({
        ...this.state,
        loading: false,
        complete: false,
        error: this.errorMessage(error)
      });
      throw error;
    } finally {
      if (this.request?.controller === controller) this.request = undefined;
    }
  }

  upsert(file: CollectionFile): void {
    this.request?.changes.set(file.fileId, file);
    const files = stableFileOrder([
      file,
      ...this.state.files.filter((candidate) => candidate.fileId !== file.fileId)
    ]);
    this.publish({ ...this.state, files });
  }

  remove(fileId: string): void {
    this.request?.changes.set(fileId, null);
    const files = this.state.files.filter((file) => file.fileId !== fileId);
    if (files.length !== this.state.files.length) this.publish({ ...this.state, files });
  }

  reset(): void {
    this.request?.controller.abort("File inventory reset");
    this.request = undefined;
    this.publish(EMPTY_STATE);
  }

  private isCurrent(controller: AbortController): boolean {
    return this.request?.controller === controller && !controller.signal.aborted;
  }

  private publish(state: FileInventoryState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

function reconcileFiles(files: readonly CollectionFile[], changes: ReadonlyMap<string, CollectionFile | null>): CollectionFile[] {
  if (!changes.size) return [...files];
  const result = files.filter(file => !changes.has(file.fileId));
  for (const file of changes.values()) {
    if (file) result.push(file);
  }
  return result;
}

const filePathCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function stableFileOrder(files: CollectionFile[]): CollectionFile[] {
  return files.sort((left, right) => filePathCollator.compare(left.path, right.path));
}

function defaultErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : t`The collection files could not be read.`;
}
