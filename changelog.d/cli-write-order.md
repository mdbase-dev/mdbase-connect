## Fixed

- `mdbase create`, `update` and `batch` write properties in the order they are given. Before, new properties were sorted by name.
- When `mdbase` refuses a write because the record would not be valid, the error names the first thing wrong with it instead of only the file.
