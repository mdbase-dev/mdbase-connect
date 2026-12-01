/**
 * One client session over one port: request/response matching, cancellation, pushes,
 * and requests from the replica to the client (the editor fence, §14).
 *
 * A session does not reconnect. {@link MdbaseClient} owns reconnection and
 * re-subscription.
 */
import { DEADLINE_MS, requestClass, requestIdentity, requestTimeoutMs, withRequestDeadline } from "./request-deadline.js";
import type { CborValue } from "./cbor.js";
import { Codec, SchemaError } from "./codec.js";
import { isMdbaseError, mdbaseError, MdbaseError, type MdbaseErrorContext } from "./errors.js";
import { supportsNativeBasesRpc, type Connector, type FramePort } from "./transport/port.js";
import { NativeBasesReads } from "./transport/bases-rpc.js";
import { inheritOriginalAppGrant } from "./transport/original-session.js";
import { usesNextRelayFence } from "./transport/read-fence-policy.js";
import { clientFrame, helloParams, HelloParams, helloResult, HelloResult, Problem, problem } from "./wire.js";

/** API versions this SDK speaks, highest first. */
export const API_VERSIONS = [{ major: 1, minor: 4 }, { major: 1, minor: 3 }, { major: 1, minor: 2 }, { major: 1, minor: 1 }, { major: 1, minor: 0 }];

export type PushHandler = (payload: CborValue) => void;
export type RequestHandler = (params: CborValue) => Promise<CborValue> | CborValue;

interface Pending {
  resolve(v: CborValue): void;
  reject(e: MdbaseError): void;
  cleanup(): void;
}

/** Turn a decoding failure into an API error: unknown variants mean upgrade. */
export function schemaToError(e: unknown, what: string): MdbaseError {
  if (isMdbaseError(e)) return e;
  if (e instanceof SchemaError && e.unknown) {
    return mdbaseError("upgrade_required", `${what}: ${e.message}`, { reason: "unknown_variant" });
  }
  return mdbaseError("internal", `${what}: ${e instanceof Error ? e.message : String(e)}`);
}

/** @internal A copy of a write failure that names its original mutation(s). The
 * original error is never mutated: one session failure can reject many requests. */
export function withMutation(e: unknown, what: string, ids: MdbaseErrorContext): MdbaseError {
  return new MdbaseError(schemaToError(e, what).toProblem(), { ...ids, cause: e });
}

/** @internal Proof from the write producer that this attempt applied nothing.
 * Error codes alone cannot distinguish a refusal from a lost submit response. */
export class WriteRefusal extends MdbaseError {
  constructor(error: unknown, context: MdbaseErrorContext = {}) {
    super(schemaToError(error, "submit").toProblem(), { ...context, cause: error });
  }
}

const replicaProblems=new WeakSet<MdbaseError>();
/** @internal Only an authenticated request response, not cancellation/close/codec errors. */
export const isReplicaResponseProblem=(e:unknown):e is MdbaseError=>e instanceof MdbaseError&&replicaProblems.has(e);
export class Session {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private pushHandlers = new Map<string, Set<PushHandler>>();
  private requestHandlers = new Map<string, RequestHandler>();
  private closeError: MdbaseError | undefined;
  private closedFlag = false;
  private closeListeners = new Set<(e?: MdbaseError) => void>();
  private basesReads = new NativeBasesReads((method, bytes) => this.request(method, new Map([[0, bytes]])));
  /** The replica's device ID, when the transport authenticated it. */
  device: string | undefined;

  private constructor(
    private port: FramePort,
    readonly hello: HelloResult,
    private readonly appVersion: string,
  ) {
    port.onframe = (f) => this.onFrame(f);
    port.onclose = (e) => this.onClosed(e);
  }

