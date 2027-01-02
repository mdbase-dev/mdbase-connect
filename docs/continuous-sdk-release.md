# Continuous npm publication

The six packages in the [npm release line](npm-release-line.md) share one version and source commit. A shipped input change to one member selects the full set. The planner reads verified registry baselines and protected reservations before allocating the next patch or pre-1.0 breaking minor. Desktop shares the stable tag namespace and ignores RCs when computing its next stable version.

## Which repin changes can trigger publication?

For an Editor SDK repin, check `apps/editor/package.json`, the SDK archive and receipts in `apps/editor/vendor/`, the consumer manifests and `pnpm-lock.yaml`. The planner compares the dependencies that each published package actually resolves. A lockfile change confined to the Editor leaves those inputs unchanged. Check `packages/app-ui/package.json` separately because its development dependency also uses the vendored SDK.

In `pnpm-workspace.yaml`, check both exact pins under `minimumReleaseAgeExclude`. The [planner](../scripts/continuous-sdk-release.mjs) ignores a change confined to the exact `@mdbase-dev/ui` exemption. Changing the `@mdbase-dev/connect-protocol` exemption or an override counts as a workspace input change. Either that change or a change to the shared UI's SDK dependency can select all six packages.

## Qualification

The main run of `publish-npm.yml` reads the retained staging artifact from Cloud Ops Server CD. The evidence identifies the exact product and image commits, release lock, accepted gates, Ops workflow and first run attempt. The reserved product commit also needs full Server CI and successful Runtime CI. Each tag run verifies the bound artifact again. The release automation app needs read access to Actions in `mdbase-dev/mdbase-cloud-ops` for that step.

On `vV-rc.K`, the build job takes the qualified workspace packages and builds all three SDK variants against the qualified protocol package. It verifies the embedded public trust, WASM pins, cold installs and exact dependency versions. The receipt identifies the commit, protected tag, six tarball integrities and six payload digests. The publisher attests the receipt and releases the packages under the staging dist-tag.

On `vV`, the publisher reconstructs the receipt from the six RC tarballs with verified npm provenance, verifies the receipt attestation, stamps the stable version and verifies the six payload digests before publishing. Promotion runs no package lifecycle scripts or compiler. The canonical production services must identify the reserved commit before each stable publish.

## Recovery and status

- If production reaches a commit before it has a complete RC, the planner reports `missing-qualified-rc` and reserves or resumes the RC on the same staging-qualified commit. A subsequent tick promotes it.
- If a stable publish is interrupted, the same reservation and RC govern the retry. Existing stable archives must match their candidate payloads. Only missing names are published.
- When production moves during promotion, the job records `production-moved`, the old and new commits, the version and the names already published. This finding completes the job successfully. The next tick selects the new production commit and converges all six names. The old version remains individually addressable.
- The run summary carries the decision. The dashboard reads the `npm-release-status` artifact for live outcomes and release-owner findings. Publishers serialize tag runs. Consumers repin only after all six versions and their provenance verify.
- Set `SDK_RELEASE_STOPPED=true` to stop new work. Disable the workflow to stop an in-flight publication at the next package check. An actual failed publisher mutation retains the existing release-owner reconciliation and `NPM_RELEASE_ACKNOWLEDGED_RUN` procedure. An ordinary production change needs no acknowledgement.

Manual main dispatches default to dry-run. Live tag reservations come from the planner. Historical stable packages retain their original provenance identity, including the former SDK workflow. For each stable version the workflow also creates `sdk-vV` with `sdk-staging.tgz`, `sdk-lab.tgz` and both Sigstore bundles. The archives are the prepared stable npm bytes. The publisher verifies the visible assets or publishes the complete draft before the first npm `latest` write. A retry authenticates the retained bundles and checks both archive digests. Keep these assets until the last consumer of the signed release URLs has migrated.

## Supervised activation window

Keep the cutover PR in draft while the existing publishers deliver 0.5.0 for #2294 and #2286 and its consumers qualify their pins. Merging this PR switches the publisher. The release supervisor opens the cutover window only after reviewing the stable archive compatibility check, the Ops monitor and the repin selection that admits a new publisher only for migrated repositories. Parked apps continue to select releases supported by their existing signer and archive checks. Historical pinned builds and rollbacks use their original source, workflow identity and assets.

The supervisor verifies the old publishers have drained and schedules the merge with Callum. Callum performs the following preactivation steps last. Once he confirms all six bindings and 2FA, the supervisor merges, observes the first real RC and stable set and verifies the tags and signed assets before allowing a consumer repin.

## NEEDS CALLUM — npm cutover

Callum performs the registry steps as an npm organization admin. Keep the publisher stopped during setup. Complete the activation checks with the release supervisor.

