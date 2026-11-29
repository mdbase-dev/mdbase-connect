## Changed

- Reduced CLI JSON rendering work for queries and batch write results by reusing the rendered record values and formatting their IDs and revisions without per-byte allocations.
