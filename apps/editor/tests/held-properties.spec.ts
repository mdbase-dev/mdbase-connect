import { draftCheckpoints } from "./draft-checkpoints";
import { test, expect } from "@playwright/test";
import type { TestApp } from "@mdbase-dev/sdk/testing";

type Harness = Window & { offlineFixture: TestApp; releaseFirst?: () => void; submitStarted?: boolean };

test.beforeEach(async ({ page }) => {
  await page.goto("tests/fixtures/editor-regressions.html?scenario=offline-replica");
  const editor = page.frameLocator('iframe[title="Editor"]');
  await expect(editor.getByRole("textbox", { name: "Note body" })).toHaveText("Base text");
  await page.evaluate(() => {
    const replica = (window as Harness).offlineFixture.replica();
    replica.editElsewhere(replica.allRecords[0].id, { frontmatter: { topic: "Old" } });
  });
  await editor.getByRole("button", { name: "Note properties" }).click();
  await expect(editor.getByRole("textbox", { name: "topic" })).toHaveValue("Old");
});

test("Advanced compares a held edit with the field value it displayed", async ({ page }) => {
  const editor = page.frameLocator('iframe[title="Editor"]');
  await editor.getByRole("tab", { name: "Advanced" }).click();
  const raw = editor.getByRole("textbox", { name: "Raw frontmatter JSON" });
  await page.evaluate(() => {
    const harness = window as Harness;
    const client = harness.offlineFixture.mdbase.connection(harness.offlineFixture.client().collection)!.records;
    const submit = client.submit.bind(client);
    client.submit = async (...args) => {
      client.submit = submit;
      harness.submitStarted = true;
      await new Promise<void>(resolve => { harness.releaseFirst = resolve; });
      return submit(...args);
    };
  });
  await raw.fill('{"topic":"First"}');
  await expect.poll(() => page.evaluate(() => !!(window as Harness).submitStarted)).toBe(true);
  await raw.fill('{"topic":"Second"');
  await page.evaluate(() => (window as Harness).releaseFirst!());
  await expect.poll(() => page.evaluate(() => (window as Harness).offlineFixture.replica().allRecords[0].frontmatter.get("topic"))).toBe("First");
  await page.evaluate(() => {
    const replica = (window as Harness).offlineFixture.replica();
    replica.editElsewhere(replica.allRecords[0].id, { body: "Peer body", frontmatter: { topic: "Old" } });
  });
  await expect(editor.getByRole("textbox", { name: "Note body" })).toHaveText("Peer body");
  await raw.fill('{"topic":"Second"}');
  await expect(editor.getByRole("button", { name: "Keep my edits" })).toBeVisible();
  expect(await page.evaluate(() => (window as Harness).offlineFixture.replica().allRecords[0].frontmatter.get("topic"))).toBe("Old");
});

test("focused Fields writing is visible for copying after deletion", async ({ page }) => {
  const editor = page.frameLocator('iframe[title="Editor"]');
  await editor.getByRole("textbox", { name: "topic" }).fill("Last unsent words");
  await page.evaluate(() => {
    const replica = (window as Harness).offlineFixture.replica();
    replica.deleteElsewhere(replica.allRecords[0].id);
  });
  await expect(editor.getByRole("status", { name: "Note deleted elsewhere" })).toBeVisible();
  await expect(editor.getByText("Last unsent words", { exact: true })).toBeVisible();
});

test("row Delete protects an unanswered live body conflict after leaving the note", async ({ page }) => {
  const app = page.frameLocator('iframe[title="Editor"]');
  const body = app.getByRole("textbox", { name: "Note body", exact: true });
  await page.evaluate(() => (window as Harness).offlineFixture.replica().seed({ path: "different.md", body: "Different note" }));
  await body.press("Control+a");
  await page.keyboard.insertText("Only local words");
  await page.evaluate(() => {
    const replica = (window as Harness).offlineFixture.replica();
    replica.editElsewhere(replica.allRecords.find(r => r.path === "note.md")!.id, { body: "Peer words" });
  });
  const keep = app.getByRole("button", { name: "Keep my edits" });
  await expect(keep).toBeVisible();
  await expect.poll(() => page.evaluate(draftCheckpoints)).toEqual(expect.arrayContaining([expect.objectContaining({ body: "Only local words" })]));
  await app.getByRole("option", { name: /different/i }).click();
  await expect(body).toHaveText("Different note");
  const original = app.getByRole("option", { name: /^note\b/i });
  await original.click({ button: "right" });
  await app.getByRole("menuitem", { name: /Delete/ }).click();
  await expect(app.getByText(/Recover the unsaved edits in this note before changing it/)).toBeVisible();
  const stored = () => page.evaluate(() => (window as Harness).offlineFixture.replica().allRecords.find(r => r.path === "note.md")?.body);
  expect(await stored()).toBe("Peer words");
  await original.click();
  await keep.click();
  await expect.poll(stored).toBe("Only local words");
});
