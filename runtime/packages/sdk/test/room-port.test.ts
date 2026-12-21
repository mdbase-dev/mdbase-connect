import { expect, it, vi } from "vitest";
import { joinRoom } from "../src/room/index.js";
import { serveRoomPort } from "../src/room-port.js";
import { openRoomPort } from "../src/room/remote-port.js";
import { mdbaseError } from "../src/errors.js";
import { Write } from "../src/client.js";
import { WriteRefusal } from "../src/session.js";
import { diffEdits, revisionOf, uuidv7 } from "../src/values.js";
import { BODY, fixture } from "./record-room.fixture.js";

const events = () => ({ changed: vi.fn(), ended: vi.fn() });
async function setup() {
  const f = await fixture(), client = await f.client(), { port1, port2 } = new MessageChannel();
  const wire = vi.spyOn(client.currentSession(), "request");
  const dispose = serveRoomPort(client, f.record.id, port1);
  return { ...f, client, port: port2, dispose, wire };
}

it("lends one room, types both ways, checkpoints, releases and receives room_end", async () => {
  const f = await setup();
  const a = await joinRoom(f.port); a.listen(events());
  const peerClient = await f.replica.client();
  const peer = await joinRoom(peerClient, f.record.id); peer.listen(events());
  await vi.waitFor(() => expect(peer.status).toBe("live"));
  a.text!.insert(0, "A"); await vi.waitFor(() => expect(peer.text?.toString()).toBe("A" + BODY));
  peer.text!.insert(0, "B"); await vi.waitFor(() => expect(a.text?.toString()).toBe("BA" + BODY));
  await a.flush(); expect(f.stored().body).toBe("BA" + BODY);
  const b = joinRoom(f.client, f.record.id);
  a.close(); const direct = await b; direct.close();
  expect(f.wire.mock.calls.filter(([m]) => m === "room_leave")).toHaveLength(1);
  const ports = new MessageChannel();
  serveRoomPort(f.client, f.record.id, ports.port1);
  const again = await joinRoom(ports.port2), ev = events(); again.listen(ev);
  f.replica.deleteElsewhere(f.record.id);
  await vi.waitFor(() => expect(ev.ended).toHaveBeenCalledTimes(1));
  peer.close(); peerClient.close(); f.dispose();
});

it("rejects a request for a different record before issuing a join", async () => {
  const f = await setup(), reply = new Promise(resolve => { f.port.onmessage = e => resolve(e.data); });
  f.port.postMessage({ type: "join", record: uuidv7() });
  await expect(reply).resolves.toMatchObject({ type: "closed", problem: { code: "forbidden" } });
  expect(f.wire.mock.calls.some(([m]) => m === "room_join")).toBe(false);
  f.port.close();
});

it("refuses a join after disposal and keeps the original client open", async () => {
  const f = await setup();
  f.dispose(); f.dispose();
  await expect(joinRoom(f.port)).rejects.toMatchObject({ code: "unavailable" });
  expect(f.client.link).toBe("open");
});

it.each(["producer", "consumer", "session"] as const)("releases membership on %s closure", async end => {
  const f = await setup(), a = await joinRoom(f.port), ev = events();
  a.listen(ev);
  if (end === "producer") f.dispose();
  if (end === "consumer") f.port.close();
  if (end === "session") f.client.close();
  await vi.waitFor(() => expect(ev.ended).toHaveBeenCalledTimes(1));
  if (end !== "session") {
    await vi.waitFor(() => expect(f.wire.mock.calls.filter(([m]) => m === "room_leave")).toHaveLength(1));
    expect(f.client.link).toBe("open");
  }
  f.dispose();
});

it("preserves submit refusal, rejected receipt and unknown outcome", async () => {
  const f = await setup(), remote = openRoomPort(f.port, () => {});
  await remote.join;
  const checkpoint = { edits: diffEdits(BODY, BODY+"!"), revision: (await f.client.get(f.record.id)).revision, base: revisionOf(BODY), data: new Uint8Array([1]) };
  const why = mdbaseError("conflict", "Revision changed.", "revision");
  const submit = vi.spyOn(f.client, "submit").mockRejectedValueOnce(new WriteRefusal(why));
  await expect(remote.submit(checkpoint, uuidv7())).rejects.toBeInstanceOf(WriteRefusal);
  for (const state of ["rejected", "unknown"] as const) {
    submit.mockImplementationOnce(async () => new Write({ state, mutation: uuidv7(), problem: why.toProblem() }));
    const write = await remote.submit(checkpoint, uuidv7());
    await expect(write.confirmed).rejects.toMatchObject({ code: "conflict", reason: "revision" });
    expect(write.state).toBe(state);
  }
  remote.leave(); remote.close(); f.dispose();
});

it("disposal releases an unanswered checkpoint as unknown and leaves once", async () => {
  const f = await setup(), remote = openRoomPort(f.port, () => {});
  await remote.join;
  let submitted!: () => void;
  const entered = new Promise<void>(resolve => { submitted = resolve; });
  const finish = vi.spyOn(f.client, "submit").mockImplementationOnce(() => {
    submitted(); return new Promise(() => {});
  });
  const mutation = uuidv7();
  const write = remote.submit({ edits: diffEdits(BODY, "updated"), base: revisionOf(BODY),
    revision: (await f.client.get(f.record.id)).revision, data: new Uint8Array([1]) }, mutation);
  await entered;
  f.dispose();
  await expect(write).rejects.toMatchObject({ code: "outcome_unknown", mutationId: mutation });
  expect(finish).toHaveBeenCalledTimes(1);
  expect(f.wire.mock.calls.filter(([m]) => m === "room_leave")).toHaveLength(1);
});

it("cancelling a queued port cannot leave or pass the note's existing membership", async () => {
  const f = await setup();
  const first = await joinRoom(f.client, f.record.id); first.listen(events());
  const waiting = joinRoom(f.port);
  const later = joinRoom(f.client, f.record.id);
  f.dispose(); await expect(waiting).rejects.toMatchObject({ code: "unavailable" });
  expect(f.wire.mock.calls.filter(([m]) => m === "room_join")).toHaveLength(1);
  expect(f.wire.mock.calls.filter(([m]) => m === "room_leave")).toHaveLength(0);
  first.close(); (await later).close();
});
