import { openLocalCollection, reloadLocalCollection } from "./local-collection";
import { expect, test } from "@playwright/test";
import { replaceOpeningNoteBody } from "./note-body";

test("a browser-local note stays editable when version history is unavailable", async ({ page }) => {
  await openLocalCollection(page, 4);
  const body = page.getByRole("textbox", { name: "Note body" });
  const editor = page.getByRole("main", { name: "Note editor" });
  await replaceOpeningNoteBody(body, "A deliberately quiet editing surface.");
  await expect(editor).toHaveAttribute("data-save-state", "saved");

  await page.getByRole("button", { name: "Version history", exact: true }).click();
  const history = page.getByRole("complementary", { name: "Version history" });
  await expect(history.getByText("History isn’t available here")).toBeVisible();
  await expect(history.getByRole("button", { name: "Restore this version" })).toHaveCount(0);
  await history.getByRole("button", { name: "Close history" }).click();
  await reloadLocalCollection(page);
  await expect(body).toContainText("A deliberately quiet editing surface.");
});
