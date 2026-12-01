import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allocateVersion, checkoutProductionCommit, compareVersions, contractSensitive, latestRelease, nextVersion, productionOnlyCompatibility, proveCompatibility, repository, requireRunning } from "./continuous-client-release.mjs";

const sha = value => value.repeat(40);
const selectionEnv = { GITHUB_REPOSITORY: repository, GITHUB_REF: "refs/heads/main", GITHUB_SHA: sha("f") };
function selection({ commits = [sha("d"), sha("c"), sha("b"), sha("a")], green = [sha("b"), sha("a")], production = sha("d"), qualifyError } = {}) {
  const calls = [];
  let head = selectionEnv.GITHUB_SHA;
  return { calls, dependencies: {
    readProduction: async () => ({ sha: production }),
    runGit: (...args) => {
      calls.push(args);
      if (args[0] === "merge-base") {
        assert.deepEqual(args, ["merge-base", "origin/main", production]);
        return commits[0];
      }
      if (args[0] === "rev-list") {
        assert.deepEqual(args, ["rev-list", "--first-parent", commits[0]]);
        return commits.join("\n");
      }
      if (args[0] === "checkout") head = args[2];
      return "";
    },
    readApi: path => {
      const commit = new URLSearchParams(path.split("?")[1]).get("head_sha");
      assert.match(path, /event=push&branch=main/);
      calls.push(["api", commit]);
      const run = { head_sha: commit, head_branch: "main", event: "push", status: "completed", conclusion: "success", path: ".github/workflows/server-ci.yml" };
      return { workflow_runs: green.includes(commit) ? [run] : [
        { ...run, head_sha: sha("e") }, { ...run, head_branch: "other" }, { ...run, event: "pull_request" },
        { ...run, status: "in_progress" }, { ...run, conclusion: "failure" }, { ...run, path: ".github/workflows/runtime-ci.yml" }
      ] };
    },
    qualify: commit => {
      assert.equal(head, commit, "full qualification must verify the selected checkout, not the workflow SHA");
      calls.push(["qualify", commit]);
      if (qualifyError) throw qualifyError;
    }
  } };
}

test("newest green common production/main ancestor wins even when main and the wakeup SHA move ahead", async () => {
  for (const workflowSha of [sha("f"), sha("e")]) {
    const fixture = selection();
    assert.equal(await checkoutProductionCommit({ ...selectionEnv, GITHUB_SHA: workflowSha }, fixture.dependencies), sha("b"));
    assert.deepEqual(fixture.calls.slice(-2), [["checkout", "--detach", sha("b")], ["qualify", sha("b")]]);
    assert(!fixture.calls.some(args => args[0] === "api" && [sha("e"), sha("f")].includes(args[1])));
  }
});

test("production head releases immediately past older commits and green badges never replace full CI", async () => {
  const fixture = selection({ green: [sha("d"), sha("c")] });
  assert.equal(await checkoutProductionCommit(selectionEnv, fixture.dependencies), sha("d"));
  const failed = selection({ qualifyError: new Error("missing full artifact") });
  await assert.rejects(checkoutProductionCommit(selectionEnv, failed.dependencies), /missing full artifact/);
  assert.equal(failed.calls.filter(call => call[0] === "qualify").length, 1);
  const none = selection({ green: [] });
  await assert.rejects(checkoutProductionCommit(selectionEnv, none.dependencies), /No green main commit/);
  assert(!none.calls.some(call => call[0] === "checkout"));
});

test("selection fails closed on wrong workflow origin, unhealthy production, invalid identity or unavailable CI", async () => {
  for (const changes of [{ GITHUB_REF: "refs/tags/v1" }, { GITHUB_REPOSITORY: "other/repo" }]) {
    await assert.rejects(checkoutProductionCommit({ ...selectionEnv, ...changes }, selection().dependencies), /main workflow/);
  }
  await assert.rejects(checkoutProductionCommit(selectionEnv, selection({ production: "main" }).dependencies), /full commit/);
  const fixture = selection();
  await assert.rejects(checkoutProductionCommit(selectionEnv, { ...fixture.dependencies, readProduction: async () => { throw new Error("not ready"); } }), /not ready/);
  await assert.rejects(checkoutProductionCommit(selectionEnv, { ...fixture.dependencies, readApi: () => { throw new Error("API unavailable"); } }), /API unavailable/);
});

