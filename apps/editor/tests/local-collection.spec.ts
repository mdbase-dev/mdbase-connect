import { expect, test } from "@playwright/test";
import { openLocalCollection, reloadLocalCollection } from "./local-collection";

test("opens seeded records from the signed-out browser collection", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await openLocalCollection(page, 4);
  await expect(page.getByRole("status", { name: "Saved only in this browser" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Note body", exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");
  await reloadLocalCollection(page);
  await expect(page.getByRole("textbox", { name: "Note body" })).toContainText("Good tools leave room");
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);
  expect(errors).toEqual([]);
});
