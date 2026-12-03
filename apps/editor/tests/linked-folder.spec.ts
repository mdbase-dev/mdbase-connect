import { expect, test } from "@playwright/test";
import { openLocalCollection } from "./local-collection";

test("a folder move finishes when each member links to the other", async ({ page }) => {
  await openLocalCollection(page, 6);
  const body = page.getByRole("textbox", { name: "Note body", exact: true });
  const title = page.getByRole("textbox", { name: "Note title" });
  await expect(title).toHaveValue("The shape of useful tools");
  await body.fill("See [[Notes/release-notes-6]].");
  await page.getByRole("option", { name: /Release notes 6/i }).click();
  await expect(title).toHaveValue("Release notes 6");
  await body.fill("See [[Notes/the-shape-of-useful-tools]].");
  await expect(page.locator("[data-save-state]").filter({ has: body }).first()).toHaveAttribute("data-save-state", "saved");

  await page.getByRole("button", { name: /^Show notes in Notes,/ }).focus();
  await page.keyboard.press("F2");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Folder name" }).fill("moved");
  await dialog.getByRole("button", { name: "Review changes" }).click();
  await dialog.getByRole("button", { name: "Rename folder" }).click();
  await expect(dialog).toContainText("2 notes moved.");
});
