## Changed

- Snapshots store records in chunks of up to about 1 MiB instead of 512 KiB, so a new device opens a large collection with about half the snapshot requests.
