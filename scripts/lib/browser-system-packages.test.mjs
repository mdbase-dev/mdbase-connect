import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

const repoRoot = resolve(import.meta.dirname, "../..");
const switchStep = "uses: ./.github/actions/apt-primary-archive";

// azure.archive.ubuntu.com stalled `--with-deps` installs for 15 minutes and
// more; archive.ubuntu.com served the same packages.
test("Editor and Server CI browser installs fetch system packages from archive.ubuntu.com", async () => {
  for (const path of [".github/workflows/editor-pages.yml", ".github/workflows/server-ci.yml"]) {
    const jobs = (await readFile(resolve(repoRoot, path), "utf8")).split(/\n(?=  [\w-]+:\n)/);
    const installs = jobs.filter(job => /install --with-deps/.test(job));
    assert.ok(installs.length > 0, path);
    for (const job of installs) {
      const name = job.match(/^ {2}([\w-]+):/m)?.[1];
      assert.ok(job.includes(switchStep), `${path} ${name}`);
      assert.ok(job.indexOf(switchStep) < job.indexOf("install --with-deps"), `${path} ${name}`);
    }
  }
  const action = await readFile(resolve(repoRoot, ".github/actions/apt-primary-archive/action.yml"), "utf8");
  // Hosted runners' deb822 sources read the mirror from a mirror list, which
  // named the Azure mirror for every suite, security included.
  assert.match(action, /s#mirror\\\+file:\/etc\/apt\/apt-mirrors\\\.txt\/\?#\$primary#g; s#azure\\\.archive\\\.ubuntu\\\.com#archive\.ubuntu\.com#g/);
  assert.match(action, /primary=http:\/\/archive\.ubuntu\.com\/ubuntu\/\n/);
  assert.match(action, /echo "\$primary" \| sudo tee \/etc\/apt\/apt-mirrors\.txt/);
  assert.match(action, /grep -rqsE 'azure\\\.archive\\\.ubuntu\\\.com\|mirror\\\+file:' \/etc\/apt\/sources\.list \/etc\/apt\/sources\.list\.d \/etc\/apt\/apt-mirrors\.txt; then/);
  assert.match(action, /Acquire::http::Timeout "30";\\nAcquire::Retries "3";/);
  assert.match(action, /exit 1/);
});