  /** Open a port with `connector`, exchange `hello`, and return the session. */
  static async open(connector: Connector, params: HelloParams, signal?: AbortSignal): Promise<Session> {
    const helloFrame = clientFrame.enc({ kind: "request", id: 0, method: "hello", params: helloParams.enc(params) });
    let opened;
    try {
      opened = await withRequestDeadline(DEADLINE_MS.connect, signal, async bounded => {
        const result = await connector.open(helloFrame, bounded);
        if (bounded.aborted) {
          result.port.close();
          throw bounded.reason;
        }
        return result;
      }, { operation: "connect", appVersion: params.clientVersion });
    } catch (e) {
      if (isMdbaseError(e)) throw e;
      throw mdbaseError("unavailable", `cannot reach the replica (${connector.description}): ${String(e)}`);
    }
    let hello: HelloResult;
    try {
      const f = clientFrame.dec(opened.helloResponse);
      if (f.kind !== "response" || f.id !== 0) throw mdbaseError("internal", "replica answered hello with another frame");
      if (f.problem) {
        if (f.problem.code === "unavailable" && f.problem.reason === "not_serving" && usesNextRelayFence(connector))
          throw new MdbaseError({ ...f.problem, reason: "not_served" });
        throw new MdbaseError(f.problem);
      }
      hello = helloResult.dec(f.result ?? null);
    } catch (e) {
      opened.port.close();
      throw schemaToError(e, "hello");
    }
    const s = new Session(opened.port, hello, params.clientVersion);
    inheritOriginalAppGrant(opened.port,s);
    s.device = opened.device;
    return s;
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  /** The error the session closed with, if any. */
  get error(): MdbaseError | undefined {
    return this.closeError;
  }

  onClose(fn: (e?: MdbaseError) => void): () => void {
    if (this.closedFlag) {
      queueMicrotask(() => fn(this.closeError));
      return () => {};
    }
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  /** Internal READ bridge, only this session's actual held private port. Never
   * retries onto another session or exposes a guessed native session identifier. */
  async readAppBases(bytes: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
    return withRequestDeadline(DEADLINE_MS.read, signal, bounded => this.runReadAppBases(bytes, bounded), {operation: "read", appVersion: this.appVersion});
  }

  private async runReadAppBases(bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
    if (this.closedFlag) throw this.closeError ?? mdbaseError("unavailable", "session closed");
    if (signal?.aborted) throw mdbaseError("cancelled", "Bases read cancelled");
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 128 * 1024) throw mdbaseError("invalid_request", "Bases request bytes exceed bound");
    const port = this.port;
    if (typeof port.readAppBases !== "function" && !supportsNativeBasesRpc(port)) throw mdbaseError("invalid_request", "this transport does not support app Bases reads", {reason: "unsupported"});
    const reply = typeof port.readAppBases === "function"
      ? await port.readAppBases(bytes, signal)
      : await this.basesReads.read("app_bases_execute_v1", bytes, 16 * 1024 * 1024, signal);
    try {
      if (signal?.aborted) throw mdbaseError("cancelled", "Bases read cancelled");
      if (this.closedFlag || this.port !== port) throw this.closeError ?? mdbaseError("unavailable", "original Bases session closed");
      if (!(reply instanceof Uint8Array) || !reply.length || reply.length > 16 * 1024 * 1024) throw mdbaseError("internal", "Bases response bytes exceed bound");
      return reply;
    } catch (error) { if (reply instanceof Uint8Array) reply.fill(0); throw error; }
  }

  /** Private native metadata READ on the original held session only. */
  async readAppBasesDiscovery(operation: "list-views" | "read-view-source", bytes: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
    return withRequestDeadline(DEADLINE_MS.read, signal, bounded => this.runReadAppBasesDiscovery(operation, bytes, bounded), {operation: "read", appVersion: this.appVersion});
  }

  private async runReadAppBasesDiscovery(operation: "list-views" | "read-view-source", bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
    if (this.closedFlag) throw this.closeError ?? mdbaseError("unavailable", "session closed");
    if (signal?.aborted) throw mdbaseError("cancelled", "Bases discovery cancelled");
    if (operation !== "list-views" && operation !== "read-view-source") throw mdbaseError("invalid_request", "unknown native Bases read");
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 128 * 1024) throw mdbaseError("invalid_request", "Bases request bytes exceed bound");
    const port = this.port;
    if (typeof port.readAppBasesDiscovery !== "function" && !supportsNativeBasesRpc(port)) throw mdbaseError("invalid_request", "this transport does not support native Bases discovery", {reason:"unsupported"});
    const reply = typeof port.readAppBasesDiscovery === "function"
      ? await port.readAppBasesDiscovery(operation,bytes,signal)
      : await this.basesReads.read(operation === "list-views" ? "app_bases_list_views_v1" : "app_bases_read_view_source_v1", bytes, 1024 * 1024, signal);
    try {
      if (signal?.aborted) throw mdbaseError("cancelled", "Bases discovery cancelled");
      if (this.closedFlag || this.port !== port) throw this.closeError ?? mdbaseError("unavailable", "original Bases session closed");
      if (!(reply instanceof Uint8Array) || !reply.length || reply.length > 1024 * 1024) throw mdbaseError("internal", "Bases discovery response bytes exceed bound");
      return reply;
    } catch (error) { if (reply instanceof Uint8Array) reply.fill(0); throw error; }
  }

  /** @internal Exact negotiated Native producer on THIS original session. No retry. */
  async declaredSetup(bytes:Uint8Array, signal?:AbortSignal):Promise<Uint8Array> {
    if(!this.hello.features.includes("declared-collection-setup-v1")) throw mdbaseError("upgrade_required","This computer needs an update to set up this app.","declared_setup_unsupported");
    if(!bytes.length || bytes.length>2*1024*1024) throw mdbaseError("too_large","Setup request exceeds its fixed bound.");
    const result=await this.request("app_collection_setup_v1",new Map([[0,bytes]]),{signal});
    if(this.closed || signal?.aborted){if(result instanceof Uint8Array) result.fill(0);throw this.error??mdbaseError("unavailable","Original setup session closed.");}
    if(!(result instanceof Uint8Array) || !result.length || result.length>256*1024){if(result instanceof Uint8Array)result.fill(0);throw mdbaseError("internal","Invalid bounded Native setup reply.");}
    return result;
  }
  /** Send a request and wait for its result, decoded with `codec` when given. */
  request<T = CborValue>(
    method: string,
    params: CborValue,
    opts: { signal?: AbortSignal; codec?: Codec<T> } = {},
  ): Promise<T> {
    return withRequestDeadline(requestTimeoutMs(method, params), opts.signal,
      signal => this.dispatch(method, params, { ...opts, signal }), {operation:requestClass(method), appVersion:this.appVersion}, requestIdentity(method, params));
  }

