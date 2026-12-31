import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { desktopChanged, desktopPlan, releaseGap, semverPrepare } from "../continuous-desktop-release.mjs";
import { wideningLimit } from "./desktop-rollout.mjs";

const day = 86_400_000;
const now = Date.parse("2026-11-03T12:00:00Z");
const latest = { tag_name: "v0.1.0-beta.153", published_at: new Date(now - 3 * day).toISOString(), body: "" };
const reservation = { tag: latest.tag_name, published: true };
const plan = (overrides = {}) => desktopPlan({ latest, reservations: [reservation], changed: true, now, ...overrides });
const workflow = readFileSync(new URL("../../.github/workflows/desktop-release.yml", import.meta.url), "utf8");

test("changed desktops release at once, including the first and immutable predecessors", () => {
  assert.deepEqual(plan(), { operation: "release" });
  assert.deepEqual(plan({ latest: undefined, reservations: [] }), { operation: "release" });
  assert.deepEqual(plan({ latest: { ...latest, immutable: true } }), { operation: "release" });
  assert.deepEqual(plan({ latest: { ...latest, published_at: new Date(now - day).toISOString() } }), { operation: "release" });
});

test("the qualification gate runs through bash so Windows can spawn it", () => {
  const source = readFileSync(new URL("./continuous-client-release.mjs", import.meta.url), "utf8");
  assert.match(source, /execFileSync\("bash", \["scripts\/ci\/verify-qualified-commit"/);
});

test("release-gap, diff and unfinished-attempt gates cannot be bypassed by repeated triggers", () => {
  assert.equal(plan({ changed: false }).reason, "desktop tree unchanged");
  const recent = { ...latest, published_at: new Date(now - day + 1).toISOString() };
  assert.equal(plan({ latest: recent }).reason, "release gap");
  assert.throws(() => plan({ reservations: [{ ...reservation, published: false }] }), /unfinished/);
  assert.throws(() => plan({ changed: false, reservations: [{ ...reservation, published: false }] }), /unfinished/);
  const failed = { tag: "v0.1.0-beta.154", published: false };
  assert.deepEqual(plan({ reservations: [failed], acknowledged: failed.tag }), { operation: "release" });
  assert.throws(() => plan({ reservations: [failed], acknowledged: "v0.1.0-beta.153" }), /unfinished/);
  assert.throws(() => plan({ reservations: [failed, { tag: "v0.1.0-beta.155", published: false }], acknowledged: failed.tag }), /unfinished/);
  assert.throws(() => plan({ reservations: [failed], acknowledged: "154" }), /Invalid desktop release tag/);
  assert.throws(() => plan({ latest: { ...latest, body: "Continuous desktop status: stopped" } }), /latched stopped/);
  for (const published_at of ["bad-date", new Date(now + 1).toISOString()]) {
    assert.throws(() => plan({ latest: { ...latest, published_at } }), /Invalid desktop publication time/);
  }
});

test("semver reservations reconcile above the legacy beta line", () => {
  const first = { tag: "v0.1.0", published: false };
  assert.throws(() => plan({ reservations: [first], acknowledged: "v0.1.0-beta.215" }), /unfinished/, "0.1.0 orders above every beta");
  assert.deepEqual(plan({ reservations: [{ tag: "v0.1.0-beta.216", published: false }, first], acknowledged: "v0.1.0" }), { operation: "release" });
  assert.throws(() => plan({ reservations: [first, { tag: "v0.1.10", published: false }], acknowledged: "v0.1.9" }), /unfinished/, "numeric, not string, order");
  assert.deepEqual(plan({ latest: { ...latest, tag_name: "v0.1.3" }, reservations: [{ tag: "v0.1.3", published: true }] }), { operation: "release" });
});

test("a commit whose tag worker accepts only beta tags waits instead of reserving a semver tag", () => {
  assert.deepEqual(plan({ semver: false }), { operation: "wait", reason: "selected commit predates semver releases" });
  assert.equal(plan({ semver: false, changed: false }).reason, "desktop tree unchanged");
  const show = text => (...args) => {
    assert.deepEqual(args, ["show", "c".repeat(40) + ":scripts/continuous-desktop-release.mjs"]);
    return text;
  };
  const current = readFileSync(new URL("../continuous-desktop-release.mjs", import.meta.url), "utf8");
  assert.equal(semverPrepare("c".repeat(40), show(current)), true);
  assert.equal(semverPrepare("c".repeat(40), show("  assert.match(tag, /^v0\\.1\\.0-beta\\.[1-9][0-9]*$/);\n")), false);
  assert.match(current, /const tag = `v\$\{allocateVersion\(versions, env\.GITHUB_SHA\)\}`;/);
  assert.doesNotMatch(current, /package\.json", "utf8"\)\)\.version/, "source manifests are not release versions");
});

test("a commit whose tag worker predates provider-free compatibility waits instead of reserving a tag", () => {
  assert.deepEqual(plan({ compatible: false }), { operation: "wait", reason: "selected commit predates provider-free compatibility" });
  assert.equal(plan({ compatible: false, changed: false }).reason, "desktop tree unchanged");
});

test("immutable release settings are neither queried nor changed; rollout lives outside the release", () => {
  const source = readFileSync(new URL("../continuous-desktop-release.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /immutable-releases|requireMutableChannel|rolloutPercentage|--clobber/);
  assert.doesNotMatch(source, /gh\("release", "(?:upload|edit|delete)"/);
  assert.match(source, /if \(latest\) readChannel\(latest, directory\)/);
  assert.match(source, /cosign.*\["verify-blob"/);
  assert.match(workflow, /options: \[release, rollout\]/);
  assert.doesNotMatch(workflow, /--clobber|gh release (?:upload|delete)/);
  // Widening dispatches the release's own tag run, which signs a rollout document.
  assert.match(source, /"--ref", release\.tag_name,\s*"-f", "operation=rollout", "-f", `stage=\$\{plan\.stage\}`/);
});

test("with staged rollout a desktop change releases as soon as it merges", () => {
  assert.equal(releaseGap(false), day);
  assert.equal(releaseGap(true), 0);
  const justPublished = { ...latest, published_at: new Date(now).toISOString() };
  assert.deepEqual(plan({ latest: justPublished, gap: releaseGap(true) }), { operation: "release" });
  assert.equal(plan({ latest: justPublished, gap: releaseGap(true), changed: false }).reason, "desktop tree unchanged");
  assert.throws(() => plan({ gap: releaseGap(true), reservations: [{ ...reservation, published: false }] }), /unfinished/);
  assert.throws(() => plan({ gap: releaseGap(true), latest: { ...justPublished, body: "Continuous desktop status: stopped" } }), /latched stopped/);
});

test("widening covers every release newer than the newest one at 100%", () => {
  const source = readFileSync(new URL("../continuous-desktop-release.mjs", import.meta.url), "utf8");
  assert.match(source, /if \(!document \|\| stageOf\(document\) === "100"\) break;/);
  assert.doesNotMatch(source, /expedite/i);
  const coordinator = readFileSync(new URL("../../apps/desktop/src/main/update-coordinator.ts", import.meta.url), "utf8");
  assert.match(coordinator, new RegExp(`const MAX_RELEASES_CONSIDERED = ${wideningLimit};`));
});

function stepCommand(name) {
  const start = workflow.indexOf(`      - name: ${name}\n`);
  assert(start >= 0, name);
  const step = workflow.slice(start).split(/\n      - /)[0];
  const command = /        run: (.+)(?:\n([\s\S]*))?/.exec(step);
  assert(command, name);
  return command[1] === "|" ? command[2].replace(/^          /gm, "") : command[1];
}

test("every asset uploads to a draft before the final guard and one-way publication", () => {
  const create = stepCommand("Create draft prerelease with every asset");
  const guard = stepCommand("Recheck production compatibility and stop switch immediately before publication");
  const publish = stepCommand("Publish complete prerelease");
  assert.match(create, /gh release create[^]*release-artifacts\/\*[^]*--draft\s/);
  assert.match(publish, /gh release edit[^]*--draft=false$/);
  assert(workflow.indexOf(create) < workflow.indexOf(guard));
  assert(workflow.indexOf(guard) < workflow.indexOf(publish));
  const directory = mkdtempSync(join(tmpdir(), "desktop-publication-test-"));
  try {
    mkdirSync(join(directory, "release-artifacts"));
    const assets = ["desktop.dmg", "desktop.dmg.sigstore.json", "SHA256SUMS-macos", "SHA256SUMS-update",
      "mdbase-connect-channel-v1.json", "mdbase-connect-channel-v1.json.sigstore.json",
      "mdbase-connect-update.json", "mdbase-connect-update.json.sigstore.json"];
    for (const asset of assets) writeFileSync(join(directory, "release-artifacts", asset), "fixture");
    const commands = `
gh() {
  printf '%s\\n' "$*"
  if [[ "$1 $2" == "release create" ]]; then return "$UPLOAD_STATUS"; fi
  return "$PUBLISH_STATUS"
}
node() {
  printf '%s\\n' "$*"
  return "$GUARD_STATUS"
}
${create}
${guard}
${publish}
`;
    for (const [upload, compatible, publication] of [[0, 0, 0], [23, 0, 0], [0, 24, 0], [0, 0, 25]]) {
      const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", commands], {
        cwd: directory, encoding: "utf8", env: { ...process.env, GITHUB_REF_NAME: latest.tag_name,
          GITHUB_REPOSITORY: "mdbase-dev/mdbase-connect", UPLOAD_STATUS: String(upload),
          GUARD_STATUS: String(compatible), PUBLISH_STATUS: String(publication) }
      });
      assert.equal(result.status, upload || compatible || publication, result.stderr);
      const calls = result.stdout.trim().split("\n");
      for (const asset of assets) assert(calls[0].includes(`release-artifacts/${asset}`), asset);
      assert(calls[0].includes("--draft"));
      assert.equal(calls.length, upload ? 1 : compatible ? 2 : 3);
      if (!upload && !compatible) {
        assert.equal(calls[1], "scripts/continuous-desktop-release.mjs compatible");
        assert.equal(calls[2], `release edit ${latest.tag_name} --repo mdbase-dev/mdbase-connect --draft=false`);
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("desktop changes include bundled clients and native inputs, not unrelated server or documentation edits", () => {
  for (const path of ["apps/desktop/src/main/main.ts", "apps/editor/src/main.ts", "packages/client/src/index.ts",
    "runtime/crates/daemon/src/main.rs", "runtime/Cargo.lock", "pnpm-lock.yaml"]) {
    assert.equal(desktopChanged([path]), true, path);
  }
  for (const path of ["services/server/src/main.ts", "docs/releasing.md", "apps/desktop/README.md",
    "apps/desktop/test/update-policy.test.mjs", ".github/workflows/desktop-release.yml",
    // The desktop bundles mdbn-daemon from runtime/; the legacy root crates are not inputs.
    "Cargo.toml", "Cargo.lock", "crates/connect-runtime/src/lib.rs", "deploy/docker/mdbase-rs-revision"]) assert.equal(desktopChanged([path]), false, path);
});

test("server-only version prep does not create a desktop release", () => {
  assert.equal(desktopChanged(["package.json", "apps/desktop/package.json", "runtime/packages/sdk/package-lock.json"], () => ({
    before: '{"version":"0.1.0-beta.151","packages":{"":{"version":"0.1.0-beta.151"}}}',
    after: '{"version":"0.1.0-beta.152","packages":{"":{"version":"0.1.0-beta.152"}}}'
  })), false);
  assert.equal(desktopChanged(["apps/desktop/package.json"], () => ({ before: '{"dependencies":{"a":"1"}}', after: '{"dependencies":{"a":"2"}}' })), true);
  assert.equal(desktopChanged(["Cargo.toml", "Cargo.lock", "runtime/packages/obsidian-runtime/package.json"]), false);
});

test("publication reaches a skipped test selector only through explicit job results", () => {
  const job = name => workflow.split(`\n  ${name}:\n`)[1].split(/\n  [a-z-]+:\n/)[0];
  const publish = job("publish");
  assert.match(publish, /if: >-\s+\$\{\{ !cancelled\(\)/);
  for (const need of ["build", "headless-package-smoke", "cross-platform-release-tests", "windows-package-smoke"]) {
    assert.match(publish, new RegExp(`needs\\.${need}\\.result == 'success'`));
  }
  assert.match(job("website-update"), /if: \$\{\{ !cancelled\(\) && .*needs\.publish\.result == 'success' \}\}/);
  // A GITHUB_TOKEN-started tag run raises no workflow_run event; the release dispatches the check.
  const macosUpdate = job("macos-update");
  assert.match(macosUpdate, /if: \$\{\{ !cancelled\(\) && .*needs\.publish\.result == 'success' \}\}/);
  assert.match(macosUpdate, /continue-on-error: true/);
  assert.match(macosUpdate, /gh workflow run desktop-macos-update\.yml .*-f to="\$GITHUB_REF_NAME"/);
});

test("coordinator pins production-contained source without changing the tag worker or compatibility recheck", () => {
  const source = readFileSync(new URL("../continuous-desktop-release.mjs", import.meta.url), "utf8");
  assert.match(source, /const commit = await checkoutProductionCommit\(env\)/);
  assert.match(source, /env = \{ \.\.\.env, GITHUB_SHA: commit \}/);
  assert.doesNotMatch(source, /Main advanced|next green run owns|rev-parse", "origin\/main"/);
  assert.match(source, /await verifyCompatibility\(env\)/);
  assert.match(source, /tag, object: env.GITHUB_SHA, type: "commit"/);
  assert.match(source, /commit: env.GITHUB_SHA/);
  assert.match(source, /gh\("workflow", "run", "desktop-release.yml", "--repo", repository, "--ref", tag/);
  assert.match(source, /desktop-release.yml@refs\/tags\/\$\{release.tag_name\}/);
});

test("automatic desktop jobs preserve tag-bound signing, full CI, e2e and notarization", () => {
  assert.match(workflow, /workflow_run:[\s\S]*workflows: \[Server CI\]/);
  assert.match(workflow, /group: desktop-release-.*'live'/);
  assert.match(workflow, /rollout=100\n/);
  assert.doesNotMatch(workflow, /production_verified_commit|UPDATE_ROLLOUT_PERCENTAGE/);
  for (const gate of ["verify-qualified-commit", "scripts/continuous-desktop-release.mjs compatible", "pnpm test:accessibility",
    "pnpm --filter @mdbase/connect-desktop test", "cosign sign-blob", "cosign verify-blob", "scripts/ci/stapler-validate-macos.sh"]) assert(workflow.includes(gate), gate);
  assert.match(readFileSync("scripts/ci/stapler-validate-macos.sh", "utf8"), /xcrun stapler validate "\$1"/);
  assert.match(workflow, /minimum=.*config\/desktop-update-minimum\.json/);
  assert.match(workflow, /--blocked-versions "\$\{UPDATE_BLOCKED_VERSIONS:-\}"/);
  assert.match(workflow, /needs: \[build, headless-package-smoke, cross-platform-release-tests, windows-package-smoke\]/);
  // One settled production observation gates every platform build.
  assert.match(workflow, /compatibility:[\s\S]*timeout-minutes: 35[\s\S]*run: node scripts\/continuous-desktop-release\.mjs compatible\n/);
  assert.match(workflow, /  build:\n    needs: \[release-policy-tests, compatibility\]/);
  assert.equal(workflow.split("continuous-desktop-release.mjs compatible").length - 1, 2, "one build gate and one publish guard");
  const source = readFileSync(new URL("../continuous-desktop-release.mjs", import.meta.url), "utf8");
  assert.match(source, /verifyCompatibility\(env, \{ settleMs: promotionSettleMs \}\)/);
  assert.match(workflow, /if: github.event_name == 'workflow_dispatch' && startsWith\(github.ref, 'refs\/tags\/v'\) && inputs.operation == 'release'/);
});

test("the tag's audience selects exactly the signed bootstraps its clients can discover", () => {
  assert(desktopChanged(["config/desktop-audience.json"]));
  const stage = stepCommand("Stage release artifacts")
    .replaceAll("${{ matrix.platform }}", "linux")
    .replaceAll("${{ matrix.arch }}", "x64")
    .replaceAll("${{ steps.version.outputs.value }}", "1.1.0");
  const bootstrap = stepCommand("Create and verify permanent update bootstrap");
  const draft = stepCommand("Create draft prerelease with every asset");
  for (const audience of ["everyone", "early-access", "invalid"]) {
    const directory = mkdtempSync(join(tmpdir(), "desktop-audience-"));
    try {
      const assets = join(directory, "release-artifacts");
      mkdirSync(assets);
      mkdirSync(join(directory, "config"));
      mkdirSync(join(directory, "scripts"));
      writeFileSync(join(directory, "scripts/generate-update-manifest.mjs"),
        readFileSync(new URL("../generate-update-manifest.mjs", import.meta.url)));
      writeFileSync(join(directory, "config/desktop-audience.json"), JSON.stringify({ audience }));
      writeFileSync(join(directory, "config/desktop-update-minimum.json"), '{"minimum_version":"1.0.0"}');
      const linuxPackage = `mdbase-${audience === "early-access" ? "early" : "connect"}-1.1.0-linux-x64.deb`;
      writeFileSync(join(assets, "update-input-linux-x64.json"), JSON.stringify({
        schema_version: 1, platform: "linux", arch: "x64", mode: "manual", action_url: "$RELEASE_URL", artifacts: [linuxPackage]
      }));
      writeFileSync(join(assets, linuxPackage + ".sigstore.json"), "{}");
      const result = spawnSync("bash", ["-eo", "pipefail", "-c", `
git() { echo 'ref refs/tags/v1.0.0'; }
cosign() { if [[ "$1" == sign-blob ]]; then touch "$4"; else test -f "$3"; fi; }
gh() { echo "$*"; }
mkdir -p apps/desktop/out/make
echo fixture > apps/desktop/out/make/test.deb
touch apps/desktop/out/make/test.rpm
export GITHUB_ENV="$PWD/env"
${stage}
source "$GITHUB_ENV"
test "$LINUX_PACKAGE" = "${linuxPackage}"
${bootstrap}
sha256sum --check release-artifacts/SHA256SUMS-update
${draft}
`], { cwd: directory, encoding: "utf8", env: {
        ...process.env, GITHUB_REF_NAME: "v1.1.0", GITHUB_REF: "refs/tags/v1.1.0",
        GITHUB_REPOSITORY: "mdbase-dev/mdbase-connect", GITHUB_OUTPUT: join(directory, "outputs")
      } });
      if (audience === "invalid") {
        assert.match(result.stderr, /Invalid desktop audience/);
        assert.notEqual(result.status, 0);
        continue;
      }
      assert.equal(result.status, 0, result.stderr);
      const exclusive = audience === "early-access";
      assert.equal(result.stdout.includes("--prerelease"), exclusive);
      for (const name of ["early-v1", "channel-v1", "update"]) {
        const file = "mdbase-connect-" + name + ".json";
        const expected = (name === "early-v1") === exclusive;
        assert.equal(result.stdout.includes(file), expected, file);
        if (expected) assert.equal(JSON.parse(readFileSync(join(assets, file))).early_access_only, exclusive || undefined);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});
