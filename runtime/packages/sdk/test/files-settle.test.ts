import { afterEach, expect, it, vi } from "vitest";
import { connect, Write } from "../src/thin-client.js";
import { MemoryReplica } from "../src/testing/index.js";

afterEach(() => { vi.useRealTimers(); });

async function fixture() {
  const replica = new MemoryReplica({ confirmDelayMs: null });
  const client = await connect({ app: { name: "file-settlement", version: "1" }, connector: replica.connector() });
  const write = await client.files.upload("img/a.png", Uint8Array.of(1));
  return { replica, client, write };
}

it("reads the exact confirmed upload back by file identity", async () => {
  const { replica, client, write } = await fixture();
  try {
    replica.confirmAll();
    expect(await client.files.settle(write)).toMatchObject({ id: write.fileId, confirmedSeq: (await write.confirmed).seq });
    const replacement = await client.files.upload("img/a.png", Uint8Array.of(2), { fileId: write.fileId });
    replica.confirmAll();
    await replacement.confirmed;
    await expect(client.files.settle(write)).rejects.toMatchObject({ code: "outcome_unknown", mutationId: write.mutationId });
  } finally { client.close(); }
});

it("bounds an unanswered confirmation and permits later resolution of the original write", async () => {
  const { replica, client, write } = await fixture();
  try {
    vi.useFakeTimers();
    const expired = expect(client.files.settle(write)).rejects.toMatchObject({ code: "outcome_unknown", mutationId: write.mutationId });
    await vi.advanceTimersByTimeAsync(30_000);
    await expired;
    replica.confirmAll();
    expect((await client.files.settle(write)).id).toBe(write.fileId);
  } finally { client.close(); }
});

it("settles immediately on abort while retaining the mutation identity", async () => {
  const { client, write } = await fixture();
  try {
    const stop = new AbortController();
    const aborted = expect(client.files.settle(write, {signal: stop.signal})).rejects.toMatchObject({ code: "cancelled", mutationId: write.mutationId });
    stop.abort();
    await aborted;
  } finally { client.close(); }
});

it("waits through publication, and never accepts a final non-publication", async () => {
  const { replica, client, write } = await fixture();
  try {
    replica.confirmAll();
    const confirmed = await write.confirmed;
    write.update({ ...confirmed, published: "publishing" });
    const result = expect(client.files.settle(write)).rejects.toMatchObject({ code: "outcome_unknown", mutationId: write.mutationId });
    write.update({ ...confirmed, published: "not_published" });
    await result;
  } finally { client.close(); }
});

it("preserves the producer's reason for a rejected write", async () => {
  const { client, write } = await fixture();
  try {
    write.update({ mutation: write.mutationId, state: "rejected", problem: { code: "quota_exceeded", recovery: "free_space", message: "Full" } });
    await expect(client.files.settle(write)).rejects.toMatchObject({ code: "quota_exceeded", mutationId: write.mutationId });
  } finally { client.close(); }
});

it("uses a publication update independently of the confirmed receipt read", async () => {
  const { replica, client, write } = await fixture();
  try {
    const tracked = Object.assign(new Write({ ...write.receipt, published: "publishing" }), { fileId: write.fileId });
    replica.confirmAll();
    await write.confirmed;
    const subscribed = vi.spyOn(tracked, "onReceipt");
    const result = client.files.settle(tracked);
    await vi.waitFor(() => expect(subscribed).toHaveBeenCalledOnce());
    // The final local publication push can carry the earlier pending log state.
    tracked.update({ ...tracked.receipt, published: "published" });
    await expect(result).resolves.toMatchObject({ id: write.fileId });
  } finally { client.close(); }
});
