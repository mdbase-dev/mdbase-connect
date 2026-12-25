# Proposed npm release line

A consumer should be able to install a tested combination by pinning one number.
Connect would release these six names together on public npm under `@mdbase-dev`.

| Name | Contents |
| --- | --- |
| `sdk` | SDK with the production trust asset |
| `sdk-staging` | SDK with the staging trust asset |
| `sdk-lab` | SDK with the release LAB trust asset |
| `ui` | Shared UI with an exact SDK peer |
| `i18n` | Translation tooling and runtime |
| `connect-protocol` | Protocol package used by the SDK and direct consumers |

The manual prebuilt runtime packages have their own release contract. The
[existing continuous publication procedure](continuous-sdk-release.md) applies
until the publisher transition.

## Allocate once, qualify once

Extend the continuous planner and `publish-npm.yml`. A shipped-input change to
any member selects all six, including unchanged members. Compute the next
stable version V once, using verified npm baselines, reserved tags and the
existing changelog allocator. Before 1.0, G8's behaviour change and breaking
sections both advance the minor for the entire set. Other releases advance the
patch. Preserve the explicit decision to cross 1.0.

| Source evidence | Version for every member | npm dist-tag |
| --- | --- | --- |
| Staging-qualified product commit with exact full Server CI and Runtime CI | V-rc.K | staging |
| Same commit selected by production, with verified RC output | V | latest |

Cloud Ops already retains the accepted product SHA, staging lock and gate
results in Server CD's `cd-staging-state` artifact. The planner must authenticate
the producing repository, workflow and run attempt, and bind its successful
staging gates and product SHA to the reserved tag. A dispatch can identify
evidence to look up. Its parameters alone cannot authorize publication.
`lab-local-disposable` has no publication route. The three SDK names carry
different trust even when all three have exactly the same version.

Reserve RC ordinals with immutable tags using the existing reservation logic.
Retry the same reservation for the same qualified commit. If another commit
owns it, replan against the new high-water mark. Keep stable and RC ordering
distinct in the allocator shared with Desktop. A superseded V needs a fresh
candidate for the newly allocated number. Retain superseded RCs on npm.
Only the mutable staging pointer advances.

## Promote the qualified files

Build the SDK variants once in the unprivileged RC job and take the workspace
packages from that SHA's qualified Server CI artifact. Pack the UI with an
exact SDK peer and stamp internal dependency versions from the same plan.
Replace the SDK's bundled historical protocol archive with the qualified
same-version protocol, and cold-test its published dependency resolution.

At RC publication, attest a receipt binding the product commit, RC reservation,
six package names, npm tarball integrities and one content digest per package.
Hash a deterministic list of member paths, types, modes and content, including
the embedded trust, provenance and WASM. Normalize only the package's own
version and enumerated exact in-set dependency/peer version fields in package
manifests, after checking their values against the plan. Keep dependency names,
field presence and all other metadata in the digest.

Promotion fetches the exact six RC tarballs by their verified integrity and
provenance, checks the receipt, stamps V into those same fields and checks all
six digests again **before the first publish**. It runs no build or lifecycle
script. Missing RC evidence, different source or changed payload blocks
promotion. Exercise this with the planner's metadata-only packing fixture,
including a changed JS byte, trust asset and dependency name. Keep the current
stop switch, production recheck, exact-version existence proof and prior-attempt
reconciliation. npm publishes one name at a time. Consumers advance only after
all six versions and their provenance verify.

## Admit the installed identity

A consumer commits one exact number. Its manifests and frozen lock resolve
every used member, including nested copies, to that number at npmjs with
SHA-512 integrity. For a production build, reject **any** prerelease under
`@mdbase-dev/*` in the lock and installed tree. At install, verify each SDK's
real package name against the table, expected publisher/ref/SHA, reviewed
trust digest and installed members. The target build binds SDK imports
(including UI imports and Worker entry points) to the checked name. Production
must reject a staging or LAB SDK selected for those imports, even at stable V.
Cold-install tests should cover a valid same-number set, skew, swapped trust,
wrong build alias and prerelease transitive dependencies.

## Cutover and deletion

1. Move the source pack and qualification jobs into `publish-npm.yml` and
   retire `publish-sdk-npm.yml` and its Ops dispatch. Before activation the
   npm org admin configures trusted publishing for the six names, verifies
   historical baselines against their original workflow, and removes the SDK's
   stale `next` pointer (0.1.0-beta.154). Bootstrap the two new registry
   identities only after verifying their exact names are new and their existing
   qualified SDK source and trust match. Registry errors cannot establish absence.
   Follow the [NEEDS CALLUM cutover checklist](continuous-sdk-release.md#needs-callum--npm-cutover).
   Retain existing immutable `sdk-v*` releases
   and the SDK pins in parked apps so they can build and roll back at their old pins.
2. Start with [Obsidian #278](https://github.com/mdbase-dev/mdbase-obsidian/pull/278).
   Extend the Cloud Ops repin bot's `currentPin` and `archivePlan` to read and
   update the authenticated receipt without an archive. One bot input updates
   every used package and regenerates the lock. Test a second repin and a
   no-op retry. Enable the new publisher identity only for migrated consumers.
3. Move one app per PR. In each cutover delete its replaced committed archives,
   archive-only verifiers and deploy-time manifest/lock rewrite together with
   their callers. Preserve provenance, installed-file and target checks in
   the registry intake. Retire the last shared archive check when its final
   caller migrates. Move Connect’s UI development and MCP SDK pins off the
   Editor vendor directory in their own cutover. Keep Editor on its current
   SDK and UI intake (#2255).
   Production rollback uses the previous exact stable pin and frozen lock.
