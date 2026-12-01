## Breaking

- **Behaviour change** — Cancelling an active SDK file upload now returns its original error immediately, even while the replica is still cleaning up. Later uploads keep their queue order.
