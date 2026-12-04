import { openLocalCollection, reloadLocalCollection } from "./local-collection";
import { expect, test } from "@playwright/test";
import { replaceOpeningNoteBody } from "./note-body";

test("shared native overlays keep nested focus, trap Tab, and use Portal shortcut aliases", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await openLocalCollection(page, 4);
  await expect(page.getByRole("textbox", { name: "Note body", exact: true })).toBeVisible();
  const trigger = page.getByRole("button", { name: "Note properties", exact: true });
  await trigger.click();
  const inspector = page.getByRole("dialog", { name: "Note properties", exact: true });
  const close = inspector.getByRole("button", { name: "Close properties", exact: true });
  await expect(close).toBeFocused();
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Quick open", exact: true });
  await expect(palette).toBeVisible();
  await expect(page.locator("dialog[open]")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(close).toBeFocused();
  expect(await inspector.evaluate(element => element.matches(":modal"))).toBe(true);
  await page.locator(".note-scroll").evaluate(element => (element as HTMLElement).focus());
  await expect(close).toBeFocused();
  await page.keyboard.press("Tab");
  expect(await inspector.evaluate(element => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(inspector).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Control+/");
  await expect(page.getByRole("dialog", { name: "Shortcuts", exact: true })).toBeVisible();
});

for (const width of [1440, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test.describe(`Editor W4 at ${width}px in ${theme}`, () => {
      test.use({ viewport: { width, height: width === 390 ? 844 : 900 }, hasTouch: width === 390, colorScheme: theme });

      test("preserves the note-list place, restores Undo focus, and peeks with Space", async ({ page }, testInfo) => {
        await openLocalCollection(page, 300);
        await expect(page.getByRole("textbox", { name: "Note body", exact: true })).toBeVisible({ timeout: 20_000 });
        if (width === 390) await page.getByRole("button", { name: "Back to notes" }).click();
        const list = page.locator(".note-scroll");
        if (width === 390) await expect(page.locator(".quick-open-trigger")).toBeHidden();
        else await expect(page.locator(".quick-open-trigger")).toBeVisible();
        await list.focus();
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("ArrowDown");
        if (width === 390) await expect(page.locator(".app-shell")).toHaveClass(/pane-notes/);
        const title = await list.locator(".list-focused .note-title").innerText();
        const followingTitle = () => list.locator(".note-row:not(.file-row)").evaluateAll((rows) => {
          const position = rows.findIndex((row) => row.classList.contains("list-focused"));
          return rows[position + 1].querySelector(".note-title")!.textContent!;
        });
        const nextTitle = await followingTitle();
        await list.focus();
        await page.keyboard.press("Control+Backspace");
        await expect(page.getByRole("textbox", { name: "Note title", exact: true })).toHaveValue(nextTitle);
        await page.getByRole("button", { name: "Undo", exact: true }).click();
        await expect(list).toBeFocused();
        await expect(list.locator(".list-focused .note-title")).toHaveText(title);
        await expect(list.getByRole("option", { selected: true })).toContainText(title);
        const nextAfterUndo = await followingTitle();
        const scrollTop = await list.evaluate((element) => element.scrollTop);
        await page.keyboard.press("Space");
        const peek = page.locator(".note-peek");
        await expect(peek).toBeVisible();
        await expect(list).toBeFocused();
        await expect(peek.getByRole("heading", { name: title, exact: true })).toHaveCount(1);
        await expect(peek.getByText("Read-only Markdown preview", { exact: true })).toHaveCount(0);
        await expect(peek.getByRole("region", { name: "Read-only Markdown preview" })).toBeVisible();
        await page.keyboard.press("j");
        await expect(peek.getByRole("heading", { name: nextAfterUndo, exact: true })).toBeVisible();
        await page.keyboard.press("k");
        await expect(peek.getByRole("heading", { name: title, exact: true })).toBeVisible();
        await page.keyboard.press("ArrowDown");
        await expect(peek.getByRole("heading", { name: nextAfterUndo, exact: true })).toBeVisible();
        await page.keyboard.press("ArrowUp");
        await expect(peek.getByRole("heading", { name: title, exact: true })).toBeVisible();
        if (width === 390) await expect(page.locator(".app-shell")).toHaveClass(/pane-notes/);
        expect(await list.evaluate((element) => element.scrollTop)).toBe(scrollTop);
        await page.screenshot({ path: testInfo.outputPath("note-peek.png") });
        await page.keyboard.press("Escape");
        await expect(peek).toBeHidden();
        await expect(list).toBeFocused();
        expect(await list.evaluate((element) => element.scrollTop)).toBe(scrollTop);
        await page.keyboard.press("Space");
        await expect(peek).toBeVisible();
        await page.keyboard.press("Control+p");
        await expect(page.getByRole("combobox", { name: "Find a note or action" })).toBeFocused();
        await expect(peek).toBeHidden();
        await page.keyboard.press("Escape");
        await expect(list).toBeFocused();
      });

      test("creates a named note from quick open and saves it in the browser collection", async ({ page }) => {
        await openLocalCollection(page, 4);
        const title = page.getByRole("textbox", { name: "Note title", exact: true });
        await expect(title).toHaveValue("The shape of useful tools");
        await page.keyboard.press("Control+p");
        const input = page.getByRole("combobox", { name: "Find a note or action" });
        await input.fill("A brand new W4 note");
        await expect(page.getByRole("option", { name: "Create note ‘A brand new W4 note’", exact: true })).toBeVisible();
        await input.press("Enter");
        // The note searched for is written under that name at once, ready for its body.
        await expect(title).toHaveValue("A brand new W4 note");
        await expect(page.locator('.path-button[aria-label="A brand new W4 note.md"], .mobile-note-path[title="A brand new W4 note.md"]')).toBeVisible();
        await expect(page.locator(".note-unsaved")).toHaveCount(0);
        await reloadLocalCollection(page);
        if (width === 390) await page.getByRole("button", { name: "Back to notes" }).click();
        await page.getByRole("option", { name: /^A brand new W4 note / }).click();
        await expect(title).toHaveValue("A brand new W4 note");
      });

      test("shows backlinks and reviews type changes before applying them", async ({ page }, testInfo) => {
        await openLocalCollection(page, 300);
        await expect(page.getByRole("textbox", { name: "Note body", exact: true })).toBeVisible({ timeout: 20_000 });
        const backlink = page.locator(".linked-from .backlink-list button").first();
        await expect(backlink).toBeVisible();
        if (width === 390) {
          await page.getByRole("button", { name: "Back to notes" }).click();
          await page.getByRole("button", { name: "Collections", exact: true }).click();
        }
        await page.getByRole("button", { name: "Settings", exact: true }).click();
        await expect(page.locator(".settings-view")).toContainText("Connected through mdbase");
        await expect(page.locator(".settings-view")).not.toContainText("Main copy");
        if (width === 390) await page.getByRole("button", { name: "Back to collection" }).click();
        await page.getByRole("button", { name: "Types (1)" }).click();
        if (width === 390) await page.getByRole("option", { name: /note/ }).click();
        await page.getByRole("textbox", { name: "Description", exact: true }).fill("A clearer note description.");
        await page.getByRole("button", { name: "Review changes", exact: true }).click();
        await expect(page.getByRole("heading", { name: "Review type changes", exact: true })).toHaveCount(1);
        await expect(page.getByText("Description changed", { exact: true })).toBeVisible();
        await expect(page.getByText("Existing note contents and fields stay unchanged.", { exact: true })).toBeVisible();
        await expect(page.getByText(/Impact is based on the currently indexed notes/)).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("type-review.png") });
      });
    });
  }
}

