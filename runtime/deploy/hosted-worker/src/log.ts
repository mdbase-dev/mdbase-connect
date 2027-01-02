/**
 * The log transport: unary HTTP RPC to the log Worker over the `LOG` service
 * binding (`POST /v1/rpc`), with the service device's bearer token and an
 * `ls-http` possession proof signed inside the engine. The nonce is the previous
 * response's piggybacked one (`SpareNonces`), else `GET /v1/nonce`. No standing
 * socket, so the DO can hibernate; new entries are learned by re-running the
 * subscription.
 *
 * Failures never become definitive results: a transport error is "no response"
 * (the engine retries identical bytes), connectivity loss is "offline".
 */
import { decode, type CborValue } from "../../../packages/sdk/src/cbor.ts";
import type { Engine, LogCallOut } from "./engine.js";
import { appendObservation, type AppendObservation } from "./append-observe.ts";
import type { ObjectOriginPolicy } from "./object-origins.ts";
import { completeObjectReply } from "./object-download.ts";
import { sendObject } from "./object-writes.ts";
import { DENY_OBJECT_ORIGINS } from "./object-origins.ts";
import { deadline } from "./deadline.ts";
import { nonceFromHex, nonceRefusal, SpareNonces } from "../../../packages/sdk/src/app-host/spare-nonces.ts";

export { SpareNonces };

const ORIGIN = "https://log.internal"; // service binding: the host part is ignored
const MAX_REPLY_BYTES = 16 << 20;
/** An append's reply is a small CBOR result. */
const MAX_APPEND_REPLY_BYTES = 64 << 10;
/** A nonce is 64 hex characters (plus optional whitespace). */
const MAX_NONCE_BYTES = 128;
/** A nonce refusal is a ~40-byte ls-response with no message; larger replies are
 * never decoded here (the engine decodes every reply itself). */
const MAX_NONCE_REFUSAL_BYTES = 256;
const TIMEOUT_MS = 15_000;

/**
 * Whether the log session these calls belong to is still current. The DO bumps
 * its generation on a cache reset, an engine replacement or a pause; replies that
 * resolve after that are never fed to an engine (checked after every await).
 */
export type LogFence = () => boolean;

/** An append whose reply arrived for a stale session: its exact request bytes and
 * outcome (reply bytes, or null when unknown), kept apart from any engine. */
export interface StaleAppend {
  id: number;
  frame: Uint8Array;
  reply: Uint8Array | null;
}

function lsMethod(frame: Uint8Array): { method: string; key0: Uint8Array | null } {
  const m = decode(frame) as Map<number, CborValue>;
  const method = m.get(2);
  if (typeof method !== "string") throw new Error("log frame without method");
  const params = m.get(3);
  const k = params instanceof Map ? (params as Map<number, CborValue>).get(0) : undefined;
  return { method, key0: k instanceof Uint8Array && k.length === 16 ? k : null };
}

