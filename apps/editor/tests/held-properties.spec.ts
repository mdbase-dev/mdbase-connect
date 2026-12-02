import { test, expect } from "@playwright/test";
import type { TestApp } from "@mdbase-dev/sdk/testing";

type Harness = Window & { offlineFixture: TestApp; releaseFirst?: () => void; submitStarted?: boolean };
test.beforeEach(async ({page}) => {
  await page.goto("tests/fixtures/editor-regressions.html?scenario=offline-replica");
  const editor = page.frameLocator('iframe[title="Editor"]');
  await expect(editor.getByRole("textbox",{name:"Note body"})).toHaveText("Base text");
  await page.evaluate(() => {
    const r = (window as Harness).offlineFixture.replica();
    r.editElsewhere(r.allRecords[0].id,{frontmatter:{topic:"Old"}});
  });
  await editor.getByRole("button",{name:"Note properties"}).click();
  await expect(editor.getByRole("textbox",{name:"topic"})).toHaveValue("Old");
});
test("Advanced compares a held edit with the field value it displayed", async ({page}) => {
  const editor = page.frameLocator('iframe[title="Editor"]');
  await editor.getByRole("tab",{name:"Advanced"}).click();
  const raw=editor.getByRole("textbox",{name:"Raw frontmatter JSON"});
  await page.evaluate(() => {
    const w=window as Harness;
    const client=w.offlineFixture.mdbase.connection(w.offlineFixture.client().collection)!.records;
    const submit = client.submit.bind(client);
    client.submit=async (...args) => {
      client.submit=submit;
      w.submitStarted=true;
      await new Promise<void>(r=>{ w.releaseFirst=r; });
      return submit(...args);
    };
  });
  await raw.fill('{"topic":"First"}');
  await expect.poll(()=>page.evaluate(()=>!!(window as Harness).submitStarted)).toBe(true);
  await raw.fill('{"topic":"Second"');
  await page.evaluate(()=>(window as Harness).releaseFirst!());
  await expect.poll(()=>page.evaluate(()=>(window as Harness).offlineFixture.replica().allRecords[0].frontmatter.get("topic"))).toBe("First");
  await page.waitForTimeout(180);
  await page.evaluate(() => {
    const r=(window as Harness).offlineFixture.replica();
    r.editElsewhere(r.allRecords[0].id,{frontmatter:{topic:"Old"}});
  });
  await page.waitForTimeout(180);
  await raw.fill('{"topic":"Second"}');
  await expect(editor.getByRole("button", { name: "Keep my edits" })).toBeVisible();
  expect(await page.evaluate(()=>(window as Harness).offlineFixture.replica().allRecords[0].frontmatter.get("topic"))).toBe("Old");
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
