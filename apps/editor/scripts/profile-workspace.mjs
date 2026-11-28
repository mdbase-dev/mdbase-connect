import { chromium, expect } from "@playwright/test";

const [before, after, pairCount = "7"] = process.argv.slice(2);
const pairs = Number(pairCount);
if (!before || !after || !Number.isSafeInteger(pairs) || pairs < 1) {
  throw new Error("Usage: node scripts/profile-workspace.mjs BEFORE_URL AFTER_URL [pairs]");
}

const READY = '.cm-content[aria-label="Note body"][contenteditable="true"] .cm-line';
const COUNTS = [10_000, 60];
const LARGE_BODY = Array.from({ length: 480 }, (_, i) => [
  `## Section ${i + 1}`,
  ...Array.from({ length: 6 }, () => "A short paragraph with **emphasis**, `code`, and [a link](https://example.com). Another sentence."),
  "```text\nA code block with # syntax\n```", "- [ ] A task in the section.", ""
].join("\n\n")).join("\n");

// Measure from the input event through the first frame with the requested
// result. The message task includes that frame's layout and paint work.
async function sample(page, event, action, selector, content) {
  await page.evaluate(({ event, selector, content }) => {
    window.workspaceSample = new Promise((resolve, reject) => {
      document.addEventListener(event, (input) => {
        const start = input.timeStamp;
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          channel.port1.close();
          channel.port2.close();
          resolve(performance.now() - start);
        };
        function frame() {
          const result = [...document.querySelectorAll(selector)].some(element =>
            (content === undefined || element.textContent.includes(content)) && element.getClientRects().length);
          if (result) channel.port2.postMessage(null);
          else if (performance.now() - start > 10_000) reject(new Error(`Missing ${selector} containing ${content}`));
          else requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
      }, { capture: true, once: true });
    });
  }, { event, selector, content });
  await action();
  return page.evaluate(() => window.workspaceSample);
}

// Time the native gateway's paginated scan against the retained SDK test replica.
// Its marks start after collection readiness and end after the final page is accepted.
async function nativeInventory(page, base) {
  await page.goto(new URL("tests/fixtures/editor-regressions.html?scenario=large-inventory", base).href);
  const element = await page.waitForSelector('iframe[title="Editor"]');
  const frame = await element.contentFrame();
  async function scan() {
    const duration = await frame.waitForFunction(() => {
      const mark = name => performance.getEntriesByName(`mdbase:editor:inventory:${name}`)[0];
      const complete = mark("complete");
      if (complete?.detail.records === 10_000) return complete.startTime - mark("start").startTime;
    }, undefined, { timeout: 60_000 });
    return duration.jsonValue();
  }
  const coldNativeScan = await scan();
  await Promise.all([frame.waitForNavigation(), frame.evaluate(() => location.reload())]);
  return { coldNativeScan, warmNativeScan: await scan() };
}

