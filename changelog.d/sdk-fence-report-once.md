## Fixed

- An editor's report of its open files is no longer sent again after a reconnect, where it could replace a newer report with what the editor held before the link dropped. `reportFence` now rejects `unavailable` when the link drops before the replica answers; report again on the next connection.
