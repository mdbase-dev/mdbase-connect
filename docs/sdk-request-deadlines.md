# SDK request deadlines

A replica that stops responding can still have applied a mutation. When the
client reaches its deadline it reports `outcome_unknown` with reason
`request_deadline`. Resolve the original mutation ID before submitting
another write. An explicit caller abort settles the caller at once.

| Operation | Default wait |
| --- | --- |
| Connect, including first hello and reconnect readiness | 90 seconds |
| Replica reads and control requests | 30 seconds |
| Submit | 60 seconds |
| Receipt | 30 seconds, extended for an explicitly longer replica wait |
| Declared setup and file access consent | 120 seconds |
| File settlement after transfer | 30 seconds across confirmation, publication and readback |

Finite application Worker calls use the same classes. Opening a collection uses
the connect budget. Queueing for the tab's slot, receiving the reply and adopting
its ports share that budget. The budget does not run while the Worker reports
the collection opening: the open's own waits bound that time, such as the wait
for a key grant while the hosted copy catches up. The whole budget starts again
once the open leaves opening. A deadline or caller abort ends delivery. The slot
stays owned until the original reply and handoff finish. Terminal close can
finish later when the Worker acknowledges shutdown. After an authorization
handoff, its approval window follows the original consent flow.

An uncertain setup apply returns `outcome: "unknown"` with `mutationId` once
the setup journal has assigned it. Direct submit and receipt calls also retain
the supplied wire mutation ID when their deadline expires. With wire
`allow_partial`, the error exposes the supplied IDs in operation order as
`mutationIds` so each receipt can be checked.

A request uses one budget through reconnection and retry. For a submit, the
budget also covers persisting its intent. Expiry during persistence fences any
later dispatch of that attempt. A receipt's
`timeoutMs` is the replica's time to return a pending receipt. The SDK gives
a longer explicit wait one additional second for that response to arrive.

Upload progress belongs to the transfer lane. Concurrent chunk requests and
the commit may wait while the replica reports progress. The confirmation
deadline starts when the application passes the returned file write to
`files.settle`. An offline device can still confirm that mutation later.

[Maintainer decision](https://github.com/mdbase-dev/mdbase-connect/issues/2227#issuecomment-7306409668)

When transfer stalls before commit dispatch, the SDK knows the replica
could not have applied the mutation. It reports `unavailable/upload_stalled`.
After commit dispatch it reports `outcome_unknown/upload_stalled`. Both keep
the original mutation ID.
