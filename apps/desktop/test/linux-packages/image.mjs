import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const context = fileURLToPath(new URL(".", import.meta.url));
const dockerfile = readFileSync(new URL("Dockerfile", import.meta.url));
// The Dockerfile pins every base digest and archive snapshot, so it alone names
// the image. CI restores images under this tag instead of reaching the mirrors.
const key = createHash("sha256").update(dockerfile).digest("hex").slice(0, 16);
export const fixtureTargets = Object.freeze(["builder", "deb", "rpm"]);
/** Waits before the second and third build attempts. */
export const buildRetryDelaysMs = Object.freeze([30_000, 90_000]);

export function fixtureTag(target) {
  return `mdbase-linux-packages-fixture:${target}-${key}`;
}

function docker(args) {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

function localImage(tag) {
  try {
    return execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", tag],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

/** The snapshot mirrors are slow and sometimes answer 5xx for minutes; apt's own
 * retries cover seconds. A failed build is retried whole, twice, with backoff.
 * BuildKit keeps the stages that already succeeded. */
function build(target, tag, { wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), run = docker } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return run(["build", "--quiet", "--target", target, "--tag", tag, context]);
    } catch (error) {
      const delay = buildRetryDelaysMs[attempt];
      if (delay === undefined) throw error;
      console.warn(`Linux package fixture ${target} failed to build; retrying in ${delay / 1000} s.`);
      wait(delay);
    }
  }
}
export { build as buildFixtureForTest };

// Return the immutable image ID so simultaneous suites cannot retag it under us.
export function fixtureImage(target) {
  const tag = fixtureTag(target);
  return localImage(tag) ?? build(target, tag);
}

// `node image.mjs --save <file>` writes every fixture image for the CI cache.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [flag, file] = process.argv.slice(2);
  if (flag !== "--save" || !file) {
    console.error("usage: node image.mjs --save <file>");
    process.exit(2);
  }
  for (const target of fixtureTargets) fixtureImage(target);
  docker(["save", "--output", file, ...fixtureTargets.map(fixtureTag)]);
}
