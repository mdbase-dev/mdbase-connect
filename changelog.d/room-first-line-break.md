## Fixed

- The room binding in `@mdbase-dev/ui/room` keeps a note's Windows line endings when the first lines are pasted or typed into an empty part of the text, such as the body under a heading. They used to be written with plain line feeds, leaving the note with mixed endings.
