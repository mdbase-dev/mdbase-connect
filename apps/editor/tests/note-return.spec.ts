import { navigateToEditor, openLocalCollection, seedLocalCollection, waitForLocalWorkspace } from "./local-collection";
import { expect, test, type Page } from "@playwright/test";

const paragraph = (index: number) => `Paragraph ${index}. The rota was drawn on the back of a seed packet, and the seed packet was later planted by mistake.`;
const paragraphs = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => paragraph(from + index)).join("\n\n");

/** Opens a long note whose one link is well below the first screen, and scrolls to the link as a reader would. */
async function readToLink(page: Page) {
  await seedLocalCollection(page.context(), 12);
  const fixture = await page.context().newPage();
  await fixture.goto("https://editor.mdbase.dev/tests/fixtures/seed.html");
  await fixture.evaluate((body) => window.headingTestRecord(body),
    `# Allotment index\n\n${paragraphs(1, 30)}\n\nSee [[Notes/the-shape-of-useful-tools|the outcome]].\n\n${paragraphs(31, 60)}\n`);
  await navigateToEditor(page, 12);
  await waitForLocalWorkspace(page);
  await expect(title(page)).toHaveValue("Allotment index");
  const link = page.locator(".cm-line a, .cm-line .cm-link, .cm-line span").getByText("the outcome", { exact: true }).last();
  const pane = (await page.locator(".cm-scroller").boundingBox())!;
  await page.mouse.move(pane.x + 80, pane.y + pane.height / 2);
  await expect(async () => {
    await page.mouse.wheel(0, 240);
    const box = await link.count() ? await link.boundingBox() : null;
    expect(box && box.y > pane.y + 40 && box.y < pane.y + pane.height - 80).toBe(true);
  }).toPass({ intervals: [80] });
  // The wheel's last step can still be moving the text.
  let settled = await place(page);
  await expect.poll(async () => { const before = settled; settled = await place(page); return settled.top === before.top; }, { intervals: [150] }).toBe(true);
  return { link, left: settled };
}

const title = (page: Page) => page.getByRole("textbox", { name: "Note title" });

/** The first line in view and how far it is from the top of the pane. */
function place(page: Page) {
  return page.locator(".cm-scroller").evaluate((scroller) => {
    const top = scroller.getBoundingClientRect().top;
    const line = [...scroller.querySelectorAll(".cm-line")].find((element) => element.textContent && element.getBoundingClientRect().bottom > top)!;
    return { line: line.textContent!.slice(0, 13), top: Math.round(line.getBoundingClientRect().top - top) };
  });
}

async function expectPlace(page: Page, left: Awaited<ReturnType<typeof place>>) {
  await expect(title(page)).toHaveValue("Allotment index");
  await expect.poll(async () => (await place(page)).line).toBe(left.line);
  expect(Math.abs((await place(page)).top - left.top)).toBeLessThanOrEqual(2);
}

test("Back returns to the place a link was followed from", async ({ page }) => {
  const { link, left } = await readToLink(page);
  await link.click();
  await expect(title(page)).toHaveValue("The shape of useful tools");
  await page.getByRole("button", { name: "Back in note history" }).click();
  await expectPlace(page, left);
  // The title is out of view again, so the bar names the note.
  await expect(page.getByRole("button", { name: "Allotment index", exact: true })).toBeVisible();
});

test("a phone's Back goes through followed notes to the list", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { link, left } = await readToLink(page);
  const list = page.getByRole("region", { name: "Notes" });
  const back = page.getByRole("button", { name: "Back to notes", exact: true });
  await link.click();
  await expect(title(page)).toHaveValue("The shape of useful tools");

  await page.goBack();
  await expectPlace(page, left);
  await page.goForward();
  await expect(title(page)).toHaveValue("The shape of useful tools");
  await page.goBack();
  await expectPlace(page, left);
  await page.goBack();
  await expect(list).toBeVisible();

  // The arrow leaves for the list from however many notes in.
  await list.getByRole("option", { name: /^heading/ }).click();
  await expectPlace(page, left);
  await link.click();
  await expect(title(page)).toHaveValue("The shape of useful tools");
  await back.click();
  await expect(list).toBeVisible();

  // A note opened from the list goes back to the list, whatever was read before it.
  await list.getByRole("option", { name: /Garden notes 2/ }).click();
  await expect(title(page)).toHaveValue("Garden notes 2");
  await page.goBack();
  await expect(list).toBeVisible();
});

