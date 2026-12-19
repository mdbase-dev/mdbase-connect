import type { ApplicationFileRequest } from "./files.js";
import {
  isMutatingOperation,
  type CollectionOperation
} from "./operations.js";
import type {
  AuthorizationBindingProtocolVersion,
  ConnectContractRequirements
} from "./compatibility.js";
import {
  AUTHORIZATION_BINDING_PROTOCOL_VERSION,
  LEGACY_AUTHORIZATION_BINDING_PROTOCOL_VERSION,
  OPERATION_TRANSPORT_PROTOCOL_VERSION,
  isSupportedAuthorizationBinding,
  isSupportedOperationTransport
} from "./compatibility.js";

export type ApplicationAuthorizationFlow = "authorization_code" | "device_code";

export interface ApplicationAuthorizationBinding {
  protocol_version: AuthorizationBindingProtocolVersion;
  authorization_id: string;
  application_id: string;
  application_declaration_id: string;
  application_manifest_digest: string;
  application_installation_id: string;
  installation_signing_public_key: string;
  grant_agreement_public_key: string;
  grant_signing_public_key: string;
  flow: ApplicationAuthorizationFlow;
  authorization_nonce: string;
  issued_at: string;
  expires_at: string;
  redirect_uri?: string;
  state?: string;
  code_challenge: string;
  contracts: ConnectContractRequirements;
  requested_operations: CollectionOperation[];
  requested_files?: ApplicationFileRequest;
  collection_id?: string;
}

export interface ApplicationAuthorizationProof {
  binding: ApplicationAuthorizationBinding;
  signature: string;
}

const INSTALLATION_ID_DOMAIN = new TextEncoder().encode(
  "mdbase-connect application installation id v2\0"
);
const AUTHORIZATION_PROOF_V4_DOMAIN = new TextEncoder().encode(
  "mdbase-connect application authorization proof v4\0"
);
const AUTHORIZATION_PROOF_V5_DOMAIN = new TextEncoder().encode(
  "mdbase-connect application authorization proof v5\0"
);

export async function applicationInstallationIdFromPublicKey(
  signingPublicKey: string
): Promise<string> {
  const signing = publicKey(signingPublicKey);
  const digest = new Uint8Array(await crypto.subtle.digest(
    "SHA-256",
    concat([INSTALLATION_ID_DOMAIN, field(signing)]) as BufferSource
  ));
  const id = digest.slice(0, 16);
  id[6] = (id[6]! & 0x0f) | 0x80;
  id[8] = (id[8]! & 0x3f) | 0x80;
  return [
    hex(id.slice(0, 4)),
    hex(id.slice(4, 6)),
    hex(id.slice(6, 8)),
    hex(id.slice(8, 10)),
    hex(id.slice(10, 16))
  ].join("-");
}

