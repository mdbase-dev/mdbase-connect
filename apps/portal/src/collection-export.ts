import {
  APPLICATION_AUTHORIZATION_PROTOCOL_VERSION,
  applicationInstallationIdFromPublicKey,
  authorizationContractRequirements,
  authorizationFiles,
  authorizationOperations,
  authorizationSigningMessage,
  semanticContractVersion,
  type ApplicationAuthorizationBinding
} from "@mdbase-dev/connect-protocol";
import { parseVersionedAppManifest } from "@mdbase-dev/connect-protocol/manifest";
import {
  connect,
  generateKeyPair,
  isMdbaseError,
  parseCollectionAvailability,
  readMany,
  relayConnector,
  routeFromControl,
  type CollectionAvailability,
  type CollectionUnavailableReason,
  type ControlRouteResponse,
  type FileView,
  type MdbaseClient,
  type WebSocketFactory
} from "@mdbase-dev/sdk/thin-client";
import { zipSync, type Zippable } from "fflate";

const EXPORT_APP_ID = "dev.mdbase.connect-export";
const EXPORT_APP_NAME = "mdbase Connect";
const EXPORT_APP_VERSION = "1.0.0";
const NOISE_KEY_DOMAIN = new TextEncoder().encode("mdbase-next client noise key v1\0");
const P256_ORDER = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const RECORD_BATCH_SIZE = 64;
const READ_CONCURRENCY = 4;
/** How long a just-approved grant may take to reach the device or hosted replica. */
const APPROVAL_WAIT_MS = 30_000;
const APPROVAL_POLL_MS = 1_000;
/** Attempts per file download; a dropped link reconnects on the same grant in between. */
const FILE_READ_ATTEMPTS = 3;
const REVOKE_TIMEOUT_MS = 10_000;

/** Formats that are already compressed; store them without wasting CPU on deflate. */
const STORED_EXTENSIONS = new Set([
  ".7z", ".aac", ".avif", ".br", ".bz2", ".flac", ".gif", ".gz", ".heic", ".jpeg", ".jpg",
  ".m4a", ".m4v", ".mkv", ".mov", ".mp3", ".mp4", ".ogg", ".opus", ".pdf", ".png", ".rar",
  ".webm", ".webp", ".woff", ".woff2", ".xz", ".zip", ".zst"
]);

export type ExportCollectionMode = "local" | "cloud_copy" | "private";

export type CollectionExportProgress =
  | { phase: "connecting" }
  | { phase: "waiting_for_device" }
  | { phase: "reading_files"; completed: number; total: number }
  | { phase: "building_zip"; files: number };

export interface ExportableCollectionClient {
  readonly resources: Pick<MdbaseClient["resources"], "list" | "get">;
  pages: MdbaseClient["pages"];
  get: MdbaseClient["get"];
  readonly files: Pick<MdbaseClient["files"], "listPage" | "downloadStream">;
}

export interface PortalExportOptions {
  baseUrl: string;
  collectionId: string;
  collectionName: string;
  mode: ExportCollectionMode;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  webSocket?: WebSocketFactory;
  onProgress?: (progress: CollectionExportProgress) => void;
  /** Testing seam: inject a pre-opened SDK client instead of running the live grant handshake. */
  openClient?: (options: {
    collectionId: string;
    mode: ExportCollectionMode;
    signal?: AbortSignal;
    onProgress?: (progress: CollectionExportProgress) => void;
  }) => Promise<{ client: ExportableCollectionClient; close(): Promise<void> | void }>;
}

export interface CollectionExportResult {
  bytes: Uint8Array;
  filename: string;
  fileCount: number;
}

export class CollectionExportUnavailableError extends Error {
  constructor(
    public readonly reason: CollectionUnavailableReason | "connector_offline" | "connector_paused" | "not_yet_migrated",
    message: string
  ) {
    super(message);
    this.name = "CollectionExportUnavailableError";
  }
}

