## Fixed

- A note whose frontmatter exceeds the structural limits (for example a single value over 64 KiB) no longer stops view discovery or blanks every Bases view: discovery names it as unreadable, and views skip it like a note whose frontmatter does not parse.
