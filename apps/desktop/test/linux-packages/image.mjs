import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const context = fileURLToPath(new URL(".", import.meta.url));
const dockerfile = readFileSync(new URL("Dockerfile", import.meta.url));
// The Dockerfile pins every base digest and archive snapshot, so it alone names
// the image. CI restores images under this tag instead of reaching the mirrors.
const key = createHash("sha256").update(dockerfile).digest("hex").slice(0, 16);
const repository = "mdbase-linux-packages-fixture";
export const fixtureTargets = Object.freeze(["builder", "deb", "rpm"]);
/** Waits before the second and third attempts at anything that reaches a mirror. */
export const buildRetryDelaysMs = Object.freeze([30_000, 90_000]);

export function fixtureTag(target) {
  return `${repository}:${target}-${key}`;
}

function docker(args, { quiet = true } = {}) {
  return execFileSync("docker", args,
    { encoding: "utf8", stdio: ["ignore", quiet ? "pipe" : "inherit", "inherit"] })?.trim();
}

function localImage(tag) {
  try {
    return execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", tag],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The snapshot mirrors are slow and sometimes answer 5xx for minutes; apt's own
 * retries cover seconds. A failed attempt is retried whole, twice, with backoff. */
function retrying(label, attempt, wait) {
  for (let failures = 0; ; failures++) {
    try {
      return attempt();
    } catch (error) {
      const delay = buildRetryDelaysMs[failures];
      if (delay === undefined) throw error;
      console.warn(`${label} failed; retrying in ${delay / 1000} s.`);
      wait(delay);
    }
  }
}

// BuildKit keeps the stages that already succeeded, so a retry resumes the build.
function build(target, tag, { wait = sleep, run = docker } = {}) {
  return retrying(`Linux package fixture ${target} build`,
    () => run(["build", "--quiet", "--target", target, "--tag", tag, context]), wait);
}
export { build as buildFixtureForTest };

// Return the immutable image ID so simultaneous suites cannot retag it under us.
export function fixtureImage(target) {
  const tag = fixtureTag(target);
  return localImage(tag) ?? build(target, tag);
}

/** apt downloads a package's dependencies when it installs it. Download them once
 * into the deb image's archive cache, under a tag named by the image (Dockerfile)
 * and the packages' distinct dependency fields. A changed dependency forces a
 * reseed, and a release's one package shares the suite's seed when their
 * dependencies match. The lifecycle then runs without a network, and a cached
 * image never needs the mirror. The packages are mounted, not committed. */
export function debFixtureImage(packages) {
  const base = fixtureImage("deb");
  const seeds = packages.map((_, index) => `/seed/${index}.deb`);
  const mounts = packages.flatMap((path, index) => ["--volume", `${resolve(path)}:${seeds[index]}:ro`]);
  const depends = docker(["run", "--rm", "--network", "none", ...mounts, base,
    "sh", "-c", 'for package; do dpkg-deb --field "$package" Pre-Depends Depends; done | sort -u',
    "depends", ...seeds]);
  const tag = `${fixtureTag("deb")}-${createHash("sha256").update(depends).digest("hex").slice(0, 16)}`;
  return localImage(tag) ?? retrying("Linux package dependency download", () => {
    const container = docker(["create", ...mounts, base,
      "apt-get", "install", "--download-only", "--yes", "--no-install-recommends", ...seeds]);
    try {
      docker(["start", "--attach", container], { quiet: false });
      docker(["commit", container, tag]);
      return localImage(tag);
    } finally {
      docker(["rm", container]);
    }
  }, sleep);
}

/** The CI cache entry: the Dockerfile key, then a hash of what decides the deb's
 * dependency fields (the maker options, the installed Electron version, and the
 * installers' dependency tables as patched), so a dependency change gets a new
 * entry with a fresh seed. Needs the workspace installed. */
export function cacheKey() {
  const desktop = createRequire(new URL("../../package.json", import.meta.url));
  const maker = createRequire(desktop.resolve("@electron-forge/maker-deb/package.json"));
  const debian = maker.resolve("electron-installer-debian/package.json");
  const common = createRequire(debian).resolve("electron-installer-common/package.json");
  const inputs = [
    fileURLToPath(new URL("../../forge.config.cjs", import.meta.url)),
    desktop.resolve("electron/package.json"),
    join(dirname(debian), "src/dependencies.js"),
    join(dirname(common), "src/dependencies.js")
  ];
  const digest = createHash("sha256");
  for (const input of inputs) digest.update(readFileSync(input)).update("\0");
  return `linux-packages-fixtures-${key}-${digest.digest("hex").slice(0, 16)}`;
}

// `node image.mjs --cache-key` prints `key=<entry>` for $GITHUB_OUTPUT.
// `node image.mjs --save <file>` writes every fixture image for the CI cache,
// including the deb images this run seeded with package dependencies.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [flag, file] = process.argv.slice(2);
  if (flag === "--cache-key" && !file) {
    console.log(`key=${cacheKey()}`);
    process.exit(0);
  }
  if (flag !== "--save" || !file) {
    console.error("usage: node image.mjs --cache-key | --save <file>");
    process.exit(2);
  }
  for (const target of fixtureTargets) fixtureImage(target);
  const seeded = docker(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}", repository])
    .split("\n").filter((tag) => tag.startsWith(`${fixtureTag("deb")}-`));
  docker(["save", "--output", file, ...fixtureTargets.map(fixtureTag), ...seeded]);
}
