import { expect, test, type Page } from "@playwright/test";
import { openLocalCollection, seedLocalCollection } from "./local-collection";

const notePath = "review/heading.md";
const body = (page: Page) => page.getByRole("textbox", { name: "Note body", exact: true });
const read = (reader: Page, path: string) => reader.evaluate(path => window.readNote(path), path);

async function openNote(page: Page, markdown: string, suggestion = false) {
  await page.setViewportSize({ width: 1600, height: 950 });
  await seedLocalCollection(page.context(), 2);
  const reader = await page.context().newPage();
  await reader.goto("https://editor.mdbase.dev/tests/fixtures/seed.html");
  await reader.evaluate(async ({ markdown, suggestion }) => {
    await window.headingTestRecord(markdown);
    await window.seedPassageComments(suggestion);
  }, { markdown, suggestion });
  await openLocalCollection(page, 2);
  await page.getByRole("option", { name: /heading/i }).first().click();
  await expect(body(page)).toHaveAttribute("contenteditable", "true");
  return reader;
}

for (const whole of [true, false]) {
  test(`suggestions and passage comments use the selected prose with the heading ${whole ? "visible" : "hidden"}`, async ({ page }) => {
    const prose = "One two three.";
    const heading = "# two One\n\n";
    const reader = await openNote(page, whole ? prose : heading + prose, true);
    if (whole) {
      await body(page).press("Control+Home");
      await page.keyboard.insertText(heading);
    }
    await expect.poll(async () => (await read(reader, notePath))?.body).toBe(heading + prose);
    await body(page).press("Control+End");
    await page.keyboard.press("Home");
    for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Control+Alt+m");
    const composer = page.locator("form").filter({ has: page.getByRole("textbox", { name: "Comment", exact: true }) });
    await composer.getByRole("textbox").fill("Selected prose");
    await composer.getByRole("button", { name: "Comment", exact: true }).click();
    const passage = () => reader.evaluate(async () => (await window.readPassageComments()).find(record => record.motivation === "commenting"));
    await expect.poll(passage).toMatchObject({ target: { quote: { exact: "One" }, text_position: { start: 11, end: 14 } } });
    const proseLine = body(page).locator(".cm-line").last();
    await expect(proseLine.locator(".cm-comment")).toHaveText("One");
    await expect(proseLine.locator(".cm-suggest-delete")).toHaveText("two");
    await page.getByRole("button", { name: "Accept", exact: true }).click();
    await expect.poll(async () => (await read(reader, notePath))?.body).toBe(heading + "One 2 three.");
    await expect.poll(async () => (await read(reader, "comments/change.md"))?.fields).toMatchObject({ status: "resolved", suggestion: { outcome: "accepted" } });
  });
}

for (const action of ["Duplicate", "Delete"]) {
  test(action + " preserves schema-invalid Advanced input and the source record", async ({ page }) => {
    const reader = await openNote(page, "Body");
    const title = "The shape of useful tools";
    const path = "Notes/the-shape-of-useful-tools.md";
    await page.getByRole("option", { name: new RegExp(title, "i") }).first().click();
    const saved = await read(reader, path);
    expect(saved?.fields.title).toBe(title);
    await page.getByRole("button", { name: "Note properties" }).click();
    await page.getByRole("tab", { name: "Advanced" }).click();
    const raw = page.getByRole("textbox", { name: "Raw frontmatter JSON" });
    await raw.press("Control+a");
    const entered = JSON.stringify({ type: "note", title, tags: "invalid", topic: "Keep me" });
    await page.keyboard.insertText(entered);
    await expect(page.getByText("Fix invalid fields to continue saving")).toBeVisible();
    await page.getByRole("button", { name: "More note actions" }).click();
    await page.getByRole("menuitem", { name: action, exact: true }).click();
    await expect(page.getByText(/Recover the unsaved edits/i).first()).toBeVisible();
    await expect(raw).toContainText(entered);
    expect(await read(reader, path)).toEqual(saved);
    expect(await read(reader, path.replace(".md", " copy.md"))).toBeNull();
  });
}

