## Fixed

- Preserve an already-compliant seed type when a known-origin three-way merge fails (for example, a TaskNotes type upgraded in place to `0.3.0-rc.7` while `mdbase.lock.yaml` holds an earlier origin), apply configured folder overrides to resources newly added by a pack upgrade, and offer binding-preserving reviewed upgrades for historical TaskNotes `0.3.0-rc.3`–`0.3.0-rc.6` types.
- Replace the contradictory "Setup needs your decision" copy and dead-end "Try again"-only actions with manual-update guidance and a "Keep my files and leave setup" exit when a setup conflict cannot be auto-adopted.
