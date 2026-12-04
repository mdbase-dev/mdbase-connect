import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

const repoRoot = resolve(import.meta.dirname, "../..");
const mainPush = "github.event_name == 'push' && github.ref == 'refs/heads/main'";
const read = path => readFile(resolve(repoRoot, path), "utf8");
const workflows = async () => Promise.all((await readdir(resolve(repoRoot, ".github/workflows")))
  .filter(name => name.endsWith(".yml"))
  .map(async name => ({ name, text: await read(`.github/workflows/${name}`) })));
const steps = (text, pattern) => [...text.matchAll(new RegExp(`- (?:name: [^\\n]*\\n\\s+)?(?:if: [^\\n]*\\n\\s+)?uses: ${pattern}[\\s\\S]*?(?=\\n\\s+(?:#|- )|$)`, "g"))].map(match => match[0]);

// The repository's Actions cache holds 10 GB. Pull request entries are scoped to
// their ref and evicted main's least recently used entries, including the Linux
// package fixture images. Pull request and merge-queue refs read main's entries
// and never write their own.
test("the pnpm store is restored on any ref and saved only from a push to main", async () => {
  const action = await read(".github/actions/pnpm-store/action.yml");
  assert.match(action, /uses: actions\/cache\/restore@[0-9a-f]{40} /);
  assert.equal(action.match(/uses: actions\/cache\/save@/g).length, 1);
  assert.ok(action.includes(`- if: >-\n        inputs.save == 'true' && ${mainPush} &&\n` +
    "        env.PNPM_STORE_RESTORED_KEY != steps.entry.outputs.key\n      uses: actions/cache/save@"));
  assert.doesNotMatch(action, /uses: actions\/cache@/);
  // Editor CI's test job runs on every main push and installs the whole
  // workspace, so it alone writes the entry. Every other job restores it.
  const savers = [];
  let restores = 0;
  for (const { name, text } of await workflows()) {
    // The fixture writer job runs only on a main push and keeps its own setup-node cache.
    const policed = name === "server-ci.yml" ? text.replace(/\n  linux-packages-fixture-cache:\n[\s\S]*?(?=\n  [\w-]+:\n)/, "") : text;
    assert.doesNotMatch(policed, /^\s+cache: pnpm$/m, `${name} lets setup-node write a pnpm cache on every ref`);
    restores += policed.match(/- name: Restore the pnpm store\n/g)?.length ?? 0;
    for (const _ of text.matchAll(/- name: Save the pnpm store \(push to main only\)\n/g)) savers.push(name);
  }
  assert.ok(restores > 1);
  assert.deepEqual(savers, ["editor-pages.yml"]);
  const editor = await read(".github/workflows/editor-pages.yml");
  assert.match(editor, /- run: pnpm install --frozen-lockfile\n      - name: Save the pnpm store \(push to main only\)\n/);
});

test("every Actions cache save in a connect workflow runs only on a push to main", async () => {
  for (const { name, text } of await workflows()) {
    // Runtime CI's npm and wasm caches are outside this policy.
    if (name === "runtime-ci.yml") continue;
    assert.doesNotMatch(text, /uses: actions\/cache@/, `${name} saves a cache on every ref`);
    for (const save of steps(text, "actions/cache/save@")) {
      if (/key: \$\{\{ steps\.linux-fixtures-key\.outputs\.key \}\}/.test(save)) {
        // The fixture writer job runs on Server CI's push trigger, which is main only.
        assert.equal(name, "server-ci.yml");
        assert.match(text, /\n  linux-packages-fixture-cache:\n[^\n]*\n    if: github\.event_name == 'push'\n/);
        assert.match(text, /^on:\n  push:\n    branches: \[main\]\n/m);
        continue;
      }
      assert.ok(save.includes(mainPush), `${name}: ${save}`);
    }
  }
});

test("Server CI's browser job restores the Playwright entry Editor CI saves from main", async () => {
  const key = "key: playwright-webkit-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}";
  const editor = await read(".github/workflows/editor-pages.yml");
  const server = await read(".github/workflows/server-ci.yml");
  const [save] = steps(editor, "actions/cache/save@").filter(step => step.includes(key));
  assert.ok(save?.includes(`if: ${mainPush} && steps.playwright-cache.outputs.cache-hit != 'true'`));
  // Editor CI runs its browser tests on every main push; Server CI's do not.
  assert.match(editor, /^on:\n  push:\n    branches: \[main\]\n  pull_request:/m);
  for (const workflow of [editor, server]) {
    const [restore] = steps(workflow, "actions/cache/restore@").filter(step => step.includes("id: playwright-cache"));
    assert.ok(restore?.includes(key), restore);
  }
});
