import assert from "node:assert/strict";
import { clock } from "./scenarios.mjs";

export async function samplePasswordForm(browser, origin, scenario) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce", locale: "en-AU" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.addInitScript(now => { Date.now = () => now; }, Date.parse(clock));
    await page.goto(`${origin}/__review/scenario/${scenario.name}?latency=0`);
    const sessions = page.locator("[data-command^='session:']");
    await sessions.last().waitFor({ state: "attached" });
    assert.equal(await sessions.count(), scenario.state.sessions.length);
    const toggle = page.getByRole("button", { name: "Change password", exact: true });
    await toggle.focus();
    await page.evaluate(() => document.fonts.ready);
    const result = await toggle.evaluate(async button => {
      const input = () => document.querySelector("input[autocomplete=current-password]");
      async function measure(action, expected) {
        await new Promise(requestAnimationFrame);
        const start = performance.now();
        action();
        await Promise.resolve();
        if (!expected()?.getBoundingClientRect().height) throw new Error("Missing password form result");
        return performance.now() - start;
      }
      const open = await measure(() => button.click(), input);
      // Mark the empty field touched, then time the keystroke clearing its error.
      input().focus();
      input().blur();
      await Promise.resolve();
      if (input().getAttribute("aria-invalid") !== "true") throw new Error("Missing validation error");
      input().focus();
      const edit = await measure(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input(), "x");
        input().dispatchEvent(new Event("input", { bubbles: true }));
      }, () => document.querySelector("input[autocomplete=current-password][aria-invalid=false]"));
      const cancel = await measure(() => button.click(), () => !input() && button);
      button.click();
      await Promise.resolve();
      if (input()?.value !== "x") throw new Error("Cancel discarded password draft");
      return { open, edit, cancel };
    });
    assert.deepEqual(errors, []);
    return result;
  } finally {
    await page.close();
  }
}