test("real Git ancestry selects production directly past retired older commits, not main's newer contract change", async t => {
  const directory = mkdtempSync(join(tmpdir(), "client-production-selection-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const runGit = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  runGit("init", "--initial-branch=main");
  runGit("config", "user.email", "test@example.invalid");
  runGit("config", "user.name", "Release test");
  const commits = [];
  for (const name of ["baseline", "retired provider", "production", "new main contract", "main moves again"]) {
    writeFileSync(join(directory, "contract.ts"), `${name}\n`);
    runGit("add", "contract.ts");
    runGit("commit", "-m", name);
    commits.push(runGit("rev-parse", "HEAD"));
  }
  runGit("remote", "add", "origin", directory);
  const selected = await checkoutProductionCommit({ ...selectionEnv, GITHUB_SHA: commits[3] }, {
    runGit, readProduction: async () => ({ sha: commits[2] }),
    readApi: path => ({ workflow_runs: [{ head_sha: new URLSearchParams(path.split("?")[1]).get("head_sha"),
      head_branch: "main", event: "push", status: "completed", conclusion: "success", path: ".github/workflows/server-ci.yml" }] }),
    qualify: commit => assert.equal(runGit("rev-parse", "HEAD"), commit)
  });
  assert.equal(selected, commits[2], "production past the retired provider commit selects production itself");
  assert.equal(proveCompatibility(selected, commits[2], runGit).reason, "production-contains-candidate");
  assert.equal(runGit("rev-parse", "origin/main"), commits[4]);
});

test("tag publication waits until production contains provider-free compatibility", () => {
  const show = text => (...args) => {
    assert.deepEqual(args, ["show", `${sha("a")}:scripts/verify-client-publication.mjs`]);
    return text;
  };
  assert.equal(productionOnlyCompatibility(sha("a"), show('const providerOrigin = "https://sync.mdbase.dev";\n')), false);
  const current = readFileSync(new URL("../verify-client-publication.mjs", import.meta.url), "utf8");
  assert.equal(productionOnlyCompatibility(sha("a"), show(current)), true);
});

test("semver orders every release above the legacy beta line and 0.0.x bootstrap versions", () => {
  assert.equal(compareVersions("0.1.0", "0.1.0-beta.213"), 1);
  assert.equal(compareVersions("0.1.0-beta.213", "0.1.0-beta.9"), 1);
  assert.equal(compareVersions("0.1.0-beta.9007199254740999", "0.1.0"), -1);
  assert.equal(compareVersions("0.0.1-next.0", "0.1.0-beta.1"), -1);
  assert.equal(compareVersions("0.1.10", "0.1.9"), 1);
  assert.equal(compareVersions("0.2.0", "0.1.99"), 1);
  assert.equal(compareVersions("0.1.1", "0.1.1"), 0);
  for (const version of ["0.2.0-beta.1", "0.1.0-rc.01", "garbage", "0.1.0-beta.01", "01.0.0", "v0.1.0"]) {
    assert.throws(() => compareVersions(version, "0.1.0"), /release-owner review/);
  }
});

test("the first release after the beta line is 0.1.0; later releases bump patch, or minor when breaking", () => {
  assert.equal(latestRelease(["0.1.0-beta.215", "0.0.1-next.0"]), null);
  assert.equal(nextVersion(["0.1.0-beta.213", "0.1.0-beta.215"], true), "0.1.0");
  assert.equal(nextVersion(["0.1.0-beta.215", "0.1.0", "0.1.9", "0.1.10"], false), "0.1.11");
  assert.equal(nextVersion(["0.1.10", "0.1.0-beta.215"], true), "0.2.0");
  assert.equal(nextVersion(["0.9007199254740999.3"], true), "0.9007199254741000.0");
  assert.throws(() => nextVersion(["1.0.0"], false), /release-owner decision/);
  assert.equal(nextVersion(["0.4.0", "0.4.1-rc.10"], false), "0.4.1");
  assert.equal(compareVersions("0.4.1-rc.10", "0.4.1-rc.2"), 1);
  assert.equal(compareVersions("0.4.1-rc.10", "0.4.1"), -1);
  assert.equal(compareVersions("0.1.0-rc.1", "0.1.0-beta.99"), 1);
});

test("allocation bumps by the changelog fragments added since the highest release's tag", () => {
  const directory = mkdtempSync(join(tmpdir(), "client-version-allocation-"));
  const runGit = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (name, section) => {
    if (name) writeFileSync(join(directory, "changelog.d", name), `## ${section}\n\n- ${section} change.\n`);
    runGit("add", "-A");
    runGit("commit", "--allow-empty", "-qm", name ?? "empty");
    return runGit("rev-parse", "HEAD");
  };
  try {
    runGit("init", "-q", "-b", "main");
    runGit("config", "user.email", "ci@example.invalid");
    runGit("config", "user.name", "CI");
    mkdirSync(join(directory, "changelog.d"));
    commit("old-breaking.md", "Breaking");
    runGit("tag", "v0.1.0-beta.215");
    assert.equal(allocateVersion(["0.1.0-beta.215"], runGit("rev-parse", "HEAD"), runGit), "0.1.0");
    const first = commit("fixed.md", "Fixed");
    runGit("tag", "-a", "-m", "{}", "v0.1.0");
    const patch = commit("added.md", "Added");
    assert.equal(allocateVersion(["0.1.0-beta.215", "0.1.0"], patch, runGit), "0.1.1", "a fragment already released never counts again");
    assert.equal(allocateVersion(["0.1.0"], first, runGit), "0.1.1", "a selected commit at or behind the release bumps the patch");
    const breaking = commit("removed-api.md", "Breaking");
    assert.equal(allocateVersion(["0.1.0"], breaking, runGit), "0.2.0");
    runGit("tag", "v0.2.0");
    assert.equal(allocateVersion(["0.1.0", "0.2.0"], commit(), runGit), "0.2.1");
    assert.throws(() => allocateVersion(["0.2.0", "0.2.1"], breaking, runGit), "the highest release's tag must exist");
    writeFileSync(join(directory, "changelog.d", "malformed.md"), "Breaking things\n");
    assert.throws(() => allocateVersion(["0.2.0"], commit(), runGit), /changelog\.d|Section/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("unknown, authorization, transport, trust and policy sources are contract-sensitive", () => {
  for (const path of ["packages/protocol/src/auth.ts", "packages/client/src/grants.ts", "runtime/crates/wire/src/lib.rs",
    "runtime/packages/sdk/src/index.ts", "config/next-trust/production.json", "services/server/src/main.ts",
    "deploy/docker/mdbase-rs-revision", "new-contract/source.ts", "scripts/build-release-trust-bundle.mts",
    "apps/desktop/src/main/main.ts", "apps/editor/src/gateway.ts", "packages/ui/src/button.tsx",
    "packages/sync/src/index.ts", "packages/webhooks/src/index.ts",
    "packages/ui/locales/de/index.ts", "pnpm-lock.yaml"]) {
    assert.equal(contractSensitive(path), true, path);
  }
  for (const path of ["apps/desktop/assets/icon.png", "apps/editor/src/styles.css", "docs/releasing.md",
    "runtime/crates/wire/tests/protocol.rs", "packages/client/src/grants.test.ts", "DESIGN.md", "apps/editor/DESIGN.md",
    "apps/desktop/src/locales/de/messages.po", "apps/portal/src/locales/de/messages.po",
    "apps/editor/src/i18n/locales/de/messages.po", "packages/app-ui/src/locales/de/messages.po",
    "packages/ui/locales/de/messages.po"]) {
    assert.equal(contractSensitive(path), false, path);
  }
});

test("stop switch fails closed on true and invalid values", () => {
  for (const value of [undefined, "", "false"]) requireRunning(value);
  for (const value of ["true", "False", "0", "unknown"]) assert.throws(() => requireRunning(value), /stopped/);
});

test("production ancestry or an exact off-axis diff is required, not version equality", () => {
  const candidate = "a".repeat(40);
  const production = "b".repeat(40);
  const run = (paths, status = 1) => (...args) => {
    if (args[0] === "merge-base" && args[1] === "--is-ancestor") throw Object.assign(new Error("ancestry"), { status });
    if (args[0] === "diff") {
      assert.deepEqual(args.slice(1), ["--no-renames", "--name-only", "-z", production, candidate]);
      return paths.join("\0");
    }
    return "";
  };
  assert.equal(proveCompatibility(candidate, production, () => "").reason, "production-contains-candidate");
  assert.equal(proveCompatibility(candidate, production, run(["apps/editor/src/styles.css"])).reason, "unchanged-contract-axis");
  assert.throws(() => proveCompatibility(candidate, production, run(["apps/desktop/src/main/main.ts"])), /server-facing contract/);
  assert.throws(() => proveCompatibility(candidate, production, run(["packages/protocol/src/auth.ts"])), /server-facing contract/);
  assert.throws(() => proveCompatibility(candidate, production, run([], 128)), /ancestry/);
  assert.throws(() => proveCompatibility("main", production, run([])), /full commit/);
});
