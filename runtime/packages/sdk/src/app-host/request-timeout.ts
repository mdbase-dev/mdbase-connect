// A timer firing is distinct from caller cancellation, a failed fetch, or an
// oversized response abort. Keep the original typed error and its recovery.
export const requestTimeout = Symbol("worker request deadline");
const timedOut = new WeakSet<Error>();

export function timedRequestError<T extends Error>(error: T, cause: unknown): T {
  if (cause === requestTimeout || isTimedRequestError(cause)) timedOut.add(error);
  return error;
}

export function isTimedRequestError(error: unknown): boolean {
  return error instanceof Error && timedOut.has(error);
}
