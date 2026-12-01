# SDK: record editor leases

```ts
const lease = await db.records.open({path: "notes/writing.md"}, {
  autosave: {idleMs: 500}, // omitted/false means explicit flush only
  signal,
});
const stop = lease.session.subscribe(() => render(lease.session.getSnapshot()));
lease.session.setBody(editedBody);
lease.session.patchFrontmatter({title: "New title"}); // undefined unsets a key
const result = await lease.session.flush({timeoutMs: 30_000, signal});
if (!result.ok) showProblem(result.problem);
stop();
lease.release();
```

UUIDs and `{path}` selectors use ordinary native `get`/`update` operations. Full
native document/body/revision and current protection gates are required; edits
use the actual source's whole-document CAS, field observations and body base.
There is no source reconstruction, replacement record UUID or new app database.
`records.open` throws SDK errors; `flush` returns `{ok, record}` or `{ok, problem}`.
Snapshots hold the plain `frontmatter` with unsaved changes applied, native `record`/`remote`, draft `body`,
`dirty`, `problem`, and the original `recovery` mutation identity/receipt/`Write`.
Saved requires actual confirmed, unprotected, same-UUID full native readback;
receipt confirmation alone (or optimistic/pending readback) is insufficient.

To keep a delete made on another device, open the lease with
`db.records.open(id, {requireLive: true, autosave: {idleMs: 1200}, signal})`.
This applies to autosave and explicit flush. For a direct write, use
`db.update(record, {body, requireLive: true})`. The precondition travels with
the queued update: if the ID is tombstoned at replay, its receipt is `rejected`
with `problem.code === "not_found"` and `problem.reason === "deleted"`. For a
direct update, await `write.confirmed` to observe the refusal, not just `update()`.
Keep the draft for copying rather than creating a new record. Without the
option, an update can still restore a deleted record. Older runtimes cannot
process the guarded operation; do not retry it as an unguarded update.

Submission is serialized per UUID/client. A mutation ID is exposed through the
snapshot **before** submission. Ambiguous submit/readback failures keep that ID;
subsequent flush only awaits its actual receipt, never resubmits or substitutes
another mutation. New edits made during capture remain drafts for a subsequent
intent only after the first has genuinely settled. A unique pending operation
from this client's native pending API can recover an editor session; foreign or
ambiguous pending ownership refuses. For leases opened without a draft checkpoint, retain the
snapshot's `RecordRecoveryRef` (`mutationId`, `recordId`, `baseRevision`) in the
caller-owned recovery state and pass it as `open(..., {recovery})`, particularly
when the receipt settled but readback failed. Ordinary leases infer no ownership from a shared current pending record. Opt-in checkpoints also retain unsent edits, as described below.

A definite refusal that proves the write was not applied clears the capture and
its retained recovery identity, while keeping the unsaved body and frontmatter
patch dirty. A revision conflict enters `conflict` with current native `remote`
readback for explicit `resolve`; `not_found` enters `deleted`; validation and
permission refusals enter `error`. Correct the draft or restore access, then
deliberately flush again. Release/reopen on the same client retains the draft
without restoring a nonexistent mutation. A transport failure, timeout,
cancellation after dispatch, uncertain storage failure or `outcome_unknown`
retains the original recovery identity. A refusal after retrying a lost request
also cannot prove that the earlier attempt applied nothing.

Active leases share the UUID's draft/session and must agree on requireLive/autosave/timeout
policy. Releasing/aborting one lease unsubscribes it without closing the client
or evicting another lease. Last release stops autosave/observation and aborts
late delivery, retaining unsaved/recovering data for reopen on the same client.
Client close suspends all leases. Retention is bounded to 64 sessions and 8 MiB
of serialized retained-data accounting; budget refusal never evicts drafts.
This accounting is not a measured peak-heap claim.

For a settled CAS conflict, `resolve({keep: "mine" | "theirs"})` or
`resolve({body})` explicitly rebases on a genuine confirmed/unprotected remote
readback. Native held/unresolved records remain refused: the current native
hold-resolution producer lacks caller-captured mutation identity and cancellation,
so this helper cannot safely resolve a hold or retry its unknown outcome. It does
not use a fresh `resolveHold` call as a workaround. Change notifications hydrate
the same UUID; observer failure is exposed, not treated as a successful refresh.

## Writer lease mapping

Writer's editor leases are local references to a shared draft/session, not
server-issued exclusive editing locks. Its existing lease contract maps to the
public SDK without a new lease RPC:

| Writer use | Public SDK operation |
| --- | --- |
| Open/follow a manuscript or embedded record | `records.open(ref, {autosave, timeoutMs, signal})`, session `subscribe` / `getSnapshot` |
| Edit body or staged frontmatter | Session `setBody` / `patchFrontmatter` |
| Autosave or explicit bounded save | Session `flush`; actual revision CAS and original mutation/receipt recovery |
| Show saved/conflict/recovery/deleted state | Genuine session snapshot; confirmed receipt plus full confirmed/unprotected same-UUID readback for saved |
| Choose a settled CAS conflict result | Session `resolve`; native held/unresolved records remain refused |
| Recover across client lifetimes (caller retains witness) | Retained `RecordRecoveryRef` passed to `records.open`; never a replacement mutation |
| Close an editor | Unsubscribe and `lease.release`; local lifetime release, not a remote unlock or save acknowledgment |

Sharing is per UUID/client, not across devices or independent clients. Revision
CAS protects save attempts; it does not exclude another editor. Writer's lease
flow does not need presence. Presence (`client.presence`, marker `presence-v1`)
shows who else has the record open and what they say they are doing; it is
never a lock or write authority, and a peer shown as editing does not make a
save conflict less possible.
This mapping does not qualify Writer's native UI/runtime integration.

## Recovering unsent edits on this device

Pass `checkpoint: {scope}` to `records.open` to keep a local draft in IndexedDB. Use a stable scope for the application and signed-in account or local workspace. The SDK also keys by the native account when available, collection and record UUID. A host with a shorter storage lifetime can pass a `RecordCheckpointStore` whose `replace` compares and writes atomically. Keep its lifetime consistent across opens.

The SDK checkpoints the first edit's base, draft body and staged field changes within 250 ms of typing. Page hide and final lease release start a local flush. Await `session.keepDraft()` to wait for storage. Check `snapshot.checkpoint.stored` for the local copy and `snapshot.checkpoint.problem` for a storage failure. A save persists the submitted edits and original mutation ID before dispatch.

When `checkpoint.needsReview` is true, display the recovered body and fields alongside the current record from `remote`. Pause the editor until `await session.reviewDraft("mine" | "theirs")` succeeds. A competing window can invalidate that choice. An unsettled capture keeps its original ID and text available for copying or receipt recovery. A pending receipt keeps the checkpoint until confirmation. A new submission still requires genuine readback and ordinary revision checks.

For adoption, `checkpoint.importDraft` accepts an older app draft with its original base body, optional known revision, field changes and recovery reference. Verify the SDK has the same draft before removing its old copy. Subsequent opens read the SDK checkpoint.
