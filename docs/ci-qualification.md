# CI qualification and artifact promotion

`Server CI / Qualification` is the stable required check. It separates feedback
from release qualification without allowing publication to cross an unverified
trust boundary.

## Lanes

- Pull requests run the Node build, architecture checks, typecheck and unit tests. `scripts/ci/server-test-plan.mjs` reads the merge-base
  diff and selects additional container, log conformance or system jobs when
  their inputs change. `pnpm ci:local` uses this selector to choose its local
  Node gates, including for uncommitted and untracked changes.
- The `ci:full` label selects the full Node lane, container and log conformance
  jobs, and system matrix. Isolated staging publication requires the full
  qualification artifact.
- Merge groups always run full qualification. The Node lane adds Chromium
  accessibility, package audit and tarball packing. The PostgreSQL and Durable Objects
  log conformance jobs and the registered system suites also run. Runtime native tests can reuse
  successful native results for the exact tree.
- A push to `main` reuses a successful merge-group Qualification at the same
  head SHA. Without that result it runs the full Node, container, log and
  system matrix jobs. The reusable native runtime job in Server CI runs on
  merge groups.

| Registered system suite | Full merge-group job |
| --- | --- |
| `container` | Packaged server image job |
| `relay` | System matrix |
| `linux-packages` | System matrix |
| `runtime-daemon` | Runtime native daemon shard |

The Qualification artifact records the kind, commit, Git tree, event, run ID,
and SHA256 hashes of `pnpm-lock.yaml` and `.github/workflows/server-ci.yml`.
The upstream run ID identifies the reused merge group when applicable.

## Desktop PR selection

`Desktop Release` keeps cross-platform editor/release regression tests on every
matching PR. Editor-only changes skip the standalone headless CLI build matrix;
CSS-only editor changes also skip Windows Store packaging. The Windows Store
package job builds the release CLI and also runs the Windows headless smoke
test, so Windows builds it once. Mixed changes,
shared inputs, unknown paths, and empty diffs retain native checks. The selector
uses the complete base-to-head merge-base diff, with renames expanded to both
paths. Explicit release dispatches still run all native checks.

## Rust dependency caches

`rust-caches.yml` warms Desktop Release's `mdbase-daemon-release` dependency
cache on Linux, Intel and Apple Silicon macOS, and Windows. Its key includes
`runtime/Cargo.lock`. On matching manifest, lock, toolchain or workflow changes
on `main`, on its weekly schedule, and on dispatch, it builds the release
`mdbase` binary with the runtime's toolchain. Only main writes these caches.

## Runtime qualification

The merge group's `runtime-native` job calls `runtime-native-tests.yml` when
the classifier cannot reuse native results for that tree. The registered
system suites and their preparation commands live in `test/system/suites.mjs`.
The system matrix is defined in `scripts/ci/server-test-plan.mjs`, and its
coverage contract runs in `scripts/lib/system-suites.test.mjs`.

## Publication

Server and client images are built after a successful `main` push qualification,
smoke-tested, signed, and attested at immutable digests. Release preparation
promotes those digests; it does not rebuild them.

The full Node job packs public npm tarballs after package audit and retains
them with its qualification. The reserved tag workflow downloads those
qualified tarballs, stamps the selected versions and publishes them. Desktop
release jobs verify the same qualification, then perform only the platform-specific
build, signing, and package verification that cannot be promoted portably.

## Required check and observability

Branch protection requires only `Server CI / Qualification`. Heavy jobs may be
skipped on ordinary pull requests without leaving obsolete compatibility
contexts pending. The aggregate check verifies the jobs selected by the classifier
and requires successful or reused runtime-native results for merge groups.

`CI timings` observes both Server CI and Editor CI. It makes one bounded,
paginated jobs request per completed run and retains machine-readable workflow
attempt, runner-queue, execution, job pre-start wait, step, and Playwright
cache-hit data. Use this
evidence before merging jobs or adding retries; a retry should address a
classified transient failure, not conceal a deterministic one.
