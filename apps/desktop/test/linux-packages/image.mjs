import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Use the immutable build result itself so simultaneous suites cannot retag it.
export function fixtureImage(target) {
  const context = fileURLToPath(new URL(".", import.meta.url));
  return execFileSync("docker", ["build", "--quiet", "--target", target, context],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}
