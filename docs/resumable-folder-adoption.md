# Resume a folder adoption after log-session renewal

Turning on sync builds generation zero from the local folder. The daemon renews its 15-minute log token one minute before expiry. In the B3 LAB run, a 312 MB folder uploaded 306 MB over 91 minutes without publishing its roughly 95 MB sealed base. Renewal retires the authenticated session and delivers `NoResponse` for its outstanding calls. In `replica/adopt.rs`, one such put marks the entire build as failed. The next attempt reads the inventory and seals the objects again. Eight failed builds exhaust the attempt budget.

## Keep the upload with the replica

Keep the existing in-memory `Sealing` phase across a transport change. It already owns the bucket plan, writer, digest and manifest. Replace its outstanding count and failure flag with the unacknowledged sealed objects for the current batch, keyed by content address. Bind each outbound call to its object. A successful put, including “already exists”, releases that object's bytes. Replies can arrive out of order, so a single numeric offset would skip gaps.

When a session retires, retain the bytes for each unresolved put. On a fresh authenticated session for the same collection, after catch-up and the existing write and key checks, send only those puts, under new call IDs. Reuse the exact kind, address and ciphertext. A lost reply can mean the service already stored the object, and sealing again can generate a different address. Continue with the next bucket once every object in this batch is acknowledged. Apply the same rule to the resource, index and manifest uploads. Memory scales with the inventory and one in-flight batch.

Transport renewal should spend no build attempts. Continue to handle explicit refusals separately, with the existing terminal handling for revoked access and a bounded retry for recoverable failures. An epoch change invalidates the sealing context. A changed source revision during a bucket read restarts the build. Competing log content and an unknown base append must go through the current log reconciliation before another append. Ordinary edits remain gated until the signed base installs.

The requested recovery boundary is a live daemon changing sockets. The existing daemon adoption journal still provides process-crash recovery by rebuilding before the base, or installing a base already in the log. Resuming exact object progress after process death would require a separately reviewed durable ciphertext spool, with atomic acknowledgements and cleanup.

## Acceptance and rollout

The regression drives the authenticated log session directly. One note takes ten object puts without interruption. When the service stores the third object and the session retires before the reply, the same note takes thirteen puts. Retrying only the unknown write would take eleven. Both runs install the note. Repeat with several renewals, reordered acknowledgements and a lost manifest reply. Exercise revocation, epoch change and a competing base before allowing the resumed upload to publish.

Land resumability (#2316) first and the 2 MiB chunk change (#2317, spike #2314) separately. In LAB, bigger chunks reduced the 10k adoption from 170 s to 74 s and let the 100k upload fit in one session. A larger or slower upload still crosses a renewal. Keeping the changes separate makes the recovery test independent of timing and lets the chunk PR qualify reader compatibility, object-size limits and cold joins. Regenerate the SDK runtime pin with the chunk PR because the constant changes `app-runtime.wasm`.