for (const crosses of [false, true]) {
  test(`a selection ${crosses ? "crossing" : "inside"} the visible title creates a whole-note comment`, async ({ page }) => {
    const reader = await openNote(page, "Prose");
    await body(page).press("Control+Home");
    await page.keyboard.insertText("# Title\n\n");
    await expect.poll(async () => (await read(reader, notePath))?.body).toBe("# Title\n\nProse");
    await body(page).press("Control+Home");
    await page.keyboard.press(crosses ? "Control+Shift+End" : "Shift+End");
    await page.keyboard.press("Control+Alt+m");
    const form = page.locator("form").filter({ has: page.getByRole("textbox", { name: "Comment", exact: true }) });
    await form.getByRole("textbox").fill("About the note");
    await form.getByRole("button", { name: "Comment", exact: true }).click();
    await expect.poll(() => reader.evaluate(() => window.readPassageComments())).toHaveLength(1);
    expect((await reader.evaluate(() => window.readPassageComments()))[0]).not.toHaveProperty("target");
  });
}

test("linking a mention in an open room and undoing it each checkpoint the source once", async ({ page }) => {
  const title = "The shape of useful tools";
  const start = "Read " + title + ".";
  const reader = await openNote(page, start);
  await page.getByRole("listbox", { name: "Collection notes and files" }).focus();
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog", { name: "Quick open" }).getByRole("combobox").fill(">Split right");
  await page.keyboard.press("Enter");
  await expect(body(page)).toHaveCount(2);
  await page.getByRole("option", { name: new RegExp(title) }).first().click();
  const mentions = page.locator(".unlinked-mentions").last();
  await mentions.locator("summary").click();
  await mentions.getByRole("button", { name: /Link mention in/ }).click();
  await expect.poll(async () => (await read(reader, notePath))?.body).toBe("Read [[Notes/the-shape-of-useful-tools|" + title + "]].");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(async () => (await read(reader, notePath))?.body).toBe(start);
});

test("an outline jump in a whole-Markdown pane edits the selected prose line", async ({ page }) => {
  const reader = await openNote(page, "Intro\n\n## Section\n\nBody");
  await body(page).press("Control+Home");
  await page.keyboard.insertText("# Title\n\n");
  await page.getByRole("button", { name: "More note actions" }).click();
  await page.getByRole("menuitem", { name: "Document outline", exact: true }).click();
  await page.getByRole("button", { name: "Section", exact: true }).click();
  await page.keyboard.press("End");
  await page.keyboard.insertText("!");
  await expect.poll(async () => (await read(reader, notePath))?.body).toBe("# Title\n\nIntro\n\n## Section!\n\nBody");
});

test("retitling changes only the title characters and a formatting command changes only the selected body", async ({ page }) => {
  const reader = await openNote(page, "#\t  Old  \r\n\r\nProse");
  await page.getByRole("textbox", { name: "Note title", exact: true }).fill("New");
  await expect.poll(async () => (await read(reader, notePath))?.body).toBe("#\t  New  \r\n\r\nProse");
  await body(page).press("Control+a");
  await page.keyboard.press("Control+b");
  await expect.poll(async () => (await read(reader, notePath))?.body).toBe("#\t  New  \r\n\r\n**Prose**");
});

for (const posting of ["original", "reopened"]) {
  test(`both panes place a comment on One after Enter below a title, posted by the ${posting} pane`, async ({ page, context }) => {
    test.setTimeout(60000);
    const reader = await openNote(page, "# Title\nOne two.");
    await body(page).press("Control+Home");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await read(reader, notePath))?.body).toBe("# Title\n\nOne two.");
    const peer = await context.newPage();
    await openLocalCollection(peer, 2);
    await peer.getByRole("option", { name: /heading/i }).first().click();
    await expect(body(peer)).toHaveAttribute("contenteditable", "true");
    await expect(body(peer).locator(".cm-line")).toHaveCount(1);
    await expect(body(page).locator(".cm-line")).toHaveCount(2);
    const writer = posting === "original" ? page : peer;
    await writer.bringToFront();
    await body(writer).press("Control+End");
    await writer.keyboard.press("Home");
    for (let i = 0; i < 3; i++) await writer.keyboard.press("Shift+ArrowRight");
    expect(await writer.evaluate(() => getSelection()?.toString())).toBe("One");
    await writer.keyboard.press("Control+Alt+m");
    const form = writer.locator("form").filter({ has: writer.getByRole("textbox", { name: "Comment", exact: true }) });
    await form.getByRole("textbox").fill("First word");
    await form.getByRole("button", { name: "Comment", exact: true }).click();
    await expect.poll(() => reader.evaluate(() => window.readPassageComments())).toMatchObject([
      { target: { quote: { exact: "One" }, text_position: { start: 9, end: 12 } } }
    ]);
    for (const pane of [page, peer]) await expect(body(pane).locator(".cm-line").last().locator(".cm-comment")).toHaveText("One");
  });
}
