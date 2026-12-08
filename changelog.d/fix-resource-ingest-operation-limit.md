## Fixed

- Raised the filesystem resource bootstrap batch cap from 64 to 1,000
  operations (matching the planner's per-mutation limit) and prioritized
  deferred resource observations during reoffer, so freshly opened folders
  with more than 64 combined configuration, contract, schema, and type
  definition files load all definitions and complete sync source capture.
- Surfaced explicit limit messages in status notices, sync-enable errors,
  and daemon freeze logs when a collection exceeds resource ingestion
  operation, file-count, total-size, or per-file-size limits.
