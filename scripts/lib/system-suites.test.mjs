import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { pulledBinaries, systemSuites, preparationSteps } from "../../test/system/suites.mjs";
import { fullServerTestPlan, selectedSystemSuites, systemSuiteShards } from "../ci/server-test-plan.mjs";

const execute = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, "../..");

test("every system suite has an existing command and known preparation steps", async () => {
  assert.deepEqual(Object.keys(systemSuites), [
    "runtime-daemon",
    "relay",
    "container",
    "linux-packages"
  ]);
  for (const [name, suite] of Object.entries(systemSuites)) {
    assert.ok(suite.description, `${name} needs a description`);
    assert.ok(suite.command.length >= 2, `${name} needs a command`);
    await access(resolve(repoRoot, suite.command[1]));
    for (const preparation of suite.prepare) {
      assert.ok(preparationSteps[preparation], `${name} has unknown preparation ${preparation}`);
    }
  }
});

test("every cargo preparation step names the binaries rcargo copies back", () => {
  const cargoSteps = Object.entries(preparationSteps)
    .filter(([, [command]]) => command === "cargo")
    .map(([name]) => name);
  assert.deepEqual(Object.keys(pulledBinaries).sort(), cargoSteps.sort());
});

test("full Server CI covers every registered system suite exactly once", async () => {
  const workflow = await readFile(resolve(repoRoot, ".github/workflows/server-ci.yml"), "utf8");
  assert.match(workflow, /matrix: \$\{\{ fromJSON\(needs\.classify\.outputs\.system_suites_matrix\) \}\}/);
  assert.deepEqual(selectedSystemSuites(fullServerTestPlan()), systemSuiteShards);
  const matrixSuites = systemSuiteShards.flatMap((entry) => entry.suites.split(","));
  for (const suite of ["container"]) {
    const commands = [...workflow.matchAll(new RegExp(`--suite\\s+${suite}\\b`, "g"))];
    assert.equal(commands.length, 1, `${suite} suite must have one full-CI job`);
  }
  // Server CI's runtime-native job reuses the daemon shard's test build.
  const native = await readFile(resolve(repoRoot, ".github/workflows/runtime-native-tests.yml"), "utf8");
  assert.equal([...native.matchAll(/--suite\s+runtime-daemon\b/g)].length, 1, "runtime-daemon suite must have one native-CI step");
  assert.deepEqual(
    [...matrixSuites, "container", "runtime-daemon"].sort(),
    Object.keys(systemSuites).sort()
  );
});

test("system runner lists suites with direct and package-manager arguments", async () => {
  for (const arguments_ of [["--list"], ["--", "--list"]]) {
    const { stdout } = await execute(
      process.execPath,
      [resolve(repoRoot, "test/system/run.mjs"), ...arguments_]
    );
    for (const name of Object.keys(systemSuites)) {
      assert.match(stdout, new RegExp(`^${name}\\s`, "m"));
    }
  }
});

test("an empty explicit suite selection cannot fall back to all suites", async () => {
  // --list keeps even the old parser's incorrect behavior side-effect free.
  await assert.rejects(execute(
    process.execPath,
    [resolve(repoRoot, "test/system/run.mjs"), "--suite", ",,,", "--list"]
  ), error => error.code === 2 && error.stderr.includes("--suite requires a name"));
});

test("system runner only accepts a separator at the command boundary", async () => {
  await assert.rejects(execute(
    process.execPath,
    [resolve(repoRoot, "test/system/run.mjs"), "--list", "--"]
  ), error => error.code === 2 && error.stderr.includes("Unknown option: --"));
});

