import { expect, test, type Page } from "@playwright/test";
import { openLocalCollection, seedLocalCollection } from "./local-collection";

const body = (page: Page) => page.getByRole("textbox", { name: "Note body", exact: true });
const title = (page: Page) => page.getByRole("textbox", { name: "Note title", exact: true });

async function openHeading(page: Page) {
  await openLocalCollection(page, 2);
  await page.getByRole("option", { name: /heading/i }).first().click();
  await expect(body(page)).toBeEditable();
}

async function setup(author: Page, reserveRooms = false) {
  const context = author.context();
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await seedLocalCollection(context, 2, reserveRooms);
  const reader = await context.newPage();
  await reader.goto("https://editor.mdbase.dev/tests/fixtures/seed.html");
  await reader.evaluate(() => window.headingTestRecord("Body"));
  await openHeading(author);
  await body(author).press("Control+Home");
  await author.keyboard.insertText("# Ocean\n\n");
  const saved = (markdown: string) => expect.poll(() => reader.evaluate(() => window.headingTestRecord())).toBe(markdown);
  await saved("# Ocean\n\nBody");
  const peer = await context.newPage();
  await openHeading(peer);
  return { saved, peer };
}

async function copiedBody(page: Page) {
  await page.bringToFront();
  await body(page).press("Control+a");
  await body(page).press("Control+c");
  return page.evaluate(() => navigator.clipboard.readText());
}

async function selectTitleLetters(page: Page) {
  await page.bringToFront();
  await body(page).press("Control+Home");
  await page.keyboard.press("End");
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowLeft");
  expect(await page.evaluate(() => getSelection()?.toString())).toBe("Ocean");
}

test("a hidden title line stays hidden while its letters are retyped in another window", async ({ page, context }) => {
  test.setTimeout(90000);
  const { saved, peer } = await setup(page);
  const fresh = await context.newPage();
  // Reopen the third pane at each checkpoint to also exercise its initial range decision.
  async function checkpoint(label: string, markdown: string, freshBody: string) {
    await saved(markdown);
    await openHeading(fresh);
    for (const pane of [page, peer, fresh]) await expect(title(pane)).toHaveValue(label);
    expect(await copiedBody(peer)).toBe("Body");
    expect(await copiedBody(fresh)).toBe(freshBody);
  }
  await checkpoint("Ocean", "# Ocean\n\nBody", "Body");
  await selectTitleLetters(page);
  await page.keyboard.press("Backspace");
  await checkpoint("heading", "# \n\nBody", "# \n\nBody");
  await page.bringToFront();
  await page.keyboard.insertText("Sea");
  await checkpoint("Sea", "# Sea\n\nBody", "Body");
  expect(await copiedBody(page)).toBe("# Sea\n\nBody");
});

test("ordinary editing keeps the retyped title out of the peer's body", async ({ page }) => {
  const { saved, peer } = await setup(page, true);
  await selectTitleLetters(page);
  await page.keyboard.press("Backspace");
  await saved("# \n\nBody");
  await page.keyboard.insertText("Sea");
  await saved("# Sea\n\nBody");
  await expect(title(peer)).toHaveValue("Sea");
  expect(await copiedBody(peer)).toBe("Body");
});

for (const edit of ["remove marker", "replace letters", "bare marker", "tab marker"]) {
  test(`a peer's body range follows the original heading marker during ${edit}`, async ({ page }) => {
    const { saved, peer } = await setup(page);
    await selectTitleLetters(page);
    if (edit === "remove marker") {
      await page.keyboard.press("Control+Home");
      await page.keyboard.press("Delete");
      await saved(" Ocean\n\nBody");
      await page.keyboard.insertText("#");
    } else if (edit === "replace letters") {
      await page.keyboard.insertText("Sea");
    } else {
      await page.keyboard.press("Shift+ArrowLeft");
      const whitespace = edit === "tab marker" ? "\t" : "";
      if (whitespace) await page.keyboard.insertText(whitespace);
      else await page.keyboard.press("Backspace");
      await saved("#" + whitespace + "\n\nBody");
      await expect(title(peer)).toHaveValue("heading");
      expect(await copiedBody(peer)).toBe("Body");
      await page.bringToFront();
      await page.keyboard.insertText(whitespace ? "Sea" : " Sea");
    }
    const label = edit === "remove marker" ? "Ocean" : "Sea";
    const markdown = (edit === "tab marker" ? "#\t" : "# ") + label + "\n\nBody";
    await saved(markdown);
    await expect(title(peer)).toHaveValue(label);
    expect(await copiedBody(peer)).toBe(edit === "remove marker" ? markdown : "Body");
  });
}
