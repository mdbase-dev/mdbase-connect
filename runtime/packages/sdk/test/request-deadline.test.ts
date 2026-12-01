import { afterEach, describe, expect, it, vi } from "vitest";
import { connect, type Connector } from "../src/thin-client.js";
import { memoryWriteLedgerStore } from "../src/write-ledger.js";
import { MemoryReplica } from "../src/testing/index.js";
import { clientFrame, submitParams } from "../src/wire.js";
import { uuid } from "../src/codec.js";
import { uuidv7 } from "../src/values.js";

afterEach(() => vi.useRealTimers());

function dropReply(method: string) {
  const base = new MemoryReplica().connector();
  const sent: string[] = [];
  const connector: Connector = {
    description: "scripted connection",
    async open(hello, signal) {
      const opened = await base.open(hello, signal);
      const send = opened.port.send.bind(opened.port);
      opened.port.send = frame => {
        const request = clientFrame.dec(frame);
        if (request.kind === "request") {
          sent.push(request.method);
          if (request.method === method) return;
        }
        send(frame);
      };
      return opened;
    },
  };
  return { connector, sent };
}

const app = { name: "deadline-test", version: "1.0.0" };
describe("SDK request deadlines", () => {
  it("bounds a read when the replica never answers and keeps the session usable", async () => {
    const { connector, sent } = dropReply("describe");
    const client = await connect({ app, connector });
    try {
      vi.useFakeTimers();
      const result = expect(client.describe()).rejects.toMatchObject({ code: "outcome_unknown", reason: "request_deadline" });
      await vi.advanceTimersByTimeAsync(30_000);
      await result;
      expect(sent).toContain("cancel");
      expect(await client.files.listPage()).toMatchObject({ files: [] });
    } finally { client.close(); }
  });

  it("bounds a raw upload request without a managed transfer watchdog", async () => {
    const { connector, sent } = dropReply("open_upload");
    const client = await connect({ app, connector });
    try {
      vi.useFakeTimers();
      const pending = client.currentSession().request("open_upload", null);
      const result = expect(pending).rejects.toMatchObject({ code: "outcome_unknown", reason: "request_deadline" });
      await vi.advanceTimersByTimeAsync(30_000);
      await result;
      expect(sent).toContain("cancel");
    } finally { client.close(); }
  });

  it("uses the transfer watchdog through an unanswered managed open", async () => {
    const { connector, sent } = dropReply("open_upload");
    const client = await connect({ app, connector });
    try {
      vi.useFakeTimers();
      const mutationId = uuidv7();
      const rejected = vi.fn();
      void client.files.upload("slow.bin", Uint8Array.of(1), { mutationId }).catch(rejected);
      await vi.advanceTimersByTimeAsync(119_999);
      expect(sent).toContain("open_upload");
      expect(rejected).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ code: "unavailable", reason: "upload_stalled", mutationId }));
      expect(sent).not.toContain("commit_upload");
    } finally { client.close(); }
  });

  it.each(["session", "client"] as const)("retains a direct %s request's original mutation ID", async layer => {
    const { connector } = dropReply("receipt");
    const client = await connect({ app, connector });
    try {
      vi.useFakeTimers();
      const mutationId = uuidv7();
      const params = new Map([[0, uuid.enc(mutationId)]]);
      const request = layer === "session" ? client.currentSession().request("receipt", params) : client.call("receipt", params);
      const result = expect(request).rejects.toMatchObject({ code: "outcome_unknown", mutationId });
      await vi.advanceTimersByTimeAsync(0);
      params.set(0, uuid.enc(uuidv7()));
      await vi.advanceTimersByTimeAsync(30_000);
      await result;
    } finally { client.close(); }
  });

  it.each(["session", "client"] as const)("keeps every partial submit ID in operation order for %s", async layer => {
    const { connector } = dropReply("submit");
    const client = await connect({ app, connector });
    try {
      vi.useFakeTimers();
      const ids = [uuidv7(), uuidv7()];
      const params = submitParams.enc({ ops: ids.map(id => ({ kind: "delete", id })), allowPartial: true, mutationIds: ids });
      const request = layer === "session" ? client.currentSession().request("submit", params) : client.call("submit", params);
      const result = expect(request).rejects.toMatchObject({ code: "outcome_unknown", mutationIds: ids });
      await vi.advanceTimersByTimeAsync(60_000);
      await result;
    } finally { client.close(); }
  });

  it("honors a longer receipt budget and retains the original mutation", async () => {
    const { connector } = dropReply("await");
    const client = await connect({ app, connector });
    try {
      vi.useFakeTimers();
      const mutationId = uuidv7();
      const pending = client.awaitReceipt(mutationId, { timeoutMs: 45_000 });
      const rejected = vi.fn();
      void pending.catch(rejected);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(rejected).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ code: "outcome_unknown", mutationId }));
    } finally { client.close(); }
  });

  it("keeps the identity of an unanswered submit and never resubmits it on timeout", async () => {
    const { connector, sent } = dropReply("submit");
    const client = await connect({ app, connector });
    try {
      vi.useFakeTimers();
      const mutationId = uuidv7();
      const result = expect(client.create({ path: "note.md", body: "test" }, { mutationId })).rejects.toMatchObject({ code: "outcome_unknown", mutationId });
      await vi.advanceTimersByTimeAsync(60_000);
      await result;
      expect(sent.filter(method => method === "submit")).toHaveLength(1);
    } finally { client.close(); }
  });

  it.each(["abort", "timeout"] as const)("settles %s during ledger persistence without a late submit", async stop => {
    const { connector, sent } = dropReply("none");
    let release!: () => void;
    const written = new Promise<void>(resolve => { release = resolve; });
    const ledger = { ...memoryWriteLedgerStore(), put: vi.fn(() => written) };
    const client = await connect({ app, connector, ledger });
    try {
      vi.useFakeTimers();
      const mutationId = uuidv7();
      const caller = new AbortController();
      const rejected = vi.fn();
      void client.create({ path: "note.md", body: "test" }, { mutationId, signal: caller.signal }).catch(rejected);
      await vi.advanceTimersByTimeAsync(0);
      expect(ledger.put).toHaveBeenCalledOnce();
      if (stop === "abort") caller.abort();
      await vi.advanceTimersByTimeAsync(stop === "abort" ? 0 : 60_000);
      expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ code: stop === "abort" ? "cancelled" : "outcome_unknown", mutationId }));
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).not.toContain("submit");
    } finally { release(); client.close(); }
  });

  it("retires a late connector reply after the initial hello deadline", async () => {
    vi.useFakeTimers();
    const base = new MemoryReplica().connector();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const closed = vi.fn();
    const connector: Connector = { description: base.description, async open(hello) {
      const opened = await base.open(hello);
      const close = opened.port.close.bind(opened.port);
      opened.port.close = () => { closed(); close(); };
      await gate;
      return opened;
    }};
    const result = expect(connect({ app, connector })).rejects.toMatchObject({ code: "outcome_unknown" });
    await vi.advanceTimersByTimeAsync(90_000);
    await result;
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toHaveBeenCalledOnce();
  });
});
