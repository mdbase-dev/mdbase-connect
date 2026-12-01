import assert from "node:assert/strict";
import { execFile } from "node:child_process";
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

test("the qualification guide lists the registered suites and current matrix", async () => {
  const guide = await readFile(resolve(repoRoot, "docs/ci-qualification.md"), "utf8");
  const rows = [...guide.matchAll(/^\| `([a-z-]+)` \| ([^|]+?) \|$/gm)];
  assert.deepEqual(rows.map(([, suite]) => suite).sort(), Object.keys(systemSuites).sort());
  assert.deepEqual(rows.filter(([, , job]) => job === "System matrix").map(([, suite]) => suite).sort(),
    systemSuiteShards.flatMap(entry => entry.suites.split(",")).sort());
});
