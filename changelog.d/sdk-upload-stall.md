## Fixed

- ### Behaviour change
  A queued upload now rejects promptly on cancellation. An active upload that makes no progress for two minutes releases its FIFO slot and reports `upload_stalled`. If commit was sent, the error carries `outcome_unknown` and the original mutation ID for receipt lookup.
