## Fixed

- The Connect server counts the usage report's authorization requests, access tokens, device activity and pairings in PostgreSQL instead of loading every row, so the six-hourly ops metrics push no longer needs heap in proportion to them. The report's figures are unchanged.
