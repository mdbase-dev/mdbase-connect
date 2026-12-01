import { openLocalCollection } from "./local-collection";
import { expect, test } from "@playwright/test";
import { replaceOpeningNoteBody } from "./note-body";

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  for (const width of [1920, 1600, 1440]) {
    test(`desktop inspector docks without covering text at ${width}px (${reducedMotion})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion });
      await page.setViewportSize({ width, height: 900 });
      await openLocalCollection(page, 300);
      await expect(page.getByRole("textbox", { name: "Note body", exact: true })).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const settle = () => expect.poll(() => page.locator(".app-shell").evaluate(el => el.getAnimations().length)).toBe(0);
      const measure = () => page.locator(".writing-surface").evaluate(el => {
        const title = el.querySelector(".title-input")!.getBoundingClientRect();
        const line = el.querySelector(".cm-line")!.getBoundingClientRect();
        const pane = el.closest(".editor-pane")!.getBoundingClientRect();
        return { left: title.left, right: title.right, width: title.width, lineHeight: line.height, paneLeft: pane.left, paneWidth: pane.width, paneRight: pane.right };
      });
      const before = await measure();
      // The measure is 36 times the 17px note text.
      expect(before.width).toBe(612);
      await page.getByRole("button", { name: "Note properties", exact: true }).click();
      const panel = page.getByRole("complementary", { name: "Note properties" });
      await expect(panel.getByRole("button", { name: "Close properties" })).toBeVisible();
      await settle();
      expect(await page.locator(".app-shell").evaluate(el => getComputedStyle(el).transitionDuration)).toBe(reducedMotion === "reduce" ? "0s" : "0.2s");
      const after = await measure();
      const panelLeft = (await panel.boundingBox())!.x;
      expect(after.paneWidth).toBeLessThan(before.paneWidth);
      expect(after.paneRight).toBeCloseTo(panelLeft, 0);
      expect(after.right).toBeLessThanOrEqual(panelLeft);
      expect(after.left).toBeLessThan(before.left);
      // A docked inspector narrows the measure before it eats the side margins.
      expect(after.left - after.paneLeft).toBeGreaterThanOrEqual(24);
      expect(after.paneRight - after.right).toBeGreaterThanOrEqual(24);
      expect(after.width).toBeLessThanOrEqual(760);
      expect(after.lineHeight).toBe(before.lineHeight);
      if (width < 1600) expect(after.paneWidth).toBeLessThan(760);
      await expect(page.getByRole("dialog", { name: "Note properties" })).toHaveCount(0);
      await expect(page.locator(".inspector-scrim")).toHaveCount(0);
      const handle = page.getByRole("separator", { name: "Resize note inspector" });
      await handle.focus();
      await page.keyboard.press("ArrowLeft");
      await settle();
      expect((await measure()).paneRight).toBeCloseTo((await panel.boundingBox())!.x, 0);
      const resized = await measure();
      expect(resized.left - resized.paneLeft).toBeGreaterThanOrEqual(24);
      expect(resized.paneRight - resized.right).toBeGreaterThanOrEqual(24);
      await panel.getByRole("button", { name: "Close properties" }).click();
      await settle();
      expect(await measure()).toEqual(before);
      await page.getByRole("button", { name: "More note actions" }).click();
      await page.getByRole("menuitem", { name: "Linked from", exact: true }).click();
      await expect(page.locator(".cm-scroller #linked-from")).toBeFocused();
      await expect(page.getByRole("complementary", { name: "Backlinks" })).toHaveCount(0);
      await settle();
      // References now stay inside the document, without shrinking its measure.
      expect((await measure()).paneWidth).toBe(before.paneWidth);
      expect((await measure()).width).toBe(before.width);
    });
  }
}

for (const width of [900, 390]) {
  test(`narrow inspector has a scrim, traps focus and restores its trigger at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openLocalCollection(page, 12);
    await expect(page.getByRole("textbox", { name: "Note body", exact: true })).toBeVisible();
    const trigger = width === 390 ? page.getByRole("button", { name: "More note actions" }) : page.getByRole("button", { name: "Note properties", exact: true });
    await trigger.click();
    if (width === 390) await page.getByRole("menuitem", { name: "Note properties" }).click();
    const dialog = page.getByRole("dialog", { name: "Note properties" });
    await expect(dialog).toHaveAttribute("aria-modal", "true");
    await expect(dialog.locator(".panel-header")).toHaveCSS("height", "52px");
    if (width === 900) await expect(page.locator(".editor-bar")).toHaveCSS("height", "52px");
    const close = dialog.getByRole("button", { name: "Close properties" });
    await expect(close).toBeFocused();
    expect(await dialog.evaluate(el => el.matches(":modal"))).toBe(true);
    expect(await dialog.evaluate(el => getComputedStyle(el, "::backdrop").backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
    await page.locator(".note-scroll").evaluate(el => (el as HTMLElement).focus());
    await expect(close).toBeFocused();
    if (width === 900) await page.mouse.click(10, 500);
    else await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.focus();
    await expect(trigger).toBeFocused();
  });
}

test("P opens the note picker and K opens Commands outside the note body", async ({ page }) => {
  await openLocalCollection(page, 12);
  const search = page.getByRole("combobox", { name: "Search notes and files" });
  const body = page.getByRole("textbox", { name: "Note body", exact: true });
  await expect(body).toBeEditable();
  for (const target of [search, body]) {
    await target.focus();
    await page.keyboard.press("Control+p");
    await expect(page.getByRole("dialog", { name: "Quick open" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(target).toBeFocused();
  }
  const title = page.getByRole("textbox", { name: "Note title" });
  for (const target of [title, search]) {
    await target.press("Control+k");
    const palette = page.getByRole("dialog", { name: "Quick open" });
    await expect(palette.getByRole("combobox")).toHaveValue(">");
    await page.keyboard.press("Escape");
    await expect(target).toBeFocused();
  }
  await replaceOpeningNoteBody(body, "");
  await body.focus();
  await page.keyboard.press("Control+k");
  await expect(body).toContainText("[link](https://)");
  await expect(page.getByRole("dialog", { name: "Quick open" })).toHaveCount(0);
});

test("middle truncates long paths on mobile and keeps in-place rename available", async ({ page }) => {
  await openLocalCollection(page, 12);
  await expect(page.getByRole("textbox", { name: "Note body", exact: true })).toBeVisible();
  await page.getByRole("option").filter({ has: page.getByText("A quiet interface 3", { exact: true }) }).click();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("A quiet interface 3");
  const path = "Notes/A very long directory name/Another long directory name/Visible filename.md";
  await page.getByTitle("Rename Markdown path").click();
  await page.getByRole("textbox", { name: "Markdown path" }).fill(path);
  await page.getByRole("textbox", { name: "Markdown path" }).press("Enter");
  await expect(page.getByTitle("Rename Markdown path")).toHaveAccessibleName(path);
  await page.setViewportSize({ width: 390, height: 844 });
  const mobilePath = page.locator(".mobile-note-path");
  await expect(mobilePath).toBeVisible();
  await expect(mobilePath).toHaveText(path);
  const filename = mobilePath.locator(".path-filename");
  const bounds = await filename.evaluate(el => {
    const r = el.getBoundingClientRect();
    const path = el.closest("p")!.getBoundingClientRect();
    return { visible: r.left >= path.left && r.right <= path.right, clipped: el.scrollWidth > el.clientWidth };
  });
  expect(bounds).toEqual({ visible: true, clipped: false });
  expect(await mobilePath.locator(".path-directory").evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  await page.getByRole("button", { name: "More note actions" }).click();
  await page.getByRole("menuitem", { name: "Rename path" }).click();
  await expect(page.getByRole("textbox", { name: "Markdown path" })).toHaveValue(path);
});
