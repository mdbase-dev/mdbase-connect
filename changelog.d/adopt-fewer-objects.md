## Changed

- Turning sync on for a folder, and each later snapshot, now stores its records in chunks of about 2 MiB instead of 512 KiB, so a large folder needs a quarter of the object uploads and a joining device a quarter of the downloads.
