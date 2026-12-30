## Fixed

- Links a type declares inside a list or object, such as `blockedBy[].uid` or `documents[].file`, now count as links. They appear in backlinks, follow `validate_exists` and `target_type`, and are updated when the record or file they point to is renamed. Each collection rebuilds its link index once after the update.
