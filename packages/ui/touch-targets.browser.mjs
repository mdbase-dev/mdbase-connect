import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "@playwright/test";

test("shared navigation and collection actions have 44px coarse-pointer targets", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await page.setContent(`<meta name="viewport" content="width=device-width, initial-scale=1">
      <nav><a href="#" class="view-tab">A</a></nav>
      <div class="mdbase-collections">
        <button class="mdbase-collections-trigger">A</button>
        <button class="mdbase-collections-more" aria-label="More for A">…</button>
        <button role="menuitem" class="mdbase-collections-menu-item">Remove</button>
        <div class="mdbase-collections-notice"><button class="mdbase-collections-button">Retry</button></div>
      </div>
      <dialog open><button class="mdbase-icon-button" aria-label="Close">×</button></dialog>`);
    for (const path of ["../app-ui/css/tokens.css", "../app-ui/css/controls.css", "../app-ui/css/collections.css", "styles.css"]) {
      await page.addStyleTag({ content: await readFile(new URL(path, import.meta.url), "utf8") });
    }
    assert(await page.evaluate(() => matchMedia("(pointer: coarse)").matches));
    for (const control of await page.locator("a, button").all()) {
      const box = await control.boundingBox();
      assert(box && box.width >= 44 && box.height >= 44,
        `${await control.getAttribute("class")} measured ${box?.width} × ${box?.height}`);
    }
  } finally {
    await browser.close();
  }
});
