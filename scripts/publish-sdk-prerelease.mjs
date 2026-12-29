// Compatibility assets for archive consumers. Remove with the last archive intake.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseVersion, repository } from "./lib/continuous-client-release.mjs";
import { sdkReleaseTag, verifySdkArchive } from "./lib/sdk-publication.mjs";

const hash = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex");

export async function ensureSdkRelease({ directory, version, commit, publication, token, readProduction,
  request = fetch, verifyBundle = verifyReleaseBundle }) {
  assert.match(version, releaseVersion);
  assert.match(commit, /^[a-f0-9]{40}$/);
  assert(token);
  const tag = sdkReleaseTag(publication, version);
  const files = new Map();
  for (const [tier, name] of Object.entries(publication.prerelease.assets)) {
    const path = join(directory, name);
    verifySdkArchive(path, tier, version, commit, publication);
    verifyBundle(path, path + ".sigstore.json", version, commit);
    files.set(name, readFileSync(path));
    files.set(name + ".sigstore.json", readFileSync(path + ".sigstore.json"));
  }
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28" };
  const api = async (path, method = "GET", body) => {
    const response = await request(`https://api.github.com/repos/${repository}/${path}`, {
      method, headers, redirect: "error", ...(body && { body: JSON.stringify(body) }),
    });
    if (method === "GET" && response.status === 404) return null;
    assert.equal(response.ok, true, `${method} ${path}: HTTP ${response.status}`);
    return response.json();
  };
  const refPath = "git/ref/tags/" + tag;
  let ref = await api(refPath);
  if (!ref) ref = await api("git/refs", "POST", { ref: "refs/tags/" + tag, sha: commit });
  assert.deepEqual([ref.object.type, ref.object.sha], ["commit", commit]);
  let release = await api("releases/tags/" + tag);
  if (!release) release = await api("releases", "POST", { tag_name: tag, target_commitish: commit,
    name: `SDK ${version}: staging and LAB`, draft: true, prerelease: false, make_latest: "false" });
  assert.equal(release.tag_name, tag);
  assert.equal(release.prerelease, false);
  assert(Number.isSafeInteger(release.id) && release.id > 0);
  assert(release.assets.every(asset => files.has(asset.name)), "Unexpected SDK release asset");
  for (const [name, bytes] of files) {
    const existing = release.assets.find(asset => asset.name === name);
    if (existing) {
      assert.equal(existing.state, "uploaded");
      if (name.endsWith(".sigstore.json")) {
        // A rerun signs the same tarball again. Authenticate the retained bundle.
        assert(Number.isSafeInteger(existing.id) && existing.id > 0);
        const response = await request(`https://api.github.com/repos/${repository}/releases/assets/${existing.id}`,
          { headers: { ...headers, Accept: "application/octet-stream" } });
        assert(response.ok);
        const bundle = Buffer.from(await response.arrayBuffer());
        assert.equal(hash(bundle), existing.digest);
        // gh attestation verify only accepts .json or .jsonl bundle files.
        const file = join(directory, name.slice(0, -".json".length) + ".retained.json");
        writeFileSync(file, bundle);
        verifyBundle(join(directory, name.slice(0, -".sigstore.json".length)), file, version, commit);
      } else {
        assert.equal(existing.digest, hash(bytes), "Retained SDK archive differs from the promoted bytes");
      }
      continue;
    }
    assert.equal(release.draft, true, "An immutable SDK release is incomplete");
    const uploaded = await request(`https://uploads.github.com/repos/${repository}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`,
      { method: "POST", headers: { ...headers, "Content-Type": "application/octet-stream" }, body: bytes, redirect: "error" });
    assert.equal(uploaded.status, 201);
    const asset = await uploaded.json();
    assert.deepEqual([asset.name, asset.state, asset.digest], [name, "uploaded", hash(bytes)]);
  }
  if (release.draft) {
    assert.equal((await api(refPath)).object.sha, commit);
    const production = await readProduction();
    if (production !== commit) return production;
    const visible = await api(`releases/${release.id}`, "PATCH", { draft: false, make_latest: "false" });
    assert.deepEqual([visible.tag_name, visible.draft, visible.prerelease], [tag, false, false]);
  }
  return commit;
}

function verifyReleaseBundle(path, bundle, version, commit) {
  execFileSync("gh", ["attestation", "verify", path, "--bundle", bundle, "--repo", repository,
    "--deny-self-hosted-runners", "--signer-workflow", repository + "/.github/workflows/publish-npm.yml",
    "--source-ref", "refs/tags/v" + version, "--source-digest", commit], { stdio: "inherit" });
}
