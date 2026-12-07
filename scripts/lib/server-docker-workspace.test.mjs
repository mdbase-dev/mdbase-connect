import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "../..");
const packages = new Map();
for (const group of ["apps", "packages", "services"]) {
  for (const entry of await readdir(resolve(root, group), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = `${group}/${entry.name}`;
    try {
      const manifest = JSON.parse(await readFile(resolve(root, directory, "package.json"), "utf8"));
      packages.set(manifest.name, { directory, manifest });
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}
const recipe = await readFile(resolve(root, "deploy/docker/Dockerfile.server"), "utf8");
function checkWorkspaceClosure(dockerfile, roots = ["@mdbase/connect-server", "@mdbase/connect-portal"], { buildOnly = [] } = {}) {
  const pending = [...roots], seen = new Set();
  while (pending.length) {
    const name = pending.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const { directory, manifest } = packages.get(name);
    assert.ok(dockerfile.slice(0, dockerfile.indexOf("RUN pnpm install")).includes(`COPY ${directory}/package.json ${directory}/package.json`), `${name}: manifest must exist before frozen install`);
    assert.ok(dockerfile.includes(`COPY ${directory} ${directory}`), `${name}: source must be copied for the build`);
    // A package the image builds from also needs the workspace packages its build uses.
    const development = buildOnly.includes(name) ? manifest.devDependencies : {};
    for (const [dependency, version] of Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies, ...development })) {
      if (version.startsWith("workspace:")) pending.push(dependency);
    }
  }
}
test("server container includes the full runtime workspace dependency closure", () => checkWorkspaceClosure(recipe));
test("MCP container includes the gateway's and its view build's workspace closure", async () => {
  const mcp = await readFile(resolve(root, "deploy/docker/Dockerfile.mcp"), "utf8");
  checkWorkspaceClosure(mcp, ["@mdbase/connect-mcp"], { buildOnly: ["@mdbase/connect-mcp", "@mdbase-dev/ui"] });
  assert.throws(() => checkWorkspaceClosure(mcp.replace("COPY packages/app-ui packages/app-ui", ""), ["@mdbase/connect-mcp"], { buildOnly: ["@mdbase/connect-mcp"] }), /@mdbase-dev\/ui/);
});
test("missing management manifest or source fails the container closure guard", () => {
  for (const copy of ["COPY packages/management/package.json packages/management/package.json", "COPY packages/management packages/management"]) {
    assert.throws(() => checkWorkspaceClosure(recipe.replace(copy, "")), /@mdbase\/connect-management/);
  }
});
test("container recipes copy every file-pinned archive the lockfile resolves", async () => {
  const lock = await readFile(resolve(root, "pnpm-lock.yaml"), "utf8");
  const pinned = new Set([...lock.matchAll(/tarball: file:(apps\/editor\/vendor\/[^,}\s]+)/g)].map(match => match[1]));
  assert.ok(pinned.size > 0);
  for (const name of ["server", "mcp"]) {
    const dockerfile = await readFile(resolve(root, `deploy/docker/Dockerfile.${name}`), "utf8");
    const copied = dockerfile.slice(0, dockerfile.indexOf("RUN pnpm install")).split("\n")
      .filter(line => line.startsWith("COPY apps/editor/vendor/")).flatMap(line => line.split(" ").slice(1, -1))
      // A directory source (trailing slash) copies everything beneath it.
      .map(source => new RegExp(`^${source.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}${source.endsWith("/") ? ".+" : ""}$`));
    for (const file of pinned) {
      assert.ok(copied.some(source => source.test(file)), `Dockerfile.${name} must copy ${file} before the frozen install`);
    }
  }
});
test("container recipes copy the Editor vendor directory, so SDK repins never rewrite them", async () => {
  for (const name of ["server", "mcp"]) {
    const dockerfile = await readFile(resolve(root, `deploy/docker/Dockerfile.${name}`), "utf8");
    const install = dockerfile.indexOf("RUN pnpm install");
    assert.ok(dockerfile.indexOf("COPY apps/editor/vendor/ apps/editor/vendor/\n") !== -1 &&
      dockerfile.indexOf("COPY apps/editor/vendor/ apps/editor/vendor/\n") < install, `Dockerfile.${name} must copy apps/editor/vendor/`);
    assert.doesNotMatch(dockerfile, /sdk-[0-9a-f]{8}-production-|connect-protocol-[\w.-]+\.tgz/, `Dockerfile.${name} must not name a versioned SDK archive`);
  }
});
