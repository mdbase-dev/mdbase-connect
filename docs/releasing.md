# Release checklist

mdbase connect desktop bundles contain the Electron client and the matching
mdbase daemon/CLI (the mdbn-daemon built from `runtime/`). A release is one
tested unit; mixing desktop and daemon versions is unsupported.

Releases use plain semver from `0.1.0`; the earlier `0.1.0-beta.N` line is
closed. Release tag updates and deletions are blocked, and newly
published GitHub releases lock their assets under the
[release integrity protections](release-contract.md#release-tag-and-asset-integrity). Production and managed test
deployments promote the signed server image digests built from the exact tag
commit and never build from a tag, release branch, or Render.

## Prepare release metadata

Release versions are plain semver allocated by continuous release (see
[Contributing](../CONTRIBUTING.md#release-versions)); there is no manual
version-preparation step and source manifests are never bumped by hand.

## Local package verification

The dependency audit runs daily and on main. Pull requests and merge groups
check the candidate lockfile against the latest main advisory dataset. Only package advisories newly introduced relative to the base can block.
They must be high or critical and published more than seven days ago. Use `pnpm audit:dependencies` for an on-demand registry check.

From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm version:check
pnpm check:release-readiness
pnpm check:changelog
pnpm check:generated
pnpm check:architecture
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
pnpm build
pnpm typecheck
pnpm test
pnpm package:audit
pnpm test:browser-storage
pnpm test:accessibility
pnpm e2e
pnpm e2e:container
pnpm e2e:relay
pnpm e2e:provider
MDBN_DAEMON_BIN=<absolute path to a release build of runtime/ mdbase> \
  pnpm --filter @mdbase/connect-desktop package
```

The package command stages that daemon build as `Resources/mdbase-next/`
(`mdbase` plus a `VERSION` file from its `--version`; set `MDBN_DAEMON_VERSION`
to require an exact version), creates the platform Electron bundle, and verifies
that `app.asar` and the bundled daemon are present, that the daemon reports its
`VERSION`, and that the old connector binary is not shipped.

The release workflow builds the daemon from [`runtime/`](../runtime/) in this
repository on each platform runner:
`cargo build --release --locked -p mdbn-daemon --bin mdbase` with
`MDBN_RELEASE_VERSION` set to the app version, after
`runtime/scripts/check-release-features.sh` confirms that no test-only feature
reaches the shipped package. On macOS the app's signing covers the nested
`Resources/mdbase-next/mdbase`, and the workflow requires that binary to carry
the app's Team ID.

The release workflow also smoke-tests that exact native executable's CLI and
foreground-daemon entry points, then publishes it as a standalone headless
archive with the same tag-bound provenance and checksums.
Run the packaged application once with a fresh user-data directory and complete
pairing, collection registration, encrypted application authorization, one write,
pause/resume, and revocation.

Beta builds may proceed with the external risks recorded as `required` in
`config/release-readiness.json`. They remain visible in every CI run. A stable
release is different: the Desktop Release workflow automatically invokes
`pnpm check:release-readiness -- --stable`, which fails until every gate is
`complete` and includes a durable evidence reference. The required decision,
operational drill, or publisher control must actually have happened; changing
the status without evidence is itself rejected. The encrypted backup and
restore drill and platform signing and notarization gates were retired on
2026-11-17 by the release owner as stale requirements, without being completed.

## Signing and publication

### Continuous SDK publication

For existing SDK/workspace npm packages, use
[continuous SDK publication](continuous-sdk-release.md). Qualified changes on
main publish with CI-computed versions; manual main dispatches default to dry
run. This supersedes the historical npm tag-ref/`production_verified_commit`
steps below, not the server image or other client procedures. The reviewed
prebuilt runtime archive workflow is unchanged. No version PR or operator tag
is needed for these SDK publications.

### First publication of a new npm package

npm trusted publishing cannot create a package. Before publishing a release that
adds a public package, a scope owner must bootstrap that package once:

1. Run the full local package verification above and pack the package from the
   exact reviewed commit.
2. For an enabled semantic-v2 candidate, first complete the production verification
   and exact-candidate guard described in [the release contract](release-contract.md#public-client-release-publication);
   bootstrap publication is also public and must not precede enablement.
   Authenticate interactively with `npm login` and publish that audited tarball
   with `npm publish <tarball> --access public --tag latest`.
3. Configure `publish-npm.yml` in `mdbase-dev/mdbase-connect` as the package's
   GitHub Actions trusted publisher, restricted to the `npm` environment and
   the `npm publish` operation.
4. Run `pnpm check:npm-bootstrap` before dispatching client publication.

The publication workflow runs the same check before publishing anything. This keeps a
missing first-time bootstrap from leaving a release partially published. All
subsequent publications use short-lived GitHub OIDC credentials and provenance;
do not add a long-lived npm publication token to the repository.

Canonical public artifacts use each platform's trust channel:

- macOS: Developer ID signing and Apple notarization;
- Windows: Microsoft Store AppX packaging, certification, and Store signing;
- Linux: repository/package signatures for the chosen distribution channel.

GitHub releases may additionally contain Windows Squirrel and portable builds
whose filenames contain `UNSIGNED`. They are preview artifacts, not the
canonical Windows installation channel. Windows will show Unknown Publisher or
SmartScreen warnings for them. Checksums and GitHub OIDC-backed Sigstore bundles
prove which workflow produced the files, but do not provide Authenticode trust.
The standalone Windows headless archive follows the same `UNSIGNED` rule until
an Authenticode publisher path is configured.

Before company-backed publisher accounts are available, beta releases may also
contain macOS DMG and ZIP files whose names contain `UNSIGNED`. They are neither
Developer ID signed nor notarized and require a manual Gatekeeper override.
Their bundled warning, checksums, and Sigstore bundles describe the exact
trust boundary.

Standalone macOS headless archives use the `mdbase` executable copied from the
packaged application. A trusted archive is published only when that nested
binary passes strict code-signature verification; otherwise its filename
contains `UNSIGNED`. Linux headless archives are native release binaries with
workflow identity, checksums, and Sigstore bundles. See
[`headless.md`](headless.md) for the installation and daemon lifecycle.

The `Desktop Release` workflow builds, verifies, signs, and publishes the
installers through the [continuous desktop procedure](continuous-desktop-release.md),
using qualified main and an automatically reserved tag. All assets are uploaded
to a draft before publication at 100% rollout; immutable releases remain enabled.
To enable trusted macOS output, configure these
secrets in the `desktop-release` GitHub Actions environment:

- `MACOS_CERTIFICATE_P12_BASE64`: base64-encoded Developer ID Application
  certificate and private key in PKCS#12 format;
- `MACOS_CERTIFICATE_PASSWORD`: password for that PKCS#12 file;
- `APPLE_API_KEY_P8_BASE64`: base64-encoded App Store Connect API key;
- `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`: API key identifiers used for
  notarization.

Reserve `mdbase connect` in Partner Center, then copy the following non-secret
values from **Product identity** into variables on the same GitHub environment
to additionally build a Store-submission package:

- `WINDOWS_STORE_IDENTITY_NAME`: the exact package Identity/Name;
- `WINDOWS_STORE_PUBLISHER`: the exact package Identity/Publisher;
- `WINDOWS_STORE_PUBLISHER_DISPLAY_NAME`: the exact publisher display name.
- `WINDOWS_STORE_PRODUCT_ID`: the Store product ID used by the desktop's update
  action.

When those values are present, the Windows job creates a Store-submission AppX
whose manifest is checked against them. The workflow uses
`1.0.<GitHub run number>.0` as the
monotonically increasing Store package version; the fourth component remains
zero as required by the Store. The AppX is retained as the
`windows-store-submission` Actions artifact and is deliberately excluded from
the GitHub release. Upload it to the matching Partner Center submission. The
Store replaces its build-time development signature with Microsoft's
certificate after certification.

Follow [Microsoft Store distribution](windows-store.md) for the reserved
product identity and first publication. `WINDOWS_STORE_LIVE=true` separately
enables the Store link in future signed update feeds; packaging alone never
claims the listing is live.

Before creating a release tag, require Server CI and `Publish Server Images` to
pass for the main commit that will be tagged. That publisher builds each managed
`linux/amd64` image once, attaches BuildKit SBOM and provenance attestations,
and adds a keyless signature plus an mdbase release attestation that binds the
component and source commit. Operations promotes those exact digests to staging
and production; tag creation never rebuilds them.

Before deploying the Connect server to production with billing enabled, confirm
that `MDBASE_CONNECT_STRIPE_SECRET_KEY` is a live-mode Stripe key.

Release tags are reserved only by the continuous release coordinators; never
create one by hand.

Creating the tag does not publish clients. Complete guarded production promotion
and independent exact-service verification before dispatching any client workflow.
Follow the [post-production publication transition](release-contract.md#public-client-release-publication):
select the existing tag as the workflow ref and supply the exact full
`production_verified_commit` SHA for the legacy npm publisher. Desktop no longer
uses this sequence or input; use [continuous desktop releases](continuous-desktop-release.md).
The Editor
uses ops-dispatched continuous deployment on main with an immutable main-ancestor
source SHA, authenticated SDK intake and verified production rollback (see
[Editor publication](release-contract.md#editor-publication)). Reader is
excluded from this rollout.

The automatic tag dispatch starts the full desktop build. The four platform
builders and the publish job enter `desktop-release`, so its signing secrets
and branch protections apply to both build and publication. The publisher
checks live production evidence after the build,
and creates the GitHub release and signed update feed. The website notification
runs only after successful publication. An unfinished automatic tag stops the
line for owner reconciliation; it is not retried automatically. A tag push or
a bare manual confirmation cannot authorize publication.

When platform publisher configuration is wholly absent, the workflow publishes
only explicitly labelled preview artifacts for that platform. Partially
configured Apple signing material or Partner Center identity values fail the
build. Fully configured trusted paths remain fail-closed when macOS
notarization, signature verification, or Store package identity checks fail.
The workflow also verifies that GitHub preview executables are unsigned before
labeling and publishing them. Every downloadable artifact receives a keyless
Sigstore bundle tied to the workflow's GitHub OIDC identity plus a checksum.
The publish job creates a strict manifest from those exact artifacts, signs it
with the same tag-bound workflow identity, verifies it, and only then creates
the draft GitHub release. After all assets are uploaded, the final compatibility
and stop checks must pass before that complete draft is published.

The continuous desktop policy replaces `UPDATE_ROLLOUT_PERCENTAGE` with fixed
100% rollout and a stop switch. It never widens or replaces published release
assets and leaves repository immutable releases enabled.
Set `UPDATE_BLOCKED_VERSIONS` to a
comma-separated list of exact versions only when a higher recovery release
must bypass rollout for affected installations. Both values are captured in
the signed manifest and require a new immutable tag to change. Every published
version below `config/desktop-update-minimum.json` is added to the blocked list
automatically; raise it only when older apps must not keep running.

Before publishing a version, record the exact `mdbase-rs` revision, run the
local protocol-1, relay, sync, and production-provider end-to-end suites,
retain checksums for every artifact, verify upgrade and clean-install paths,
and publish the supported protocol and schema versions. Exercise the
interruption and recovery matrix in
[`desktop-updates.md`](desktop-updates.md) before raising rollout above zero.
After deployment,
verify the deployed revision and protocol-1 browser authorization path against
the actual release environment. Do not use a differently versioned oracle as a
release gate.
