## Fixed

- SDK: `signOut()` now refuses with `sign_out_pending_writes` while a Private collection opened through the relay has changes that haven't reached mdbase, as it already did for other collections. `{discard: true}` still signs out.
