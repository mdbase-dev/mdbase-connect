## Fixed

- A change made through `mdbase create`, `update`, `batch` or `delete` in a synced copy while offline is no longer dropped when another device changed the same note. The two merge, or the file is held for you to choose.
- Keeping both versions of a note or file twice on one day no longer stops sync: the second copy gets a number.
- A synced collection stays usable when the connection drops. The daemon used to report it as opening, and refused reads and writes, until it was back online.
- After an outage, sync starts again within about 10 seconds of the connection coming back, not 30.
