## Fixed

- ### Behaviour change
  A file access request on an open Private relay collection resolves with `{status: "unavailable", reason: "private_relay"}`. Applications can explain that this collection does not support a separate file access request.