for (const width of [1440, 390]) {
  test(`commands and persistent focus mode work with keyboard and touch at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openLocalCollection(page, 300);
    const body = page.getByRole("textbox", { name: "Note body", exact: true });
    await expect(body).toBeVisible();
    await body.focus();
    await page.keyboard.press("Control+Shift+P");
    const input = page.getByRole("combobox", { name: "Find a note or action" });
    await expect(input).toHaveValue(">");
    await input.fill(">fcs md");
    const focus = page.getByRole("option", { name: /Focus mode/ });
    await expect(focus.locator("kbd")).toHaveText("Ctrl+Shift+F");
    await input.press("Enter");
    await expect(page.locator(".app-shell")).toHaveClass(/focus-mode/);
    await expect(page.locator(".collection-rail, .note-list-pane, .properties-panel")).toHaveCount(0);
    await expect(page.locator(".editor-bar button:visible")).toHaveCount(2);
    await expect(body).toBeVisible();
    await reloadLocalCollection(page);
    await expect(page.getByRole("button", { name: "Exit focus mode", exact: true })).toBeVisible();
    await page.keyboard.press("Control+P");
    await expect(input).toHaveValue("");
    await input.fill(">");
    await expect(page.getByRole("option").first()).toContainText("Exit focus mode");
    await page.keyboard.press("Escape");
    await expect(page.locator(".app-shell")).toHaveClass(/focus-mode/);
    await body.focus();
    await page.keyboard.press("Escape");
    await expect(page.locator(".app-shell")).not.toHaveClass(/focus-mode/);
    await page.keyboard.press("Control+Shift+F");
    await expect(page.getByRole("button", { name: "Exit focus mode", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Exit focus mode", exact: true }).click();
    await expect(page.locator(".app-shell")).not.toHaveClass(/focus-mode/);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.keyboard.press("Control+Shift+F");
    await expect(page.locator(".app-shell")).toHaveCSS("transition-duration", "0s");
  });
}

test("unlinked mentions link the source occurrence and Undo restores it", async ({ page }) => {
  await openLocalCollection(page, 4);
  const body = page.getByRole("textbox", { name: "Note body", exact: true });
  await expect(body).toBeVisible();
  await page.getByRole("option", { name: /Garden notes 2/ }).click();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");
  await body.fill("I like the shape of useful tools. A plain-text mention.");
  await expect(page.locator(".editor-pane")).toHaveAttribute("data-save-state", "saved");
  await page.getByRole("option", { name: /The shape of useful tools/ }).click();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");
  const disclosure = page.locator(".unlinked-mentions");
  await expect(disclosure).not.toHaveAttribute("open");
  await disclosure.locator("summary").click();
  await expect(disclosure.locator("summary")).toHaveText("Unlinked mentions (1)");
  await expect(page.locator(".unlinked-mention small")).toHaveText("I like the shape of useful tools. A plain-text mention.");
  await page.getByRole("button", { name: "Link mention in Garden notes 2" }).click();
  await expect(page.getByText("Unlinked mentions (0)", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByText("Unlinked mentions (1)", { exact: true })).toBeVisible();
});

test("unlinked mentions stay below visible body text, use plain highlighted snippets, and cap their disclosure", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openLocalCollection(page, 10);
  const body = page.getByRole("textbox", { name: "Note body", exact: true });
  await expect(body).toBeVisible();
  const open = async (title: string) => {
    await page.keyboard.press("Control+P");
    const input = page.getByRole("combobox", { name: "Find a note or action" });
    await input.fill(title); await input.press("Enter");
    await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue(title);
  };
  for (const title of ["Garden notes 2", "A quiet interface 3", "Reading list 4", "Ideas for Sunday 5", "Release notes 6", "Questions worth keeping 7"]) {
    await open(title);
    await body.fill("I keep **the shape of useful tools** beside [my notes](https://example.org).");
    await expect(page.locator(".editor-pane")).toHaveAttribute("data-save-state", "saved");
  }
  await open("The shape of useful tools");
  await body.fill("Body text stays above linked references.\n\nThe last paragraph is still visible before Linked from.");
  await expect(page.locator(".editor-pane")).toHaveAttribute("data-save-state", "saved");
  const scroller = page.locator(".body-editor .cm-scroller");
  const summary = page.locator(".unlinked-mentions summary");
  await expect(summary).toBeInViewport();
  const before = await scroller.evaluate((element) => element.scrollTop);
  await summary.click();
  await expect(summary).toHaveText("Unlinked mentions (6)");
  await expect(page.locator(".unlinked-mention")).toHaveCount(5);
  await expect(page.getByRole("button", { name: "Show all 6", exact: true })).toBeVisible();
  await expect(page.locator(".unlinked-mention mark")).toHaveCount(5);
  await expect(page.locator(".unlinked-mention small").first()).toHaveText("I keep the shape of useful tools beside my notes.");
  await expect(page.locator(".unlinked-mentions summary svg")).toBeVisible();
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(before);
  const positions = await scroller.evaluate((element) => {
    const content = element.querySelector(".cm-content")!;
    const footer = element.querySelector(".note-footer")!;
    return { ordered: Boolean(content.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING), bodyBottom: content.getBoundingClientRect().bottom, footerTop: footer.getBoundingClientRect().top };
  });
  expect(positions.ordered).toBe(true);
  expect(positions.bodyBottom).toBeLessThanOrEqual(positions.footerTop);
  await expect(page.getByText("The last paragraph is still visible before Linked from.", { exact: true })).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath("mentions-body-before-footer.png") });
  await page.getByRole("button", { name: "Show all 6", exact: true }).click();
  await expect(page.locator(".unlinked-mention")).toHaveCount(6);
  await page.getByRole("button", { name: "Show fewer", exact: true }).click();
  await expect(page.locator(".unlinked-mention")).toHaveCount(5);
});

test("selection commands reuse bulk forms, moves and deletion Undo", async ({ page }) => {
  await openLocalCollection(page, 4);
  await expect(page.getByRole("textbox", { name: "Note body", exact: true })).toBeVisible();
  await page.getByRole("option", { name: /Garden notes 2/ }).click({ modifiers: ["Shift"] });
  await expect(page.getByRole("group", { name: "Selected notes" })).toContainText("2 selected");
  const command = async (query: string) => {
    await page.keyboard.press("Control+Shift+P");
    const input = page.getByRole("combobox", { name: "Find a note or action" });
    await input.fill(`>${query}`); await input.press("Enter");
  };
  await command("add tag");
  await page.getByRole("textbox", { name: "Tag", exact: true }).fill("command-test");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByText("Updated 2 notes.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByText("Restored selected notes.", { exact: true })).toBeVisible();
  await command("move selected");
  await expect(page.getByRole("dialog", { name: "Move 2 notes" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await command("delete selected");
  await expect(page.getByText("Deleted 2 notes.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("option", { name: /Garden notes 2/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /The shape of useful tools/ })).toBeVisible();
});

test("typewriter scrolling centres the caret and stays opt-in", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("mdbase-editor:preferences", JSON.stringify({ focusMode: true, typewriterScrolling: true })));
  await openLocalCollection(page, 4);
  const body = page.getByRole("textbox", { name: "Note body", exact: true });
  await expect(body).toBeVisible();
  await replaceOpeningNoteBody(body, Array.from({ length: 40 }, (_, i) => `Line ${i + 1}`).join("\n"));
  await body.focus();
  await page.keyboard.press("Control+End");
  await expect.poll(async () => {
    const scroller = await page.locator(".body-editor .cm-scroller").boundingBox();
    // The writer uses the native caret, not CodeMirror's optional drawn cursor.
    const line = await page.locator(".body-editor .cm-line").filter({ hasText: /^Line 40$/ }).boundingBox();
    return Math.abs(line!.y + line!.height / 2 - (scroller!.y + scroller!.height / 2));
  }).toBeLessThan(20);
  await page.keyboard.press("Escape");
  await expect(page.locator(".app-shell")).not.toHaveClass(/typewriter-mode/);
});

test("a shortcut changed in Settings formats note text and stays after a reload", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openLocalCollection(page, 12, "?surface=settings");
  const section = page.getByRole("region", { name: "Keyboard shortcuts", exact: true });
  await section.getByRole("searchbox", { name: "Filter commands", exact: true }).fill("bold");
  const change = section.getByRole("button", { name: "Change shortcut for Bold", exact: true });
  await change.click();
  await page.keyboard.press("Control+Shift+B");
  await expect(change).toHaveText("Ctrl+Shift+B");
  await expect(change).toBeFocused();

  await openLocalCollection(page, 12);
  const body = page.getByRole("textbox", { name: "Note body" });
  await replaceOpeningNoteBody(body, "alpha beta");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+b");
  await expect(body).toHaveText("alpha beta");
  await page.keyboard.press("Control+Shift+B");
  await expect(body).toHaveText("**alpha beta**");
});

test("Search filters stays clickable beside an active tag at 1042px", async ({ page }) => {
  await page.setViewportSize({ width: 1042, height: 800 });
  await openLocalCollection(page, 4);
  await page.getByRole("option", { name: /Garden notes 2/ }).click({ modifiers: ["Shift"] });
  await page.getByRole("button", { name: "Selection actions" }).click();
  await page.getByRole("menuitem", { name: /Add tag/i }).click();
  await page.getByRole("textbox", { name: "Tag", exact: true }).fill("t27-scale");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByText("Updated 2 notes.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Clear selection" }).click();
  const filters = page.getByRole("button", { name: "Search filters", exact: true });
  await filters.click();
  const choices = page.getByRole("listbox", { name: "Search filters" });
  await choices.getByRole("option", { name: /#t27-scale/ }).click();
  await expect(page.getByRole("button", { name: "Remove tag filter t27-scale" })).toBeVisible();
  const field = await page.locator(".search-field").boundingBox();
  const button = await filters.boundingBox();
  expect(button!.y + button!.height).toBeLessThanOrEqual(field!.y + field!.height);
  await filters.click();
  await expect(choices).toBeVisible();
});
