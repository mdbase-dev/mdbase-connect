import { expect, it, vi } from "vitest";
import { connect, type Connector, type FramePort } from "../src/thin-client.js";
import { MemoryReplica } from "../src/testing/index.js";
import { clientFrame } from "../src/wire.js";

it.each([[false, false, false], [true, false, false], [true, true, false], [true, false, true]])("releases the upload lane when Stop races commit (captured=%s, lost abort reply=%s, stalled=%s)", async (captured, loseAbortReply, stalled) => {
  const replica = new MemoryReplica({ confirmDelayMs: null }), base = replica.connector();
  let reachedCommit!: () => void;
  const committing = new Promise<void>(resolve => { reachedCommit = resolve; });
  let abortId: number | undefined;
  let active = false, commits = 0, aborted = 0, blocked: number | undefined;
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
            if (request.method === "commit_upload" && commits++ === 0) {
              blocked = request.id;
              if (captured) opened.port.send(frame);
              reachedCommit();
              return;
            }
          }
          opened.port.send(frame);
        },
      };
      opened.port.onframe = frame => {
        const response = clientFrame.dec(frame);
        if (response.kind === "response" && (response.id === blocked || (loseAbortReply && response.id === abortId))) return;
        port.onframe?.(frame);
      };
      opened.port.onclose = error => port.onclose?.(error);
      return { ...opened, port };
    },
  };
  const client = await connect({ connector, app: { name: "upload-cancel", version: "test" }, reconnect: false });
  try {
    if (stalled) vi.useFakeTimers();
    const stop = new AbortController();
    const mutationId = crypto.randomUUID();
    const first = client.files.upload("files/stopped.bin", new Uint8Array([1, 2]), { signal: stop.signal, mutationId });
    const outcome = expect(first).rejects.toMatchObject(stalled ? {code: "outcome_unknown", reason: "upload_stalled", mutationId} : {code: "cancelled", mutationId, message: "commit_upload cancelled"});
    await committing;
    if (stalled) await vi.advanceTimersByTimeAsync(120_000);
    else stop.abort();
    await outcome;
    expect(aborted).toBe(1);
    const second = await client.files.upload("files/fresh.bin", new Uint8Array([3, 4]));
    replica.confirmAll();
    await second.confirmed;
    const files = [];
    for await (const file of client.files.list()) files.push(file.path);
    expect(files.sort()).toEqual(captured ? ["files/fresh.bin", "files/stopped.bin"] : ["files/fresh.bin"]);
  } finally { client.close(); vi.useRealTimers(); }
});
