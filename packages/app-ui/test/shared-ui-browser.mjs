// Builds this fixture against each checkout's compiled shared UI, then uses
// fresh documents in one Chromium context to alternate baseline and candidate.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const { chromium } = createRequire(resolve(root, "package.json"))("@playwright/test");
const { build } = createRequire(resolve(root, "apps/desktop/package.json"))("esbuild");
const editorRequire = createRequire(resolve(root, "apps/editor/package.json"));
const axePath = createRequire(editorRequire.resolve("@axe-core/playwright")).resolve("axe-core/axe.min.js");
const fixture = await readFile(new URL("./shared-ui-fixture.jsx", import.meta.url), "utf8");
const base = process.argv[2];
const pairs = Number(process.argv[3] ?? 21);
assert(base === "--audit" || (base && Number.isInteger(pairs) && pairs >= 15),
  "Pass a built baseline checkout and at least 15 pairs, or pass --audit.");

async function bundle(checkout) {
  const pkg = resolve(checkout, "packages/app-ui");
  const stylePaths = ["tokens", "motion", "brand", "controls", "screens", "palette", "collections"]
    .map((name) => resolve(pkg, "css", name + ".css"))
    .concat(resolve(checkout, "packages/ui/styles.css"));
  const css = (await Promise.all(stylePaths.map((path) => readFile(path, "utf8"))))
    .map((text) => text.replace(/^@import[^;]+;/gm, "")).join("\n");
  const { outputFiles } = await build({
    stdin: { contents: fixture, resolveDir: resolve(pkg, "test"), loader: "jsx" },
    alias: {
      react: resolve(pkg, "node_modules/react"),
      "react-dom": resolve(pkg, "node_modules/react-dom"),
    },
    bundle: true, format: "iife", platform: "browser", minify: true, write: false,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  return { css, js: outputFiles[0].text };
}

const bundles = { head: await bundle(root) };
if (base !== "--audit") bundles.base = await bundle(resolve(base));

const browser = await chromium.launch();
console.log("Chromium", browser.version());
const html = ({ css, js }, theme) => `<!doctype html>
<html lang="en" data-theme="${theme}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Shared UI browser fixture</title>
<style>${css}
body{margin:0;background:var(--color-canvas);color:var(--color-text);font-family:var(--sans)}
.fixture-shell{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:8px}
</style><div id="root"></div>
<script>window.startup = performance.now()</script><script>${js.replace(/<\/script/gi, "<\\/script")}</script>`;

async function contextFor(width, theme, reducedMotion = "reduce") {
  const context = await browser.newContext({
    viewport: { width, height: 780 }, colorScheme: theme, reducedMotion,
    isMobile: width === 360, hasTouch: width === 360,
  });
  await context.route("https://shared-ui.fixture/**", (route) => {
    const side = new URL(route.request().url()).pathname.slice(1);
    return route.fulfill({ contentType: "text/html", body: html(bundles[side], theme) });
  });
  return context;
}

function load(page, side, state, size) {
  return page.goto(`https://shared-ui.fixture/${side}?state=${state}&size=${size}`);
}

const stats = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[middle] : (sorted[middle] + sorted[middle - 1]) / 2;
  return `${median.toFixed(2)} / ${p95.toFixed(2)}`;
};

async function benchmark() {
  const context = await contextFor(1280, "light");
  const page = await context.newPage();
  const data = { base: {}, head: {} };
  try {
    for (const state of ["choosing", "setup"]) for (const size of [8, 1000]) {
      for (let pair = -4; pair < pairs; pair += 1) {
        for (const side of pair % 2 === 0 ? ["base", "head"] : ["head", "base"]) {
          await load(page, side, state, size);
          await page.waitForFunction(() => Number.isFinite(window.results?.startup));
          const values = await page.evaluate(() => ({ ...window.results }));
          if (state === "choosing") {
            const overlays = [
              ["menu", "[data-menu-trigger]", "[role=menu][aria-label='Example menu']"],
              ["popover", "[data-popover-trigger]", "[role=dialog][aria-label='Example popover']"],
              ["dialog", "[data-dialog-trigger]", "dialog[open]"],
              ["confirm", ".fixture-confirm", "dialog[open]"],
              ["switcher", ".mdbase-collections-trigger", "dialog[open]"],
            ];
            // Rotate interaction order so no overlay always runs on the coldest input.
            const offset = (pair + 4) % overlays.length;
            for (const [name, trigger, surface] of overlays.slice(offset).concat(overlays.slice(0, offset))) {
              const { open, close } = await page.evaluate(([trigger, surface]) =>
                window.measureOverlay(trigger, surface), [trigger, surface]);
              values[name + " open"] = open;
              values[name + " close"] = close;
            }
          }
          if (pair >= 0) for (const [name, ms] of Object.entries(values)) {
            (data[side][`${state} ${size} ${name}`] ??= []).push(ms);
          }
        }
      }
    }
  } finally {
    await context.close();
  }
  console.log(`${pairs} pairs per scenario, 4 warmups, ms (median / p95)`);
  console.log("| Scenario | Baseline | Candidate |\n| --- | ---: | ---: |");
  for (const [name, values] of Object.entries(data.base)) {
    console.log(`| ${name} | ${stats(values)} | ${stats(data.head[name])} |`);
  }
}

async function audit() {
  const issues = [];
  let runs = 0;
  for (const width of [360, 1280]) for (const theme of ["light", "dark"]) {
    const context = await contextFor(width, theme);
    const page = await context.newPage();
    async function scan(surface) {
      if (!await page.evaluate(() => !!window.axe)) await page.addScriptTag({ path: axePath });
      const violations = await page.evaluate(async () => {
        const { violations } = await window.axe.run({
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
        });
        return violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(({ target }) => target) }));
      });
      runs += 1;
      if (violations.length) issues.push({ width, theme, surface, violations });
    }
    try {
      for (const size of [8, 1000]) {
        await load(page, "head", "setup", size);
        await page.waitForFunction(() => Number.isFinite(window.results?.startup));
        await scan(`setup ${size}`);
      }
      await load(page, "head", "choosing", 8);
      await scan("chooser");
      for (const [surface, trigger] of [
        ["app switcher", ".mdbase-app-switcher"],
        ["collection switcher", ".mdbase-collections-trigger"],
        ["menu", "[data-menu-trigger]"],
        ["row menu", ".mdbase-collections-more"],
        ["popover", "[data-popover-trigger]"],
        ["dialog", "[data-dialog-trigger]"],
        ["confirm", ".fixture-confirm"],
      ]) {
        await page.locator(trigger).first().click();
        await scan(surface);
        const modal = page.locator("dialog[open]");
        if (await modal.count()) await modal.locator("header button").click();
        else await page.keyboard.press("Escape");
      }
      await load(page, "head", "choosing", 1000);
      await scan("chooser 1000");
      await page.locator(".mdbase-collections-trigger").click();
      await scan("collection switcher 1000");
    } finally {
      await context.close();
    }
  }
  console.log(`${runs} WCAG A/AA scans, ${issues.length} with violations`);
  assert.deepEqual(issues, []);
}