test("the Linux package fixtures resolve from pinned bases and dated or GA archives", async () => {
  const dockerfile = await readFile(resolve(repoRoot, "apps/desktop/test/linux-packages/Dockerfile"), "utf8");
  const bases = [...dockerfile.matchAll(/^FROM (\S+) AS (\w+)$/gm)];
  assert.deepEqual(bases.map(match => match[2]), ["node", "builder", "deb", "rpm"]);
  for (const [, image] of bases.filter(match => match[2] !== "builder")) {
    assert.match(image, /@sha256:[0-9a-f]{64}$/);
  }
  assert.match(dockerfile, /^ARG APT_SNAPSHOT=\d{8}T000000Z$/m);
  assert.equal([...dockerfile.matchAll(/^ARG APT_SNAPSHOT$/gm)].length, 2);
  assert.match(dockerfile, /snapshot\.debian\.org\/archive\/debian\/\$\{APT_SNAPSHOT\}/);
  assert.match(dockerfile, /snapshot\.ubuntu\.com\/ubuntu\/\$\{APT_SNAPSHOT\}/);
  assert.match(dockerfile, /\/fedora\/linux\/releases\/44\/Everything\/\$basearch\/os\//);
  assert.doesNotMatch(dockerfile, /archive\.ubuntu\.com|deb\.debian\.org|^metalink=/m);
});

test("the Linux package fixture cache entry names the Dockerfile and the deb's dependency inputs", async () => {
  const { cacheKey, fixtureTag } = await import("../../apps/desktop/test/linux-packages/image.mjs");
  const dockerfileKey = fixtureTag("deb").split("-").at(-1);
  const entry = cacheKey();
  assert.match(entry, new RegExp(`^linux-packages-fixtures-${dockerfileKey}-[0-9a-f]{16}$`));
  assert.equal(cacheKey(), entry);
  const workflows = await Promise.all([".github/workflows/server-ci.yml", ".github/workflows/desktop-release.yml"]
    .map(path => readFile(resolve(repoRoot, path), "utf8")));
  for (const workflow of workflows) {
    // Every restore and save uses the computed entry, never a Dockerfile-only key.
    assert.doesNotMatch(workflow, /linux-packages-fixtures-\$\{\{ hashFiles/);
    assert.match(workflow, /image\.mjs --cache-key >> "\$GITHUB_OUTPUT"/);
    // Tag runs restore main's entry without cache-hit; load only an exact match,
    // never an older entry, and restore exactly the computed key.
    assert.match(workflow, /Load Linux package fixture images\n\s+if: .* && steps\.linux-fixtures\.outputs\.cache-matched-key == steps\.linux-fixtures-key\.outputs\.key\n/);
    const restore = workflow.match(/- name: Restore Linux package fixture images\n[\s\S]*?(?=\n\s+- )/)[0];
    assert.match(restore, /key: \$\{\{ steps\.linux-fixtures-key\.outputs\.key \}\}/);
    assert.doesNotMatch(restore, /restore-keys:/);
    assert.doesNotMatch(workflow, /linux-fixtures\.outputs\.cache-hit == 'true'/);
  }
  // Server CI stays strict: a failure there shows in qualification. Desktop
  // Release reaches these steps only on a tag, where a cache failure must fall
  // back to building the images, and an empty key must never load.
  const fixtureSteps = workflow => ["Name the Linux package fixture cache entry",
    "Restore Linux package fixture images", "Load Linux package fixture images"]
    .map(name => workflow.match(new RegExp(`- name: ${name}\\n[\\s\\S]*?(?=\\n\\s+(?:#|- ))`))[0]);
  const [serverCi, desktopRelease] = workflows;
  for (const step of fixtureSteps(serverCi)) assert.doesNotMatch(step, /continue-on-error/);
  for (const step of fixtureSteps(desktopRelease)) assert.match(step, /\n\s+continue-on-error: true\n/);
  const [, desktopRestore, desktopLoad] = fixtureSteps(desktopRelease);
  assert.match(desktopRestore, /if: .*steps\.linux-fixtures-key\.outputs\.key != ''/);
  assert.match(desktopLoad, /if: .*steps\.linux-fixtures-key\.outputs\.key != '' && /);
});

test("a Linux package fixture build retries twice with backoff, then fails", async () => {
  const { buildFixtureForTest, buildRetryDelaysMs, fixtureTag, fixtureTargets } =
    await import("../../apps/desktop/test/linux-packages/image.mjs");
  const dockerfile = await readFile(resolve(repoRoot, "apps/desktop/test/linux-packages/Dockerfile"));
  const key = createHash("sha256").update(dockerfile).digest("hex").slice(0, 16);
  assert.deepEqual(fixtureTargets.map(fixtureTag), ["builder", "deb", "rpm"]
    .map(target => `mdbase-linux-packages-fixture:${target}-${key}`));
  assert.deepEqual(buildRetryDelaysMs, [30_000, 90_000]);
  const waits = [];
  let calls = 0;
  const flaky = failures => args => {
    calls++;
    assert.deepEqual(args.slice(0, 6), ["build", "--quiet", "--target", "deb", "--tag", fixtureTag("deb")]);
    if (calls <= failures) throw new Error("apt-get update exited 100");
    return "sha256:built";
  };
  const wait = ms => waits.push(ms);
  assert.equal(buildFixtureForTest("deb", fixtureTag("deb"), { wait, run: flaky(2) }), "sha256:built");
  assert.deepEqual(waits, [30_000, 90_000]);
  waits.length = 0; calls = 0;
  assert.throws(() => buildFixtureForTest("deb", fixtureTag("deb"), { wait, run: flaky(3) }), /exited 100/);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [30_000, 90_000]);
});

test("the qualification guide lists the registered suites and current matrix", async () => {
  const guide = await readFile(resolve(repoRoot, "docs/ci-qualification.md"), "utf8");
  const rows = [...guide.matchAll(/^\| `([a-z-]+)` \| ([^|]+?) \|$/gm)];
  assert.deepEqual(rows.map(([, suite]) => suite).sort(), Object.keys(systemSuites).sort());
  assert.deepEqual(rows.filter(([, , job]) => job === "System matrix").map(([, suite]) => suite).sort(),
    systemSuiteShards.flatMap(entry => entry.suites.split(",")).sort());
});
