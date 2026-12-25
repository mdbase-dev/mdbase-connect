## Fixed

- SDK: `query()` no longer returns an empty page that still has more pages after it. When a filter the query index can't answer runs out of read budget before finding a match, `query()` follows the cursor until it reaches a matching record or the end, so an empty page now means nothing more matches. `QueryResult.complete` is documented as snapshot-install progress, not as "no more pages" (connect#2511).