export function authorizationSigningMessage(
  binding: ApplicationAuthorizationBinding
): Uint8Array {
  const keys = [
    publicKey(binding.installation_signing_public_key),
    publicKey(binding.grant_agreement_public_key),
    publicKey(binding.grant_signing_public_key)
  ];
  if (keys.some((key, index) =>
    keys.slice(index + 1).some((other) => equalBytes(key, other)))) {
    throw new Error("Application authorization keys must be distinct.");
  }
  const nonce = canonicalBase64(binding.authorization_nonce);
  const challenge = canonicalBase64(binding.code_challenge);
  const contracts = binding.contracts;
  const recovery = contracts.operation_transport_recovery ?? [];
  const requiresDurableMutation = binding.requested_operations.some((operation) =>
    isMutatingOperation(operation, { action: "mutate" }))
    || binding.requested_files?.actions.some((action) =>
      !["list", "read"].includes(action)) === true;
  if (
    !isSupportedAuthorizationBinding(binding.protocol_version)
    || nonce.byteLength !== 32
    || !/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$/u.test(binding.application_declaration_id)
    || !/^[0-9a-f]{64}$/u.test(binding.application_manifest_digest)
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u.test(binding.issued_at)
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u.test(binding.expires_at)
    || challenge.byteLength !== 32
    || ![
      contracts.operation_transport,
      contracts.authorization_binding,
      contracts.semantic_capabilities,
      contracts.durable_mutation ?? 1
    ].every((version) => Number.isInteger(version) && version > 0)
    || contracts.authorization_binding !== binding.protocol_version
    || !isSupportedOperationTransport(contracts.operation_transport)
    || (binding.protocol_version === AUTHORIZATION_BINDING_PROTOCOL_VERSION
      && contracts.operation_transport !== OPERATION_TRANSPORT_PROTOCOL_VERSION)
    || recovery.some((version) =>
      !isSupportedOperationTransport(version)
      || version === contracts.operation_transport)
    || new Set(recovery).size !== recovery.length
    || (binding.protocol_version === LEGACY_AUTHORIZATION_BINDING_PROTOCOL_VERSION
      && recovery.length > 0)
    || (recovery.length > 0 && !requiresDurableMutation)
    || (requiresDurableMutation
      ? contracts.durable_mutation !== 1
      : contracts.durable_mutation !== undefined)
    || (binding.requested_operations.length === 0 && binding.requested_files === undefined)
    || new Set(binding.requested_operations).size !== binding.requested_operations.length
    || binding.requested_operations.some((operation) => !operation || operation.includes("\0"))
    || (binding.flow === "authorization_code"
      ? binding.redirect_uri === undefined || binding.state === undefined
      : binding.flow === "device_code"
        ? binding.redirect_uri !== undefined || binding.state !== undefined
        : true)
  ) {
    throw new Error("Application authorization binding is invalid.");
  }
  validateRequestedFiles(binding.requested_files);
  const operationFields = binding.requested_operations.map((operation) =>
    field(new TextEncoder().encode(operation)));
  return concat([
    binding.protocol_version === AUTHORIZATION_BINDING_PROTOCOL_VERSION
      ? AUTHORIZATION_PROOF_V5_DOMAIN
      : AUTHORIZATION_PROOF_V4_DOMAIN,
    u32(binding.protocol_version),
    field(uuidBytes(binding.application_id)),
    field(uuidBytes(binding.authorization_id)),
    field(new TextEncoder().encode(binding.application_declaration_id)),
    field(hexBytes(binding.application_manifest_digest)),
    field(uuidBytes(binding.application_installation_id)),
    ...keys.map(field),
    field(new TextEncoder().encode(binding.flow)),
    field(nonce),
    field(new TextEncoder().encode(binding.issued_at)),
    field(new TextEncoder().encode(binding.expires_at)),
    optionalString(binding.redirect_uri),
    optionalString(binding.state),
    field(new TextEncoder().encode(binding.code_challenge)),
    u32(contracts.operation_transport),
    ...(binding.protocol_version === AUTHORIZATION_BINDING_PROTOCOL_VERSION
      ? [u32(recovery.length), ...recovery.map(u32)]
      : []),
    u32(contracts.authorization_binding),
    u32(contracts.semantic_capabilities),
    optionalU32(contracts.durable_mutation),
    u32(operationFields.length),
    ...operationFields,
    requestedFiles(binding.requested_files),
    optionalUuid(binding.collection_id)
  ]);
}

const CLIENT_NOISE_KEY_DOMAIN = new TextEncoder().encode("mdbase-next client noise key v1\0");
const CLIENT_KEY_ATTACH_DOMAIN = new TextEncoder().encode("mdbase-next client noise key attach v1\0");
const P256_ORDER = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");

/**
 * What an application's grant signing key signs to attest its Noise static key:
 * `"mdbase-next client noise key v1\0" ‖ field(authorization_id) ‖ field(client_pk)`.
 */
export function clientNoiseKeyMessage(authorizationId: string, noisePublicKey: Uint8Array): Uint8Array {
  if (noisePublicKey.byteLength !== 32) throw new Error("Client Noise public key is invalid.");
  return concat([CLIENT_NOISE_KEY_DOMAIN, field(uuidBytes(authorizationId.toLowerCase())), field(noisePublicKey)]);
}

/**
 * What the grant signing key signs to attach a Noise key to an existing grant
 * (`POST /v1/next/grants/client-key`):
 * `"mdbase-next client noise key attach v1\0" ‖ field(grant_id) ‖ field(client_pk) ‖ field(expires_at) ‖ field(nonce)`.
 */
export function clientKeyAttachMessage(
  grantId: string,
  noisePublicKey: Uint8Array,
  expiresAt: string,
  nonce: Uint8Array
): Uint8Array {
  if (noisePublicKey.byteLength !== 32) throw new Error("Client Noise public key is invalid.");
  return concat([
    CLIENT_KEY_ATTACH_DOMAIN,
    field(uuidBytes(grantId.toLowerCase())),
    field(noisePublicKey),
    field(new TextEncoder().encode(expiresAt)),
    field(nonce)
  ]);
}

