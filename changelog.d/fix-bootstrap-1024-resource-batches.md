## Fixed

- Fixed fresh collection registration with 1,001–1,024 type definitions stalling on the 1,000-operation per-mutation limit (`RESOURCE_INGEST_OPS_LIMIT`): valid resource sets up to the 1,024-file inventory limit now split cleanly into `<= 1,000`-op mutations with pre-flight intermediate catalog validation, and `FileStore` batch-completeness/refusal fences align to the 1,024-file inventory limit.
