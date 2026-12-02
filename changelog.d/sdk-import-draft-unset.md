## Fixed

- SDK: a draft imported with `checkpoint.importDraft` can remove a field. A key of `fields` with `undefined` removes the field, as in `patchFrontmatter`; it was stored as a field set to null, which is still what `null` does.