function hex(b: Uint8Array): string {
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * The body, read incrementally and refused as soon as it passes `cap`: a missing
 * or untrusted Content-Length never sizes an allocation (the stream is cancelled).
 */
export async function boundedBytes(r: Response, cap = MAX_REPLY_BYTES): Promise<Uint8Array> {
  const declared = r.headers.get("content-length");
  if (declared !== null && Number(declared) > cap) {
    await r.body?.cancel();
    throw new Error("reply over budget");
  }
  if (!r.body) return new Uint8Array(0);
  const reader = r.body.getReader();
  // One growing buffer (old copies wiped), never the parts plus a full copy.
  let buf = new Uint8Array(Math.min(cap, Math.max(1024, Number(declared ?? 0) || 0)));
  let total = 0;
  let ok = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > cap) throw new Error("reply over budget");
      if (total + value.byteLength > buf.length) {
        const next = new Uint8Array(Math.min(cap, Math.max(buf.length * 2, total + value.byteLength)));
        next.set(buf.subarray(0, total));
        buf.fill(0);
        buf = next;
      }
      buf.set(value, total);
      value.fill(0);
      total += value.byteLength;
    }
    ok = true;
    // A view, not a copy: the peak stays one buffer.
    return buf.subarray(0, total);
  } finally {
    if (!ok) {
      buf.fill(0);
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

/**
 * Bounded custody for appends whose outcome arrives after their session moved:
 * credits are reserved BEFORE an append is sent, so a stale outcome is always
 * kept (never evicted); with no credit left the append is not sent (busy) and
 * the engine retries the same bytes later.
 */
export class StaleAppendStore {
  private held: StaleAppend[] = [];
  private bytes = 0;
  private reserved = 0;
  private reservedBytes = 0;
  constructor(
    private readonly maxCount = 64,
    private readonly maxBytes = 8 << 20,
  ) {}
  /** Reserve room for one append of `frameBytes` (plus its bounded reply). */
  reserve(frameBytes: number): boolean {
    const need = frameBytes + MAX_APPEND_REPLY_BYTES;
    if (this.held.length + this.reserved + 1 > this.maxCount) return false;
    if (this.bytes + this.reservedBytes + need > this.maxBytes) return false;
    this.reserved += 1;
    this.reservedBytes += need;
    return true;
  }
  /** Release a reservation, keeping `a` when its session went stale. */
  settle(frameBytes: number, a: StaleAppend | null): void {
    this.reserved -= 1;
    this.reservedBytes -= frameBytes + MAX_APPEND_REPLY_BYTES;
    if (a) {
      this.held.push(a);
      this.bytes += a.frame.length + (a.reply?.length ?? 0);
    }
  }
  get count(): number {
    return this.held.length;
  }
}

/**
 * The log over its public HTTPS origin instead of a service binding (a log Worker
 * in another account: the shared LAB log). Paths are the binding's; redirects
 * are refused, never followed.
 */
export function httpsLog(origin: string): Fetcher {
  const base = new URL(origin);
  if (base.protocol !== "https:" || base.pathname !== "/" || base.search || base.hash) {
    throw new Error("LOG_URL must be an https origin");
  }
  return {
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const r = await fetch(new URL(url.pathname + url.search, base).href, { ...init, redirect: "manual" });
      if (r.status >= 300 && r.status < 400) {
        await r.body?.cancel();
        throw new Error("log redirect refused");
      }
      return r;
    },
    connect() {
      throw new Error("no sockets");
    },
  } as unknown as Fetcher;
}

/** Deployment transport only, never key/admission authority. Cross-account
 * Workers have LOG_URL and no LOG binding. Missing both fails closed. */
export function deploymentLog(env: { LOG_URL?: string; LOG?: Fetcher }): Fetcher {
  if (env.LOG_URL) return httpsLog(env.LOG_URL);
  if (env.LOG) return env.LOG;
  throw new Error("log_unconfigured");
}

/** What became of one call: answered (`sent`), failed in transport or with an HTTP
 * error (`failed`), not answered before its deadline (`timed_out`), refused the
 * bearer (`refused`, log-service 401/403), or never reached the engine (`dropped`:
 * fenced, stale, not sendable). `timed_out` and `refused` are failed to the engine too. */
export type SendOutcome = "sent" | "failed" | "timed_out" | "refused" | "dropped";

export async function sendCall(
  log: Fetcher,
  engine: Pick<Engine, "signRpc" | "logReply" | "logFailed">,
  token: string,
  call: LogCallOut,
  fence: LogFence,
  stale: StaleAppendStore,
  observeAppend?: (call: LogCallOut, observation: AppendObservation) => void,
  readReplyCap = MAX_REPLY_BYTES,
  objectOrigins?: ObjectOriginPolicy,
  nonces = new SpareNonces(),
): Promise<SendOutcome> {
  if (!fence()) return "dropped";
  // Everything about the call is captured ONCE, before any await: its ID, method,
  // key, and exact wire bytes. The same bytes are signed, sent, and (if the
  // session goes stale) retained; a caller mutating `call` later changes nothing.
  const id = call.id;
  let parsed: { method: string; key0: Uint8Array | null };
  try {
    parsed = lsMethod(call.frame);
  } catch {
    engine.logFailed(id, false);
    return "failed";
  }
  const { method } = parsed;
  const key0 = parsed.key0 ? parsed.key0.slice() : null;
  const isAppend = method === "append";
  // Credit for a possibly stale outcome is reserved BEFORE the copy is made.
  const size = call.frame.length;
  if (isAppend && !stale.reserve(size)) {
    engine.logFailed(id, false);
    return "failed";
  }
  const frame = call.frame.slice();
  let kept: StaleAppend | null = null;
  let reply: Uint8Array | null = null;
  let httpStatus: number | undefined;
  const observe = (observation: AppendObservation) => {
    if (!isAppend || !fence()) return;
    try { observeAppend?.(call, observation); } catch { /* No transport effects. */ }
  };
  const timeout = deadline(TIMEOUT_MS);
  const signal = timeout.signal;
  try {
    // Steady state: the previous response's piggybacked nonce, so one request per call.
    let spare = nonces.take();
    for (;;) {
      let nonce = spare;
      if (!nonce) {
        const nr = await log.fetch(`${ORIGIN}/v1/nonce`, { signal });
        if (!fence()) {
          await nr.body?.cancel();
          return markStale();
        }
        const nonceHex = new TextDecoder().decode(await boundedBytes(nr, MAX_NONCE_BYTES)).trim();
        if (!fence()) return markStale();
        nonce = nr.ok ? nonceFromHex(nonceHex) : null;
        if (!nonce) throw new Error("nonce");
      }
      const sig = engine.signRpc(method, key0, token, frame, nonce);
      const r = await log.fetch(`${ORIGIN}/v1/rpc`, {
        method: "POST",
        signal,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/cbor",
          "x-mdbase-nonce": hex(nonce),
          "x-mdbase-sig": hex(sig),
        },
        body: frame,
      });
      nonce.fill(0);
      nonces.keep(r.headers);
      if (!fence()) {
        // Sent: an append's (small, bounded) outcome is kept; anything else is
        // cancelled at once rather than drained.
        if (isAppend && r.ok) reply = await boundedBytes(r, MAX_APPEND_REPLY_BYTES).catch(() => null);
        else await r.body?.cancel();
        return markStale();
      }
      if (!r.ok) {
        httpStatus = r.status;
        await r.body?.cancel();
        throw new Error(`rpc ${r.status}`);
      }
      reply = await boundedBytes(r, isAppend ? MAX_APPEND_REPLY_BYTES : Math.min(readReplyCap, MAX_REPLY_BYTES));
      // The session moved while this call was out: never feed a later engine.
      if (!fence()) return markStale();
      // A refused spare (expired, or already used) was rejected before dispatch,
      // so nothing happened: send once more with a fresh nonce. Any other reply,
      // and every unknown outcome above, keeps its handling and is never resent.
      if (!spare || !refusedNonce(reply)) break;
      reply.fill(0);
      reply = null;
      spare = null;
    }
    let replyCurrent = fence;
    if (method === "get_object" && objectOrigins) {
      const completed = await completeObjectReply(log, frame, reply, id, fence, objectOrigins, signal);
      if (completed) {
        reply.fill(0);
        reply = completed.bytes;
        replyCurrent = completed.live;
      }
      if (!fence()) return markStale();
      if (!replyCurrent() || signal.aborted) throw new Error("stale object reply");
    }
    if (isAppend) observe(appendObservation(frame, reply));
    if (!fence()) return markStale();
    if (method === "get_object" && objectOrigins && (!replyCurrent() || signal.aborted)) throw new Error("stale object reply");
    engine.logReply(id, reply);
    return "sent";
  } catch {
    if (!fence()) return markStale();
    observe(httpStatus === undefined ? { outcome: "transport_error" } : { outcome: "http_error", http_status: httpStatus });
    if (!fence()) return markStale();
    engine.logFailed(id, false);
    return httpStatus === 401 || httpStatus === 403 ? "refused" : signal.aborted ? "timed_out" : "failed";
  } finally {
    timeout.clear();
    if (isAppend) stale.settle(size, kept);
    // The copy is wiped unless the stale custody kept it.
    if (!kept) frame.fill(0);
    reply?.fill(0);
  }

  function markStale(): "dropped" {
    // Reads and heads are dropped (a fresh session re-reads). An append's exact
    // sent bytes and outcome are kept, under the credit reserved before sending.
    if (isAppend) kept = { id, frame, reply: reply ? reply.slice() : null };
    return "dropped";
  }
}

