## Breaking

- Behaviour change. After a reload, the SDK keeps a stored write with a missing receipt visible until its outcome is known or the app acknowledges it. Settling the mutation returns `unknown` with the original mutation ID, so the app can keep its draft.
