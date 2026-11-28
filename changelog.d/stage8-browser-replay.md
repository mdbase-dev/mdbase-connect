## Changed

- Browser cold opens spend less time rebuilding the SQLite query index. Replay batches fields with the same indexing rules and reuses record paths already stored in the index.
