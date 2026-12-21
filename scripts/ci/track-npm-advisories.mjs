import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const bot = "github-actions[bot]";
const ghsa = /^GHSA-[23456789cfghjmpqrvwx]{4}(?:-[23456789cfghjmpqrvwx]{4}){2}$/;
const packageName = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i;

export function trackingUpdates(audit, issues) {
  assert.ok(audit.advisories && !Array.isArray(audit.advisories) && typeof audit.advisories === "object");
  const current = new Map();
  for (const { github_advisory_id: id, module_name: name } of Object.values(audit.advisories)) {
    assert.ok(ghsa.test(id) && packageName.test(name), "invalid public advisory identifier");
    current.set(`${name} ${id}`, `https://github.com/advisories/${id}\n\nRemediation: waiting upstream`);
  }
  const updates = [];
  for (const issue of issues) {
    if (issue.user.login !== bot || issue.pull_request) continue;
    const [name, id, ...rest] = issue.title.split(" ");
    if (!packageName.test(name) || !ghsa.test(id) || rest.length ||
        !issue.body?.startsWith(`https://github.com/advisories/${id}\n`)) continue;
    const active = current.delete(issue.title);
    const state = active ? "open" : "closed";
    // Preserve the maintainer's bump PR link on subsequent scans.
    if (issue.state !== state) updates.push({ number: issue.number, payload: { state } });
  }
  for (const [title, body] of current) updates.push({ payload: { title, body } });
  return updates;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const run = spawnSync("pnpm", ["audit", "--json"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  assert.ok([0, 1].includes(run.status), "pnpm audit did not complete");
  const audit = JSON.parse(run.stdout);
  assert.ok(!audit.error && audit.metadata?.vulnerabilities, "pnpm did not return a complete audit");
  const path = `repos/${process.env.GITHUB_REPOSITORY}/issues`;
  const pages = execFileSync("gh", ["api", "--paginate", "--slurp",
    path + "?state=all&creator=github-actions%5Bbot%5D&per_page=100"], { maxBuffer: 64 * 1024 * 1024 });
  for (const { number, payload } of trackingUpdates(audit, JSON.parse(pages).flat())) {
    execFileSync("gh", ["api", number ? path + "/" + number : path, "-X", number ? "PATCH" : "POST",
      "--silent", "--input", "-"], { input: JSON.stringify(payload) });
  }
}
