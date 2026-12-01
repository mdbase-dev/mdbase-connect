import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { overdueAdvisories } from "../ci/dependency-age-gate.mjs";
import { trackingUpdates } from "../ci/track-npm-advisories.mjs";

const id = "GHSA-2222-3333-4444";
const published = "2026-11-24T03:21:00Z";
const cutoff = Date.parse("2026-12-01T03:21:00Z");
const dataset = [[id, published, "@example/widget", ">= 1.0.0, < 2.0.0"]];
const lock = version => ({ lockfileVersion: "9.0", packages: { ["@example/widget@" + version]: {} } });

test("the advisory becomes blocking strictly after seven days from publication", () => {
  for (const time of [cutoff - 1, cutoff]) {
    assert.deepEqual(overdueAdvisories(dataset, lock("1.3.0"), {}, time), []);
  }
  assert.deepEqual(overdueAdvisories(dataset, lock("1.3.0"), {}, cutoff + 1), [id]);
});

test("the candidate can add, upgrade or remove the affected dependency", () => {
  const check = (packages, workspace = {}) => overdueAdvisories(dataset, { lockfileVersion: "9.0", packages },
    workspace, cutoff + 1);
  assert.deepEqual(check({ "@example/widget@file:vendor/widget.tgz": { version: "1.3.0-beta.1" } }), [id]);
  assert.deepEqual(check({ "@example/widget@2.0.0": {}, "@example/widget@1.4.0": {} }), [id]);
  assert.deepEqual(check({ "@example/widget@2.0.0": {} }), []);
  assert.deepEqual(check({}), []);
  assert.deepEqual(check(lock("1.3.0").packages, { auditConfig: { ignoreGhsas: [id.toLowerCase()] } }), []);
});

const finding = { github_advisory_id: id, module_name: "widget", title: "omit", paths: ["omit"] };
const title = "widget " + id;
const link = "https://github.com/advisories/" + id;
const audit = { advisories: { 123: finding, 456: finding } };
const issue = { number: 5, title, body: link + "\n\nRemediation: bump PR #7", state: "open",
  user: { login: "github-actions[bot]" } };

test("public issues deduplicate findings and contain only name, advisory and remediation", () => {
  assert.deepEqual(trackingUpdates(audit, []), [{ payload: { title, body: link + "\n\nRemediation: waiting upstream" } }]);
  assert.deepEqual(trackingUpdates(audit, [issue]), []);
  assert.deepEqual(trackingUpdates(audit, [{ ...issue, state: "closed" }]), [{ number: 5, payload: { state: "open" } }]);
  assert.deepEqual(trackingUpdates({ advisories: {} }, [issue]), [{ number: 5, payload: { state: "closed" } }]);
});

test("reporter ignores human issues, PRs and malformed registry responses", () => {
  assert.deepEqual(trackingUpdates({ advisories: {} }, [
    { ...issue, user: { login: "human" } }, { ...issue, pull_request: {} }, { ...issue, body: "unrelated" }
  ]), []);
  assert.throws(() => trackingUpdates({ error: "registry unavailable" }, [issue]));
  assert.throws(() => trackingUpdates({ advisories: { x: { ...finding, module_name: "extra\nanalysis" } } }, []));
});

test("only trusted main and scheduled runs report; merge and release qualification use no online audit", () => {
  const workflow = name => readFileSync(new URL("../../.github/workflows/" + name + ".yml", import.meta.url), "utf8");
  const audit = workflow("dependency-audit");
  assert.match(audit, /push:\n    branches: \[main\]\n  schedule:/);
  assert.doesNotMatch(audit, /pull_request|merge_group/);
  assert.match(audit.split("  track:\n")[1], /issues: write/);
  const server = workflow("server-ci");
  assert.doesNotMatch(server, /pnpm audit|issues: write/);
  assert.match(server, /if: github.event_name == 'pull_request' \|\| github.event_name == 'merge_group'\n[\s\S]*?dependency-age-gate\.mjs/);
});
