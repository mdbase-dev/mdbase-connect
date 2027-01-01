## Fixed

- A signed-in computer no longer downloads its account's whole access policy every 20 seconds: renewals leave out grants that have not changed (`policy-grants-unchanged-v1`).
- `mdbase serve --remote` no longer reports that everything may have changed when a cloud copy restarts without a change, so apps don't read the whole collection again.
