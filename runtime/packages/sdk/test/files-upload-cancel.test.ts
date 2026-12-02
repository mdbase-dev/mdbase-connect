import { expect, it, vi } from "vitest";
import { connect, type Connector, type FramePort } from "../src/thin-client.js";
import { MemoryReplica } from "../src/testing/index.js";
import { mdbaseError } from "../src/errors.js";
import { clientFrame } from "../src/wire.js";

it.each([
  { method: "commit_upload", captured: false, stopAt: "request" },
  { method: "commit_upload", captured: true, stopAt: "request" },
  { method: "commit_upload", captured: true, stopAt: "lost cleanup reply" },
  { method: "commit_upload", captured: true, stopAt: "stall" },
  { method: "upload_chunk", captured: false, stopAt: "request" },
  { method: "upload_chunk", captured: false, stopAt: "cleanup after refusal" },
])("releases the upload lane after $method (captured=$captured, stop=$stopAt)", async ({ method, captured, stopAt }) => {
  const replica = new MemoryReplica({ confirmDelayMs: null }), base = replica.connector();
  let reachedRequest!: () => void, reachedCleanup!: () => void, replyToCleanup!: () => void;
  const requestSent = new Promise<void>(resolve => { reachedRequest = resolve; });
  const cleanupPending = new Promise<void>(resolve => { reachedCleanup = resolve; });
  let abortId: number | undefined;
  let active = false, opens = 0, aborted = 0, blocked: number | undefined;
  const connector: Connector = {
    description: base.description,
    async open(hello, signal) {
      const opened = await base.open(hello, signal);
      const port: FramePort = {
        onframe: null, onclose: null, close: () => opened.port.close(),
        send(frame) {
          const request = clientFrame.dec(frame);
          if (request.kind === "request") {
            if (request.method === "open_upload") {
              opens++;
              if (active) {
                queueMicrotask(() => port.onframe?.(clientFrame.enc({
                  kind: "response", id: request.id,
                  problem: { code: "conflict", reason: "attachment_upload_scope_changed", recovery: "contact_support", message: "the live upload request changed" },
                })));
                return;
              }
              active = true;
            }
            if (request.method === "abort_upload") { active = false; aborted++; abortId = request.id; }
            if (request.method === method && blocked === undefined) {
              blocked = request.id;
              if (captured) opened.port.send(frame);
              if (stopAt === "cleanup after refusal") {
                queueMicrotask(() => port.onframe?.(clientFrame.enc({
                  kind: "response", id: request.id,
                  problem: { code: "conflict", recovery: "contact_support", message: "chunk refused" },
                })));
              }
              reachedRequest();
              return;
            }
          }
          opened.port.send(frame);
        },
      };
      opened.port.onframe = frame => {
        const response = clientFrame.dec(frame);
        if (response.kind === "response" && response.id === blocked) return;
        if (response.kind === "response" && response.id === abortId) {
          replyToCleanup = () => port.onframe?.(frame);
          reachedCleanup();
          return;
        }
        port.onframe?.(frame);
      };
      opened.port.onclose = error => port.onclose?.(error);
      return { ...opened, port };
    },
  };
  const client = await connect({ connector, app: { name: "upload-cancel", version: "test" }, reconnect: false });
  try {
    if (stopAt === "stall") vi.useFakeTimers();
    const stop = new AbortController();
    const mutationId = crypto.randomUUID();
    const first = client.files.upload("files/stopped.bin", new Uint8Array([1, 2]), { signal: stop.signal, mutationId });
    const rejected = vi.fn();
    const outcome = first.catch(rejected);
    await requestSent;
    const queuedStop = new AbortController();
    const skipped = client.files.upload("files/skipped.bin", Uint8Array.of(2), { signal: queuedStop.signal });
    const skippedOutcome = expect(skipped).rejects.toMatchObject({ code: "cancelled" });
    const next = client.files.upload("files/fresh.bin", new Uint8Array([3, 4]));
    void next.catch(() => {}); // The assertion below may fail before this upload gets its turn.
    if (stopAt === "stall") await vi.advanceTimersByTimeAsync(120_000);
    else if (stopAt !== "cleanup after refusal") stop.abort();
    await cleanupPending;
    if (stopAt === "cleanup after refusal") stop.abort();
    queuedStop.abort();
    await skippedOutcome;
    if (stopAt !== "stall") {
      // Drain the current turn with the abort_upload reply still held.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(rejected).toHaveBeenCalledWith(expect.objectContaining(stopAt === "cleanup after refusal"
        ? { code: "conflict", message: "chunk refused", mutationId }
        : { code: "cancelled", message: `${method} cancelled`, mutationId }));
    }
    expect(opens).toBe(1);
    if (stopAt !== "lost cleanup reply") replyToCleanup();
    await outcome;
    if (stopAt === "stall") {
      expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ code: "outcome_unknown", reason: "upload_stalled", mutationId }));
    }
    expect(aborted).toBe(1);
    const second = await next;
    expect(opens).toBe(2);
    replica.confirmAll();
    await second.confirmed;
    const files = [];
    for await (const file of client.files.list()) files.push(file.path);
    expect(files.sort()).toEqual(captured ? ["files/fresh.bin", "files/stopped.bin"] : ["files/fresh.bin"]);
  } finally { client.close(); vi.useRealTimers(); }
});

it("returns an early chunk refusal without attempting to commit the upload", async () => {
  const replica = new MemoryReplica();
  const client = await connect({ connector: replica.connector(), app: { name: "chunks", version: "test" }, reconnect: false });
  try {
    const session = client.currentSession(), request = session.request.bind(session);
    let refused = false;
    const calls = vi.spyOn(session, "request").mockImplementation(async (method, params, options) => {
      if (method === "upload_chunk" && !refused) {
        refused = true;
        throw mdbaseError("unavailable", "First chunk refused");
      }
      return request(method, params, options);
    });
    const source = new Blob([new Uint8Array(1024 * 1024 + 1)]);
    await expect(client.files.upload("files/two-chunks.bin", source)).rejects.toMatchObject({
      code: "unavailable", message: "First chunk refused"
    });
    expect(calls.mock.calls.map(([method]) => method)).not.toContain("commit_upload");
  } finally { client.close(); }
});
