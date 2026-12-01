## Breaking

- Behaviour change. After transferring an attachment, Editor waits up to 30 seconds for the SDK to confirm the write, finish publication when applicable, and verify the file. If confirmation times out, Editor keeps the original mutation ID for recovery.
