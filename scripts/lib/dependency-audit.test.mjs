import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { prepareSnapshot, introducedAdvisories } from "../ci/dependency-age-gate.mjs";
import { trackingUpdates } from "../ci/track-npm-advisories.mjs";

const id = "GHSA-2222-3333-4444";
const published = "2026-11-24T03:21:00Z";
const cutoff = Date.parse("2026-12-01T03:21:00Z");
const row = [id, published, "@example/widget", ">= 1.0.0, < 2.0.0"];
const snapshot = prepareSnapshot([row], cutoff);
const key = "@example/widget " + id;
const inputs = (packages, workspace = {}) => ({ lockfile: { lockfileVersion: "9.0", packages }, workspace });
const affected = inputs({ "@example/widget@1.3.0": {} });
const fixed = inputs({ "@example/widget@2.0.0": {} });

test("a newly introduced advisory becomes blocking strictly after seven days from publication", () => {
  for (const time of [cutoff - 1, cutoff]) {
    assert.deepEqual(introducedAdvisories(snapshot, fixed, affected, time), []);
  }
  assert.deepEqual(introducedAdvisories(snapshot, fixed, affected, cutoff + 1), [key]);
});

test("an unrelated fix-forward and a bump can pass with an overdue advisory on main", () => {
  const compare = (base, candidate) => introducedAdvisories(snapshot, base, candidate, cutoff + 1);
  assert.deepEqual(compare(affected, inputs({ ...affected.lockfile.packages, "other@1.2.3": {} })), []);
  assert.deepEqual(compare(affected, fixed), []);
  assert.deepEqual(compare(affected, inputs({})), []);
  assert.deepEqual(compare(fixed, inputs({ "@example/widget@file:vendor/widget.tgz": { version: "1.3.0-beta.1" } })), [key]);
  assert.deepEqual(compare(fixed, inputs({ ...fixed.lockfile.packages, "@example/widget@1.4.0": {} })), [key]);
  assert.deepEqual(compare(fixed, inputs(affected.lockfile.packages, { auditConfig: { ignoreGhsas: [id.toLowerCase()] } })), []);
});

test("bad upstream ranges are counted at refresh and cannot block an unrelated candidate", () => {
  const warnings = [];
  const invalid = [id, published, "@example/widget", "unrecognised"];
  const cleaned = prepareSnapshot([row, invalid], cutoff, warning => warnings.push(warning));
  assert.deepEqual(cleaned, snapshot);
  assert.match(warnings[0], /::warning::Dropped 1 /);
  assert.throws(() => prepareSnapshot([invalid], cutoff, () => {}), /no usable rows/);
  const malformed = { ...snapshot, advisories: [[id, Date.parse(published), "@example/widget", "unrecognised"]] };
  assert.deepEqual(introducedAdvisories(malformed, fixed, affected, cutoff + 1), []);
});

test("a dataset over three days old fails the check", () => {
  const threeDays = 3 * 24 * 60 * 60 * 1000;
  assert.deepEqual(introducedAdvisories(snapshot, fixed, affected, cutoff + threeDays), [key]);
  assert.throws(() => introducedAdvisories(snapshot, fixed, fixed, cutoff + threeDays + 1), /over three days old/);
});

test("pull requests and the merge queue fail without a main advisory dataset", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/server-ci.yml", import.meta.url), "utf8");
  const missing = workflow.slice(workflow.indexOf("snapshot=$(bash scripts/ci/npm-advisory-snapshot.sh)"));
  assert.match(missing, /^\s*if \[\[ -z "\$snapshot" \]\]; then\n\s*echo "::error::[^\n]*\n\s*exit 1\n\s*fi$/m);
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
