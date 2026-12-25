import { MdbaseError } from "@mdbase-dev/sdk";
import { MemoryReplica } from "@mdbase-dev/sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { NativeNoteObservation } from "./native-note-observation";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

async function observe(extra = 0) {
  const replica = new MemoryReplica({ confirmDelayMs: 0 });
  const a = replica.seed({ path: "a.md", body: "before" });
  const b = replica.seed({ path: "b.md" });
  for (let i = 0; i < extra; i++) replica.seed({ path: `more/${i}.md`, body: "extra" });
  const client = await replica.client({ reconnect: { minDelayMs: 1, maxDelayMs: 1 } });
  // The runtime starts a new watch at the current version. MemoryReplica
  // includes the seed history unless given that cursor explicitly.
  const { cursor } = await client.changes();
  const watch = client.watchChanges.bind(client);
  let deliver!: Parameters<typeof watch>[0];
  vi.spyOn(client, "watchChanges").mockImplementation(callback => {
    deliver = callback;
    return watch(callback, { cursor });
  });
  const observation = new NativeNoteObservation(client);
  cleanup.push(() => { observation.close(); client.close(); });
  expect(await observation.ready).toEqual({ ok: true });
  const paths = () => observation.getSnapshot().records.map(record => record.path).sort();
  return { a, b, replica, client, observation, paths, deliver };
}

it("retries a missed watch read without waiting for another change", async () => {
  const { a, replica, client, observation, paths } = await observe();
  const find = vi.spyOn(client, "find").mockRejectedValueOnce(
    new MdbaseError({ code: "unavailable", recovery: "retry", message: "temporary" })
  );
  replica.deleteElsewhere(a.id);
  await vi.waitFor(() => expect(paths()).toEqual(["b.md"]));
  expect(find).toHaveBeenCalledTimes(2);
  expect(observation.getSnapshot().problem).toBeNull();
});

it("keeps a permanent refusal visible and still applies other changes", async () => {
  const { a, b, replica, client, observation, paths } = await observe();
  const find = vi.spyOn(client, "find").mockRejectedValueOnce(
    new MdbaseError({ code: "unavailable", recovery: "none", message: "refused" })
  );
  replica.deleteElsewhere(a.id);
  replica.deleteElsewhere(b.id);
  await vi.waitFor(() => expect(paths()).toEqual(["a.md"]));
  expect(find).toHaveBeenCalledTimes(2);
  expect(observation.getSnapshot().problem?.message).toBe("refused");
});

it("resumes a healthy inventory from the watch cursor after a dropped connection", async () => {
  const { a, replica, client, observation, paths } = await observe();
  const pages = vi.spyOn(client, "pages");
  const states: string[] = [];
  observation.subscribe(snapshot => states.push(snapshot.watchStatus!.state));
  replica.dropConnections();
  replica.deleteElsewhere(a.id);
  replica.seed({ path: "c.md" });
  await vi.waitFor(() => {
    expect(states).toContain("reconnecting");
    expect(observation.getSnapshot().watchStatus?.state).toBe("connected");
    expect(paths()).toEqual(["b.md", "c.md"]);
  });
  expect(pages).not.toHaveBeenCalled();
});

it("reloads on a feed reset and ignores an older reread that finishes afterwards", async () => {
  const { a, client, observation, deliver, paths } = await observe();
  let finish!: (value: null) => void;
  const pending = new Promise<null>(resolve => { finish = resolve; });
  const find = vi.spyOn(client, "find").mockReturnValueOnce(pending);
  deliver({ changes: [{ id: a.id, path: a.path, version: 3, kind: "put" }], cursor: "3", reset: false });
  expect(find).toHaveBeenCalledOnce();
  const pages = vi.spyOn(client, "pages");
  deliver({ changes: [], cursor: "4", reset: true });
  await vi.waitFor(() => expect(observation.getSnapshot()).toMatchObject({ generation: 2, state: "ready" }));
  expect(pages).toHaveBeenCalledOnce();
  finish(null);
  await pending;
  expect(paths()).toEqual(["a.md", "b.md"]);
});

it("cancels an outstanding retry when the collection closes", async () => {
  const { a, client, observation, replica } = await observe();
  const find = vi.spyOn(client, "find").mockRejectedValue(
    new MdbaseError({ code: "unavailable", recovery: "retry", message: "temporary" })
  );
  replica.deleteElsewhere(a.id);
  await vi.waitFor(() => expect(observation.getSnapshot().problem?.message).toBe("temporary"));
  observation.close();
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(find).toHaveBeenCalledOnce();
});

it("loads a single title body without widening later watch reads or the whole inventory", async () => {
  const { a, b, replica, client, observation } = await observe();
  const pages = vi.spyOn(client, "pages");
  const get = vi.spyOn(client, "get");
  const note = (id: string) => observation.getSnapshot().records.find(record => record.id === id)!;
  expect(await observation.hydrate([a.id])).toEqual({ ok: true });
  expect(note(a.id).body).toBe("before");
  expect(note(b.id).body).toBeUndefined();
  expect(get).toHaveBeenCalledTimes(1);
  expect(pages).not.toHaveBeenCalled();
  const before = note(b.id);
  replica.editElsewhere(b.id, { body: "after" });
  await vi.waitFor(() => expect(note(b.id).revision).not.toBe(before.revision));
  expect(note(b.id).body).toBeUndefined();
  expect(await observation.hydrate()).toEqual({ ok: true });
  expect(note(b.id).body).toBe("after");
});

it("never attaches a delayed title body to a newer revision", async () => {
  const { a, replica, client, observation } = await observe();
  const before = await client.get(a.id, { include: { body: true } });
  let finish!: (records: typeof before[]) => void;
  vi.spyOn(client, "readMany").mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const pending = observation.hydrate([a.id]);
  replica.editElsewhere(a.id, { body: "new" });
  const shown = () => observation.getSnapshot().records.find(record => record.id === a.id)!;
  await vi.waitFor(() => expect(shown().revision).not.toBe(before.revision));
  finish([before]);
  await pending;
  expect(shown().body).toBeUndefined();
  expect(await observation.hydrate([a.id])).toEqual({ ok: true });
  expect(shown().body).toBe("new");
});

it("uses one paged snapshot when resolving titles would take more than one round of gets", async () => {
  const { client, observation } = await observe(7);
  const pages = vi.spyOn(client, "pages");
  const read = vi.spyOn(client, "readMany");
  const ids = observation.getSnapshot().records.map(record => record.id!);
  expect(await observation.hydrate(ids)).toEqual({ ok: true });
  expect(pages).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  expect(observation.getSnapshot().records.every(record => record.body !== undefined)).toBe(true);
});
