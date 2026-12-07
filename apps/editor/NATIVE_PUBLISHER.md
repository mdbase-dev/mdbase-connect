# Editor continuous deployment

`editor-pages.yml` runs tests for pull requests and main pushes. Those events
publish nothing. The server pipeline in `mdbase-cloud-ops` dispatches publication
on `main`, supplying an immutable `source_sha` and `target` (`staging` or
`production`). There is no per-publish approval or release branch.

```sh
gh workflow run editor-pages.yml --repo mdbase-dev/mdbase-connect \
  --ref main -f target=production -f source_sha=<full-40-character-main-ancestor>
```

The checked-out source must be clean and reachable from `origin/main`. It need
not equal main's head or the workflow run's head. Main moving during the run is
not a refusal. Publication of the same source twice is supported; each run binds
its own artifact and captures its own recovery point.

## SDK and UI intake

The production SDK dependency remains an original committed archive. The guard
finds the one `vendor/sdk-production-*.json` record describing that dependency,
checks its archive length, SHA256, SHA512, facts, trust module, bundled dependency
archives and runtime metadata, and verifies the frozen importer/resolution. It
checks npm's integrity for that exact version and cryptographically verifies its
npm provenance through the shared SDK publisher verifier, including repository,
signer workflow, source ref and producer commit. There is no unsigned or
off-CI authentication exception.

The committed publication record names its signer, and only two are accepted:

- `publish-sdk-npm.yml` signed every legacy original, from `refs/heads/main` or
  `refs/tags/v<version>`. It stays valid for those archives after the cutover.
- `publish-npm.yml`, the unified publisher, is accepted only from its exact
  `refs/tags/v<version>` run. The npm entry must carry the release record the
  publisher writes (`mdbaseRelease.commit` equal to the pinned source commit and
  a `<version>-rc.N` candidate), and the archive must declare
  `@mdbase-dev/connect-protocol` at the same version with no bundled
  dependencies.

Any other workflow, repository or ref is refused before a download.

Staging downloads the **same version's** `sdk-v<version>/sdk-staging.tgz` and
`.sigstore.json`. Both digests must match the release assets. `gh attestation
verify` authenticates the archive with that bundle against
`mdbase-dev/mdbase-connect`, the signer workflow named by the committed
publication record, its ref and producer commit. A staging install is mechanically derived from the frozen
production lock by substituting only that SDK archive, integrity and actual
`@mdbase-dev/sdk-staging` file-alias/peer identity; application imports retain
`@mdbase-dev/sdk`. No archive is rewritten. Production trust cannot be used on staging.

With `GITHUB_TOKEN`, release metadata and both release assets use GitHub's REST
API; asset bytes come from `/repos/mdbase-dev/mdbase-connect/releases/assets/<id>`
with `Accept: application/octet-stream` and a Bearer header. Without a token,
asset bytes use the exact `browser_download_url`. The exact asset names and
browser URLs, SHA256 digests, and attestation identity are still required: the
token changes transport limits, not trust. An authenticated failure never falls
back to an anonymous request. Subsequent staging install and installed-original
comparison downloads use the same authenticated transport and still enforce the
plan's archive digest. npm and unrelated archive hosts never receive this token.
The build wrapper removes it before executing dependency or application hooks.

Transient intake failures keep the existing retryable statuses (including 403),
with waits of 5, 20, 60 and 120 seconds and a 30-second timeout per attempt. This
allows five attempts over at most 355 seconds per read. The protected guard has
a seven-minute step budget; the existing job deadline and recovery bounds remain.

**Other native publishers.**

As checked on November 8, 2026, `mdbase-reader`, `mdbase-writer`, and
`mdbase-journal` each own a separate `scripts/publisher/authentication.mjs`,
`install-inputs.mjs`, `originals.mjs`, and build wrapper. Their respective
`deploy-reader.yml`, `deploy-writer.yml`, and `deploy-journal.yml` workflows
check out their own workflow revision into `publisher`; they do not call a
Connect reusable publishing workflow/action or import this helper. Updating
Connect alone therefore does **not** fix those publishers. Each needs the same
transport/backoff port, read-only token wiring for intake/install/comparison,
token removal before hooks, and a guard deadline that outlives retries. SDK
repinning does not update these independent publisher implementations.

Both targets require the packaged trust hash, packaged provenance, and raw
`config/next-trust/<target>.json` hash to match `config/release-components.json`
and the protected environment's `EDITOR_TRUST_ASSET_SHA256`. No trust roots or
policy keys are generated or changed by this publisher.

UI uses the exact npm version in `package.json` and SHA512 integrity in the
ordinary frozen lock. The guard downloads that archive from npmjs, checks its
identity and integrity, and inventories it. For a legacy original, the direct protocol archive must be byte-identical to the
protocol archive bundled in the authenticated SDK, including the production
metadata's `bundledDependencies` SHA256 and length. Staging must bundle the same
protocol bytes.

