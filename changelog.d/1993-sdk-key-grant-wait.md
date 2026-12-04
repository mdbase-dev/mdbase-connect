## Fixed

- SDK: opening a cloud copy on a new device waits up to 10 minutes, instead of 150 s, for the collection key while the hosted copy is still catching up after a large write burst. Before, a key that arrived late failed the open with a generic error.
