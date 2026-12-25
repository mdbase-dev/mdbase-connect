import { spawnSync } from "node:child_process";
import { resolve, dirname, basename } from "node:path";

import { debFixtureImage, fixtureImage } from "./image.mjs";

// Run package-manager operations only inside disposable containers, never on the host.
// Optional previous packages exercise a real upgrade, in addition to fresh install.
const [deb, rpm, previousDeb, previousRpm] = process.argv.slice(2);
if (!deb || !rpm || Boolean(previousDeb) !== Boolean(previousRpm)) {
  throw new Error("Usage: node apps/desktop/test/linux-packages/verify.mjs current.deb current.rpm [previous.deb previous.rpm]");
}

for (const [format, artifact, previous] of [
  ["deb", deb, previousDeb],
  ["rpm", rpm, previousRpm]
]) {
  const mounts = ["--volume", `${dirname(resolve(artifact))}:/packages:ro`];
  if (previous) mounts.push("--volume", `${dirname(resolve(previous))}:/previous:ro`);
  const install = format === "deb"
    ? 'apt-get install -y --no-install-recommends "$package"'
    : 'dnf install -y --setopt=install_weak_deps=False "$package"';
  const reinstall = format === "deb"
    ? 'apt-get install -y --no-install-recommends --reinstall "$package"'
    : 'dnf reinstall -y --setopt=install_weak_deps=False "$package"';
  const remove = format === "deb"
    ? "apt-get purge -y mdbase-connect"
    : "dnf remove -y mdbase-connect";
  const owner = format === "deb"
    ? "dpkg-query -S /usr/bin/mdbase | grep '^mdbase-connect:'"
    : "test \"$(rpm -qf --qf '%{NAME}' /usr/bin/mdbase)\" = mdbase-connect";
  const script = `
set -eux
export DEBIAN_FRONTEND=noninteractive
package="$1"
${format === "rpm" ? `# Bundled native binaries must not own global links that collide with other apps.
rpm -qpl "$package" > /tmp/package-files
if grep -E '^/usr/lib/\\.build-id(/|$)' /tmp/package-files; then
  echo "RPM must not contain global build-ID links" >&2
  exit 1
fi` : ""}
check() {
  # Fedora merges /usr/sbin into /usr/bin, so PATH may report either spelling.
  test "$(readlink -f "$(command -v mdbase)")" = /usr/lib/mdbase-connect/resources/mdbase-next/mdbase
  test "$(readlink -f /usr/bin/mdbase)" = /usr/lib/mdbase-connect/resources/mdbase-next/mdbase
  test "$(readlink -f /usr/bin/mdbase-connect)" = /usr/lib/mdbase-connect/mdbase-connect
  ${owner}
  # Exercise the CLI as an ordinary user, without starting a daemon or touching collections.
  su -s /bin/sh nobody -c 'mdbase --version && mdbase --help'
  test "$(mdbase --version)" = "$(/usr/lib/mdbase-connect/resources/mdbase-next/mdbase --version)"
  test "$(mdbase --version)" = "$expected_version"
}
${install}
expected_version="$(mdbase --version)"
check
${reinstall}
check
${remove}
test ! -e /usr/bin/mdbase && test ! -L /usr/bin/mdbase
${previous ? `package="$2"
${install}
package="$1"
${install}
check
${remove}
test ! -e /usr/bin/mdbase && test ! -L /usr/bin/mdbase` : ""}
`;
  // The deb image already holds these packages' dependencies, so its lifecycle runs
  // offline; dnf still resolves the rpm's dependencies from Fedora's GA tree.
  const image = format === "deb"
    ? ["--network", "none", debFixtureImage([artifact, previous].filter(Boolean))]
    : [fixtureImage(format)];
  const result = spawnSync("docker", [
    "run", "--rm", ...mounts, ...image, "sh", "-c", script, "verify-linux-packages",
    `/packages/${basename(artifact)}`,
    ...(previous ? [`/previous/${basename(previous)}`] : [])
  ], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${format} package verification failed (${result.status})`);
  console.log(`${format}: install, reinstall, ${previous ? "upgrade, " : ""}ownership, non-root CLI, and removal passed.`);
}
