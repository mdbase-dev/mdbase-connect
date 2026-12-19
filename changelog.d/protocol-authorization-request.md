## Added

- `@mdbase-dev/connect-protocol` now builds and signs application authorization requests: `createApplicationAuthorizationRequest` returns the v5 binding, its proof and the attested Noise key as the `/oauth/authorization_request` form, alongside `clientNoiseKeyMessage`, `clientKeyAttachMessage` and `lowSP256Signature`. The Connect portal's collection export and the MCP connector use it instead of their own copies, and the control plane verifies Noise key attestations against the same message definitions.
