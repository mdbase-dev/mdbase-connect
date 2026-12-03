# Decision: use fewer buckets for large folder adoption

Generation zero uses a format-1 manifest with direct references. The signed base must fit the log service’s limit of 1,024 references, including the manifest itself. #2325 added a check that refuses an oversized base before the first upload and persists the reason. #2326 let the writer choose fewer buckets when the ordinary layout exceeds the reference limit, provided every bucket fits its row and byte limits. Existing format-1 readers can install the result. [Pre-upload check](https://github.com/mdbase-dev/mdbase-connect/pull/2325) · [Bucket sizing](https://github.com/mdbase-dev/mdbase-connect/pull/2326)

## LAB verification

On 1 December 2026, LAB verified both changes on main at `e509ca05`. The 100,000-note folder reached ready 9 min 38 s after sync was enabled, with all records confirmed. The signed base used 256 buckets and 775 references. The service acknowledged 775 object puts through base append and 777 through ready. A fresh desktop joined in 6 min 46 s and confirmed all 100,000 records with the same digest as the source.

The 10,000-note control kept its 64 buckets and 199 base refs, reaching ready in 156.7 s compared with 153.3 s before. A folder with an oversized bucket was refused in 20.1 s, with zero uploads and a persisted reason. [LAB results for all three cases](https://github.com/mdbase-dev/mdbase-connect/issues/2323#issuecomment-7324564568)

## Why the original layout failed

The 100,003-file folder completed its local scan and crossed a log-session renewal. After 21 min 33 s the adopter had received 3,073 successful put replies and still could not publish a base. Its 1,024 buckets each produced an index chunk, a records chunk and a files chunk, including empty sections. Resources added one chunk. Finishing the writer adds five fixed chunks, for **3,078 manifest references**. The manifest itself would be one more upload. The existing writer uses manifest format 2 above 2,048 distinct refs. Folder adoption currently supports only direct refs. [Issue and LAB findings](https://github.com/mdbase-dev/mdbase-connect/issues/2323)

## Selected option: keep direct refs and size the buckets

The inventory already contains each record ID and its text length. Start with the existing bucket count. If necessary, reduce the number of bucket bits and check the resulting layout against the direct-ref budget. With one resource chunk, 512 buckets need 1,543 base refs. The service allows 1,024 per signed item, including the manifest address. At most 256 buckets fit, with 775 base refs. The 2 MiB target in #2317 selects 256 buckets for this corpus, or 774 refs and 775 uploads including the manifest. Spike #2314 measured 15 min 10 s to adoption for 100k notes. Larger folders can still exceed the cap at 2 MiB. [Chunk-size spike](https://github.com/mdbase-dev/mdbase-connect/pull/2314)

**Writer limits.** The change applies to folder adoption. The writer counts the resource chunks and checks rows and bytes in the heaviest bucket before uploading. Each bucket can hold up to 10,000 rows. A natural bucket has an 8 MiB input limit. A combined bucket has a 2 MiB allowance that includes paths and row overhead. Changing the shared target as proposed in #2317 would also change ordinary snapshots and require regenerating the SDK runtime pin. [Snapshot contract](../runtime/docs/contracts/snapshot.md)

**Reader compatibility.** Existing format-1 readers, including the hosted reader, use the bucket count in the signed manifest. The LAB join above exercised a fresh native desktop. Raising the 2 MiB allowance toward the natural 8 MiB limit would require qualifying larger chunks against native and hosted transport, decode and staging budgets.

**After adoption.** The first ordinary snapshot recalculates bucket bits from total document bytes. For the unchanged 100k LAB corpus it returns to 1,024 buckets, with 3,078 chunk refs and an indexed format-2 manifest. The changed bucket layout prevents reuse of the generation-zero bucket chunks. A fresh hosted reader offered that snapshot still refuses the indexed install. Direct generation zero therefore defers the hosted format-2 requirement. [Snapshot builder](../runtime/crates/replica/src/replica/snapshot/build.rs) · [Hosted reader refusal](../runtime/crates/replica/src/replica/ref_index.rs)

## B. Publish indexed bases

The generation-zero writer already produces signed format-2 manifests and content-addressed ref-index objects. An adopter could upload the chunks and indices, wait for their acknowledgements, then upload the manifest and append the base. A native join already resolves and verifies each index before staging rows and checking the state digest. A reader from before format 2 requires an upgrade. Native clients with format-2 base install support can read it. The hosted replica currently refuses indexed installs explicitly and needs a qualified memory budget for its shared isolate. [Reader and install budgets](../runtime/crates/replica/src/replica/ref_index.rs)

**Engineering cost.** The service rejects ref indices in log-item refs. A base naming only the manifest is appendable, but it roots only the manifest. Its chunks and indices can expire after the 24-hour unreferenced-object grace period. A fresh join during that window cannot prove durability. Ordinary snapshot registration expands indices, but it requires a positive sequence and a generation-zero manifest is at sequence zero. [Append and snapshot contracts](../runtime/docs/contracts/log-service-api.md)

A durable design needs an atomic reachability rule for the base. Reuse the snapshot rules for index depth, member kinds, committed objects, bounds and quota accounting. Specify how import reconstructs the same roots and how archive verification checks them against signed evidence. Coordinate service support before producing the new bases. Acceptance should include GC beyond grace with the adopter offline, a fresh join, then backup verification, restore and a second join.

## C. Pin the adoption inventory

An explicit pin could reserve the manifest, indices and members during upload and transfer ownership to the published base or a verified replacement snapshot. Define who may create and release it, how quota is charged, how an abandoned upload expires, and how renewal, retries and crashes affect ownership. A temporary pin that expires while the adopter is offline still leaves a published base unreadable. Durable pins must survive export and restore with the data they protect.

**Cost and compatibility.** This adds service state, lifecycle operations and crash recovery. It also addresses the separate long-upload grace-period problem. Pinning changes reachability only. If the manifest is indexed, older format-1 clients still require an upgrade and the hosted reader still needs format-2 support. With a direct manifest, existing readers work within their current budgets. Choose this option if upload retention itself becomes a product requirement.
