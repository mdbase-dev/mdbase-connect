## Fixed

- SDK: a record session asks before a draft that sets or removes a field is written to a record that was renamed without a change to its source, when the rename changed a field the path holds or how the source is read. A conflict already shown still has to be resolved after a read of the record failed. `flush` and the session's refresh answer with the problem, and do not reject, when a record a draft checkpoint has to show for review does not fit the session's budget.
