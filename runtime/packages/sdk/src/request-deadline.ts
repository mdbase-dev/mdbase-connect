import type { CborValue } from "./cbor.js";
import { uuidFromBytes } from "./codec.js";
import { MdbaseError, mdbaseError, type MdbaseErrorContext } from "./errors.js";

const bounded = new WeakSet<AbortSignal>();

/** Nested replica requests share the finite deadline or progress watchdog
 * that already owns this SDK-created signal. Release it when its owner ends. */
export function ownRequestDeadline(signal: AbortSignal): () => void {
  bounded.add(signal);
  return () => { bounded.delete(signal); };
}

/** Bound a finite operation, including time spent waiting for a session. The
 * caller settles even if a transport ignores abort. Its late reply is observed
 * and discarded. The operation must honor the signal before dispatching work. */
/** Holds a deadline while the work reports progress of its own: no time is
 * counted while `held()`, and the whole budget starts again once it is not. */
export interface DeadlineHold {
  held(): boolean;
  subscribe(listener: () => void): () => void;
}

export async function withRequestDeadline<T>(
  timeoutMs: number,
  caller: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
  context?: MdbaseErrorContext,
  hold?: DeadlineHold,
): Promise<T> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) {
    throw mdbaseError("invalid_request", "Invalid request deadline.");
  }
  const cancelled = () => new MdbaseError(mdbaseError("cancelled", "Request cancelled.").toProblem(), context);
  if (caller?.aborted) throw cancelled();
  if (caller && bounded.has(caller)) return operation(caller);
  const controller = new AbortController();
  const release = ownRequestDeadline(controller.signal);
  const abort = () => controller.abort(cancelled());
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(controller.signal.reason);
    controller.signal.addEventListener("abort", stop, { once: true });
  });
  caller?.addEventListener("abort", abort, { once: true });
  const expire = () => controller.abort(
    new MdbaseError(mdbaseError("outcome_unknown", "Request deadline elapsed.", "request_deadline").toProblem(), context),
  );
  let timer: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    if (hold?.held()) {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    } else if (timer === null && !controller.signal.aborted) {
      timer = setTimeout(expire, timeoutMs);
    }
  };
  arm();
  const unhold = hold?.subscribe(arm);
  try {
    return await Promise.race([stopped, operation(controller.signal)]);
  } finally {
    release();
    unhold?.();
    if (timer !== null) clearTimeout(timer);
    caller?.removeEventListener("abort", abort);
    controller.signal.removeEventListener("abort", stop);
  }
}

export const DEADLINE_MS = {
  connect: 90_000, read: 30_000, write: 60_000, receipt: 30_000,
  setup: 120_000, consent: 120_000, control: 30_000,
} as const;

export function requestClass(method: string): keyof typeof DEADLINE_MS {
  switch (method) {
    case "submit": case "apply_type_pack_v1": return "write";
    case "receipt": case "await": return "receipt";
    case "app_collection_setup_v1": return "setup";
    case "get": case "query": case "query_contract_v1": case "changes": case "backlinks":
    case "describe": case "describe_typing": case "validate": case "read_file":
    case "record_history": case "record_version": return "read";
    default: return method.startsWith("get_") || method.startsWith("list_") || method.startsWith("app_bases_") ? "read" : "control";
  }
}

/** The replica may wait for the caller's explicit receipt budget before it
 * returns a pending receipt. Leave time for that reply on both request paths. */
export function requestTimeoutMs(method: string, params: CborValue): number {
  if (method === "await" && params instanceof Map) {
    const wait = (params as Map<number, CborValue>).get(1);
    if (typeof wait === "number" && Number.isSafeInteger(wait) && wait >= 0) {
      return Math.min(2_147_483_647, Math.max(DEADLINE_MS.receipt, wait + 1_000));
    }
  }
  return DEADLINE_MS[requestClass(method)];
}

/** Capture the caller's original wire identity before dispatch or reconnect. */
export function requestIdentity(method: string, params: CborValue): MdbaseErrorContext | undefined {
  if (!(params instanceof Map)) return;
  const fields = params as Map<number, CborValue>;
  let bytes: CborValue | undefined;
  switch (method) {
    case "submit": {
      if (fields.get(4) === true) {
        const ids = fields.get(5);
        if (Array.isArray(ids) && ids.length && ids.every((id): id is Uint8Array => id instanceof Uint8Array && id.length === 16)) {
          return { mutationIds: ids.map(uuidFromBytes) };
        }
        return;
      }
      bytes = fields.get(1);
      break;
    }
    case "open_upload": bytes = fields.get(6); break;
    case "receipt": case "await": bytes = fields.get(0); break;
  }
  if (bytes instanceof Uint8Array && bytes.length === 16) return { mutationId: uuidFromBytes(bytes) };
}
