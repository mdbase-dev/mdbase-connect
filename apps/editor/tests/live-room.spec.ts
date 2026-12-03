import { expect, test, type Page } from "@playwright/test";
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

async function splitRight(page: Page) {
  await page.getByRole("listbox", { name: "Collection notes and files" }).focus();
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog", { name: "Quick open" }).getByRole("combobox").fill(">Split right");
  await page.keyboard.press("Enter");
}

test("retitling a split after Undo and Redo replaces the heading shown in both bodies", async ({ context, page }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await seedLocalCollection(context, 2);
  const reader = await context.newPage();
  await reader.goto("https://editor.mdbase.dev/tests/fixtures/seed.html");
  await reader.evaluate(() => window.headingTestRecord("Body"));
  const saved = (markdown: string) => expect.poll(() => reader.evaluate(() => window.headingTestRecord())).toBe(markdown);
  await openLocalCollection(page, 2);
  await page.getByRole("option", { name: /heading/i }).first().click();
  const bodies = page.getByRole("textbox", { name: "Note body", exact: true });
  const titles = page.getByRole("textbox", { name: "Note title", exact: true });
  const author = bodies.first();
  await author.press("Control+Home");
  await page.keyboard.insertText("# Ocean\n\n");
  await saved("# Ocean\n\nBody");
  await splitRight(page);
  await expect(bodies).toHaveCount(2);
  await expect(titles.nth(1)).toHaveValue("Ocean");
  await author.press("Control+z");
  await saved("Body");
  await expect(titles.nth(1)).toHaveValue("heading");
  await author.press("Control+Shift+z");
  await saved("# Ocean\n\nBody");
  await titles.nth(1).fill("Estuary");
  const markdown = "# Estuary\n\nBody";
  await saved(markdown);
  await page.bringToFront();
  for (const i of [0, 1]) {
    await expect(titles.nth(i)).toHaveValue("Estuary");
    await bodies.nth(i).press("Control+a");
    await bodies.nth(i).press("Control+c");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(markdown);
  }
});

test("Duplicate refuses while Advanced still displays unfinished text", async ({ context, page }) => {
  await page.setViewportSize({ width: 1600, height: 950 });
  await seedLocalCollection(context, 2);
  const reader = await context.newPage();
  await reader.goto("https://editor.mdbase.dev/tests/fixtures/seed.html");
  await reader.evaluate(async () => {
    await window.headingTestRecord("Body");
    await window.reviewProperty("review/heading.md", "Old");
  });
  await openLocalCollection(page, 2);
  await page.getByRole("option", { name: /heading/i }).first().click();
  await page.getByRole("button", { name: "Note properties", exact: true }).click();
  await page.getByRole("tab", { name: "Advanced" }).click();
  const raw = page.getByRole("textbox", { name: "Raw frontmatter JSON" });
  await raw.press("Control+a");
  await page.keyboard.insertText('{"topic": "Old", "draft": ');
  expect(await reader.evaluate(() => window.reviewProperty("review/heading.md", "Peer"))).toBe("Peer");
  await page.getByRole("button", { name: "More note actions" }).click();
  await expect(raw).toContainText('"Old"');
  await page.getByRole("menuitem", { name: "Duplicate", exact: true }).click();
  await expect(page.getByText(/Recover the unsaved edits/i).first()).toBeVisible();
  await expect(raw).toContainText('"Old"');
  await expect(page.getByRole("option", { name: /heading copy/i })).toHaveCount(0);
  expect(await reader.evaluate(() => window.reviewProperty("review/heading.md"))).toBe("Peer");
});