/** Wall time per LS method (and `token`), for the LAB timing breakdown. */
export type CallTimings = Map<string, { calls: number; ms: number; firstMs?: number }>;

function note(timings: CallTimings | undefined, method: string, started: number): void {
  if (!timings) return;
  const t = timings.get(method) ?? { calls: 0, ms: 0 };
  const ms = Date.now() - started;
  t.calls += 1;
  t.ms += ms;
  t.firstMs ??= ms;
  timings.set(method, t);
}

/** Head checks only: a pump that sent nothing else learned nothing new. */
const QUIET_METHODS = new Set(["subscribe", "head", "unsubscribe"]);

/** What one pump did, for the caller's idle back-off. */
export class PumpReport {
  /** The bound session reached the end of its queue within the round budget. */
  drained = false;
  /** Calls other than head checks (reads, appends, objects, snapshots...). */
  work = 0;
  /** Successful reads, a subset of work. A fully rebuilt native engine with
   * unchanged applied progress can identify these as control replay, not activity. */
  reads = 0;
  /** Calls that failed, timed out or were refused: the engine retries, so not idle. */
  failed = 0;
  /** Rounds that sent calls, and the calls they sent (connect#2583). */
  rounds = 0;
  calls = 0;
  /** Failed calls the log refused (401/403), and failed calls whose deadline passed. */
  refused = 0;
  timedOut = 0;
  /** The slowest call's wall time and LS method. */
  slowestMs = 0;
  slowestMethod: string | null = null;
  /** The pump ended at a round boundary past its wall-time budget (`hooks.budgetMs`),
   * or out of rounds while uploading, with calls possibly still queued: the caller
   * continues it at once. */
  yielded = false;
  /** True when the pump sent no work and nothing failed. */
  get quiet(): boolean { return this.work === 0 && this.failed === 0; }
}