export class CollectionExportUnauthenticatedError extends Error {
  constructor(message = "Sign in to mdbase Connect again to export this collection.") {
    super(message);
    this.name = "CollectionExportUnauthenticatedError";
  }
}

/** Turn a collection display name into a safe `.zip` filename. */
export function sanitizeZipFilename(collectionName: string): string {
  const cleaned = collectionName
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, "")
    .replace(/[/\\:*?"<>|]/g, "-")
    .replace(/\s+/gu, " ")
    .replace(/^[.\s-]+|[.\s-]+$/gu, "")
    .slice(0, 120)
    .replace(/[.\s-]+$/gu, "");
  const base = cleaned || "collection";
  return base.toLowerCase().endsWith(".zip") ? base : `${base}.zip`;
}

/** Validate a collection-relative POSIX path returned by the runtime before writing it into a zip. */
export function normalizeArchivePath(rawPath: string): string {
  if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) {
    throw new Error(`Invalid archive path: ${rawPath}`);
  }
  const normalized = rawPath.replace(/^\/+/, "");
  const segments = normalized.split("/");
  if (!normalized || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Invalid archive path: ${rawPath}`);
  }
  return normalized;
}

function shouldStoreUncompressed(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return STORED_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

/** Package collection-relative files into a deterministic zip archive in browser memory. */
export function buildCollectionZip(files: ReadonlyMap<string, Uint8Array>): Uint8Array {
  const entries: Zippable = {};
  const sortedPaths = [...files.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  for (const rawPath of sortedPaths) {
    const path = normalizeArchivePath(rawPath);
    const bytes = files.get(rawPath)!;
    entries[path] = [bytes, { level: shouldStoreUncompressed(path) ? 0 : 6 }];
  }
  return zipSync(entries);
}

/** Trigger a browser download for a built zip archive. */
export function triggerZipDownload(bytes: Uint8Array, filename: string): void {
  const blob = new Blob([bytes as BlobPart], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Keep the object URL alive briefly so the browser can start the download.
    globalThis.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  let index = 0;
  async function next(): Promise<void> {
    while (index < items.length) {
      signal?.throwIfAborted();
      const current = items[index++]!;
      await worker(current);
    }
  }
  const slots = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: slots }, () => next()));
}

/**
 * Read every file in an mdbase collection through the runtime/SDK APIs:
 * - tracked definitions/resources (`mdbase.yaml`, type definitions, contracts, schemas, receipts)
 * - Markdown records with exact YAML frontmatter and body
 * - non-record files (and any unindexed Markdown files) byte-for-byte
 */
export async function collectCollectionFiles(
  client: ExportableCollectionClient,
  options: { signal?: AbortSignal; onProgress?: (progress: CollectionExportProgress) => void } = {}
): Promise<Map<string, Uint8Array>> {
  const { signal, onProgress } = options;
  signal?.throwIfAborted();

  // 1. Enumerate tracked collection definitions/resources (mdbase.yaml, types, contracts, receipts).
  const resourcePaths: string[] = [];
  let resourceCursor: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const page = await client.resources.list({
      text: false,
      ...(resourceCursor ? { cursor: resourceCursor } : {}),
      signal
    });
    for (const resource of page.resources) resourcePaths.push(resource.path);
    if (page.complete) break;
    if (!page.cursor) throw new Error("Collection definition inventory was incomplete.");
    resourceCursor = page.cursor;
  }

  // 2. Enumerate indexed Markdown records (metadata only, then read exact documents in batches).
  const recordIds: string[] = [];
  for await (const page of client.pages({}, {
    signal,
    onReset: () => {
      recordIds.length = 0;
    }
  })) {
    signal?.throwIfAborted();
    if (page.complete === false) {
      throw new Error("The collection is still finishing its initial sync. Try again in a moment.");
    }
    for (const record of page.records) recordIds.push(record.id);
  }

  // 3. Enumerate non-record files (and unindexed Markdown files such as >1 MiB notes).
  const fileViews: FileView[] = [];
  let fileCursor: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const page = await client.files.listPage({
      ...(fileCursor ? { cursor: fileCursor } : {}),
      signal
    });
    for (const file of page.files) fileViews.push(file);
    if (!page.cursor) {
      if (!page.complete) throw new Error("Collection file inventory was incomplete.");
      break;
    }
    fileCursor = page.cursor;
  }

  const total = resourcePaths.length + recordIds.length + fileViews.length;
  let completed = 0;
  const encoder = new TextEncoder();
  const files = new Map<string, Uint8Array>();
  const report = () => onProgress?.({ phase: "reading_files", completed, total });
  report();

  // 4. Read exact resource sources.
  await runWithConcurrency(resourcePaths, READ_CONCURRENCY, async (path) => {
    const resource = await client.resources.get(path, { signal });
    if (typeof resource.text !== "string") {
      throw new Error(`Missing source for collection definition ${path}.`);
    }
    files.set(normalizeArchivePath(resource.path), encoder.encode(resource.text));
    completed += 1;
    report();
  }, signal);

  // 5. Read exact Markdown record documents in bounded batches.
  for (let offset = 0; offset < recordIds.length; offset += RECORD_BATCH_SIZE) {
    signal?.throwIfAborted();
    const batch = recordIds.slice(offset, offset + RECORD_BATCH_SIZE);
    const records = await readMany(client, batch, {
      include: { document: true },
      concurrency: READ_CONCURRENCY,
      signal
    });
    for (const record of records) {
      if (typeof record.document !== "string") {
        throw new Error(`Missing source document for record ${record.path}.`);
      }
      files.set(normalizeArchivePath(record.path), encoder.encode(record.document));
      completed += 1;
      report();
    }
  }

  // 6. Stream binary/non-record files sequentially (each replica holds one leased read region).
  for (const file of fileViews) {
    files.set(normalizeArchivePath(file.path), await downloadFile(client, file, signal));
    completed += 1;
    report();
  }

  return files;
}

/**
 * Download one file, again from the start when the link drops mid-stream. A stream
 * does not survive its session, but the client reconnects on the same grant (the
 * other reads retry inside the SDK). A file that keeps failing is named.
 */
async function downloadFile(client: ExportableCollectionClient, file: FileView, signal?: AbortSignal): Promise<Uint8Array> {
  for (let attempt = 1; ; attempt += 1) {
    signal?.throwIfAborted();
    try {
      return await readStreamBytes(client.files.downloadStream(file, { signal }), signal);
    } catch (error) {
      if (signal?.aborted || !isMdbaseError(error, "unavailable")) throw error;
      if (attempt >= FILE_READ_ATTEMPTS) {
        throw new Error(`Could not read ${file.path}: ${error.message}`, { cause: error });
      }
    }
  }
}

/** Export a collection from the signed-in portal into a browser-built `.zip` archive. */
export async function exportCollectionAsZip(options: PortalExportOptions): Promise<CollectionExportResult> {
  const { signal, onProgress } = options;
  signal?.throwIfAborted();
  onProgress?.({ phase: "connecting" });

  const session = options.openClient
    ? await options.openClient({
        collectionId: options.collectionId,
        mode: options.mode,
        signal,
        onProgress
      })
    : await openPortalExportSession(options);

  try {
    const files = await collectCollectionFiles(session.client, { signal, onProgress });
    signal?.throwIfAborted();
    onProgress?.({ phase: "building_zip", files: files.size });
    const bytes = buildCollectionZip(files);
    return {
      bytes,
      filename: sanitizeZipFilename(options.collectionName),
      fileCount: files.size
    };
  } finally {
    await session.close();
  }
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

function uint32Be(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

function uuidBytes(value: string): Uint8Array {
  if (!UUID_PATTERN.test(value)) throw new Error("Expected a collection UUID.");
  const hex = value.replaceAll("-", "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function signP256LowS(key: CryptoKey, message: Uint8Array): Promise<Uint8Array> {
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, message as BufferSource));
  if (signature.length !== 64) throw new Error("Unexpected P-256 signature length.");
  let s = 0n;
  for (const byte of signature.subarray(32)) s = (s << 8n) | BigInt(byte);
  if (s <= P256_ORDER / 2n) return signature;
  let low = P256_ORDER - s;
  for (let i = 63; i >= 32; i -= 1) {
    signature[i] = Number(low & 0xffn);
    low >>= 8n;
  }
  return signature;
}

async function generateP256Pair(algorithm: "ECDSA" | "ECDH", usages: KeyUsage[]): Promise<{ privateKey: CryptoKey; publicKey: string }> {
  const pair = (await crypto.subtle.generateKey({ name: algorithm, namedCurve: "P-256" }, false, usages)) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { privateKey: pair.privateKey, publicKey: base64Url(raw) };
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Export cancelled", "AbortError"));
      return;
    }
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Export cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function parseJsonBody(response: Response): Promise<Record<string, unknown> | null> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function apiErrorField(body: Record<string, unknown> | null): { code?: string; message?: string } {
  const err = body?.error;
  if (!err || typeof err !== "object" || Array.isArray(err)) return {};
  const record = err as Record<string, unknown>;
  return {
    ...(typeof record.code === "string" ? { code: record.code } : {}),
    ...(typeof record.message === "string" ? { message: record.message } : {})
  };
}

function isTransientReplicaAdmissionError(error: unknown): boolean {
  if (!isMdbaseError(error)) return false;
  return error.reason === "grant_pending_approval"
    || error.reason === "unknown_grant"
    || error.reason === "approval_required"
    || error.reason === "opening";
}

function buildExportManifest(origin: string) {
  return {
    manifest_version: 1 as const,
    id: EXPORT_APP_ID,
    name: EXPORT_APP_NAME,
    homepage: `${origin}/`,
    redirect_uris: [`${origin}/export-callback`],
    requirements: {
      contracts: [],
      capabilities: {
        contract_version: 2 as const,
        required: ["collection.read" as const]
      },
      files: {
        required: ["list" as const, "read" as const],
        scope: { kind: "collection" as const }
      },
      access: "full_collection" as const
    }
  };
}

/**
 * Open an ephemeral, read-only SDK session to a collection owned by the signed-in portal user.
 *
 * Uses the existing application authorization + Noise IK transport path so:
 * - the local connector remains the final authorization boundary for Local collections;
 * - Private collections connect end-to-end encrypted to an online user device over the relay;
 * - Cloud copy collections connect directly to the hosted replica over Noise IK;
 * - the control plane never sees plaintext or persists record payloads;
 * - the ephemeral grant is revoked as soon as the export finishes, fails, or is cancelled.
 */
async function openPortalExportSession(
  options: PortalExportOptions
): Promise<{ client: MdbaseClient; close(): Promise<void> }> {
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const { signal, onProgress } = options;
  const origin = new URL(options.baseUrl).origin;
  const redirectUri = `${origin}/export-callback`;
  const manifest = buildExportManifest(origin);
  const parsedManifest = parseVersionedAppManifest(manifest, { allowLocal: true });
  const operations = authorizationOperations(parsedManifest.manifest, {});
  const files = authorizationFiles(parsedManifest.manifest.requirements);
  const contracts = authorizationContractRequirements(
    operations,
    files,
    undefined,
    semanticContractVersion(parsedManifest.manifest.requirements)
  );

  // 1. Register (or reuse) the portal's read-only export manifest.
  const registerRes = await fetcher(`${origin}/v1/apps/register`, {
    method: "POST",
    credentials: "omit",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ manifest }),
    signal
  });
  const registerBody = await parseJsonBody(registerRes);
  const appRecord = registerBody?.application as { id?: unknown; manifest_digest?: unknown } | undefined;
  if (!registerRes.ok || typeof appRecord?.id !== "string" || typeof appRecord?.manifest_digest !== "string") {
    throw new Error(apiErrorField(registerBody).message ?? "Could not start collection export.");
  }
  const applicationId = appRecord.id;
  const manifestDigest = appRecord.manifest_digest;

  // 2. Generate ephemeral browser-only keys for this single export session.
  const [installationSigning, grantAgreement, grantSigning] = await Promise.all([
    generateP256Pair("ECDSA", ["sign"]),
    generateP256Pair("ECDH", ["deriveBits"]),
    generateP256Pair("ECDSA", ["sign"])
  ]);
  const noiseKey = generateKeyPair();
  let authorizationGrantId: string | null = null;
  let client: MdbaseClient | null = null;

  const cleanup = async () => {
    client?.close();
    client = null;
    noiseKey.secretKey.fill(0);
    if (authorizationGrantId) {
      const grantToRevoke = authorizationGrantId;
      authorizationGrantId = null;
      const revokeController = new AbortController();
      const timer = globalThis.setTimeout(() => revokeController.abort(), REVOKE_TIMEOUT_MS);
      try {
        await fetcher(`${origin}/v1/grants/${encodeURIComponent(grantToRevoke)}`, {
          method: "DELETE",
          credentials: "include",
          headers: { accept: "application/json" },
          signal: revokeController.signal
        });
      } catch {
        // Best-effort cleanup of the ephemeral export grant.
      } finally {
        globalThis.clearTimeout(timer);
      }
    }
  };

  try {
    const installationId = await applicationInstallationIdFromPublicKey(installationSigning.publicKey);
    const verifier = base64Url(randomBytes(32));
    const codeChallenge = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    const state = base64Url(randomBytes(24));
    const authorizationId = crypto.randomUUID();
    const issued = new Date();
    const binding: ApplicationAuthorizationBinding = {
      protocol_version: APPLICATION_AUTHORIZATION_PROTOCOL_VERSION,
      authorization_id: authorizationId,
      application_id: applicationId,
      application_declaration_id: EXPORT_APP_ID,
      application_manifest_digest: manifestDigest,
      application_installation_id: installationId,
      installation_signing_public_key: installationSigning.publicKey,
      grant_agreement_public_key: grantAgreement.publicKey,
      grant_signing_public_key: grantSigning.publicKey,
      flow: "authorization_code",
      authorization_nonce: base64Url(randomBytes(32)),
      issued_at: issued.toISOString(),
      expires_at: new Date(issued.getTime() + 10 * 60_000).toISOString(),
      redirect_uri: redirectUri,
      state,
      code_challenge: codeChallenge,
      contracts,
      requested_operations: [...operations],
      ...(files ? { requested_files: files } : {}),
      collection_id: options.collectionId
    };
    const proof = {
      binding,
      signature: base64Url(await signP256LowS(installationSigning.privateKey, authorizationSigningMessage(binding)))
    };
    const noiseKeyMessage = concatBytes(
      NOISE_KEY_DOMAIN,
      uint32Be(16),
      uuidBytes(authorizationId),
      uint32Be(32),
      noiseKey.publicKey
    );
    const clientNoiseKey = {
      public_key: base64Url(noiseKey.publicKey),
      signature: base64Url(await signP256LowS(grantSigning.privateKey, noiseKeyMessage))
    };

    // 3. Create the authorization request.
    const startRes = await fetcher(`${origin}/oauth/authorization_request`, {
      method: "POST",
      credentials: "omit",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        client_id: applicationId,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state,
        operations: operations.join(","),
        collection_id: options.collectionId,
        application_authorization: JSON.stringify(proof),
        client_noise_key: JSON.stringify(clientNoiseKey)
      }),
      signal
    });
    const startBody = await parseJsonBody(startRes);
    if (!startRes.ok || startBody?.authorization_id !== authorizationId) {
      throw new Error(apiErrorField(startBody).message ?? "Could not start export authorization.");
    }

    // 4. Bind the request to the signed-in portal session.
    const claimRes = await fetcher(`${origin}/oauth/authorize?request_id=${encodeURIComponent(authorizationId)}`, {
      method: "GET",
      credentials: "include",
      redirect: "manual",
      signal
    });
    const redirectLocation = claimRes.headers.get("location") ?? "";
    if (claimRes.status === 401 || redirectLocation.startsWith("/login")) {
      throw new CollectionExportUnauthenticatedError();
    }
    if (claimRes.status >= 400) {
      const claimBody = await parseJsonBody(claimRes);
      throw new Error(apiErrorField(claimBody).message ?? "Could not authorize collection export.");
    }

    // 5. For Local collections, fetch the live offer from the online local connector.
    let offerId: string | undefined;
    if (options.mode === "local") {
      const inspectRes = await fetcher(`${origin}/v1/authorization-requests/${encodeURIComponent(authorizationId)}`, {
        method: "GET",
        credentials: "include",
        headers: { accept: "application/json" },
        signal
      });
      if (inspectRes.status === 401) throw new CollectionExportUnauthenticatedError();
      const inspectBody = await parseJsonBody(inspectRes);
      if (!inspectRes.ok || !inspectBody) {
        throw new Error(apiErrorField(inspectBody).message ?? "Could not reach the computer holding this collection.");
      }
      const offered = Array.isArray(inspectBody.collections)
        ? (inspectBody.collections as Array<{ id?: unknown; offer_id?: unknown }>)
        : [];
      const match = offered.find(
        (entry) => typeof entry.id === "string" && entry.id.toLowerCase() === options.collectionId.toLowerCase() && typeof entry.offer_id === "string"
      );
      if (!match || typeof match.offer_id !== "string") {
        const unavailable = Array.isArray(inspectBody.unavailable_connectors)
          ? (inspectBody.unavailable_connectors as Array<{ reason?: unknown }>)
          : [];
        const paused = unavailable.some((entry) => entry.reason === "paused");
        throw new CollectionExportUnavailableError(
          paused ? "connector_paused" : "connector_offline",
          paused
            ? "Access to this collection is paused on its computer."
            : "The computer holding this collection is offline."
        );
      }
      offerId = match.offer_id;
    }

    // 6. Approve the ephemeral read-only grant as the signed-in owner.
    const approveRes = await fetcher(`${origin}/v1/authorization-requests/${encodeURIComponent(authorizationId)}/approve`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        collection_id: options.collectionId,
        ...(offerId ? { offer_id: offerId } : {}),
        operations: [...operations],
        file_actions: ["list", "read"],
        contract_setups: []
      }),
      signal
    });
    if (approveRes.status === 401) throw new CollectionExportUnauthenticatedError();
    const approveBody = await parseJsonBody(approveRes);
    if (!approveRes.ok) {
      const err = apiErrorField(approveBody);
      if (err.code === "not_yet_migrated" || err.code === "collection_not_yet_migrated") {
        throw new CollectionExportUnavailableError("not_yet_migrated", err.message ?? "Update mdbase Connect on your computer before exporting this collection.");
      }
      throw new Error(err.message ?? "Could not approve export access.");
    }

    // 7. Read the authorization code from the approved request status.
    const statusRes = await fetcher(`${origin}/v1/authorization-requests/${encodeURIComponent(authorizationId)}/status`, {
      method: "GET",
      credentials: "include",
      headers: { accept: "application/json" },
      signal
    });
    if (statusRes.status === 401) throw new CollectionExportUnauthenticatedError();
    const statusBody = await parseJsonBody(statusRes);
    if (!statusRes.ok || statusBody?.status !== "approved" || typeof statusBody.redirect_uri !== "string") {
      throw new Error(apiErrorField(statusBody).message ?? "Export authorization did not complete.");
    }
    const callbackUrl = new URL(statusBody.redirect_uri);
    const code = callbackUrl.searchParams.get("code");
    if (!code || callbackUrl.searchParams.get("state") !== state) {
      throw new Error("Export authorization callback was invalid.");
    }

    // 8. Exchange the authorization code for an access token.
    const tokenRes = await fetcher(`${origin}/oauth/token`, {
      method: "POST",
      credentials: "omit",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: applicationId,
        redirect_uri: redirectUri,
        code_verifier: verifier
      }),
      signal
    });
    const tokenBody = await parseJsonBody(tokenRes);
    if (!tokenRes.ok || typeof tokenBody?.access_token !== "string" || typeof tokenBody?.grant_id !== "string") {
      throw new Error(apiErrorField(tokenBody).message ?? "Could not issue an export token.");
    }
    const accessToken = tokenBody.access_token;
    authorizationGrantId = tokenBody.grant_id;

    // 9. Resolve the route and open a Noise IK session to the hosted replica or online device.
    const deadline = Date.now() + APPROVAL_WAIT_MS;
    for (;;) {
      signal?.throwIfAborted();
      const routeRes = await fetcher(`${origin}/v1/next/collections/${encodeURIComponent(options.collectionId)}/route`, {
        method: "GET",
        credentials: "omit",
        headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
        signal
      });
      const routeBody = await parseJsonBody(routeRes);
      if (!routeRes.ok || !routeBody) {
        const err = apiErrorField(routeBody);
        if (err.code === "not_yet_migrated" || err.code === "collection_not_yet_migrated") {
          throw new CollectionExportUnavailableError("not_yet_migrated", err.message ?? "Update mdbase Connect on your computer before exporting this collection.");
        }
        throw new Error(err.message ?? "Could not locate a replica for this collection.");
      }
      const route = routeBody as unknown as ControlRouteResponse;
      const availability: CollectionAvailability | null = parseCollectionAvailability(route.availability);
      if (availability?.state === "unavailable") {
        if (availability.reason === "approval_required" && Date.now() < deadline) {
          onProgress?.({ phase: "waiting_for_device" });
          await abortableDelay(APPROVAL_POLL_MS, signal);
          continue;
        }
        throw new CollectionExportUnavailableError(availability.reason, `Collection is unavailable (${availability.reason}).`);
      }
      if (availability?.state === "opening") {
        if (Date.now() < deadline) {
          onProgress?.({ phase: "waiting_for_device" });
          await abortableDelay(APPROVAL_POLL_MS, signal);
          continue;
        }
        throw new CollectionExportUnavailableError("device_offline", "Timed out waiting for the collection to open.");
      }
      const relayRoute = routeFromControl(route, accessToken);
      if (!relayRoute) {
        throw new CollectionExportUnavailableError(
          route.reason === "no_device_registered" ? "no_device_registered" : "device_offline",
          "No online device or hosted replica is available to serve this collection."
        );
      }

      const connector = relayConnector({
        collection: options.collectionId,
        grant: route.grant,
        staticKey: noiseKey,
        resolveRoute: async () => relayRoute,
        ...(options.webSocket ? { webSocket: options.webSocket } : {})
      });
      try {
        client = await connect({
          connector,
          app: { name: EXPORT_APP_NAME, version: EXPORT_APP_VERSION },
          reconnect: { minDelayMs: 250, maxDelayMs: 2_000 },
          signal
        });
        return { client, close: cleanup };
      } catch (error) {
        client?.close();
        client = null;
        if (isTransientReplicaAdmissionError(error) && Date.now() < deadline) {
          onProgress?.({ phase: "waiting_for_device" });
          await abortableDelay(APPROVAL_POLL_MS, signal);
          continue;
        }
        // The route names the hosted replica as soon as the grant is approved, but the
        // replica only admits it once it has read the grant from the collection log,
        // a few seconds later. Until then it closes the socket at hello, without a
        // reason. Retry on this grant: a new export would mint a new grant and race again.
        if (relayRoute.prologueFirst && isMdbaseError(error, "unavailable") && Date.now() < deadline) {
          await abortableDelay(APPROVAL_POLL_MS, signal);
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
}