/** The low-S form of a 64-byte P-256 IEEE P1363 signature, which Connect requires for authorization proofs. */
export function lowSP256Signature(signature: Uint8Array): Uint8Array {
  if (signature.byteLength !== 64) throw new Error("P-256 signature is invalid.");
  let s = 0n;
  for (const byte of signature.subarray(32)) s = (s << 8n) | BigInt(byte);
  if (s === 0n || s >= P256_ORDER) throw new Error("P-256 signature is invalid.");
  const output = signature.slice();
  if (s <= P256_ORDER / 2n) return output;
  let low = P256_ORDER - s;
  for (let index = 63; index >= 32; index--) {
    output[index] = Number(low & 0xffn);
    low >>= 8n;
  }
  return output;
}

/** A P-256 key that signs authorization messages. `sign` returns the raw 64-byte IEEE P1363 signature. */
export interface ApplicationAuthorizationSigner {
  readonly publicKey: string;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

export interface ApplicationAuthorizationRequestInput {
  /** Connect's registered application ID and the manifest digest it returned. */
  readonly applicationId: string;
  readonly manifestDigest: string;
  /** The manifest's own `id`. */
  readonly declarationId: string;
  readonly redirectUri: string;
  readonly operations: readonly CollectionOperation[];
  readonly files?: ApplicationFileRequest;
  readonly contracts: ConnectContractRequirements;
  readonly collectionId?: string;
  readonly installation: ApplicationAuthorizationSigner;
  readonly grantAgreementPublicKey: string;
  readonly grantSigning: ApplicationAuthorizationSigner;
  /** The X25519 Noise static key the grant will be bound to. */
  readonly noisePublicKey: Uint8Array;
  /** Supplied when the caller already holds the request's ID, state and PKCE challenge; otherwise generated. */
  readonly pkce?: { readonly authorizationId: string; readonly state: string; readonly codeChallenge: string };
  readonly authorizationNonce?: string;
  readonly now?: Date;
}

export interface ApplicationAuthorizationRequest {
  readonly authorizationId: string;
  readonly state: string;
  /** The PKCE verifier for the token exchange; absent when the caller supplied `pkce`. */
  readonly codeVerifier?: string;
  readonly binding: ApplicationAuthorizationBinding;
  /** The form body of `POST /oauth/authorization_request`. */
  readonly form: URLSearchParams;
}

const AUTHORIZATION_REQUEST_LIFETIME_MS = 10 * 60_000;

/**
 * Build and sign an authorization-code request: the v5 binding, its installation proof and the
 * grant signing key's attestation of the Noise key, ready to post to `/oauth/authorization_request`.
 */
export async function createApplicationAuthorizationRequest(
  input: ApplicationAuthorizationRequestInput & { readonly pkce?: undefined }
): Promise<ApplicationAuthorizationRequest & { readonly codeVerifier: string }>;
export async function createApplicationAuthorizationRequest(
  input: ApplicationAuthorizationRequestInput
): Promise<ApplicationAuthorizationRequest>;
export async function createApplicationAuthorizationRequest(
  input: ApplicationAuthorizationRequestInput
): Promise<ApplicationAuthorizationRequest> {
  let codeVerifier: string | undefined;
  let pkce = input.pkce;
  if (!pkce) {
    codeVerifier = base64Url(randomBytes(32));
    pkce = {
      authorizationId: crypto.randomUUID(),
      state: base64Url(randomBytes(24)),
      codeChallenge: base64Url(new Uint8Array(await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(codeVerifier) as BufferSource
      )))
    };
  }
  const issued = input.now ?? new Date();
  const binding: ApplicationAuthorizationBinding = {
    protocol_version: AUTHORIZATION_BINDING_PROTOCOL_VERSION,
    authorization_id: pkce.authorizationId,
    application_id: input.applicationId,
    application_declaration_id: input.declarationId,
    application_manifest_digest: input.manifestDigest,
    application_installation_id: await applicationInstallationIdFromPublicKey(input.installation.publicKey),
    installation_signing_public_key: input.installation.publicKey,
    grant_agreement_public_key: input.grantAgreementPublicKey,
    grant_signing_public_key: input.grantSigning.publicKey,
    flow: "authorization_code",
    authorization_nonce: input.authorizationNonce ?? base64Url(randomBytes(32)),
    issued_at: issued.toISOString(),
    expires_at: new Date(issued.getTime() + AUTHORIZATION_REQUEST_LIFETIME_MS).toISOString(),
    redirect_uri: input.redirectUri,
    state: pkce.state,
    code_challenge: pkce.codeChallenge,
    contracts: input.contracts,
    requested_operations: [...input.operations],
    ...(input.files ? { requested_files: input.files } : {}),
    ...(input.collectionId ? { collection_id: input.collectionId } : {})
  };
  const proof: ApplicationAuthorizationProof = {
    binding,
    signature: base64Url(lowSP256Signature(await input.installation.sign(authorizationSigningMessage(binding))))
  };
  const clientNoiseKey = {
    public_key: base64Url(input.noisePublicKey),
    signature: base64Url(lowSP256Signature(await input.grantSigning.sign(
      clientNoiseKeyMessage(pkce.authorizationId, input.noisePublicKey)
    )))
  };
  const form = new URLSearchParams({
    client_id: input.applicationId,
    redirect_uri: input.redirectUri,
    code_challenge: pkce.codeChallenge,
    code_challenge_method: "S256",
    state: pkce.state,
    operations: input.operations.join(","),
    ...(input.collectionId ? { collection_id: input.collectionId } : {}),
    application_authorization: JSON.stringify(proof),
    client_noise_key: JSON.stringify(clientNoiseKey)
  });
  return {
    authorizationId: pkce.authorizationId,
    state: pkce.state,
    ...(codeVerifier ? { codeVerifier } : {}),
    binding,
    form
  };
}

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function optionalU32(value: number | undefined): Uint8Array {
  return value === undefined
    ? new Uint8Array(1)
    : concat([new Uint8Array([1]), u32(value)]);
}

