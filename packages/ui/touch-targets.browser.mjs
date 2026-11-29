import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "@playwright/test";

// Signed-in SwitcherContent, including the footer rendered by AccountLine.
const signedIn = `
  <input class="mdbase-collections-field mdbase-collections-filter" type="search" aria-label="Find collection">
  <div class="mdbase-collections-switcher-lists">
    <div class="mdbase-collections-switcher-list" role="radiogroup" aria-label="Collections">
      <div class="mdbase-collections-item">
        <button class="mdbase-collections-row" role="radio" aria-checked="true">A</button>
        <button class="mdbase-collections-more" aria-label="More for A">…</button>
      </div>
    </div>
  </div>
  <div class="mdbase-collections-switcher-actions">
    <button class="mdbase-collections-button is-quiet is-add">
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>Add a collection…
    </button>
    <a class="mdbase-collections-link" href="#access">Manage access</a>
  </div>
  <div class="mdbase-collections-switcher-footer">
    <span class="mdbase-collections-account">
      <span class="mdbase-collections-account-label">Signed in as Alex</span>
      <button class="mdbase-collections-button is-quiet">Sign out</button>
    </span>
  </div>`;

// The Editor supplies the inline link via CollectionSwitcher's signedOutExtra.
const signedOut = `
  <div class="mdbase-collections-actions">
    <button class="mdbase-collections-button is-primary">Sign in</button>
  </div>
  <small class="editor-direct-entry">Advanced · <a href="#direct">Connect to your own server</a></small>`;

for (const pointer of ["coarse", "fine"]) {
  test(`shared navigation and collection chooser touch targets with a ${pointer} pointer`, async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: pointer === "coarse" });
      await page.setContent(`<meta name="viewport" content="width=device-width, initial-scale=1">
        <nav><a href="#" class="view-tab">A</a></nav>
        <div class="mdbase-collections">
          <button class="mdbase-collections-trigger">A</button>
          <button role="menuitem" class="mdbase-collections-menu-item">Remove</button>
          <div class="mdbase-collections-notice"><button class="mdbase-collections-button">Retry</button></div>
        </div>
        <dialog class="mdbase-dialog mdbase-overlay mdbase-collections mdbase-collections-switcher-dialog">
          <div class="mdbase-dialog-body">
            <header class="mdbase-dialog-header">
              <h2>Collections</h2><button class="mdbase-icon-button" aria-label="Close">×</button>
            </header>
            <div class="mdbase-collections-switcher-content"></div>
          </div>
        </dialog>`);
      for (const path of ["../app-ui/css/tokens.css", "../app-ui/css/controls.css", "../app-ui/css/collections.css", "styles.css"]) {
        await page.addStyleTag({ content: await readFile(new URL(path, import.meta.url), "utf8") });
      }
      assert(await page.evaluate((kind) => matchMedia(`(pointer: ${kind})`).matches, pointer));
      await page.locator("dialog").evaluate((dialog) => dialog.showModal());
      for (const content of [signedIn, signedOut]) {
        await page.locator(".mdbase-collections-switcher-content").evaluate((node, html) => { node.innerHTML = html; }, content);
        if (pointer === "coarse") {
          for (const control of await page.locator("a, button, input").all()) {
            const box = await control.boundingBox();
            const name = await control.getAttribute("aria-label") ?? await control.textContent();
            assert(box && box.width >= 44 && box.height >= 44, `${name} measured ${box?.width} × ${box?.height}`);
          }
        } else if (content === signedIn) {
          const close = await page.getByRole("button", { name: "Close" }).boundingBox();
          assert.equal(close.width, 32);
          assert.equal(close.height, 32);
          for (const name of ["Add a collection…", "Manage access", "Sign out"]) {
            assert((await page.getByText(name, { exact: true }).boundingBox()).height < 44, name);
          }
        }
      }
    } finally {
      await browser.close();
    }
  });
}
