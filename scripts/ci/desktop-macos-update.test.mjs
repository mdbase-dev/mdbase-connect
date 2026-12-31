import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { plan, releaseTag, updatePair, waitForUpdate } from "./desktop-macos-update.mjs";

const signedVersion = (version) => ({
  tag_name: `v${version}`,
  assets: ["arm64", "x64"].flatMap((arch) => [
    `mdbase-connect-${version}-macos-${arch}.dmg`,
    `mdbase-connect-${version}-macos-${arch}.zip`
  ]).map((name) => ({ name }))
});
const signed = (number) => signedVersion(`0.1.0-beta.${number}`);
const unsigned = (number) => {
  const version = `0.1.0-beta.${number}`;
  return {
    tag_name: `v${version}`,
    assets: [`mdbase-connect-${version}-macos-arm64-UNSIGNED.dmg`, `mdbase-connect-${version}-macos-arm64-UNSIGNED.zip`]
      .map((name) => ({ name }))
  };
};
const releases = [signed(208), signed(190), signed(185)];
const pair = (overrides = {}) => updatePair({ releases, arch: "arm64", ...overrides });

test("by default the previous release updates to the newest", () => {
  assert.deepEqual(pair(), { from: "v0.1.0-beta.190", to: "v0.1.0-beta.208", dmg: "mdbase-connect-0.1.0-beta.190-macos-arm64.dmg" });
  assert.equal(pair({ arch: "x64" }).dmg, "mdbase-connect-0.1.0-beta.190-macos-x64.dmg");
});

test("the first stable release is tested from the last beta, whose updater takes stable releases", () => {
  // Beta installations from connect#1566 on also accept stable releases, so the
  // newest beta updates itself to 0.1.0; the next pair is two stable releases.
  assert.deepEqual(updatePair({ releases: [signedVersion("0.1.0"), signed(224), signed(219)], arch: "arm64" }),
    { from: "v0.1.0-beta.224", to: "v0.1.0", dmg: "mdbase-connect-0.1.0-beta.224-macos-arm64.dmg" });
  assert.deepEqual(updatePair({ releases: [signedVersion("0.1.1"), signedVersion("0.1.0"), signed(224)], arch: "x64" }),
    { from: "v0.1.0", to: "v0.1.1", dmg: "mdbase-connect-0.1.0-macos-x64.dmg" });
  assert.equal(releaseTag("0.2.0"), "v0.2.0");
});

test("a dispatch chooses an older release, with or without the v", () => {
  assert.equal(pair({ from: "0.1.0-beta.185" }).from, "v0.1.0-beta.185");
  assert.equal(pair({ from: "v0.1.0-beta.185", to: "0.1.0-beta.208" }).from, "v0.1.0-beta.185");
  assert.equal(releaseTag(" "), undefined);
  assert.throws(() => releaseTag("beta.190"), /Not a release version/);
});

test("the target must be the newest release, because the app always updates to the newest", () => {
  assert.throws(() => pair({ to: "v0.1.0-beta.190" }), /not the newest desktop release \(v0\.1\.0-beta\.208\)/);
  assert.throws(() => pair({ to: "v0.1.0-beta.999" }), /not a published desktop release/);
});

test("the older release must be published and older", () => {
  assert.throws(() => pair({ from: "v0.1.0-beta.208" }), /not older than/);
  assert.throws(() => pair({ from: "v0.1.0-beta.1" }), /not a published desktop release/);
  assert.throws(() => updatePair({ releases: [signed(208)], arch: "arm64" }), /No desktop release was published before/);
  assert.throws(() => updatePair({ releases: [], arch: "arm64" }), /No desktop release has been published/);
});

test("an explicitly unsigned macOS preview on either side skips the test", () => {
  assert.match(updatePair({ releases: [unsigned(208), signed(190)], arch: "arm64" }).skip,
    /^v0\.1\.0-beta\.208 is an explicitly unsigned macOS preview\./);
  assert.match(updatePair({ releases: [signed(208), unsigned(190)], arch: "arm64" }).skip,
    /^v0\.1\.0-beta\.190 is an explicitly unsigned/);
  assert.match(updatePair({ releases: [unsigned(208), unsigned(190)], arch: "arm64" }).skip,
    /^v0\.1\.0-beta\.190 and v0\.1\.0-beta\.208 are explicitly unsigned macOS previews\./);
});

test("a release without any macOS build fails instead of skipping", () => {
  assert.throws(() => updatePair({ releases: [{ tag_name: "v0.1.0-beta.208", assets: [] }, signed(190)], arch: "arm64" }),
    /neither a signed nor an unsigned macOS arm64 zip/);
});

test("plan writes the pair or the skip reason for the workflow", () => {
  const output = join(mkdtempSync(join(tmpdir(), "macos-update-")), "output");
  plan({ ARCH: "arm64", TO: "v0.1.0-beta.208", GITHUB_OUTPUT: output }, releases);
  assert.equal(readFileSync(output, "utf8"),
    "skip=false\nfrom=v0.1.0-beta.190\nto=v0.1.0-beta.208\ndmg=mdbase-connect-0.1.0-beta.190-macos-arm64.dmg\n");
  const skipped = join(mkdtempSync(join(tmpdir(), "macos-update-")), "output");
  plan({ ARCH: "arm64", GITHUB_OUTPUT: skipped }, [unsigned(208), signed(190)]);
  assert.match(readFileSync(skipped, "utf8"), /^skip=true\nreason=v0\.1\.0-beta\.208 is an explicitly unsigned/);
});

test("general macOS update checks skip exclusive builds as both source and target", () => {
  const exclusive = number => ({ ...signed(number), assets: [{ name: "mdbase-connect-early-v1.json" }] });
  assert.deepEqual(pair({ releases: [exclusive(209), signed(208), exclusive(201), signed(190)] }), pair());
});

test("a deferred rollout invokes Check now once and still requires the planned version", async () => {
  const sent = [];
  const deferred = { phase: "deferred", can_check: true, target_version: "0.9.152" };
  const states = [deferred, deferred, { phase: "ready", target_version: "0.9.152" }];
  const older = { pid: process.pid, window: {
    evaluate: () => states.shift(),
    send: command => sent.push(command)
  } };
  await waitForUpdate(older, "0.9.152");
  states.push(deferred, { phase: "ready", target_version: "0.9.151" });
  await assert.rejects(waitForUpdate(older, "0.9.153"), /stopped: deferred/);
  await assert.rejects(waitForUpdate(older, "0.9.152"), /staged a different release/);
  assert.deepEqual(sent, ["window.mdbaseConnect.checkForUpdates()"]);
});