For a unified original the protocol and UI are members of the same release:
both are exact npm pins at the SDK version, and the guard checks each one's npm
integrity against the frozen lock, its release record and its npm provenance,
which must name the same `publish-npm.yml@refs/tags/v<version>` identity and
producer commit as the SDK. The staging SDK must declare the same protocol
version without a bundle. A self-consistent independent manifest/lock change is refused. There are no additional UI, SDK or protocol hash
variables or duplicated target configs.

The central ops SDK repin writes the production archive, matching versioned
metadata/facts, manifest, the direct protocol (a byte-identical archive for a
legacy original, the npm member for a unified one), the UI member for a unified
original, and frozen lock. The server and MCP Docker recipes copy the whole
`apps/editor/vendor/` directory, so a repin never edits them. Those are the
inputs this guard reads; staging follows the same version automatically. The
pin tests derive the version instead of asserting a historical SDK. The ops
repin must not patch publisher test fixtures or preserve separate native
approvals. UI repins change only the manifest and regenerated lock; once the
Editor takes the unified publisher, the SDK repin is the only writer of its UI
version.

## Build, upload and verification

1. Workflow-owned ancestry checks run in dispatch and input jobs, before reading
   any candidate data. Every protected job checks out helpers from `github.sha`
   on main. The upload job checks out the candidate separately and reads it only
   as data; no helper, module or tool lock comes from that tree. The hosting
   controls `_headers` and `_redirects` are the candidate's reviewed source: the
   workflow-owned helpers re-prove that `SOURCE_SHA` is a main ancestor and read
   both files as Git blobs at that exact commit, never from the artifact or from
   main's later copies. The same policy judges the artifact before upload and
   the served headers on both origins, so main moving during a run cannot
   refuse a candidate.
   The input job exports only the protected public trust hash. The build has no
   GitHub environment, persisted checkout credentials, deployment secrets or
   OIDC permissions. SDK authentication and original inventories precede install.
2. Frozen install disables lifecycle and pnpmfile hooks. Every installed original
   SDK/UI/protocol member is compared before any dependency execution. Installer
   dependency/CLI namespaces are ignored only if the archive owns no member in
   them. Bundled SDK dependencies remain included.
3. The build runs once, with explicit target-specific public feedback URL and
   Turnstile key. It checks bundle/CSP, target manifests, native bytes, hosting
   controls and the source commit's identity in every HTML document, then writes
   the complete static inventory and artifact envelope.
4. The protected upload job never installs or builds application dependencies.
   It installs only the isolated official Wrangler lock. Before and after
   download it binds artifact ID/digest, repository, workflow/ref, exact run and
   attempt, workflow SHA, source SHA/tree, plan and full inventory. Workflow SHA
   and source SHA are separate: dispatch can target an older main ancestor.
5. The existing `mdbase-editor` Pages project and `main` production channel are
   checked, never provisioned. Production snapshots the previous alias index,
   manifest, service worker, shell runtime/registration scripts, every index
   resource and every asset those files reference transitively (chunks, workers,
   WASM, fonts and icons), with SHA256, length and policy headers. The canonical
   deployment identity and alias index must remain stable during capture. The
   injected, CSP-blocked Insights beacon is not an Editor build asset. The
   snapshot is stored as its own artifact before upload, and missing recovery
   evidence blocks upload.
   Each run publishes once: a rerun of the upload job refuses, so retry with a new
   dispatch.
6. Workflow-owned ancestry and inventory are rechecked immediately before
   upload. Upload is bounded to seven minutes inside a 70-minute job; separate
   step bounds reserve verification (20 minutes), recovery and receipt time. A timed-out
   upload is a possible deployment and follows the same verification/recovery. The actual deployment UUID
   is resolved from its exact URL, source and Pages channel, including repeated
   uploads of the same source. Only static assets are accepted; source-owned
   controls reject Pages Functions, Workers and additional routing controls.
7. Verify all served bytes, headers and routes on the immutable deployment URL
   within three minutes, then on the custom alias. After immutable success, the
   alias gets complete verification attempts, 30 seconds apart, in a 15-minute
   settle window; each attempt is bounded by three minutes and by the time left
   in the window. Failed attempts never count as success. The edge can revalidate
   an unchanged file and keep the previous build's headers, so the alias proves
   the document security headers on HTML; bytes, MIME and cache rules on every
   file. The immutable URL proves the full policy on every file. Every HTML
   document carries `<meta name="mdbase-build" content="<sha12>">`, stamped by
   the build and required by the inventory check, so each source commit changes
   every document's bytes and a revalidating edge fetches the new headers.
   Without it, unchanged HTML such as `404.html` kept the previous policy on the
   alias (`cf-cache-status: REVALIDATED`) indefinitely. The alias is not
   cache-busted, because a fresh cache key would prove only what the immutable
   URL already proved.
