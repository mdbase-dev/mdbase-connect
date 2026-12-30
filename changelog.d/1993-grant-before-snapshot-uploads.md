## Fixed

- Opening a large collection on a new device no longer waits for its key behind the fast-open snapshot that the hosted copy is uploading. Each of the three steps that deliver the key could queue behind eight snapshot uploads. They now go first, and the uploads continue between them (#1993).
