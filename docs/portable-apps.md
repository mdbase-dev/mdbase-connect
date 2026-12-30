# Portable HTML applications

## Synced collections

A downloaded HTML file needs a client that supports **key-bound portable
device authorization** to request a Private or Cloud Copy collection.
Matching the code in the file with the code in Connect confirms that the
request reached Connect. The collection picker can still be empty.

The client must register a `portable` manifest, use the device code flow with
PKCE, and send a signed `application_authorization` with a supported operation
transport and an attested `client_noise_key`. Connect checks the key before
offering synced collections. For a downloaded file, approval is bound to the
opaque origin (`Origin: null`) with no redirect URI or companion app.
The user still needs permission to grant access to the chosen collection.

The retired `@mdbase-dev/connect` browser client (including 0.1.37) omits
`client_noise_key` in this flow. Changing the bundle version cannot add that
support. This guide has no verified released standalone client to recommend.

## Historical v1 client

The following notes describe the retired browser API. They are retained for
readers maintaining older integrations and do not describe a supported setup
for synced collections.

### Manifest

A portable application bundles its declaration inline:

```json
{
  "manifest_version": 1,
  "distribution": "portable",
  "id": "dev.example.portable-notes",
  "name": "Portable notes",
  "project_url": "https://example.dev/portable-notes",
  "requirements": {
    "access": "full_collection",
    "contracts": []
  }
}
```

`requirements.access` must explicitly use the N-1 wire spelling
`full_collection`; omission and the legacy `contract` value do not authorize
access. Required contracts remain separate compatibility and setup evidence.
`distribution: "portable"` replaces `homepage` and `redirect_uris`.
`project_url` is optional presentation metadata. It must be HTTPS, but it is not
publisher verification or evidence that the local file came from that site.
Connect identifies the exact normalized declaration by its SHA-256 digest.
Changing any declared field creates a different application identity and
requires approval again.

Portable applications can authorize either computer-owned or hosted
collections through the same `MdbaseConnection` API. Add
`"collection_kind": "hosted"` to `requirements` when the application
specifically needs a durable cloud collection (a hosted collection or a cloud
copy); omit it to let the user choose
any compatible local or hosted collection.

### Authorization

The SDK uses OAuth device authorization with PKCE:

1. The file registers its inline manifest and generates a P-256 application
   installation signing identity plus fresh, independent grant agreement and
   signing keys.
2. Connect returns a random, short-lived device code and an eight-character
   user code.
3. The SDK opens Connect's approval page in a popup and also returns the code
   through `onDeviceCode`.
4. The signed-in user confirms the same code, reviews the unverified downloaded
   file warning, selects a compatible local or hosted collection, and narrows
   the operations.
5. The SDK polls at the server-provided interval. Every successful response is
   bound to the application's exact origin (`null` for a downloaded file).
   The SDK rejects a token bound to any other origin. A local grant must also
   contain the application agreement public key, operation transport v3, and
   grant encryption profile v1;
   a hosted grant instead contains a collection-bound provider capability bound
   to the application signing public key.

Device codes expire after ten minutes, are stored only as hashes by the control
plane, are rate limited, and can be consumed once. Polling faster than the
returned interval receives `slow_down`. PKCE prevents a copied device code from
being exchanged by another installation.

For a local collection, the connector remains the final authorization boundary.
It accepts the opaque `Origin: null` only when an active local grant has that
exact origin and encrypted grant binding. Every operation must authenticate the
grant, application, connector, collection, key ID, epoch, counter, request ID,
and ciphertext.

For a hosted collection, the SDK sends operations directly to the hosted data
provider. Its short-lived bearer capability selects one replica, collection,
grant, operation set, entire collection, and expiry. Every request additionally
carries an ECDSA proof from the approved signing key over the method, target, body,
credential, timestamp, and a one-use nonce. The provider requires the exact
approved origin (`Origin: null` for a downloaded file), verifies the signature,
and persists the nonce before serving
the operation. Refreshing is signed by that key and rotates both the Connect
credential and provider capability. A copied bearer or refresh token is
therefore insufficient, and CORS permission alone is never an operation
capability.

### Browser extensions and hosted access

Browser extensions may use the same portable manifest and device-code flow.
The SDK and hosted provider preserve their exact `chrome-extension://<id>` or
`moz-extension://<id>` origin, even though the generic URL API may serialize it
as `null`. An extension never accepts an opaque-origin token in its place, nor a
token belonging to another extension. Proof-of-possession remains required.
Portable manifests opened in an HTTP(S) page likewise retain that page's origin;
`portable` describes the authorization flow, not permission to discard origin
identity. Native and downloaded-file clients continue to use `null`.

This does not change credential-storage defaults: extension callers still need
explicit storage/key/identity adapters if credentials should survive reopening.
Previously stored opaque-origin credentials cannot substitute for an exact
extension-origin grant; authorize again rather than migrating that authority.

### Storage and `file://`

All local files have an opaque browser origin serialized as `null`. A portable
SDK instance therefore uses process-memory token storage and non-extractable
process-memory private keys by default. Portable hosted capabilities keep the
signing key for request and refresh proofs. Another downloaded file cannot inherit the
credentials through
`localStorage` or IndexedDB. Reloading or reopening the file requires
authorization again.

An embedding shell may inject custom `storage`, `keyStore`, and `identityStore`
adapters. That is
an explicit trust decision by the application. A custom key store must preserve
all four `GrantKeyRecord` fields: `agreementPublicKey`,
`agreementPrivateKey`, `signingPublicKey`, and `signingPrivateKey`. This is the
only pre-release v1 grant-key shape; legacy records are intentionally rejected.
An identity store preserves one `ApplicationIdentity` per server/application
handle and must retain its non-extractable signing private key.
`connect.environment()` reports whether the defaults are `memory`, `persistent`,
or `custom`.

Code running inside an already approved page has the page's authorized access,
as it would for a website application. A portable app must therefore avoid
untrusted scripts and should pin every CDN resource with Subresource Integrity.
