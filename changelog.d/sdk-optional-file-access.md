## Fixed

- The SDK asks for a manifest's optional file action at the moment of use again. `requestAccess({files: ["add"]})` resolved as already allowed, with no Connect window, and `files.upload` went ahead without the person's consent, because the optional actions in the compiled authorization request were counted as required.
