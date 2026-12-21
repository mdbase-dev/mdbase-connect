## Fixed

- Local host sessions can now pass `source: "external"` on `submit` (submit key 10, negotiated via the `submit-external-source-v1` `hello` feature) for external-allowed operations (`document`, `file_put`, `file_delete`, `file_move`), allowing vault-sync clients using `@mdbase-dev/sdk` to mirror existing on-disk notes without triggering `lifecycle.on_create` or `lifecycle.on_update` and overwriting original `dateCreated`, `dateModified`, or `id` fields.
- Granted (`on_behalf`), local web, and hosted sessions remain restricted to `source: "api"` (`forbidden` / `external_source_forbidden`), and the SDK fails closed (`upgrade_required` / `external_source_unsupported`) against older replicas that do not advertise `submit-external-source-v1`.
