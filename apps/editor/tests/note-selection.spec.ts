import { openLocalCollection, reloadLocalCollection } from "./local-collection";
import { expect, test } from "@playwright/test";

const listName = "Collection notes and files";

test("selection preserves the anchor, keyboard range works, batch tag changes share one Undo", async ({ page }) => {
  await openLocalCollection(page, 8);
  await expect(page.getByRole("textbox", { name: "Note title", exact: true })).toHaveValue("The shape of useful tools");
  const list = page.getByRole("listbox", { name: listName });
  const second = list.getByRole("option", { name: /Garden notes 2/ });
  await second.click({ modifiers: ["Shift"] });
  await expect(page.getByText("2 selected", { exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Note title", exact: true })).toHaveValue("The shape of useful tools");
  await expect(list).toBeFocused();
  await page.keyboard.press("Shift+ArrowDown");
  await expect(page.getByText("3 selected", { exact: true })).toBeVisible();
  await page.keyboard.press("Shift+ArrowUp");
  await expect(page.getByText("2 selected", { exact: true })).toBeVisible();
  await page.keyboard.press("Control+a");
  await expect(page.getByText("9 selected", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(list.locator('[aria-selected="true"]')).toHaveCount(1);
  await expect(list.locator(".note-row.list-focused")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("button", { name: "Selection actions" })).toHaveCount(0);
  await second.click({ modifiers: ["Shift"] });
  await page.getByRole("button", { name: "Selection actions" }).click();
  await page.getByRole("menuitem", { name: "Add tag", exact: true }).click();
  await page.getByRole("textbox", { name: "Tag", exact: true }).fill("batch-test");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toHaveCount(1);
  await expect(page.getByRole("status").filter({ has: page.getByRole("button", { name: "Undo", exact: true }) })).toContainText("Updated 2 notes");
  const search = page.getByRole("combobox", { name: "Search notes and files" });
  await search.fill("batch-test");
  await expect(list.getByRole("option")).toHaveCount(2);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(list.getByRole("option")).toHaveCount(0);
});

test("pins persist only in All notes, selected drag moves all notes and Undo restores links", async ({ page }) => {
  await openLocalCollection(page, 8);
  await expect(page.getByRole("textbox", { name: "Note title", exact: true })).toBeVisible();
  const list = page.getByRole("listbox", { name: listName });
  const second = list.getByRole("option", { name: /Garden notes 2/ });
  await second.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Pin", exact: true }).click();
  await expect(list.locator(".note-group-header").first()).toHaveText("Pinned");
  await expect(list.getByRole("option").first()).toContainText("Garden notes 2");
  await reloadLocalCollection(page);
  await expect(list.locator(".note-group-header").first()).toHaveText("Pinned");
  const search = page.getByRole("combobox", { name: "Search notes and files" });
  await search.fill("Garden");
  await expect(list.locator(".note-group-header")).toHaveCount(0);
  await search.fill("");
  await second.click({ modifiers: ["Shift"] });
  await expect(page.getByText("2 selected", { exact: true })).toBeVisible();
  await second.dragTo(page.getByRole("button", { name: /^Show notes in Archive,/ }));
  await expect(page.getByRole("status").filter({ has: page.getByRole("button", { name: "Undo", exact: true }) })).toContainText("Moved 2 notes");
  await expect(page.getByRole("button", { name: "Archive/the-shape-of-useful-tools.md", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("button", { name: "Notes/the-shape-of-useful-tools.md", exact: true })).toBeVisible();
  await expect(list.locator(".note-group-header").first()).toHaveText("Pinned");
  await expect(list.getByRole("option").first()).toContainText("Garden notes 2");
});

for (const fault of ["missing record", "failed read"] as const) {
  test(`a confirmed bulk change with a ${fault} reports the source problem and offers no Undo`, async ({ page }) => {
    type Harness = Window & { offlineFixture: import("@mdbase-dev/sdk/testing").TestApp; submissions: number };
    await page.goto("tests/fixtures/editor-regressions.html?scenario=offline-replica");
    const editor = page.frameLocator('iframe[title="Editor"]');
    await expect(editor.getByRole("textbox", { name: "Note body" })).toHaveText("Base text");
    const original = await page.evaluate(async fault => {
      const h = window as Harness;
      const fixture = h.offlineFixture;
      await (await fixture.client().create({ path: "second.md", body: "Second" })).confirmed;
      const client = fixture.mdbase.connection(fixture.client().collection)!.records;
      const send = client.submit.bind(client);
      const revisions = await Promise.all(fixture.replica().allRecords.map(async r => (await client.get(r.id)).revision));
      h.submissions = 0;
      client.submit = async (ops, options) => {
        h.submissions++;
        const write = await send(ops, { ...options, include: {} });
        const receipt = await write.confirmed;
        if (fault === "missing record") write.update({ ...receipt, records: receipt.records!.slice(0, 1) });
        else client.readMany = async () => { throw new Error("Interrupted source read"); };
        return write;
      };
      return revisions;
    }, fault);
    const list = editor.getByRole("listbox", { name: listName });
    await expect(list.getByRole("option")).toHaveCount(2);
    await list.focus();
    await list.press("Control+a");
    await editor.getByRole("button", { name: "Selection actions" }).click();
    await editor.getByRole("menuitem", { name: "Add tag", exact: true }).click();
    await editor.getByRole("textbox", { name: "Tag", exact: true }).fill("batch-test");
    await editor.getByRole("button", { name: "Apply", exact: true }).click();
    const message = fault === "missing record" ? "The original complete note source is unavailable." : "The collection could not be reached.";
    await expect(editor.getByText(message, { exact: true })).toBeVisible();
    await expect(editor.getByRole("button", { name: "Undo", exact: true })).toHaveCount(0);
    const current = await page.evaluate(async () => {
      const h = window as Harness;
      const revisions = await Promise.all(h.offlineFixture.replica().allRecords.map(async r => (await h.offlineFixture.client().get(r.id)).revision));
      return { submissions: h.submissions, revisions };
    });
    expect(current.submissions).toBe(1);
    expect(current.revisions).toHaveLength(2);
    for (const [i, revision] of current.revisions.entries()) expect(revision).not.toBe(original[i]);
  });
}