- [ ] Verify the qualified originals. From the Connect checkout, run the commands below in Bash. Both attestation bundles must verify. Each archive must contain the expected SDK name, version, source commit, environment and reviewed trust digest.

```bash
set -euo pipefail
repo=mdbase-dev/mdbase-connect
# Use the version and full production SHA approved at the end of the legacy release.
: "${LEGACY_SDK_VERSION:?Set to the final qualified legacy SDK version}"
: "${LEGACY_SDK_COMMIT:?Set to its supervisor-verified production commit}"
commit=$LEGACY_SDK_COMMIT
[[ "$LEGACY_SDK_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$commit" =~ ^[0-9a-f]{40}$ ]]
[[ "$(npm view @mdbase-dev/sdk dist-tags.latest --registry https://registry.npmjs.org)" == "$LEGACY_SDK_VERSION" ]]
work=$(mktemp -d "$HOME/w/npm-cutover.XXXXXXXX")
gh release download "sdk-v$LEGACY_SDK_VERSION" --repo "$repo" --pattern 'sdk-*.tgz*' --dir "$work"
for tier in staging lab; do
  archive="$work/sdk-$tier.tgz"
  gh attestation verify "$archive" --bundle "$archive.sigstore.json" --repo "$repo" \
    --signer-workflow "$repo/.github/workflows/publish-sdk-npm.yml" \
    --source-ref "refs/tags/v$LEGACY_SDK_VERSION" --source-digest "$commit" --deny-self-hosted-runners
  name="@mdbase-dev/sdk-$tier"
  tar -xOf "$archive" package/package.json |
    jq -e --arg name "$name" --arg version "$LEGACY_SDK_VERSION" '.name == $name and .version == $version'
  expected=$(jq -er --arg tier "$tier" '.sdkPublication.environments[$tier].sha256' config/release-components.json)
  tar -xOf "$archive" package/dist/native/provenance.json |
    jq -e --arg commit "$commit" --arg tier "$tier" --arg hash "$expected" \
      '.commit == $commit and .environment == $tier and .trust.sha256 == $hash'
done
```

- [ ] Confirm **both** package names return HTTP 404 on public npm before publishing either placeholder. A network error or any other response stops the cutover.

```bash
registry=https://registry.npmjs.org
for tier in staging lab; do
  code=$(curl -sS -o /dev/null -w '%{http_code}' "$registry/@mdbase-dev%2fsdk-$tier")
  [[ "$code" == 404 ]]
done
```

- [ ] Publish a manifest-only `0.0.0-bootstrap.0` for each new name. Inspect the actual dist-tags immediately and deprecate the placeholder. On a new name, `latest` can point at the placeholder even with `--tag bootstrap`. Exact consumer pins remain on qualified releases. Use fresh directories separate from the downloaded archives.

```bash
for tier in staging lab; do
  name="@mdbase-dev/sdk-$tier"
  dir="$work/placeholder-$tier"
  mkdir "$dir"
  jq -n --arg name "$name" '{
    name:$name, version:"0.0.0-bootstrap.0",
    description:"Placeholder for the first qualified mdbase SDK release",
    repository:{type:"git",url:"git+https://github.com/mdbase-dev/mdbase-connect.git"}
  }' > "$dir/package.json"
  (cd "$dir" && npm pack --dry-run --ignore-scripts --json |
    jq -e '.[0].files | map(.path) == ["package.json"]')
  (cd "$dir" && npm publish --registry "$registry" --ignore-scripts --access public --tag bootstrap)
  npm dist-tag ls "$name" --registry "$registry"
  npm deprecate "$name@0.0.0-bootstrap.0" "placeholder: first release pending" --registry "$registry"
done
```

- [ ] Inspect `npm dist-tag ls @mdbase-dev/sdk`. If `next` still points to `0.1.0-beta.154`, run `npm dist-tag rm @mdbase-dev/sdk next --registry https://registry.npmjs.org` and verify the resulting tag list. If another release now owns `next`, reconcile it with the supervisor first.
- [ ] **Callum configures trusted publishing for both new names and checks the other four.** In each package's npm Settings → Trusted publishing, select GitHub Actions, organization `mdbase-dev`, repository `mdbase-connect`, workflow filename `publish-npm.yml`, and environment `npm`. Permit direct `npm publish`. Match the existing packages' publishing-access and 2FA setting on both new names. Confirm all six bindings before the supervisor activates the publisher. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
- [ ] After the workflow publishes the first real RC and stable set using OIDC, run `npm dist-tag ls` for each of the six names. Verify `staging` equals the qualified RC and `latest` equals its real production version, including on both new names. Match them to the release-status receipt before enabling the first app repin.
