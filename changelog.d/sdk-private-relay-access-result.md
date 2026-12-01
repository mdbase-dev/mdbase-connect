## Fixed

- ### Behaviour change
  On an open Private relay collection, `requestAccess` reports `granted` for actions covered by the open grant and the approval. Earlier approvals did not display optional file actions. For those actions it returns `{status: "unavailable", reason: "private_relay"}`. Call `app.reauthorize()` from a user gesture to approve the collection again.
