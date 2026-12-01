## Breaking

- Behaviour change. Apps can call `files.settle(write)` after an upload to wait for confirmation and read back the same file revision. Its default 30-second deadline starts after transfer. An uncertain result keeps the original mutation ID for reconciliation.
