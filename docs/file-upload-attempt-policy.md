# SDK file uploads and recovery

Pass a `Blob` (including a browser `File`), `Uint8Array` or `ArrayBuffer` to `connection.files.upload(path, source, options)`. The SDK hashes the source, opens a transfer and sends the chunks the replica still needs. A dropped link can resume the same transfer.

```ts
const write = await connection.files.upload("figures/chart.png", image, {
  signal,
  onProgress: ({done, total}) => showProgress(done, total),
});
const file = await connection.files.settle(write, { signal });
```

`files.settle` returns the `FileView` for the original file ID at the confirmed mutation sequence. Its 30-second default starts after transfer and covers the receipt, local publication when applicable, and readback. Set `timeoutMs` to change the wait. If the deadline expires or another version has replaced the file, the error carries `outcome_unknown` and the original mutation ID. Call `files.settle(write)` again to check the same write.

The returned `FileWrite` carries the replica's `fileId`. Its confirmation can stay pending while the device is offline. The SDK can generate both the transfer ID and the mutation ID. Pass a `transferId` to identify a resumable transfer, or a `mutationId` to identify the resulting write. For replacement, pass the existing `fileId` and optionally its last known digest as `ifRevision`.

After a transfer error, the SDK attempts cleanup. If the replica accepted commit before its response was lost, the file can already exist. Use the original mutation ID to look up the receipt. [Write tracking and recovery](sdk-writes.md).
