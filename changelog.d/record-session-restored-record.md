## Fixed

- SDK: a record session with unsaved edits no longer stays `deleted` after its record is restored under the same ID. The edits can be saved again, or are offered as a conflict when the record came back changed.
