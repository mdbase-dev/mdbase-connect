# SDK file uploads and recovery

Pass a `Blob` (including a browser `File`), `Uint8Array` or `ArrayBuffer` to `connection.files.upload(path, source, options)`. The SDK hashes the source, opens a transfer and sends the chunks the replica still needs. A dropped link can resume the same transfer.

```ts
const write = await connection.files.upload("figures/chart.png", image, {
  signal,
  onProgress: ({done, total}) => showProgress(done, total),
});
await write.confirmed;
```

The returned `FileWrite` carries the replica's `fileId`. Its confirmation can stay pending while the device is offline. The SDK can generate both the transfer ID and the mutation ID. Pass a `transferId` to identify a resumable transfer, or a `mutationId` to identify the resulting write. For replacement, pass the existing `fileId` and optionally its last known digest as `ifRevision`.

After a transfer error, the SDK attempts cleanup. If the replica accepted commit before its response was lost, the file can already exist. Use the original mutation ID to look up the receipt. [Write tracking and recovery](sdk-writes.md).
