# How should a large folder publish its first base?

**Recommendation for #2323.** Qualify a generation-zero writer that chooses fewer buckets when the usual layout would exceed 2,048 direct references. Keep the pre-upload refusal for folders that cannot fit both the reference limit and the per-object limits. This gives the 100k-folder case a path through existing native, browser and hosted readers. Consider indexed bases if a supported folder size or distribution cannot fit those limits.

## What failed in LAB

The 100,003-file folder completed its local scan and crossed a log-session renewal. After 21 min 33 s the adopter had received 3,073 successful put replies and still could not publish a base. Its 1,024 buckets each produced an index chunk, a records chunk and a files chunk, including empty sections. Resources added one chunk. Finishing the writer adds five fixed chunks, for **3,078 manifest references**. The manifest itself would be one more upload. The existing writer uses manifest format 2 above 2,048 distinct refs. Folder adoption currently supports only direct refs. [Issue and LAB findings](https://github.com/mdbase-dev/mdbase-connect/issues/2323)

## A. Keep direct refs and size the buckets

The inventory already contains each record ID and its text length. Start with the existing bucket count. If necessary, reduce the number of bucket bits and check the resulting layout against the direct-ref budget. With one resource chunk, 512 buckets need 1,542 refs. The 2 MiB target in #2317 selects 256 buckets for this corpus, or 774 refs and 775 uploads including the manifest. Spike #2314 measured 15 min 10 s to adoption for 100k notes. Larger folders can still exceed the cap at 2 MiB. [Chunk-size spike](https://github.com/mdbase-dev/mdbase-connect/pull/2314)

**Engineering cost.** An adoption-only change can leave ordinary snapshots at their current target. Check actual rows and bytes per candidate bucket, encoded object size and the actual number of resource chunks. A skewed bucket can exceed the writer's 10,000-row or 8 MiB call bound even when the average fits. Splitting such a bucket into additional windows consumes more refs. If no layout fits, report the limit before uploading. Coalescing distinct section kinds into one object would change the chunk format. Reducing bucket bits preserves it. Changing the shared target as in #2317 also changes ordinary snapshot layout and requires regenerating the SDK runtime pin.

**Readers and qualification.** Existing format-1 readers, including the hosted reader, already consume the bucket count from the signed manifest. They need no new codec. Larger objects still have to fit their transport, decode and staging budgets. Qualify a fresh native join and a hosted open, record IDs and state digest, with both the LAB corpus and skewed input. The spike's timing alone does not establish those outcomes.

## B. Publish indexed bases

The generation-zero writer already produces signed format-2 manifests and content-addressed ref-index objects. An adopter could upload the chunks and indices, wait for their acknowledgements, then upload the manifest and append the base. A native join already resolves and verifies each index before staging rows and checking the state digest. A reader from before format 2 requires an upgrade. Native clients with format-2 base install support can read it. The hosted replica currently refuses indexed installs explicitly and needs a qualified memory budget for its shared isolate. [Reader and install budgets](../runtime/crates/replica/src/replica/ref_index.rs)

**Engineering cost.** The service rejects ref indices in log-item refs. A base naming only the manifest is appendable, but it roots only the manifest. Its chunks and indices can expire after the 24-hour unreferenced-object grace period. A fresh join during that window cannot prove durability. Ordinary snapshot registration expands indices, but it requires a positive sequence and a generation-zero manifest is at sequence zero. [Append and snapshot contracts](../runtime/docs/contracts/log-service-api.md)

A durable design needs an atomic reachability rule for the base. Reuse the snapshot rules for index depth, member kinds, committed objects, bounds and quota accounting. Specify how import reconstructs the same roots and how archive verification checks them against signed evidence. Coordinate service support before producing the new bases. Acceptance should include GC beyond grace with the adopter offline, a fresh join, then backup verification, restore and a second join.

## C. Pin the adoption inventory

An explicit pin could reserve the manifest, indices and members during upload and transfer ownership to the published base or a verified replacement snapshot. Define who may create and release it, how quota is charged, how an abandoned upload expires, and how renewal, retries and crashes affect ownership. A temporary pin that expires while the adopter is offline still leaves a published base unreadable. Durable pins must survive export and restore with the data they protect.

**Cost and compatibility.** This adds service state, lifecycle operations and crash recovery. It also addresses the separate long-upload grace-period problem. Pinning changes reachability only. If the manifest is indexed, older format-1 clients still require an upgrade and the hosted reader still needs format-2 support. With a direct manifest, existing readers work within their current budgets. Choose this option if upload retention itself becomes a product requirement.
