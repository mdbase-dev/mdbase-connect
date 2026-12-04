import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readProductionRelease } from "../verify-client-publication.mjs";
import { gh, repository } from "./continuous-client-release.mjs";

const ops = "mdbase-dev/mdbase-cloud-ops";
const names = ["cd-staging-state", "cd-staging-state-retry"];

function verifyProducer(artifact, run) {
  assert(names.includes(artifact.name));
  assert.equal(artifact.expired, false);
  assert.equal(run.repository.full_name, ops);
  assert.equal(run.head_repository.full_name, ops);
  assert.equal(run.path, ".github/workflows/server-cd.yml");
  assert.equal(run.head_branch, "main");
  assert(["schedule", "workflow_dispatch"].includes(run.event));
  // Server CD requires a fresh dispatch for retries. Both CD cycles belong
  // to this first attempt; the later production jobs can finish independently.
  assert.equal(run.run_attempt, 1);
  assert.equal(artifact.workflow_run.id, run.id);
  assert.equal(artifact.workflow_run.head_sha, run.head_sha);
}

export function stagingCommit(artifact, run, context, lockBytes, acceptance, gates) {
  verifyProducer(artifact, run);
  const lock = JSON.parse(lockBytes);
  assert.equal(context.schema_version, 1);
  assert.equal(context.run_id, String(run.id));
  assert.equal(context.ops_commit, run.head_sha);
  assert.equal(context.baseline_verified, "passed");
  const candidate = context.candidate;
  assert.match(candidate.commit, /^[a-f0-9]{40}$/);
  assert.match(candidate.image_commit, /^[a-f0-9]{40}$/);
  assert.equal(candidate.release, `main-${candidate.commit.slice(0, 12)}`);
  assert.equal(lock.schemaVersion, 1);
  assert.equal(lock.product.repository, repository);
  assert.equal(lock.product.commit, candidate.commit);
  assert.equal(lock.product.imageCommit, candidate.image_commit);
  assert.equal(lock.release, candidate.release);
  assert.equal(acceptance.kind, "staging-candidate-acceptance");
  assert.equal(acceptance.schema_version, 2);
  assert.equal(acceptance.qualified_ops_commit, context.ops_commit);
  assert.equal(acceptance.product_commit, candidate.commit);
  assert.equal(acceptance.release, candidate.release);
  assert.equal(acceptance.locks.staging_sha256, createHash("sha256").update(lockBytes).digest("hex"));
  assert.equal(gates.candidate, candidate.commit);
  assert.equal(gates.release, candidate.release);
  assert.equal(gates.verdict, "promote");
  assert(gates.rules.length && gates.rules.every(rule => rule.result === "pass"));
  return candidate.commit;
}

function readArtifact(artifact, discover = false) {
  const run = JSON.parse(gh("api", `repos/${ops}/actions/runs/${artifact.workflow_run.id}`));
  verifyProducer(artifact, run);
  const bytes = execFileSync("gh", ["api", `repos/${ops}/actions/artifacts/${artifact.id}/zip`],
    { maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(`sha256:${createHash("sha256").update(bytes).digest("hex")}`, artifact.digest);
  const directory = mkdtempSync(join(tmpdir(), "npm-staging-"));
  try {
    const path = join(directory, "cd.zip");
    writeFileSync(path, bytes);
    const read = member => execFileSync("unzip", ["-p", path, member], { stdio: "pipe" });
    const gates = JSON.parse(read(".artifacts/cd/gates.json"));
    if (discover && gates.verdict === "defer") return null;
    const commit = stagingCommit(artifact, run, JSON.parse(read(".artifacts/cd/context.json")),
      read(".artifacts/cd/staging.lock.json"), JSON.parse(read("release/staging-acceptance.json")), gates);
    return { commit, artifact: artifact.id, digest: artifact.digest, run: run.id, attempt: run.run_attempt };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function stagingQualification(artifactId) {
  assert.match(String(artifactId), /^[1-9][0-9]*$/);
  const artifact = JSON.parse(gh("api", `repos/${ops}/actions/artifacts/${artifactId}`));
  assert.equal(String(artifact.id), String(artifactId));
  return readArtifact(artifact);
}


// Only this job can read the private CD artifacts. Export the public product
// identities and evidence digests; never upload the Ops files themselves.
export function retainedQualifications(production) {
  const found = new Map();
  const inventories = names.map(name => JSON.parse(gh("api", "--paginate", "--slurp",
    `repos/${ops}/actions/artifacts?name=${name}&per_page=100`)).flatMap(page => page.artifacts));
  const artifacts = inventories.flat().filter(item => !item.expired && item.workflow_run?.head_branch === "main")
    .sort((a, b) => b.id - a.id);
  for (const artifact of artifacts) {
    const proof = readArtifact(artifact, true);
    if (proof && !found.has(proof.commit)) found.set(proof.commit, proof);
    if (found.has(production)) break;
  }
  return [...found.values()];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [output, artifactId] = process.argv.slice(2);
  const proofs = artifactId ? [stagingQualification(artifactId)] : retainedQualifications((await readProductionRelease()).sha);
  writeFileSync(output, JSON.stringify(proofs) + "\n", { flag: "wx" });
}