async function keyboard() {
  const context = await contextFor(1280, "light", "no-preference");
  const page = await context.newPage();
  const activeIs = (selector) => page.waitForFunction((selector) => document.activeElement.matches(selector), selector);
  const activeText = (text) => page.waitForFunction((text) => document.activeElement.textContent.trim() === text, text);
  try {
    await load(page, "head", "choosing", 1000);
    const menu = page.locator("[data-menu-trigger]");
    await menu.focus();
    await page.keyboard.press("ArrowDown");
    await activeText("Selected action");
    await page.keyboard.press("Home");
    await activeText("First action");
    await page.keyboard.press("ArrowUp");
    await activeText("Last action");
    await page.keyboard.press("Tab");
    await activeIs("[data-popover-trigger]");
    await menu.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Shift+Tab");
    await activeIs(".mdbase-collections-trigger");

    await page.locator("[data-popover-trigger]").focus();
    await page.keyboard.press("Enter");
    await activeIs(".mdbase-popover input");
    await page.keyboard.press("Tab");
    await activeIs("[data-close-popover]");
    await page.keyboard.press("Escape");
    await activeIs("[data-popover-trigger]");

    await page.locator("[data-dialog-trigger]").focus();
    await page.keyboard.press("Enter");
    await activeIs("dialog[open]");
    await page.evaluate(() => window.setLate(true));
    await activeIs('dialog a[href="#details"]');
    await page.evaluate(() => window.setBusy(true));
    await page.waitForFunction(() => document.querySelector("dialog[open] header button")?.disabled);
    await page.keyboard.press("Shift+Tab");
    await activeText("Next step");
    await page.keyboard.press("Tab");
    await activeText("Details");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("dialog[open]").count(), 1);
    await page.evaluate(() => window.setBusy(false));
    await page.locator("dialog[open] header button").click();
    await activeIs("[data-dialog-trigger]");
    assert.equal(await page.locator("dialog[open]").count(), 0);

    const rows = page.locator(".mdbase-collections-list .mdbase-collections-more");
    assert.equal(await rows.count(), 1000);
    const last = rows.last();
    await last.focus();
    await page.keyboard.press("ArrowDown");
    await activeText("Remove from this list");
    await page.keyboard.press("Enter");
    await page.locator("dialog[open]").waitFor();
    await activeText("Cancel");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("dialog[open]"));
    assert(await last.evaluate((el) => el === document.activeElement));
    assert(await last.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return box.top >= 0 && box.bottom <= innerHeight;
    }));

    await load(page, "head", "setup", 1000);
    const conflicts = page.locator(".mdbase-collections-setup-list").last();
    await conflicts.waitFor();
    assert.equal(await conflicts.locator("li").count(), 1000);
    assert(await page.evaluate(() => window.find("_types/note-993.md")));
    await conflicts.focus();
    await page.keyboard.press("End");
    await page.waitForFunction(() => {
      const list = [...document.querySelectorAll(".mdbase-collections-setup-list")].at(-1);
      return list.lastElementChild.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom;
    });
  } finally {
    await context.close();
  }
  console.log("Keyboard, focus return, offscreen row access and browser Find passed");
}

try {
  if (base === "--audit") {
    await keyboard();
    await audit();
  }
  else await benchmark();
} finally {
  await browser.close();
}
