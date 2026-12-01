## Fixed

- ### Behaviour change
  After the consent window closes, the SDK retries a missed receipt read so a recorded approval returns `granted`. A completed read that still shows a pending request returns `cancelled`. The low-level sign-in session's `pollFileAccess` rejects a busy or failed read so callers can distinguish it from a pending receipt.
