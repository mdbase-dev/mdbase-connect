import assert from "node:assert/strict";
import { once } from "node:events";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { sampleComputerActions } from "./computer-performance.mjs";
import { samplePasswordForm } from "./account-performance.mjs";
import { sampleSharing } from "./sharing-performance.mjs";
import { authorizationId, clock, computerScenarios, performanceScenarios, sessionScenarios, sharingScenarios } from "./scenarios.mjs";
import { reviewServer } from "./server.mjs";

const [baseline, candidate, pairCount = "15", suite = "collections"] = process.argv.slice(2);
const suites = { collections: [sample, performanceScenarios], computers: [sampleComputerActions, computerScenarios], sharing: [sampleSharing, sharingScenarios], account: [samplePasswordForm, sessionScenarios] };
assert(Object.hasOwn(suites, suite) && baseline && candidate && Number.isInteger(Number(pairCount)) && Number(pairCount) > 0,
  "Usage: node apps/portal/tests/review/collection-performance.mjs BASE_DIST CANDIDATE_DIST [PAIRS] [collections|computers|sharing|account]");

const row = ".connect-collections-list [data-list-item]";
const servers = [];
async function serve(assets) {
  const server = reviewServer({ assets: resolve(assets) });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

async function sample(browser, origin, scenario) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 812 }, reducedMotion: "reduce", locale: "en-AU" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const { overview } = scenario.state;
  const count = overview.collections.length + overview.hosted_collections.length;
  try {
    await page.addInitScript(({ row, now }) => {
      Date.now = () => now;
      if (location.pathname.startsWith("/authorize/")) return;
      window.firstCollectionFrame = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Collections did not render")), 10_000);
        const observer = new MutationObserver(() => {
          if (!document.querySelector(row)) return;
          observer.disconnect();
          requestAnimationFrame(() => setTimeout(() => {
            const end = performance.now();
            const rows = document.querySelectorAll(row);
            clearTimeout(timeout);
            resolve({
              initialNavigation: end,
              initialRows: rows.length,
              initialLaidOutRows: [...rows].filter(item =>
                item.querySelector("a")?.checkVisibility({ contentVisibilityAuto: true })).length,
            });
          }, 0));
        });
        observer.observe(document, { childList: true, subtree: true });
      });
    }, { row, now: Date.parse(clock) });
    await page.goto(`${origin}/__review/scenario/${scenario.name}?latency=0`, { waitUntil: "domcontentloaded" });
    const result = await page.evaluate(() => window.firstCollectionFrame);
    const overviewResponseEnd = await page.evaluate(() =>
      performance.getEntriesByType("resource").find(entry => new URL(entry.name).pathname === "/v1/me")?.responseEnd);
    assert(overviewResponseEnd > 0, "Missing overview resource timing");
    result.initialPaint = result.initialNavigation - overviewResponseEnd;
    await page.waitForFunction(({ row, count }) => document.querySelectorAll(row).length === count &&
      document.querySelector(".connect-main").getAttribute("aria-busy") === "false", { row, count });
    await page.evaluate(() => document.fonts.ready);

    async function measure(action) {
      return page.evaluate(({ row, action }) => new Promise((resolve, reject) => {
        const ready = () => {
          if (action.path && location.pathname !== action.path) return false;
          if (action.selector && !document.querySelector(action.selector)) return false;
          return action.rows === undefined || document.querySelectorAll(row).length === action.rows;
        };
        const observer = new MutationObserver(check);
        observer.observe(document.querySelector(".connect-main"), { childList: true, subtree: true });
        const timeout = setTimeout(() => {
          observer.disconnect();
          reject(new Error(`Portal did not reach ${JSON.stringify(action)}`));
        }, 10_000);
        const start = performance.now();
        if (action.path) document.querySelector(`.connect-nav nav a[href="${action.path}"]`).click();
        else {
          const input = document.querySelector(".connect-collections-list input");
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, action.query);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        check();

        function check() {
          if (!ready()) return;
          observer.disconnect();
          clearTimeout(timeout);
          requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - start), 0));
        }
      }), { row, action });
    }

    const computer = overview.connectors.at(-1);
    result.filterBroad = await measure({ query: "research computer", rows: overview.collections.length });
    result.filterNarrow = await measure({
      query: computer.name.toUpperCase(),
      rows: overview.collections.filter(collection => collection.connector_id === computer.id).length
    });
    result.filterEmpty = await measure({ query: "no such collection", rows: 0, selector: ".connect-empty" });
    result.filterClear = await measure({ query: "", rows: count });

    for (const [key, path, selector] of [
      ["apps", "/applications", ".connect-application"],
      ["computers", "/computers", ".connect-computer-row"],
      ["account", "/account", ".connect-preferences"],
      ["collections", "/collections", row],
    ]) {
      const refreshed = key === "apps" || key === "account"
        ? page.waitForResponse(response => new URL(response.url()).pathname === "/v1/me")
        : undefined;
      result[key] = await measure({ path, selector });
      await refreshed?.then(response => response.finished());
      await page.waitForFunction(() => document.querySelector(".connect-main").getAttribute("aria-busy") === "false");
    }
    // The same account also opens the real consent picker. Stop at the first
    // frame containing every choice and verify arrow navigation leaves consent untouched.
    await page.addInitScript(() => {
      window.pickerFrame = new Promise(resolve => {
        const observer = new MutationObserver(() => {
          if (!document.querySelector(".collection-picker-option")) return;
          observer.disconnect();
          requestAnimationFrame(() => setTimeout(() => resolve(performance.now()), 0));
        });
        observer.observe(document, { childList: true, subtree: true });
      });
    });
    await page.goto(`${origin}/authorize/${authorizationId}`, { waitUntil: "domcontentloaded" });
    const picker = page.locator(".collection-picker input");
    await picker.waitFor();
    const frame = await page.evaluate(() => window.pickerFrame);
    const responseEnd = await page.evaluate(id => performance.getEntriesByType("resource")
      .find(entry => new URL(entry.name).pathname === `/v1/authorization-requests/${id}`)?.responseEnd, authorizationId);
    assert(responseEnd > 0, "Missing authorization resource timing");
    assert.equal(await page.locator(".collection-picker-option").count(), count);
    result.pickerPaint = frame - responseEnd;
    await picker.focus();
    result.pickerArrow = await picker.evaluate(async input => {
      const selected = input.dataset.value;
      const start = performance.now();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      const end = performance.now();
      const active = document.getElementById(input.getAttribute("aria-activedescendant"));
      if (active !== document.querySelector(".collection-picker-option") || input.dataset.value !== selected
        || document.activeElement !== input) throw new Error("Picker highlight, choice or focus changed unexpectedly");
      return end - start;
    });
    assert.deepEqual(errors, []);
    return result;
  } catch (error) {
    throw new Error(`${scenario.name} at ${origin}: ${errors.join(", ")}`, { cause: error });
  } finally {
    await page.close();
  }
}