test("a phone's search result opens at its passage in the note just left", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await readToLink(page);
  await page.getByRole("button", { name: "Back to notes", exact: true }).click();
  const list = page.getByRole("region", { name: "Notes" });
  await page.getByRole("combobox", { name: "Search notes and files" }).fill("seed packet");
  await list.getByRole("option", { name: /^heading/ }).click();
  await expect(page.locator(".cm-line").filter({ hasText: "Paragraph 1." })).toBeInViewport();
});

test("Escape leaves followed notes for the list at phone width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openLocalCollection(page, 12);
  await expect(title(page)).toHaveValue("The shape of useful tools");
  await page.getByRole("region", { name: "Linked from" }).getByRole("button", { name: /Garden notes 2/ }).click();
  await expect(title(page)).toHaveValue("Garden notes 2");
  await page.getByRole("textbox", { name: "Note body" }).focus();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "Notes" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("complementary", { name: "Collection navigation" })).toBeVisible();
});

test("a cramped pane keeps the folder and the split commands", async ({ page }) => {
  await openLocalCollection(page, 12);
  await page.getByRole("button", { name: "Split right" }).click();
  await expect(title(page)).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Split right" })).toHaveCount(0);
  // The file name gives way before a short folder does.
  for (const folder of await page.locator(".path-directory").all()) {
    await expect(folder).toHaveText("Notes/");
    expect(await folder.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  }
  await page.getByRole("button", { name: "More note actions" }).last().click();
  await page.getByRole("menuitem", { name: "Split down" }).click();
  await expect(title(page)).toHaveCount(3);
});

test("split panes tell two folders apart with both sidebars open", async ({ page }) => {
  const kept = "a very long file name that says at some length what was decided about the allotment gate and by whom.md";
  await page.setViewportSize({ width: 940, height: 844 });
  await page.addInitScript(() => localStorage.setItem("mdbase-editor:layout", JSON.stringify({
    collectionWidth: 144, listWidth: 240, collectionCollapsed: false
  })));
  await seedLocalCollection(page.context(), 4);
  const fixture = await page.context().newPage();
  await fixture.goto("https://editor.mdbase.dev/tests/fixtures/seed.html");
  for (const folder of ["Bay", "Ridge"]) {
    await fixture.evaluate(([body, path]) => window.headingTestRecord(body, path), [`# ${folder} gate\n\n${folder} text.\n`, `${folder}/${kept}`]);
  }
  await fixture.close();
  await navigateToEditor(page, 4);
  await waitForLocalWorkspace(page);

  const bar = (folder: string) => page.locator(".editor-bar").filter({ has: page.getByRole("button", { name: `${folder}/${kept}`, exact: true }) });
  const open = async (folder: string) => {
    await page.keyboard.press("Control+p");
    const finder = page.getByRole("dialog", { name: "Quick open" });
    await finder.getByRole("combobox").fill(`${folder} gate`);
    await finder.getByRole("option", { name: new RegExp(`${folder}/`) }).first().click();
    await expect(bar(folder)).toBeVisible();
  };
  await open("Bay");
  await page.getByRole("button", { name: "More note actions" }).click();
  await page.getByRole("menuitem", { name: "Split right" }).click();
  await expect(title(page)).toHaveCount(2);
  await open("Ridge");

  for (const width of [1042, 940, 900]) {
    await page.setViewportSize({ width, height: 844 });
    for (const folder of ["Bay", "Ridge"]) {
      const cutOff = (element: Element) => element.scrollWidth - element.clientWidth;
      await expect.poll(() => bar(folder).locator(".path-directory").evaluate(cutOff), { message: `${folder}/ cut off at ${width}px` }).toBe(0);
      expect(await bar(folder).evaluate(cutOff)).toBe(0);
    }
  }
  // What left the bar is in its menu, and the path is still the way to rename.
  await bar("Ridge").getByRole("button", { name: "More note actions" }).click();
  await page.getByRole("menuitem", { name: "Version history" }).click();
  await expect(page.getByRole("complementary", { name: "Version history" })).toBeVisible();
  await page.getByRole("button", { name: "Close history" }).click();
  await bar("Ridge").getByRole("button", { name: `Ridge/${kept}` }).click();
  await expect(page.getByRole("textbox", { name: "Markdown path" })).toHaveValue(`Ridge/${kept}`);
});
