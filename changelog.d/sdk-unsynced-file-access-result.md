## Fixed

- ### Behaviour change
  Optional file access requests in the browser's unsynced collection return `{status: "unavailable", reason: "until_connected"}` without opening Connect.
