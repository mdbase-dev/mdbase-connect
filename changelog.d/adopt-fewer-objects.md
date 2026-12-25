## Changed

- Snapshots store records in chunks of up to about 2 MiB instead of 512 KiB, and turning sync on combines a folder's notes into chunks of up to 3 MiB instead of 2 MiB. A 10,000-note snapshot is about a quarter of the objects it was, so it uploads and opens on a new device with fewer requests.