async function profile(browser, base, count) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block", reducedMotion: "reduce" });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    const allCount = `${(count + 1).toLocaleString("en-US")} notes`;
    await page.addInitScript(({ editor, allCount }) => {
      const marks = {};
      const observer = new MutationObserver(() => {
        if (marks.shell === undefined && document.querySelector(".app-shell .note-row")) marks.shell = performance.now();
        const countLabel = document.querySelector(".list-header p")?.textContent;
        if (marks.inventory === undefined && countLabel?.startsWith(allCount) && !countLabel.includes("incomplete")) {
          marks.inventory = performance.now();
        }
        if (marks.editor === undefined && document.querySelector(editor)?.textContent) {
          marks.editor = 0;
          requestAnimationFrame(() => {
            const channel = new MessageChannel();
            channel.port1.onmessage = () => { marks.editor = performance.now(); };
            channel.port2.postMessage(null);
          });
        }
        if (marks.editor !== undefined && marks.inventory !== undefined) observer.disconnect();
      });
      observer.observe(document, { childList: true, subtree: true });
      window.workspaceStartup = marks;
    }, { editor: READY, allCount });
    const url = new URL(base);
    url.searchParams.set("demo", String(count));
    const startup = async () => {
      const marks = await page.waitForFunction(() => window.workspaceStartup.editor && window.workspaceStartup.inventory && window.workspaceStartup, undefined, { polling: "raf" });
      return marks.jsonValue();
    };
    await page.goto(url.href, { waitUntil: "commit" });
    const cold = await startup();
    await page.reload({ waitUntil: "commit" });
    const warm = await startup();
    const timings = { coldShell: cold.shell, coldFirstUsable: cold.editor, warmShell: warm.shell, warmFirstUsable: warm.editor, warmInventory: warm.inventory };
    const title = page.getByRole("textbox", { name: "Note title", exact: true });
    const allNotes = page.getByRole("button", { name: /^All notes,/ });
    const archive = page.locator('[data-folder-path="Archive"]');
    const header = page.locator(".list-header p");
    await expect(header).toContainText(allCount);
    timings.folder = await sample(page, "click", () => archive.click(), ".list-header p", `${(count / 5).toLocaleString("en-US")} notes`);
    timings.allNotes = await sample(page, "click", () => allNotes.click(), ".list-header p", allCount);

    const search = page.getByRole("combobox", { name: "Search notes and files" });
    await search.focus();
    timings.fileSearch = await sample(page, "input", () => search.fill('"remains lightweight"'), ".list-header p", `${(count - 2).toLocaleString("en-US")} found`);
    await search.clear();
    await expect(header).toContainText(allCount);
    const filters = page.getByRole("button", { name: "Search filters" });
    await filters.click();
    const tag = page.getByRole("listbox", { name: "Search filters" }).getByRole("option", { name: /^#ideas / });
    timings.tag = await sample(page, "click", () => tag.click(), ".list-header p", `${Math.floor(count / 3).toLocaleString("en-US")} notes`);
    await allNotes.click();
    await expect(header).toContainText(allCount);

    const palette = page.getByRole("dialog", { name: "Quick open" });
    // Reload again to measure quick open before a sidebar search has built the index.
    await page.reload({ waitUntil: "commit" });
    await startup();
    await expect(header).toContainText(allCount);
    const open = page.locator(".quick-open-trigger");
    timings.quickOpen = await sample(page, "keydown", () => page.keyboard.press("Control+p"), 'dialog[open] [role="option"][id$=".md"]');
    const paletteSearch = palette.getByRole("combobox");
    timings.quickFilter = await sample(page, "input", () => paletteSearch.fill("Ideas"), 'dialog [role="option"]', "Ideas for Sunday");
    timings.quickOpenAndFilter = timings.quickOpen + timings.quickFilter;
    timings.quickRefine = await sample(page, "input", () => paletteSearch.fill("Ideas for Sunday 12"), 'dialog[open] [role="option"]', "Ideas for Sunday 12");
    await paletteSearch.press("Escape");
    await page.reload({ waitUntil: "commit" });
    await startup();
    await expect(header).toContainText(allCount);
    timings.commandsOpen = await sample(page, "click", () => open.click(), 'dialog[open] [role="option"][id$="-shortcuts"]');
    timings.commandsFilter = await sample(page, "input", () => paletteSearch.fill(">outline"), 'dialog [role="option"]', "Document outline");
    await paletteSearch.press("Escape");

    await page.getByRole("option").filter({ hasText: "Ideas for Sunday 12" }).click();
    await expect(title).toHaveValue("Ideas for Sunday 12");
    const properties = page.getByRole("button", { name: "Note properties", exact: true });
    timings.properties = await sample(page, "click", () => properties.click(), ".property-fields", "ideas");
    await page.getByRole("button", { name: "Close properties" }).click();

    const body = LARGE_BODY;
    await page.locator(".body-editor .cm-content").evaluate((element, text) => {
      const view = element.cmTile.root.view;
      const end = view.state.doc.length;
      view.dispatch({ changes: { from: 0, to: end, insert: text }, selection: { anchor: 0 } });
      const lineEnd = view.state.doc.line(3).to;
      view.dispatch({ selection: { anchor: lineEnd }, scrollIntoView: true });
      view.focus();
    }, body);
    await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved");
    const typing = [];
    for (let i = 1; i <= 5; i++) {
      typing.push(await sample(page, "keydown", () => page.keyboard.press("KeyQ"), READY, "q".repeat(i)));
    }
    timings.typing = typing.sort((a, b) => a - b)[2];
    await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved");
    await page.getByRole("button", { name: "More note actions" }).click();
    const outline = page.getByRole("menuitem", { name: /outline/i });
    timings.outline = await sample(page, "click", () => outline.click(), ".outline-panel button", "Section 480");
    await page.keyboard.press("Escape");

    const list = page.locator(".note-scroll");
    await list.focus();
    timings.preview = await sample(page, "keydown", () => page.keyboard.press("Space"), ".note-peek", "Section 1");
    timings.previewClose = await sample(page, "keydown", () => page.keyboard.press("Space"), 'body:not(:has(.note-peek[data-open="true"]))');
    await expect(page.locator(".note-peek")).toBeHidden();
    if (count === 10_000) Object.assign(timings, await nativeInventory(page, base));
    return timings;
  } finally {
    await context.close();
  }
}

const browser = await chromium.launch({ chromiumSandbox: true, args: ["--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=127.0.0.1;localhost;[::1]"] });
console.error(`Chromium ${browser.version()}, 4× CPU, large note ${LARGE_BODY.length} bytes`);
const samples = [];
try {
  for (const count of COUNTS) {
    for (let pair = -1; pair < pairs; pair++) {
      const variants = [["before", before], ["after", after]];
      if (pair >= 0 && pair % 2) variants.reverse();
      for (const [variant, base] of variants) {
        const timings = await profile(browser, base, count);
        const result = { count, pair, variant, timings };
        if (pair >= 0) samples.push(result);
        console.error(JSON.stringify(result));
      }
    }
  }
} finally {
  await browser.close();
}

function stats(values) {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  const median = values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
  return [median, values[Math.ceil(values.length * 0.95) - 1]].map(value => Number(value.toFixed(1)));
}

const summary = Object.fromEntries(COUNTS.map(count => [count, Object.fromEntries(Object.keys(samples.find(sample => sample.count === count).timings).map(metric => [metric,
  Object.fromEntries(["before", "after"].map(variant => [variant,
    stats(samples.filter(sample => sample.count === count && sample.variant === variant).map(sample => sample.timings[metric]))]))]))]));
console.log(JSON.stringify({ summary, samples }, null, 2));
