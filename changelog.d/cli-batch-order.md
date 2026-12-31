## Fixed

- `mdbase batch` writes new properties in the order the request gives them, as `create` and `update` already do. Before, it sorted them by name.
