// node services/mcp/bench/view-table.mjs BASE_DIST HEAD_DIST [pairs]
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

const [base, head, pairCount = "20"] = process.argv.slice(2);
assert.ok(base && head && Number.isSafeInteger(+pairCount) && +pairCount > 0);
const origin = "http://mcp-view.test";
// Include the gateway's maximum page size and a larger stress case for accumulated rows.
const sizes = [32, 1_000, 10_000];

// The App runs its production entry point in an iframe that allows scripts but no forms.
function host() {
  const frame = document.createElement("iframe");
  frame.sandbox = "allow-scripts";
  frame.width = "1024";
  frame.height = "640";
  let rows;
  let pending;
  const send = (message) => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*");
  const result = (results) => ({ content: [], structuredContent: { results, meta: { total_count: results.length } } });
  window.addEventListener("message", ({ source, data }) => {
    if (source !== frame.contentWindow) return;
    const { method, id, params } = data;
    if (method === "ui/initialize") {
      send({ id, result: {
        protocolVersion: params.protocolVersion,
        hostInfo: { name: "benchmark", version: "1" },
        hostCapabilities: { serverTools: {} },
        hostContext: { locale: "en", theme: "light" },
      } });
    }
    if (method === "ui/notifications/initialized") window.ready = true;
    if (method !== "tools/call") return;
    if (params.name === "describe_collection") {
      send({ id, result: { content: [], structuredContent: { display_name: "Bench notes", operations: ["read", "query"] } } });
    } else if (params.name === "list_connections") {
      send({ id, result: { content: [], structuredContent: { connections: [] } } });
    } else if (params.name === "query_records") {
      pending = { id, args: params.arguments };
      window.sortArgs = pending.args;
    }
  });
  window.loadRows = (size) => {
    rows = Array.from({ length: size }, (_, i) => ({
      path: `notes/${i}.md`, revision: `r${i}`, types: ["note"],
      frontmatter: { title: `Sample note ${i}`, status: "open", priority: i % 3, done: false, tags: ["work", "benchmark"], owner: "team", rank: size - i - 1 },
    }));
  };
  window.showRows = () => {
    send({ method: "ui/notifications/tool-input", params: { arguments: { connection_id: "notes" } } });
    send({ method: "ui/notifications/tool-result", params: result(rows) });
  };
  window.finishSort = () => send({ id: pending.id, result: result(rows.toReversed()) });
  frame.src = "/view/index.html";
  document.body.append(frame);
}

const browser = await chromium.launch();
const assets = new Map();
async function sample(dist, size, profilePath) {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error));
  try {
    await page.route(`${origin}/**`, async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") {
        await route.fulfill({ contentType: "text/html", body: `<body><script>(${host})();</script>` });
      } else {
        const file = resolve(dist, path.slice("/view/".length));
        if (!assets.has(file)) assets.set(file, await readFile(file));
        const contentType = path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html";
        await route.fulfill({ contentType, headers: { "access-control-allow-origin": "*" }, body: assets.get(file) });
      }
    });
    await page.goto(origin);
    await page.waitForFunction(() => window.ready);
    const view = page.frameLocator("iframe");
    const root = view.locator("#root");
    await view.getByText("Asking the collection").waitFor();
    await page.evaluate((n) => window.loadRows(n), size);
    const profiler = profilePath && await page.context().newCDPSession(page);
    if (profiler) {
      await profiler.send("Profiler.enable");
      await profiler.send("Profiler.start");
    }
    // Time from receipt of the host notification to the committed table with layout flushed.
    await root.evaluate((element) => {
      window.mounted = new Promise((resolve) => {
        let start;
        const received = (event) => {
          if (event.data?.method !== "ui/notifications/tool-result") return;
          start = performance.now();
          window.removeEventListener("message", received, { capture: true });
        };
        window.addEventListener("message", received, { capture: true });
        const observer = new MutationObserver(() => {
          const table = element.querySelector(".view-table");
          if (!table) return;
          observer.disconnect();
          table.getBoundingClientRect();
          resolve(performance.now() - start);
        });
        observer.observe(element, { childList: true, subtree: true });
      });
    });
    await page.evaluate(() => window.showRows());
    const mount = await root.evaluate(() => window.mounted);
    await view.getByText("Bench notes").waitFor();
    const rows = view.locator("tbody tr");
    assert.equal(await rows.count(), size);
    assert.equal(await rows.last().locator("th").textContent(), `Sample note ${size - 1}`);

    // Keep the later result pending while measuring the click's synchronous UI update.
    const pendingSort = await view.locator("thead th").last().locator("button").evaluate((button) => new Promise((resolve) => {
      const section = button.closest("section");
      const observer = new MutationObserver(() => {
        if (section.getAttribute("aria-busy") !== "true") return;
        observer.disconnect();
        button.getBoundingClientRect();
        resolve(performance.now() - start);
      });
      observer.observe(section, { attributes: true, attributeFilter: ["aria-busy"] });
      const start = performance.now();
      button.click();
    }));
    await page.waitForFunction(() => window.sortArgs);
    assert.deepEqual(await page.evaluate(() => window.sortArgs.order_by), [{ field: "rank", direction: "asc" }]);
    if (profiler) {
      const { profile } = await profiler.send("Profiler.stop");
      await writeFile(profilePath, JSON.stringify(profile));
    }
    await page.evaluate(() => window.finishSort());
    await view.locator('th[aria-sort="ascending"]').waitFor();
    assert.equal(await rows.count(), size);
    assert.equal(await rows.first().locator("th").textContent(), `Sample note ${size - 1}`);
    assert.equal(await rows.last().locator("th").textContent(), "Sample note 0");
    assert.deepEqual(errors, []);
    assert.ok(mount > 0 && pendingSort > 0, JSON.stringify({ mount, pendingSort }));
    return { mount, pendingSort };
  } finally {
    await page.close();
  }
}

try {
  if (process.env.MCP_VIEW_PROFILE) {
    console.log(await sample(base, 10_000, process.env.MCP_VIEW_PROFILE));
  } else {
    // One discarded warm-up per variant and size, then a fresh sandbox per sample.
    for (const size of sizes) for (const dist of [base, head]) await sample(dist, size);
    for (let pair = 1; pair <= +pairCount; pair++) {
      for (const size of sizes) {
        for (const side of pair % 2 ? ["base", "head"] : ["head", "base"]) {
          const metrics = await sample(side === "base" ? base : head, size);
          console.log(JSON.stringify({ pair, size, side, ...metrics }));
        }
      }
    }
  }
} finally {
  await browser.close();
}
