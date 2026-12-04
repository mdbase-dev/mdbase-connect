## Fixed

- Opening a large collection on a new device no longer waits up to a minute or more for its key when the collection has just received many changes. After such a burst, the hosted copy could spend over 90 seconds sending one batch of uploads to the log, and the new device's key grant queued behind the whole batch. It now gives way every few seconds and carries on straight after, so the grant goes out within seconds (#2583).
