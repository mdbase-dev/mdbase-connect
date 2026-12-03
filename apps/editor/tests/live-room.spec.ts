import { expect, test } from "@playwright/test";
import { openLocalCollection, seedLocalCollection } from "./local-collection";

test("two pages editing a local note share typing and a relative selection", async ({ context, page }) => {
  await openLocalCollection(page, 2);
  const peer = await context.newPage();
  await openLocalCollection(peer, 2);
  const body = page.getByRole("textbox", { name: "Note body", exact: true });
  const other = peer.getByRole("textbox", { name: "Note body", exact: true });
  await body.press("Control+End");
  await page.keyboard.insertText(" Shared draft.");
  await expect(other).toContainText(" Shared draft.");
  await expect(other.locator(".cm-roomCaret")).toHaveCount(1);
  await other.press("Control+Home");
  await peer.keyboard.insertText("From the other page. ");
  await expect(body).toContainText("From the other page. ");
  await body.press("Control+z");
  await expect(other).not.toContainText(" Shared draft.");
  await expect(other).toContainText("From the other page. ");
});

test("a second opener sees the whole paragraph typed through note creation", async ({ context, page }) => {
  await openLocalCollection(page, 2);
  const peer = await context.newPage();
  await openLocalCollection(peer, 2);
  const body = (p: typeof page) => p.getByRole("textbox", { name: "Note body", exact: true });
  await page.getByRole("button", { name: "New note", exact: true }).click();
  await body(page).click();
  const paragraph = "The first paragraph survives a second person opening the note.";
  await Promise.all([
    page.keyboard.type(paragraph, { delay: 15 }),
    peer.getByRole("option", { name: /Untitled/ }).first().click()
  ]);
  await expect(body(peer)).toContainText(paragraph);
  const title = page.getByRole("textbox", { name: "Note title" });
  await title.fill("Shared paragraph");
  await title.press("Enter");
  await expect(page.getByRole("button", { name: "Shared paragraph.md" })).toBeVisible();
  await body(peer).press("Control+End");
  await peer.keyboard.insertText(" More.");
  await expect(body(page)).toContainText(" More.");
  await page.getByRole("option", { name: /Garden notes 2/ }).click();
  await page.getByRole("option", { name: /Shared paragraph/ }).click();
  await expect(body(page)).toContainText(paragraph + " More.");
});

test("typing a Markdown heading in the body preserves every keystroke and its saved bytes", async ({ context, page }) => {
  await seedLocalCollection(context, 2);
  const reader = await context.newPage();
  await reader.goto("https://editor.mdbase.dev/tests/fixtures/seed.html");
  await reader.evaluate(() => window.headingTestRecord(""));
  await openLocalCollection(page, 2);
  await page.getByRole("option", { name: /heading/i }).first().click();
  const body = page.getByRole("textbox", { name: "Note body", exact: true });
  await body.click();
  await page.keyboard.type("# Alpha");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Body");
  await expect.poll(() => reader.evaluate(() => window.headingTestRecord())).toBe("# Alpha\n\nBody");
  // The writer can hide Markdown punctuation. Edit the first line through
  // the body and read the bytes back to prove the heading is still there.
  await body.press("Control+Home");
  await body.press("End");
  await page.keyboard.insertText("!");
  await expect.poll(() => reader.evaluate(() => window.headingTestRecord())).toBe("# Alpha!\n\nBody");
});
