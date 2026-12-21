## Fixed

- SDK rooms: a record session keeps its device copy of what was typed in a live room only while the log is out of reach, and removes it when the log is back or the room has saved. In 0.9.19 the copy was also written while online, into the one draft a device has per record, so a second window or pane of the same account on that record could be sent to draft review, or leave the room with its field edit unsaved.
