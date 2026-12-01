# Source-built SDK publication

The continuous npm publisher builds three SDK packages from one WASM and one qualified product commit. Production uses `@mdbase-dev/sdk`, staging uses `@mdbase-dev/sdk-staging`, and release LAB uses `@mdbase-dev/sdk-lab`. Each name embeds only its own reviewed environment. The package version is shared with UI, translations and protocol. See [continuous npm publication](continuous-sdk-release.md).

The source-reviewed `sdkPublication` inventory in
`config/release-components.json` selects the exact asset digest, length,
environment, CP/log origins and original source. CI never accepts an asset,
trust file, verifier, roots, origin or build-receipt override as an input.
Production retains beta.141's 840-byte asset, SHA-256
`7912e40838213e60b65848350d319a48019021317b112e3326429b250f0133d7`.
The trust release's original commit is distinct from the SDK producer commit.

CI compiles `mdbn-trust` from the checked-out source and reuses the existing
`buildAppTrust` generator, including certificate verification and its current
clock. There is no expiry override, duplicated cryptographic implementation,
fallback, discovery, mutable root array or runtime environment selector. Each
package contains one generated `appReleaseTrust()` literal; returned byte
buffers are fresh, so caller mutation cannot change subsequent trust. Its
arguments cannot provide trust. The existing application entry and Worker
both use that SDK-owned literal; the existing `selectAppEnvironment` refuses
a production declaration paired with staging/LAB release metadata.

This is not a claim that JavaScript can defend against an app deliberately
replacing its entire dependency or rewriting its bundle. Production publishers
must admit only the production package name, exact version, frozen-lock SRI and
verified npm provenance. Editor retains a committed original archive plus
repin-generated metadata, authenticated against that exact npm version; this is
not an arbitrary tarball override. Reject unverified aliases, URLs/archives,
linked/workspace SDKs, patched source and installed-member drift.

## Editor consumption and deployment

Editor uses its ordinary manifest, matching `vendor/sdk-production-*.json`
metadata/facts and frozen lock as its SDK pin. The central ops repin writes
those inputs and must not preserve publisher fixtures or separate native
approvals. The guard discovers the matching metadata from the manifest, checks
its bytes against the committed archive and npm, verifies npm provenance, and
compares all installed members before execution. UI version/integrity comes
only from the manifest and lock; protocol uses its committed file pin.

Staging derives the same SDK version's exact `sdk-staging.tgz` and bundle URL,
checks both release digests, and verifies the repository, publication workflow,
producer ref and commit with `gh attestation verify`. Its unprivileged frozen
install substitutes only that authenticated SDK and integrity. The packaged
trust hash must match the release-components contract and the protected
`EDITOR_TRUST_ASSET_SHA256` for the target. Repins never change that variable.

The ops server pipeline dispatches Editor on main with an immutable source SHA
reachable from main. Main advancing is allowed. Production alias verification
failure triggers the Pages rollback API to the captured prior deployment,
verifies the restored alias, retains a receipt and fails the job. This static
rollback does not change any SDK version, trust roots, policy keys or registry
release. See `apps/editor/NATIVE_PUBLISHER.md` for the full procedure.