export interface PumpHooks {
  /** The log refused the bearer (401/403): drop any held token. */
  tokenRefused?: () => void;
  /** Normal object reads only; pinned attachment metadata keeps raw Direct. */
  objectOrigins?: ObjectOriginPolicy;
  report?: PumpReport;
  /** The actor's piggybacked nonces, kept across pumps (default: this pump's own). */
  nonces?: SpareNonces;
  /** Wall time after which the pump stops at the next round boundary (connect#2583). */
  budgetMs?: number;
}

/** Move every queued log call (and the calls their replies queue) until quiet.
 * A log-service 401/403 drops the held token (`hooks.tokenRefused`); the rest of
 * that round fails to the engine and the next round mints a fresh token, once:
 * a second refusal in the same pump ends it. Past `hooks.budgetMs` the pump stops
 * before taking another round from the engine, so no call is left half-sent and
 * the engine keeps the rest queued in order (`report.yielded`). The engine hands out
 * a snapshot's uploads one per round, after everything else (connect#1993), so fast
 * ones can use up `maxRounds` first: that yields too. */
export async function pumpLog(
  log: Fetcher,
  engine: Engine,
  token: () => Promise<string>,
  fence: LogFence,
  stale: StaleAppendStore,
  maxRounds = 64,
  timings?: CallTimings,
  observeCall?: (call: LogCallOut) => void,
  observeAppend?: (call: LogCallOut, observation: AppendObservation) => void,
  hooks: PumpHooks = {},
): Promise<void> {
  let refreshed = false;
  const nonces = hooks.nonces ?? new SpareNonces();
  const began = Date.now();
  let uploading = false;
  rounds: for (let i = 0; i < maxRounds; i++) {
    if (!fence()) return;
    if (i > 0 && hooks.budgetMs !== undefined && Date.now() - began >= hooks.budgetMs) {
      if (hooks.report) hooks.report.yielded = true;
      return;
    }
    // A bound session with nothing queued needs no token: quiet.
    let calls = engine.logBound ? engine.logCalls() : [];
    if (engine.logBound && !calls.length) {
      if (hooks.report) hooks.report.drained = true;
      return;
    }
    let started = Date.now();
    const t = await token();
    note(timings, "token", started);
    if (!fence()) return;
    if (!engine.logBound) {
      // Bound only now: transport authenticated, generation rechecked after the await.
      if (!engine.logBind()) return;
      calls = engine.logCalls();
      if (!calls.length) return;
    }
    if (hooks.report) hooks.report.rounds++;
    // In order: the engine keeps one append in flight; reads and the rest are idempotent.
    for (let k = 0; k < calls.length; k++) {
      const c = calls[k];
      // Not yet sent, and the engine it came from is being discarded (reset,
      // replaced): the call dies with it; the next engine plans from its own state.
      if (!fence()) return;
      started = Date.now();
      try { observeCall?.(c); } catch { /* Telemetry cannot affect transport. */ }
      if (!fence()) { c.frame.fill(0); return; }
      const method = hooks.report || timings ? methodOf(c.frame) : "";
      const outcome = c.objectBytes === undefined
        ? await sendCall(log, engine, t, c, fence, stale, observeAppend, MAX_REPLY_BYTES, hooks.objectOrigins, nonces)
        : await sendObject(log, engine, t, { ...c, objectBytes: c.objectBytes }, fence, hooks.objectOrigins ?? DENY_OBJECT_ORIGINS);
      note(timings, method, started);
      uploading = method === "put_object" && outcome === "sent";
      if (hooks.report) {
        const report = hooks.report;
        const ms = Date.now() - started;
        report.calls++;
        if (ms > report.slowestMs) { report.slowestMs = ms; report.slowestMethod = method; }
        if (outcome === "failed" || outcome === "timed_out" || outcome === "refused") {
          report.failed++;
          if (outcome === "timed_out") report.timedOut++;
          if (outcome === "refused") report.refused++;
        } else if (outcome === "sent" && !QUIET_METHODS.has(method)) {
          report.work++;
          if (method === "read") report.reads++;
        }
      }
      if (outcome === "refused") {
        try { hooks.tokenRefused?.(); } catch { /* Never let a hook change transport. */ }
        // The rest of this round would carry the refused bearer: fail it back to
        // the engine (it retries), and mint once more in the next round.
        for (const rest of calls.slice(k + 1)) { engine.logFailed(rest.id, false); rest.frame.fill(0); }
        if (refreshed || !fence()) return;
        refreshed = true;
        continue rounds;
      }
    }
  }
  if (hooks.report && uploading) hooks.report.yielded = true;
}

function refusedNonce(reply: Uint8Array): boolean {
  if (reply.length > MAX_NONCE_REFUSAL_BYTES) return false;
  try { return nonceRefusal(decode(reply)); } catch { return false; }
}

function methodOf(frame: Uint8Array): string {
  try { return lsMethod(frame).method; } catch { return ""; }
}
