## Fixed

- Record editing recovers when a save is interrupted before the replica receives it. An open session retries with the original mutation ID. Reopened drafts can be restored or discarded.
