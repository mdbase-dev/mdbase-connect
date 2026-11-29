import assert from "node:assert/strict";
import { clock } from "./scenarios.mjs";

export async function sampleSharing(browser, origin, scenario) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce", locale: "en-AU" });
  const count = scenario.state.members["hosted-0"].length;
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.addInitScript(now => { Date.now = () => now; }, Date.parse(clock));
    await page.goto(`${origin}/__review/scenario/${scenario.name}?latency=0`);
    const sharing = page.locator(".connect-sharing");
    await sharing.getByText(`person${count - 1}@example.com`, { exact: true }).waitFor();
    assert.equal(await sharing.locator(".connect-member-row").count(), count);
    assert.equal(await sharing.getByRole("button", { name: "Cancel", exact: true }).count(), count);
    await page.evaluate(() => document.fonts.ready);
    const result = await sharing.evaluate(async section => {
      const trigger = section.querySelector(".connect-section-title button");
      async function measure(action, expected) {
        await new Promise(requestAnimationFrame);
        const start = performance.now();
        action();
        await Promise.resolve();
        if (!expected()?.getBoundingClientRect().height) throw new Error("Missing invitation form result");
        return performance.now() - start;
      }
      const field = () => section.querySelector("form input");
      const open = await measure(() => trigger.click(), field);
      const input = field();
      if (document.activeElement !== input) throw new Error("Expected focus in email field");
      const edit = await measure(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "colleague@example.com");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }, () => section.querySelector("form .is-primary:enabled"));
      const cancel = await measure(() => section.querySelector('form button[type="button"].is-tertiary').click(), () => !field() && trigger);
      return { open, edit, cancel };
    });
    await sharing.getByRole("button", { name: "Invite person" }).press("Enter");
    assert.equal(await sharing.locator("form input").inputValue(), "colleague@example.com");
    assert.deepEqual(errors, []);
    return result;
  } finally {
    await page.close();
  }
}
