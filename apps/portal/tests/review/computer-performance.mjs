import assert from "node:assert/strict";
import { clock } from "./scenarios.mjs";

export async function sampleComputerActions(browser, origin, scenario) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce", locale: "en-AU" });
  const count = scenario.state.overview.connectors.length;
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.addInitScript(now => { Date.now = () => now; }, Date.parse(clock));
    await page.goto(`${origin}/__review/scenario/${scenario.name}?latency=0`);
    const rows = page.locator(".connect-computer-row");
    await rows.last().waitFor();
    assert.equal(await rows.count(), count);
    await page.evaluate(() => document.fonts.ready);
    const row = rows.last();
    await row.scrollIntoViewIfNeeded();
    const result = await row.evaluate(async row => {
      const trigger = row.querySelector("button");
      const original = row.querySelector("strong").textContent;
      // Start each input on a frame boundary. End after React commits and
      // Chromium has laid out the expected, visible result of that input.
      async function measure(action, expected) {
        await new Promise(requestAnimationFrame);
        const start = performance.now();
        action();
        await Promise.resolve();
        const target = expected();
        if (!target?.getBoundingClientRect().height) throw new Error("Missing action result");
        return performance.now() - start;
      }
      const menu = await measure(() => trigger.click(), () => row.querySelector("[role=menu]:popover-open"));
      const rename = await measure(() => row.querySelector("[data-action=rename]").click(), () => document.querySelector("dialog:modal input"));
      const input = document.querySelector("dialog:modal input");
      if (input !== document.activeElement || input.value !== original) throw new Error("Incorrect rename target");
      const edit = await measure(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, original + "x");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }, () => document.querySelector("dialog:modal .is-primary:enabled"));
      return { menu, rename, edit };
    });
    await page.keyboard.press("Escape");
    assert(await row.evaluate(element => element === document.activeElement));
    assert.equal(await row.locator("strong").textContent(), scenario.state.overview.connectors.at(-1).name);
    assert.deepEqual(errors, []);
    return result;
  } finally {
    await page.close();
  }
}
