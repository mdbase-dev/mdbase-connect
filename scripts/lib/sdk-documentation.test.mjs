import assert from "node:assert/strict";
import {access, readFile} from "node:fs/promises";
import test from "node:test";

const docs = new URL("../../docs/", import.meta.url);

for (const name of ["files", "record-session", "sdk-outcomes", "sdk-query-helpers", "sdk-beta-public-surface", "sdk-change-events", "sdk-observe"]) {
  test(`the archived ${name} guide points to its current replacement`, async () => {
    const text = await readFile(new URL(`${name}.md`, docs), "utf8");
    const notice = text.split("\n\n")[1];
    assert.match(notice, /historical/i);
    const link = /\]\(([^)]+)\)/.exec(notice);
    assert.ok(link, "link to current documentation");
    await access(new URL(link[1], docs));
  });
}

test("the current file upload guide uses the supported upload API", async () => {
  const text = await readFile(new URL("file-upload-attempt-policy.md", docs), "utf8");
  assert.match(text, /connection\.files\.upload\(/);
  assert.doesNotMatch(text, /uploadStream|maxAttempts|noAutoAbort/);
});

test("the npm release guide identifies the Editor repin inputs and both age exemptions", async () => {
  const guide = await readFile(new URL("continuous-sdk-release.md", docs), "utf8");
  for (const input of ["apps/editor/package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
    "minimumReleaseAgeExclude", "@mdbase-dev/ui", "@mdbase-dev/connect-protocol", "packages/app-ui/package.json"]) {
    assert.ok(guide.includes(input), `missing repin input: ${input}`);
  }
});