const percentile = (values, fraction) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
const summary = (samples, key) => [0.5, 0.95].map(p => percentile(samples.map(sample => sample[key]), p).toFixed(2)).join(" / ");
try {
  const origins = [await serve(baseline), await serve(candidate)];
  const browser = await chromium.launch({ chromiumSandbox: true, args: ["--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=127.0.0.1;localhost;[::1]"] });
  try {
    const results = {};
    const [measure, scenarios] = suites[suite];
    for (const scenario of scenarios) {
      const samples = [[], []];
      results[scenario.name] = samples;
      for (const version of [0, 1]) await measure(browser, origins[version], scenario);
      for (let pair = 0; pair < Number(pairCount); pair++) {
        const first = pair % 2;
        for (const version of [first, 1 - first]) {
          samples[version].push(await measure(browser, origins[version], scenario));
        }
        console.error(`${scenario.name}: pair ${pair + 1}/${pairCount}`);
      }
    }
    for (const [name, [before, after]] of Object.entries(results)) {
      console.log(`\n${name} | Baseline median / p95 | Candidate median / p95\n--- | ---: | ---:`);
      for (const key of Object.keys(before[0])) console.log(`${key} | ${summary(before, key)} | ${summary(after, key)}`);
    }
    console.log(JSON.stringify({ chromium: browser.version(), pairs: Number(pairCount), results }));
  } finally {
    await browser.close();
  }
} finally {
  for (const server of servers) server.close();
 }
