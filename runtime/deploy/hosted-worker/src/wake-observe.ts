import { boundedAppendObservation, type AppendObservation } from "./append-observe.ts";
import { decode, type CborValue } from "../../../packages/sdk/src/cbor.ts";

/** Correlation only, never an authority/admission input. No raw collection IDs. */
export async function wakeCollectionTag(collection: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`mdbase-service-wake-v1:${collection}`)));
  return Array.from(hash.subarray(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}
/** Engine emitted a key-grant append request, not evidence of append acceptance. */
export function hasGrantAppend(frame: Uint8Array): boolean {
  if (frame.length > 64 << 10) return false;
  try {
    const request = decode(frame) as Map<number, CborValue>;
    if (!(request instanceof Map) || request.get(2) !== "append") return false;
    const params = request.get(3) as Map<number, CborValue>;
    const items = params instanceof Map ? params.get(3) : null;
    return Array.isArray(items) && items.some((bytes) => {
      if (!(bytes instanceof Uint8Array)) return false;
      const item = decode(bytes) as Map<number, CborValue>;
      return item instanceof Map && item.get(1) === 4;
    });
  } catch { return false; }
}
/** LAB correlation: the first 4 bytes (hex) of each key-grant recipient device in the frame, at most 8. */
export function grantRecipients(frame: Uint8Array): string[] {
  if (frame.length > 64 << 10) return [];
  try {
    const request = decode(frame) as Map<number, CborValue>;
    const params = request instanceof Map ? request.get(3) as Map<number, CborValue> : null;
    const items = params instanceof Map ? params.get(3) : null;
    if (!Array.isArray(items)) return [];
    const out: string[] = [];
    for (const bytes of items) {
      if (!(bytes instanceof Uint8Array)) continue;
      const item = decode(bytes) as Map<number, CborValue>;
      if (!(item instanceof Map) || item.get(1) !== 4 || !(item.get(11) instanceof Uint8Array)) continue;
      const payload = decode(item.get(11) as Uint8Array) as Map<number, CborValue>;
      const recipient = payload instanceof Map ? payload.get(1) : null;
      if (recipient instanceof Uint8Array && recipient.length === 16) out.push(Array.from(recipient.subarray(0, 4), (b) => b.toString(16).padStart(2, "0")).join(""));
      if (out.length >= 8) break;
    }
    return out;
  } catch { return []; }
}
export function wakeLog(tag: string, role: "hosted" | "escrow", phase: "wake_received" | "activation_complete" | "grant_emitted" | "grant_append_outcome", observation?: AppendObservation, recipients?: string[]): void {
  if (!/^[0-9a-f]{24}$/.test(tag)) return;
  try { console.info(JSON.stringify({ event: "next_service_wake", at: new Date().toISOString(), collection_tag: tag, role, phase, ...(recipients?.length ? { recipients } : {}), ...(observation ? boundedAppendObservation(observation) : {}) })); } catch { /* Logging is not authority. */ }
}
/** Engine catch-up diagnostics (`hd_catchup_facts`): numbers and flags only. */
export type CatchupFacts = { applied: number; headKnown: number; caughtUp: boolean; grantWaiting: boolean; grantDue: boolean };
/** Milliseconds one invocation spent, summed over its sync turns, waiting for a
 * turn and in each awaited step of `sync()` (connect#2583). `token` is the part of
 * `pump` (and of attachment reads) spent getting a log token. Durations only. */
export type SyncSteps = { turn: number; pump: number; token: number; cache: number; poll: number; wake: number; schedule: number };
export function syncSteps(): SyncSteps {
  return { turn: 0, pump: 0, token: 0, cache: 0, poll: 0, wake: 0, schedule: 0 };
}
/** Run `work`, adding its duration to `steps[step]` when the invocation is observed. */
export async function timed<T>(steps: SyncSteps | undefined, step: keyof SyncSteps, work: () => Promise<T>): Promise<T> {
  if (!steps) return work();
  const from = Date.now();
  try { return await work(); } finally { steps[step] += Date.now() - from; }
}
/** What one invocation's log pumps did, summed over its sync turns (connect#2583).
 * `failed` counts every call the engine must retry; `timedOut` and `refused` are
 * part of it. Numbers and LS method names only. */
export type PumpCounts = { rounds: number; calls: number; failed: number; refused: number; timedOut: number; slowestMs: number; slowestMethod: string | null; yields: number };
export function pumpCounts(): PumpCounts {
  return { rounds: 0, calls: 0, failed: 0, refused: 0, timedOut: 0, slowestMs: 0, slowestMethod: null, yields: 0 };
}
/** Add one pump's counts to an invocation's; `yielded` counts a pump that gave the turn back. */
export function addPump(total: PumpCounts, pump: Omit<PumpCounts, "yields"> & { yielded: boolean }): void {
  if (pump.yielded) total.yields++;
  total.rounds += pump.rounds; total.calls += pump.calls; total.failed += pump.failed;
  total.refused += pump.refused; total.timedOut += pump.timedOut;
  if (pump.slowestMs > total.slowestMs) { total.slowestMs = pump.slowestMs; total.slowestMethod = pump.slowestMethod; }
}
/** What an observed alarm or activation accumulates while it runs. */
export type Observed = { steps: SyncSteps; pump: PumpCounts };
/** One alarm or activation invocation, as the host saw it at its end. */
export type InvocationSample = {
  kind: "alarm" | "activate";
  role: "hosted" | "escrow";
  /** No engine when the invocation began (it opened one, or failed to). */
  cold: boolean;
  /** Applied position when the invocation began (or right after its cold open). */
  startApplied: number | null;
  facts: CatchupFacts | null;
  serving: boolean | null;
  installing: boolean | null;
  /** Engine's next wakeup and the stored alarm, as absolute host ms. */
  nextWakeup: number | null;
  alarm: number | null;
  steps: SyncSteps;
  pump: PumpCounts;
  started: number;
  now: number;
};
/** LAB only (connect#1850): one `hosted_invocation` line per alarm or activation,
 * tagged for correlation with the same collection's wake and grant lines. Positions,
 * counts, flags and deltas only; no identifiers beyond the salted tag. Nothing is
 * logged outside LAB or without a valid tag. */
export function invocationLog(lab: boolean, tag: string | null, s: InvocationSample): void {
  if (!lab || !tag || !/^[0-9a-f]{24}$/.test(tag)) return;
  const f = s.facts;
  const from = s.startApplied;
  const method = s.pump.slowestMethod;
  try {
    console.info(JSON.stringify({
      event: "hosted_invocation", collection_tag: tag, role: s.role, kind: s.kind, cold: s.cold,
      engine: f !== null,
      applied: f?.applied ?? null,
      log_head: f?.headKnown ?? null,
      behind: f ? Math.max(0, f.headKnown - f.applied) : null,
      applied_this_invocation: f && from !== null ? Math.max(0, f.applied - from) : null,
      serving: s.serving, caught_up: f?.caughtUp ?? null, installing: s.installing,
      grant_waiting: f?.grantWaiting ?? null, grant_due: f?.grantDue ?? null,
      next_wakeup_ms: s.nextWakeup === null ? null : s.nextWakeup - s.now,
      alarm_ms: s.alarm === null ? null : s.alarm - s.now,
      elapsed_ms: Math.max(0, s.now - s.started),
      turn_ms: s.steps.turn, pump_ms: s.steps.pump, token_ms: s.steps.token, cache_ms: s.steps.cache,
      poll_ms: s.steps.poll, wake_ms: s.steps.wake, schedule_ms: s.steps.schedule,
      pump_rounds: s.pump.rounds, pump_calls: s.pump.calls, pump_failed: s.pump.failed,
      pump_refused: s.pump.refused, pump_timed_out: s.pump.timedOut, pump_slowest_ms: s.pump.slowestMs,
      pump_slowest_method: method === null || /^[a-z_]{1,24}$/.test(method) ? method : "other",
      pump_yields: s.pump.yields,
    }));
  } catch { /* Logging is not authority. */ }
}
