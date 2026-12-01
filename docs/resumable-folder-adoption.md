# Folder adoption across log-session renewal

Turning on sync builds generation zero from the local folder. The daemon renews its 15-minute log token one minute before expiry. Previously, a lost put during renewal discarded the inventory, writer and uploaded objects. The B3 LAB run read a 312 MB folder eleven times and still had no base after 91 minutes.

## How the replica resumes

The replica keeps its generation-zero writer, inventory and bucket position in memory. For each unacknowledged put in the current batch it also holds the sealed kind, address, bytes and original call ID. A successful reply releases that entry, including when the object already existed. Matching by call ID allows replies to arrive out of order.

Disconnect retires the batch's calls, including those queued for transmission. After the new subscription catches up, the append loop checks write authority and the epoch as usual. It then submits each unresolved object under a fresh call ID using the original address and ciphertext. A stored object whose reply was lost is safe to put again. The next batch starts when all puts in the current one are acknowledged. This applies through the manifest upload.

Renewal preserves the build attempt budget. An offline send or a lost reply leaves the object outstanding, including when the host reports it just before retiring the session. An explicit service refusal enters the existing bounded rebuild path. A change of sealing epoch or log endpoint also requires a new build. The existing source-revision checks, reconciliation of a competing base and recovery of an uncertain base append still apply. Ordinary edits resume after the signed base installs.

Acknowledged objects are unreferenced until the base lands. The log service can garbage-collect them after its 24-hour grace period. If an upload or an interruption lasts that long, the base append can encounter a missing reference and require a fresh build. Session renewal does not extend the grace period.

## Restart and upgrade

The daemon journal and its schema stay the same. An old daemon has no durable object acknowledgements to transfer. On upgrade, reopening an adoption with an unpublished base starts one fresh build from the journal's inventory. If the base already reached the log, reopening reconciles and installs it. Subsequent socket renewals in the same running replica preserve upload progress. Another process restart uses the same journal recovery.

## Regression and chunk size

The one-note regression takes 10 object puts uninterrupted. Dropping the third reply after the service stores the object takes 11 puts and installs the same record. Before this change it took 13. The test also interrupts the manifest and renews more times than the build attempt limit.

The 2 MiB chunk change in #2317 is independent. B3 measured shorter uploads with bigger chunks, but sufficiently large or slow folders still cross a renewal. Qualify the chunk change and its SDK runtime pin separately.