8. Upload and verification run in one job. Any failure there, including a
   timeout, a lost receipt or a cancelled run, goes to the recovery job in step 10.
   Staging does not roll back. No automatic rebuild or redispatch is performed.
9. After a successful upload job, on either target, a separate job with no environment
   or deployment credentials installs only an isolated, locked Playwright with
   lifecycle scripts disabled. A fresh Chromium context disables HTTP cache and
   service workers, loads the target's Editor origin, checks the served entry
   asset's 12-character source commit and reaches the Sign in button. An uncaught
   page error or `readiness_fenced` fails smoke. The known Insights beacon CSP
   console refusal is ignored. Only public served code executes in this browser;
   no candidate repository scripts run in the smoke job.
10. On production, if the upload job did not succeed or smoke did not pass, a
    separate protected job finds the recovery point stored before upload. It runs after
    cancellation too. Without a recovery point the job stopped before upload, so
    there is nothing to restore. Otherwise, if Pages reports a deployment of this
    run's source, it restores the previous UUID via
    `POST /accounts/<account>/pages/projects/mdbase-editor/deployments/<id>/rollback`.
    A deployment of any other source is newer work and is left alone. The previous
    UUID and every saved asset's bytes and headers must then hold for 30 seconds,
    within five minutes, so an upload that lands late is still undone. A mismatch
    in one asset means rollback did not succeed. The run stays failed even after a verified restore; a failed
    recovery is retained, not hidden. Production is successful only when both
    publication and smoke pass.
11. Protected jobs use their environment with `deployment: false`; an implicit
    GitHub deployment would name the run's main head, not the built source. A
    final job without environment or Cloudflare credentials creates one GitHub
    deployment per publication attempt with `ref`/`sha` = `source_sha` and a
    payload carrying `source_sha`, `entry_asset_suffix` (`-<sha12>.js`) and the
    run ID. Its status is `success`, with the Editor origin, only when upload and
    smoke passed; otherwise `failure`, leaving the previous success active.
    A staging smoke failure still serves its bytes; check the served entry
    asset, not the record, when that distinction matters.

Receipts retain the plan, authenticated intake, immutable artifact binding,
complete inventory, project/deployment identity, verification attempts, previous
production evidence for 90 days; the recovery job retains the rollback result beside them. They contain public
publication evidence, not raw Wrangler/API logs, secrets, customer identifiers,
account activity or an application health/admission claim.

## Owner setup before first publication

For **both** `editor-production` and `editor-staging` environments:

- Select a custom deployment branch policy allowing the literal branch `main`
  only (no tags). Remove release-branch policies, required reviewers and wait
  timers, including the separate production GO. Preserve the protected
  environment and its existing scoped Cloudflare credentials; do not add bypass.
- Set only this protected trust expectation, sourced from the committed SDK
  publication contract:

  | Environment | `EDITOR_TRUST_ASSET_SHA256` |
  | --- | --- |
  | `editor-production` | `7912e40838213e60b65848350d319a48019021317b112e3326429b250f0133d7` |
  | `editor-staging` | `18ae86a26f9c8b2442235c537b8d58dcc059c05e4bb0f175607fd0aeacc3f0ad` |

- Remove `NATIVE_SDK_SHA256`, `NATIVE_PROTOCOL_SHA256`,
  `NATIVE_TRUST_ASSET_SHA256` and any `NATIVE_UI_SHA256` inputs. No replacement
  archive/UI expectations are needed. A future trust rotation still requires an
  explicit environment-variable change as well as the reviewed contract change.
- Retain `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; the token needs Pages
  read/edit on the existing account/project, including deployment rollback.

Keep ordinary main PR protection. The release owner may retire unused release
branches after confirming no remaining consumers. No branch, environment or
credential settings are changed by this source.

The Release automation GitHub App must be installed on `mdbase-connect` with
**Actions: write** to dispatch this workflow from ops. Contents/PR write alone
is insufficient. The ops token-minting step must request `actions: write` for
this repository. No new App secret, OIDC grant or workflow-file write permission
is required by dispatch. The workflow's own token stays read-only.

## Local checks

From `apps/editor`, use `rpnpm --node 24.19.0 test:publisher`. Credential-free
rehearsals use `rpnpm --node 24.19.0 test:publisher:build production|staging <SHA>`.
They authenticate public SDK inputs and run the real build/inventory, but never
upload. The staging rehearsal requires `gh` on the builder; CI's Ubuntu runner
provides it. These rehearsals do not replace dispatch admission or live Pages
verification/rollback testing. No live publication is performed by these
checks.