  private dispatch<T>(method: string, params: CborValue, opts: { signal?: AbortSignal; codec?: Codec<T> }): Promise<T> {
    if (this.closedFlag) {
      return Promise.reject(this.closeError ?? mdbaseError("unavailable", "session closed"));
    }
    if (opts.signal?.aborted) return Promise.reject(mdbaseError("cancelled", "request aborted before sending"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        // The request completes with `cancelled` from the replica; reject now so the
        // caller isn't kept waiting on a slow link.
        try {
          this.sendFrame({ kind: "request", id: this.nextId++, method: "cancel", params: new Map([[0, id]]) });
        } catch { /* Cancellation still settles locally if the port has failed. */ }
        settle.reject(mdbaseError("cancelled", `${method} cancelled`));
      };
      const settle: Pending = {
        resolve: (v) => {
          settle.cleanup();
          try {
            resolve(opts.codec ? opts.codec.dec(v) : (v as T));
          } catch (e) {
            reject(schemaToError(e, `${method} result`));
          }
        },
        reject: (e) => {
          settle.cleanup();
          reject(e);
        },
        cleanup: () => {
          this.pending.delete(id);
          opts.signal?.removeEventListener("abort", onAbort);
        },
      };
      this.pending.set(id, settle);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.sendFrame({ kind: "request", id, method, params });
      } catch (e) {
        settle.reject(isMdbaseError(e) ? e : mdbaseError("unavailable", String(e)));
      }
    });
  }

  /** Listen for pushes of `type`. Returns an unsubscribe function. */
  onPush(type: string, fn: PushHandler): () => void {
    let set = this.pushHandlers.get(type);
    if (!set) this.pushHandlers.set(type, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  /** Serve requests the replica sends to this client (e.g. `fence_apply`). */
  handle(method: string, fn: RequestHandler): void {
    this.requestHandlers.set(method, fn);
  }

  close(): void {
    this.port.close();
    this.onClosed();
  }

  /** Close with a reason (the replica's `closed` push). */
  closeWith(e: MdbaseError): void {
    this.fail(e);
  }

  private sendFrame(f: Parameters<typeof clientFrame.enc>[0]): void {
    this.port.send(clientFrame.enc(f));
  }

  private onFrame(raw: CborValue): void {
    let f;
    try {
      f = clientFrame.dec(raw);
    } catch (e) {
      // An unknown frame kind: a newer replica. Nothing to answer; drop it.
      if (e instanceof SchemaError && e.unknown) return;
      this.fail(mdbaseError("internal", `malformed frame from replica: ${String(e)}`));
      return;
    }
    switch (f.kind) {
      case "response": {
        const p = this.pending.get(f.id);
        if (!p) return;
        if (f.problem) { const error=new MdbaseError(f.problem);replicaProblems.add(error);p.reject(error); }
        else p.resolve(f.result ?? null);
        return;
      }
      case "push": {
        const set = this.pushHandlers.get(f.type);
        if (!set) return; // unknown push types are ignored (§13)
        for (const fn of [...set]) {
          try {
            fn(f.payload);
          } catch (e) {
            // A push handler bug must not break the session.
            queueMicrotask(() => {
              throw e;
            });
          }
        }
        return;
      }
      case "request":
        void this.serve(f.id, f.method, f.params);
        return;
    }
  }

  private async serve(id: number, method: string, params: CborValue): Promise<void> {
    const h = this.requestHandlers.get(method);
    let result: CborValue | undefined;
    let prob: Problem | undefined;
    if (!h) {
      prob = mdbaseError("invalid_request", `client does not serve ${method}`, { reason: "unknown_method" }).toProblem();
    } else {
      try {
        result = await h(params);
      } catch (e) {
        prob = (isMdbaseError(e) ? e : mdbaseError("internal", String(e))).toProblem();
      }
    }
    if (this.closedFlag) return;
    try {
      this.port.send(
        clientFrame.enc(
          prob ? { kind: "response", id, problem: prob } : { kind: "response", id, result: result ?? null },
        ),
      );
    } catch {
      // The port closed meanwhile.
    }
  }

  private fail(e: MdbaseError): void {
    this.port.onclose = null;
    this.port.close();
    this.onClosed(e);
  }

  private onClosed(e?: MdbaseError): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    this.closeError = e;
    const err = e ?? mdbaseError("unavailable", "connection to the replica closed");
    for (const p of [...this.pending.values()]) p.reject(err);
    this.pending.clear();
    for (const fn of [...this.closeListeners]) fn(e);
    this.closeListeners.clear();
  }
}

export { problem as problemCodec };
