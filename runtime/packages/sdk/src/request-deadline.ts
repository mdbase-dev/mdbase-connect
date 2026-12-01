import { mdbaseError } from "./errors.js";

/** Bound a finite operation, including time spent waiting for a session. The
 * caller settles even if a transport ignores abort. Its late reply is observed
 * and discarded. The operation must honor the signal before dispatching work. */
export async function withRequestDeadline<T>(
  timeoutMs: number,
  caller: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) {
    throw mdbaseError("invalid_request", "Invalid request deadline.");
  }
  const cancelled = () => mdbaseError("cancelled", "Request cancelled.");
  if (caller?.aborted) throw cancelled();
  const controller = new AbortController();
  const abort = () => controller.abort(cancelled());
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(controller.signal.reason);
    controller.signal.addEventListener("abort", stop, { once: true });
  });
  caller?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(
    mdbaseError("outcome_unknown", "Request deadline elapsed.", "request_deadline"),
  ), timeoutMs);
  try {
    return await Promise.race([stopped, operation(controller.signal)]);
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener("abort", abort);
    controller.signal.removeEventListener("abort", stop);
  }
}
