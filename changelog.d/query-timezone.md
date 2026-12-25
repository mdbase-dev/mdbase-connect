## Fixed

- Record queries now use the requested timezone for relative dates in filters and projections. When it is omitted, they use the collection timezone or the client session’s local timezone.
