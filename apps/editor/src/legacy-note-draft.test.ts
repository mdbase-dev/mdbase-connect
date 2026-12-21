import { afterEach, expect, it, vi } from "vitest";
import { NativeEditorGateway } from "./native-gateway";
import { connectServerUrl } from "./connect-endpoint";
import { closeNativeFixtures, readyFixture } from "./test/native-fixture";
import { purgePrivateDrafts } from "./legacy-note-draft";

afterEach(closeNativeFixtures);
async function setup(body = "Base") {
  const f = await readyFixture({}, replica => replica.seed({ path: "one.md", body, frontmatter: { removed: "before" } }));
  const gateway = new NativeEditorGateway(f.mdbase, f.connection);
  const key = "mdbase-editor:draft:v1:" + JSON.stringify([connectServerUrl(), f.connection.id, "one.md"]);
  return { ...f, gateway, key };
}
const draft = { body: "Recovered", baseBody: "Base", patch: { removed: null, added: null }, baseFrontmatter: { removed: "before" }, savedAt: Date.now() };

it("imports text, field removal and explicit null, pausing until a person chooses", async () => {
  const { gateway, key } = await setup();
  localStorage.setItem(key, JSON.stringify(draft));
  const lease = await gateway.openNote("one.md");
  expect(lease.session.getSnapshot()).toMatchObject({ body: "Recovered", checkpoint: { needsReview: true, stored: true } });
  expect(localStorage.getItem(key)).toBeNull();
  expect((await gateway.read("one.md")).body).toBe("Base");
  await lease.session.reviewDraft("mine");
  expect((await lease.session.flush()).ok).toBe(true);
  expect((await gateway.read("one.md")).frontmatter).toEqual({ added: null });
  lease.release();
});
it.each(["expired", "already saved"])("drops a %s draft only after opening successfully", async reason => {
  const { gateway, key, client } = await setup();
  localStorage.setItem(key, JSON.stringify(reason === "expired" ? { ...draft, savedAt: 0 } : { ...draft, body: "Base", patch: {} }));
  vi.spyOn(client, "get").mockRejectedValueOnce(new Error("Disconnected"));
  await expect(gateway.openNote("one.md")).rejects.toThrow("Disconnected");
  expect(localStorage.getItem(key)).not.toBeNull();
  const lease = await gateway.openNote("one.md");
  expect(lease.session.getSnapshot().checkpoint?.needsReview).toBe(false);
  expect(localStorage.getItem(key)).toBeNull();
  lease.release();
});
it("purges every legacy path for just the private server and collection", () => {
  const key = (server: string, collection: string, path: string) => "mdbase-editor:draft:v1:" + JSON.stringify([server, collection, path]);
  const keys = [key("s", "private", "one.md"), key("s", "private", "two.md"), key("other", "private", "one.md"), key("s", "other", "one.md")];
  for (const item of keys) localStorage.setItem(item, JSON.stringify(draft));
  purgePrivateDrafts("s", "private");
  expect(Object.keys(localStorage).sort()).toEqual(keys.slice(2).sort());
});

it("imports unconfirmed writing even after seven days", async () => {
  const { gateway, key } = await setup();
  localStorage.setItem(key, JSON.stringify({ ...draft, awaitingSync: true, savedAt: Date.now() - 8 * 86400000 }));
  const lease = await gateway.openNote("one.md");
  expect(lease.session.getSnapshot()).toMatchObject({ body: "Recovered", checkpoint: { stored: true, needsReview: true } });
  expect(localStorage.getItem(key)).toBeNull();
  lease.release();
});

it("retains the old copy when the stored draft has the same body and different field edits", async () => {
  const { gateway, key, replica, mdbase, connection } = await setup();
  const prior = await gateway.openNote("one.md");
  prior.session.setBody(draft.body);
  prior.session.patchFrontmatter({ removed: undefined, added: null, priority: 2 });
  await prior.session.keepDraft();
  prior.release();

  localStorage.setItem(key, JSON.stringify(draft));
  const client = await replica.client();
  const reopened = new NativeEditorGateway(mdbase, { ...connection, records: client });
  const lease = await reopened.openNote("one.md");
  expect(lease.session.getSnapshot().frontmatter).toEqual({ added: null, priority: 2 });
  expect(localStorage.getItem(key)).toBe(JSON.stringify(draft));
  reopened.dispose();
  await client.close();
});
