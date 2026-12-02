/**
 * The first save of a record that does not exist yet.
 *
 * An app that lets a person write before a record exists has to answer one
 * question after every reload: "did my create happen?". This module answers
 * it once. The record's identity (mutation ID and record ID) is kept durably
 * before anything is sent, and every later call settles that one identity:
 *
 * - its receipt says kept, refused or still unknown;
 * - with no receipt and no record, the replica never captured the write, and
 *   the same bytes go out again under the same IDs. A submit is idempotent by
 *   mutation ID, so this cannot make a second record;
 * - a different path, a second record ID or a newer body is never substituted.
 *
 * Spike (architecture review B2): the first slice of an app layer over
 * `createMdbase`. It uses only the public client API.
 */
import type { MdbaseClient } from "../client.js";
import type { JsonObject, RecordView } from "../plain.js";
import type { Settlement } from "../settle.js";
import { uuidv7 } from "../values.js";
import type { Include, Problem, Uuid } from "../wire.js";

/** What the person wrote, as the app wants it created. */
export interface NewRecord {
  readonly path: string;
  readonly type: string;
  readonly frontmatter: JsonObject;
  readonly body: string;
}

/** One create, pinned: these IDs and bytes are the only ones ever submitted for it. */
export interface NewRecordIntent extends NewRecord {
  readonly mutationId: Uuid;
  readonly recordId: Uuid;
  /** Where it was pinned. A write is settled by the installation whose ledger holds it. */
  readonly collection: string;
  readonly account: string;
  readonly installation: string;
}

/** Durable storage for one document's intent, supplied by the host. */
export interface NewRecordStore {
  read(): NewRecordIntent | null | Promise<NewRecordIntent | null>;
  /** Keep `intent` durably before resolving; `null` removes it. */
  write(intent: NewRecordIntent | null): void | Promise<void>;
}

export type NewRecordResult =
  /** The record exists. `settled` says whether the sync service has it yet. */
  | { readonly outcome: "saved"; readonly intent: NewRecordIntent; readonly record: RecordView; readonly settled: "confirmed" | "saved_on_device" }
  /** Nothing was created and the intent is gone: the next save pins a new one. */
  | { readonly outcome: "refused"; readonly problem: Problem }
  /** It may have been created. The intent is kept; call again later. */
  | { readonly outcome: "unresolved"; readonly intent: NewRecordIntent; readonly problem: Problem }
  /** The record was created and has since been deleted. The intent is kept. */
  | { readonly outcome: "deleted"; readonly intent: NewRecordIntent }
  /** Pinned under another collection, account or installation: only that one can settle it. */
  | { readonly outcome: "elsewhere"; readonly intent: NewRecordIntent };

/** The part of an `MdbaseApplicationConnection` this needs. */
export interface NewRecordConnection {
  readonly id: string;
  readonly scope: { readonly account: string; readonly installation: string };
  readonly records: Pick<MdbaseClient, "create" | "settle" | "find">;
}

export interface NewRecordOptions {
  signal?: AbortSignal;
  /** How long to wait for the sync service before answering `saved_on_device`. */
  timeoutMs?: number;
  /** What the returned record carries. Default: body and document. */
  include?: Include;
}

/**
 * Save `record()` as a new record, or settle the save an earlier call pinned.
 * `record` is read only when no intent is stored.
 */
export async function saveNewRecord(
  connection: NewRecordConnection,
  store: NewRecordStore,
  record: () => NewRecord,
  options: NewRecordOptions = {},
): Promise<NewRecordResult> {
  const client = connection.records;
  const include = options.include ?? { body: true, document: true };
  const cancel = options.signal ? { signal: options.signal } : {};
  const settling = (intent: NewRecordIntent) => ({
    ...cancel,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    read: { record: intent.recordId, include },
  });
  const submit = (intent: NewRecordIntent): Promise<Settlement> =>
    client.settle(
      client.create(
        { id: intent.recordId, path: intent.path, type: intent.type, frontmatter: intent.frontmatter, body: intent.body },
        { mutationId: intent.mutationId, ...cancel },
      ),
      settling(intent),
    );

  let intent = await store.read();
  let settlement: Settlement;
  if (intent === null) {
    intent = Object.freeze({
      ...record(),
      mutationId: uuidv7(),
      recordId: uuidv7(),
      collection: connection.id,
      account: connection.scope.account,
      installation: connection.scope.installation,
    });
    // The identity is durable before anything is sent.
    await store.write(intent);
    settlement = await submit(intent);
  } else {
    if (intent.collection !== connection.id || intent.account !== connection.scope.account || intent.installation !== connection.scope.installation) {
      return Object.freeze({ outcome: "elsewhere" as const, intent });
    }
    settlement = await client.settle(intent.mutationId, settling(intent));
    if (settlement.outcome === "rejected" && settlement.receipt === undefined) {
      // No receipt: the replica has no trace of that mutation. A record under
      // the pinned ID still proves the create (receipts are pruned eventually).
      const existing = await client.find(intent.recordId, { include, ...cancel });
      if (existing) return Object.freeze({ outcome: "saved" as const, intent, record: existing, settled: settledAs(existing) });
      settlement = await submit(intent);
    }
  }

  if (settlement.outcome === "rejected") {
    await store.write(null);
    return Object.freeze({ outcome: "refused" as const, problem: settlement.problem });
  }
  if (settlement.outcome === "unknown") {
    // The pinned ID is this intent's alone: a record under it proves the create.
    const existing = await client.find(intent.recordId, { include, ...cancel }).catch(() => null);
    if (existing) return Object.freeze({ outcome: "saved" as const, intent, record: existing, settled: settledAs(existing) });
    return Object.freeze({ outcome: "unresolved" as const, intent, problem: settlement.problem });
  }
  const kept = settlement.record;
  if (!kept) return Object.freeze({ outcome: "deleted" as const, intent });
  return Object.freeze({ outcome: "saved" as const, intent, record: kept, settled: settlement.outcome === "saved_on_device" ? "saved_on_device" as const : "confirmed" as const });
}

function settledAs(record: RecordView): "confirmed" | "saved_on_device" {
  return record.state.state === "confirmed" ? "confirmed" : "saved_on_device";
}