function validateRequestedFiles(
  files: ApplicationAuthorizationBinding["requested_files"]
): void {
  if (files === undefined) return;
  if (
    files.actions.length === 0
    || new Set(files.actions).size !== files.actions.length
    || (files.scope.kind === "selected_folders"
      && (files.scope.folders.length === 0
        || new Set(files.scope.folders).size !== files.scope.folders.length
        || files.scope.folders.some((folder) => !folder || folder.includes("\0"))))
  ) {
    throw new Error("Application authorization file request is invalid.");
  }
}

function requestedFiles(
  files: ApplicationAuthorizationBinding["requested_files"]
): Uint8Array {
  if (files === undefined) return new Uint8Array(1);
  const actions = files.actions.map((action) => field(new TextEncoder().encode(action)));
  return concat([
    new Uint8Array([1]),
    u32(actions.length),
    ...actions,
    field(new TextEncoder().encode(files.scope.kind)),
    ...(files.scope.kind === "selected_folders"
      ? [
          u32(files.scope.folders.length),
          ...files.scope.folders.map((folder) => field(new TextEncoder().encode(folder)))
        ]
      : [])
  ]);
}

function optionalString(value: string | undefined): Uint8Array {
  return value === undefined
    ? new Uint8Array(1)
    : concat([new Uint8Array([1]), field(new TextEncoder().encode(value))]);
}

function optionalUuid(value: string | undefined): Uint8Array {
  return value === undefined
    ? new Uint8Array(1)
    : concat([new Uint8Array([1]), field(uuidBytes(value))]);
}

function publicKey(value: string): Uint8Array {
  const key = canonicalBase64(value);
  if (key.byteLength !== 65 || key[0] !== 4) {
    throw new Error("Application authorization public key is invalid.");
  }
  return key;
}

function canonicalBase64(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error("Invalid base64url value.");
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  const binary = atob(padded);
  if (btoa(binary) !== padded) throw new Error("Non-canonical base64url value.");
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function uuidBytes(value: string): Uint8Array {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) {
    throw new Error("Invalid UUID value.");
  }
  const compact = value.replaceAll("-", "");
  return hexBytes(compact);
}

function hexBytes(value: string): Uint8Array {
  if (!/^[0-9a-f]+$/u.test(value) || value.length % 2 !== 0) {
    throw new Error("Invalid hexadecimal value.");
  }
  return Uint8Array.from(
    { length: value.length / 2 },
    (_, index) => Number.parseInt(value.slice(index * 2, index * 2 + 2), 16)
  );
}

function field(value: Uint8Array): Uint8Array {
  return concat([u32(value.byteLength), value]);
}

function u32(value: number): Uint8Array {
  const output = new Uint8Array(4);
  new DataView(output.buffer).setUint32(0, value, false);
  return output;
}

function concat(values: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(values.reduce(
    (length, value) => length + value.byteLength,
    0
  ));
  let offset = 0;
  for (const value of values) {
    output.set(value, offset);
    offset += value.byteLength;
  }
  return output;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength
    && left.every((value, index) => value === right[index]);
}

function hex(value: Uint8Array): string {
  return [...value].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
