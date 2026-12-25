## Fixed

- Fixed live recovery when reducing a local collection's definitions from above the 1,024-file resource inventory limit back under the limit on a running daemon: deleted uncommitted observations are now retired instead of blocking `resource_observation_batch_complete`, all deferred resource observations reoffer ahead of ordinary notes regardless of which excess definitions were removed, and removing a single over-limit resource clears the stale deferral notice without requiring pause/resume or a daemon restart.
