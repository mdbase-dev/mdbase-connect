## Fixed

- ### Behaviour change
  A failed or stopped file upload waits at most one second for its cleanup reply before returning the original error and mutation ID. A commit already accepted by the replica remains recoverable.
