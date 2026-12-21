/**
 * Application grants for web apps: OAuth authorization code + PKCE against the
 * Connect portal, with the grant's Noise client key registered at consent
 * (`client_noise_key`, attested by the grant signing key), then thin-client sessions
 * to a Private collection over the relay (Noise IK to one of the account's devices).
 *
 * The CP grant is only an offer: the collection's replica admits the app after the
 * user approves it in the mdbase desktop app. Until then the collection is listed as
 * `unavailable/approval_required`.
 *
 * Storage: see `grant-store.ts`. Access tokens stay in memory; the refresh token is
 * encrypted under a non-extractable key; the Noise key is non-extractable.
 */
import {
  APPLICATION_AUTHORIZATION_PROTOCOL_VERSION,
  AUTHORITY_PROOF_DOMAIN,
  AUTHORITY_PROOF_HEADERS,
  AUTHORITY_PROOF_VERSION,
  applicationInstallationIdFromPublicKey,
  authorizationSigningMessage,
  type ApplicationAuthorizationBinding,
} from "@mdbase-dev/connect-protocol";
import { FILE_ACTIONS } from "../application/file-access.js";
import type { FileAction } from "../files.js";
import { mobileGrantReturnUrl } from "../application/return-url.js";
import { urlOrigin } from "../app-host/app-origin.js";
import { selectAppEnvironment } from "../app-host/app-environment.js";
import type { AppInstallationCollection, AppInstallationTimerChannel } from "../app-host/installation-sign-in.js";
import { applicationDeclaration, type MdbaseApplicationDeclaration } from "../application/declaration.js";
import { applicationStorageNamespace, applicationStorageOwner } from "../application/storage-scope.js";
import { compileApplicationManifest } from "../application/manifest.js";
import { appReleaseTrust } from "../application/packaged-trust.js";
import { resolveApplicationRegistration, type ApplicationRegistration } from "../application/registration.js";
import { uuidToBytes } from "../codec.js";
import {
  collectionUnavailableError,
  parseCollectionAvailability,
  type CollectionAvailability,
} from "../collection-availability.js";
import { isMdbaseError, mdbaseError, type MdbaseError } from "../errors.js";
import { fieldOf } from "../plain.js";
import { attemptTargets, isRetryableTargetError, orderTargets, type NextRouteResponse } from "../transport/next-relay.js";
import { clientPrologue, type StaticKey } from "../transport/noise.js";
import { noiseConnector, type MessageCarrier, type WebSocketFactory } from "../transport/noise-session.js";
import type { Connector } from "../transport/port.js";
import { registerNextRelayFence } from "../transport/read-fence-policy.js";
import { relayPipeCarrier } from "../transport/relay-pipe.js";
import { MdbasePeopleClient } from "../people.js";
import { TimersApi } from "../timers.js";
import { appTimerPortClient, attachAppTimerReceiver } from "../app-host/timer-port.js";
import type { AppReplicaScope } from "../app-host/owner.js";
import type { MdbaseClient } from "../client.js";
import { appGrantPeopleAuthority } from "./people.js";
import { privateCollectionSetup, type MdbasePrivateSetup } from "./setup.js";
import { protectedSetupJournal } from "./setup-attempt.js";
import {bindOriginalAppGrant,originalAppGrant} from "../transport/original-session.js";
import { indexedDbAppGrantStore, type AppGrantStore, type StoredAppGrant, type StoredAppIdentity } from "./grant-store.js";
import { nativeCompletionFromToken, type NativeCompletion } from "./native-completion.js";

/** A window the UI reserved synchronously in the user's gesture (`window.open`). */
export interface AppGrantPopup {
  navigate(url: string): void;
  close(): void;
  /** True once the person closed it. Optional; without it only the timeout applies. */
  readonly closed?: boolean;
}

/** How the redirect page's URL reaches the waiting flow. Default: a same-origin BroadcastChannel. */
export interface AppGrantCallbackPort {
  subscribe(listener: (url: string) => void): () => void;
}

export interface MdbaseAppGrantsOptions {
  readonly declaration: MdbaseApplicationDeclaration;
  /** One of the manifest's `redirect_uris`. That page calls {@link deliverAppGrantCallback}. */
  readonly redirectUri: string;
  readonly store?: AppGrantStore;
  readonly callbacks?: AppGrantCallbackPort;
  readonly fetch?: typeof fetch;
  readonly webSocket?: WebSocketFactory;
}

export interface MdbaseAuthorizeOptions {
  readonly popup: AppGrantPopup;
  /** Ask for this collection only. */
  readonly collection?: string;
  readonly signal?: AbortSignal;
  /** Default 10 minutes, at most 30. */
  readonly timeoutMs?: number;
}

/** Preparation for the SAME popup's ordinary authorization callback. No keys or tokens leave this owner. */
export interface MdbasePrepareAuthorizationOptions {
  readonly collection?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** Original protected registration challenge, canonical base64url of32 bytes. */
  readonly authorizationNonce?: string;
  /** When supplied, original Native completion must prove this account before persistence. */
  readonly expectedAccountId?: string;
}
export interface MdbasePreparedAuthorization {
  /** Exact original verified registration; the pairing bridge must match its application UUID. */
  readonly applicationId: string;
  readonly manifestDigest: string;
  readonly authorizationId: string;
  readonly authorizationUri: string;
  /** Single-use original callback/code/PKCE completion, never a navigation or new request. */
  finish(options: MdbaseAuthorizeOptions): Promise<{ collectionId: string; nativeCompletion?: NativeCompletion }>;
  /** Ends the original callback wait; does not close or replace the shared popup. */
  cancel(): void;
}

/** The account's role in a collection; `null` when Connect didn't report one. */
export type MdbaseCollectionRole = "owner" | "editor" | "viewer";
const ROLES: ReadonlySet<unknown> = new Set<MdbaseCollectionRole>(["owner", "editor", "viewer"]);

/** A Private collection this app has a grant for. */
export interface MdbasePrivateCollection {
  readonly collectionId: string;
  readonly displayName: string;
  readonly operations: readonly string[];
  /** Optional actions shown at approval of this exact Private grant. */
  readonly fileActions?: readonly FileAction[];
  /** Display and UI gating only (e.g. owner actions); Connect checks every action. */
  readonly role: MdbaseCollectionRole | null;
  readonly availability: CollectionAvailability;
}

/** One entry of the merged list: cloud copies opened by the installation, Private collections by a grant. */
export interface MdbaseCollectionEntry {
  readonly collectionId: string;
  readonly displayName: string;
  readonly kind: "cloud_copy" | "private";
  readonly availability: CollectionAvailability;
  /** The cloud copy's role, or the Private collection's when Connect reported it. */
  readonly role: MdbaseCollectionRole | null;
}

export interface MdbaseWaitOptions {
  readonly signal?: AbortSignal;
  /** Default 60 s, at most 10 minutes. */
  readonly timeoutMs?: number;
  /** Default 3 s, at least 1 s. */
  readonly intervalMs?: number;
  onAvailability?(availability: CollectionAvailability): void;
}

const CHANNEL = "mdbase.app-grant.v1";
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const REQUEST_MS = 15_000;
function canonicalChallengeNonce(value: string): boolean {
  try {
    const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
    return bytes.length === 32 && b64u(bytes) === value;
  } catch { return false; }
}
const P256_ORDER = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
const NOISE_KEY_DOMAIN = new TextEncoder().encode("mdbase-next client noise key v1\0");

/** Call from the redirect page with `location.href`; the waiting flow picks it up. */
export function deliverAppGrantCallback(url: string): void {
  const Channel = (globalThis as { BroadcastChannel?: typeof BroadcastChannel }).BroadcastChannel;
  if (!Channel) throw mdbaseError("unavailable", "BroadcastChannel is not available", "authorization_callback");
  const channel = new Channel(CHANNEL);
  channel.postMessage({ type: "callback", url: String(url) });
  channel.close();
}

function broadcastCallbacks(): AppGrantCallbackPort {
  return {
    subscribe(listener) {
      const Channel = (globalThis as { BroadcastChannel?: typeof BroadcastChannel }).BroadcastChannel;
      if (!Channel) throw mdbaseError("unavailable", "BroadcastChannel is not available", "authorization_callback");
      const channel = new Channel(CHANNEL);
      channel.onmessage = (event: MessageEvent) => {
        const data = event.data as { type?: unknown; url?: unknown } | null;
        if (data?.type === "callback" && typeof data.url === "string") listener(data.url);
      };
      return () => channel.close();
    },
  };
}

/** Cloud copies from the installation sign-in plus Private collections, by name. */
export function mergeCollectionEntries(
  cloud: readonly AppInstallationCollection[],
  privates: readonly MdbasePrivateCollection[],
): MdbaseCollectionEntry[] {
  const out = new Map<string, MdbaseCollectionEntry>();
  for (const c of cloud) {
    out.set(c.collectionId, Object.freeze({ collectionId: c.collectionId, displayName: c.displayName, kind: "cloud_copy", availability: c.availability ?? Object.freeze({ state: "available" }), role: c.role }));
  }
  for (const p of privates) {
    if (!out.has(p.collectionId)) out.set(p.collectionId, Object.freeze({ collectionId: p.collectionId, displayName: p.displayName, kind: "private", availability: p.availability, role: p.role }));
  }
  return [...out.values()].sort((a, b) => a.displayName.localeCompare(b.displayName) || a.collectionId.localeCompare(b.collectionId));
}

const b64u = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
};
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
};

/** Low-S P1363 ECDSA P-256 signature (what Connect and the daemon accept). */
async function signP256(key: CryptoKey, message: Uint8Array): Promise<Uint8Array> {
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, message as BufferSource));
  if (sig.length !== 64) throw mdbaseError("internal", "unexpected signature length", "authorization_signature");
  let s = 0n;
  for (const b of sig.subarray(32)) s = (s << 8n) | BigInt(b);
  if (s <= P256_ORDER / 2n) return sig;
  let low = P256_ORDER - s;
  for (let i = 63; i >= 32; i--) { sig[i] = Number(low & 0xffn); low >>= 8n; }
  return sig;
}

const sha256b64u = async (text: string): Promise<string> =>
  b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));

/** Connect's authority request proof headers: the grant's signing key over the
 * request (method, target, body and credential digests, time and nonce). */
async function authorityProof(key: CryptoKey, target: string, body: string, credential: string): Promise<Record<string, string>> {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomUUID();
  const message = [AUTHORITY_PROOF_DOMAIN, AUTHORITY_PROOF_VERSION, "POST", target,
    await sha256b64u(body), await sha256b64u(credential), timestamp, nonce].join("\n");
  return {
    [AUTHORITY_PROOF_HEADERS.version]: String(AUTHORITY_PROOF_VERSION),
    [AUTHORITY_PROOF_HEADERS.timestamp]: String(timestamp),
    [AUTHORITY_PROOF_HEADERS.nonce]: nonce,
    [AUTHORITY_PROOF_HEADERS.signature]: b64u(await signP256(key, new TextEncoder().encode(message))),
  };
}

async function p256Pair(usages: KeyUsage[], algorithm: "ECDSA" | "ECDH"): Promise<{ privateKey: CryptoKey; publicKey: string }> {
  const pair = (await crypto.subtle.generateKey({ name: algorithm, namedCurve: "P-256" }, false, usages)) as CryptoKeyPair;
  return { privateKey: pair.privateKey, publicKey: b64u(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))) };
}

async function noisePair(): Promise<{ privateKey: CryptoKey; publicKey: Uint8Array }> {
  let pair: CryptoKeyPair;
  try {
    pair = (await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
  } catch {
    throw mdbaseError("unavailable", "this browser cannot keep a non-extractable X25519 key", "browser_unsupported");
  }
  if (pair.privateKey.extractable) throw mdbaseError("unavailable", "the Noise key must be non-extractable", "browser_unsupported");
  return { privateKey: pair.privateKey, publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)) };
}

function staticKeyOf(grant: StoredAppGrant): StaticKey {
  return {
    publicKey: grant.noisePublicKey.slice(),
    dh: async (remote) => {
      const pub = await crypto.subtle.importKey("raw", remote as BufferSource, { name: "X25519" }, false, []);
      return new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: pub } as AlgorithmIdentifier, grant.noisePrivateKey, 256));
    },
  };
}

function bounded(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; done(): void } {
  const control = new AbortController();
  const abort = () => control.abort();
  const timer = setTimeout(abort, ms);
  (timer as { unref?: () => void }).unref?.();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) control.abort();
  return { signal: control.signal, done: () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); } };
}

type GrantIdentity = Pick<StoredAppGrant, "collection" | "owner" | "noisePublicKey">;
interface Tokens extends GrantIdentity { access: string; expiresAt: number }
interface AvailabilityProbe { ready?: { credentials: Tokens; route: NextRouteResponse; until: number; signal?: AbortSignal } }
const equalBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const sameGrant = (a: GrantIdentity, b: GrantIdentity | undefined) => !!b && a.collection === b.collection && a.owner === b.owner && equalBytes(a.noisePublicKey, b.noisePublicKey);
const sameRevision = (a: StoredAppGrant, b: StoredAppGrant | undefined) => sameGrant(a, b) && equalBytes(a.refresh, b!.refresh);
const grantChanged = () => mdbaseError("cancelled", "the stored grant changed during this operation");

// Shared across instances in this host. Without Web Locks this is NOT a
// cross-process/tab fence; browser writers all use the same exclusive Web Lock.
const localLocks = new Map<string, Promise<void>>();
async function exclusive<T>(name: string, work: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  if (locks) return locks.request(name, { mode: "exclusive" }, work) as Promise<T>;
  const previous = localLocks.get(name) ?? Promise.resolve();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  localLocks.set(name, pending);
  await previous;
  try { return await work(); }
  finally { release(); if (localLocks.get(name) === pending) localLocks.delete(name); }
}

/**
 * Application grants of one app installation (a browser profile) against its
 * Connect environment. Generic: no app-specific behaviour.
 */
export class MdbaseAppGrants {
  private readonly declaration: ReturnType<typeof applicationDeclaration>;
  private readonly cpOrigin: string;
  private readonly redirect: URL;
  private readonly fetcher: typeof fetch;
  private readonly callbacks: AppGrantCallbackPort;
  private storeValue: AppGrantStore | null;
  private registration: Promise<Readonly<ApplicationRegistration>> | null = null;
  private readonly tokens = new Map<string, Tokens>();
  private routeProbe?: AvailabilityProbe;
  private readonly refreshing = new Map<string, { grant: StoredAppGrant; work: Promise<string> }>();
  private readonly forgotten = new Set<string>();
  /** Bumped by every whole-store wipe: work prepared under an older epoch
   * (an authorization or token commit racing sign-out) must not re-save. */
  private epoch = 0;

  constructor(private readonly options: MdbaseAppGrantsOptions) {
    this.declaration = applicationDeclaration(options.declaration);
    this.cpOrigin = selectAppEnvironment({ environment: this.declaration.environment, appOrigin: this.declaration.origin, release: appReleaseTrust() }).cpOrigin;
    try { this.redirect = new URL(options.redirectUri); } catch { throw mdbaseError("invalid_request", "redirectUri must be an absolute URL", "redirect_uri"); }
    const validRedirect = this.declaration.origin.startsWith("capacitor://")
      ? mobileGrantReturnUrl(options.redirectUri, this.declaration.origin, this.declaration.manifest)
      : this.redirect.protocol === new URL(this.declaration.origin).protocol
        && this.redirect.origin === this.declaration.origin && !this.redirect.hash;
    if (!validRedirect) {
      throw mdbaseError("invalid_request", "redirectUri must be a valid callback for this app", "redirect_uri");
    }
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.callbacks = options.callbacks ?? broadcastCallbacks();
    this.storeValue = options.store ?? null;
  }

  private register(): Promise<Readonly<ApplicationRegistration>> {
    const pending = this.registration ??= resolveApplicationRegistration({
      declaration: this.options.declaration, signal: new AbortController().signal, isCurrent: () => true, fetch: this.fetcher,
    });
    pending.catch(() => { if (this.registration === pending) this.registration = null; });
    return pending;
  }

  private ownerValue: string | null = null;
  /**
   * The local owner of this app's grants: its manifest family from the ORIGINAL
   * declaration plus an optional storage namespace, never the CP-assigned id.
   * It labels the default store and binds
   * the refresh ciphertext, so a wrong registration id cannot select, use or
   * delete another app's grants.
   */
  private owner(): string {
    return this.ownerValue ??= applicationStorageOwner(compileApplicationManifest(this.declaration).manifest.id, applicationStorageNamespace(this.declaration));
  }

  private async store(): Promise<AppGrantStore> {
    if (this.storeValue) return this.storeValue;
    const owner = this.owner();
    return (this.storeValue = indexedDbAppGrantStore(this.cpOrigin, (await this.register()).id, { owner }));
  }

  private async identity(): Promise<StoredAppIdentity> {
    const store = await this.store();
    const existing = await store.getIdentity();
    if (existing) return existing;
    const created = await p256Pair(["sign"], "ECDSA");
    return store.putIdentityIfAbsent({ version: 1, privateKey: created.privateKey, publicKey: created.publicKey });
  }

  private async request(path: string, init: RequestInit, signal?: AbortSignal): Promise<{ status: number; body: Record<string, unknown> | null }> {
    const budget = bounded(signal, REQUEST_MS);
    try {
      let res: Response;
      try {
        // Signed requests only: a browser extension's host permissions would otherwise attach the
        // person's Connect cookies to a request from this origin.
        res = await this.fetcher(`${this.cpOrigin}${path}`, { ...init, redirect: "error", credentials: "omit", signal: budget.signal });
      } catch {
        if (signal?.aborted) throw mdbaseError("cancelled", "request cancelled");
        throw mdbaseError("unavailable", "cannot reach the control plane", "control_unreachable");
      }
      let body: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = await res.json();
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      } catch { body = null; }
      return { status: res.status, body };
    } finally { budget.done(); }
  }

  /**
   * Ask the person for access in the popup: Connect's consent lists their
   * collections, including Private ones. Resolves with the approved collection.
   * The collection then usually reports `approval_required` until the person also
   * approves the app in the mdbase desktop app.
   */
  async authorize(o: MdbaseAuthorizeOptions): Promise<{ collectionId: string }> {
    o = Object.freeze({ ...o });
    const prepared = await this.prepareAuthorization(o).catch(error => { o.popup.close(); throw error; });
    try {
      o.popup.navigate(prepared.authorizationUri);
      const { collectionId } = await prepared.finish(o);
      return { collectionId };
    } finally {
      prepared.cancel();
      try { o.popup.close(); } catch { /* original popup only */ }
    }
  }

  async prepareAuthorization(o: MdbasePrepareAuthorizationOptions = {}): Promise<MdbasePreparedAuthorization> {
      o = Object.freeze({ ...o });
      if (o.collection !== undefined && !UUID.test(o.collection)) throw mdbaseError("invalid_request", "collection must be a UUID");
      if (o.expectedAccountId !== undefined && (!UUID.test(o.expectedAccountId) || !o.authorizationNonce)) throw mdbaseError("invalid_request", "original account and challenge required", "authorization_binding");
      if (o.authorizationNonce !== undefined && (!/^[A-Za-z0-9_-]{43}$/.test(o.authorizationNonce) || !canonicalChallengeNonce(o.authorizationNonce))) throw mdbaseError("invalid_request", "invalid original challenge", "authorization_binding");
      const life = new AbortController();
      const signal = o.signal ? AbortSignal.any([o.signal, life.signal]) : life.signal;
      const epoch = this.epoch;
      const check = () => { if (signal.aborted) throw mdbaseError("cancelled", "authorization fenced", "authorization_cancelled"); if (epoch !== this.epoch) throw grantChanged(); };
      check();
      const registration = await this.register();
      const compiled = compileApplicationManifest(this.declaration);
      const identity = await this.identity();
      const grantAgreement = await p256Pair(["deriveBits"], "ECDH");
      const grantSigning = await p256Pair(["sign"], "ECDSA");
      const noise = await noisePair();
      const verifier = b64u(random(32));
      const challenge = b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
      const state = b64u(random(24));
      const authorizationId = crypto.randomUUID();
      const issued = new Date();
      const binding: ApplicationAuthorizationBinding = {
        protocol_version: APPLICATION_AUTHORIZATION_PROTOCOL_VERSION,
        authorization_id: authorizationId,
        application_id: registration.id,
        application_declaration_id: String((compiled.manifest as { id?: unknown }).id),
        application_manifest_digest: registration.manifestDigest,
        application_installation_id: await applicationInstallationIdFromPublicKey(identity.publicKey),
        installation_signing_public_key: identity.publicKey,
        grant_agreement_public_key: grantAgreement.publicKey,
        grant_signing_public_key: grantSigning.publicKey,
        flow: "authorization_code",
        authorization_nonce: o.authorizationNonce ?? b64u(random(32)),
        issued_at: issued.toISOString(),
        expires_at: new Date(issued.getTime() + 10 * 60_000).toISOString(),
        redirect_uri: this.redirect.href,
        state,
        code_challenge: challenge,
        contracts: compiled.contracts,
        requested_operations: [...compiled.operations],
        ...(compiled.files ? { requested_files: compiled.files } : {}),
        ...(o.collection ? { collection_id: o.collection } : {}),
      };
      const proof = { binding, signature: b64u(await signP256(identity.privateKey, authorizationSigningMessage(binding))) };
      const keyMessage = concat(NOISE_KEY_DOMAIN, u32(16), uuidToBytes(authorizationId), u32(32), noise.publicKey);
      const clientNoiseKey = { public_key: b64u(noise.publicKey), signature: b64u(await signP256(grantSigning.privateKey, keyMessage)) };
      check();
      const started = await this.request("/oauth/authorization_request", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: registration.id,
          redirect_uri: this.redirect.href,
          code_challenge: challenge,
          code_challenge_method: "S256",
          state,
          operations: compiled.operations.join(","),
          ...(o.collection ? { collection_id: o.collection } : {}),
          application_authorization: JSON.stringify(proof),
          client_noise_key: JSON.stringify(clientNoiseKey),
        }),
      }, signal);
      check();
      const uri = started.body?.authorization_uri;
      if (started.status !== 200 || started.body?.authorization_id !== authorizationId || typeof uri !== "string"
          || !uri.startsWith(`${this.cpOrigin}/oauth/authorize?`)) {
        throw mdbaseError("unavailable", `authorization could not be started (${started.status})`, "authorization_start");
      }
      // Listen BEFORE attaching this request to the chooser: the normal callback
      // may arrive before finish is invoked. Keep original state/keys/PKCE only.
      let popup: AppGrantPopup | null = null;
      const callback = this.awaitCallback(state, { navigate() {}, close() {}, get closed() { return popup?.closed === true; } }, { popup: { navigate() {}, close() {} }, signal, timeoutMs: o.timeoutMs });
      void callback.catch(() => {});
      let consumed = false;
      return Object.freeze({ applicationId: registration.id, manifestDigest: registration.manifestDigest, authorizationId, authorizationUri: uri,
        cancel: () => life.abort(),
        finish: async (finish: MdbaseAuthorizeOptions) => {
          finish = Object.freeze({ ...finish });
          if (consumed) throw mdbaseError("invalid_request", "original authorization already consumed", "authorization_binding");
          consumed = true; popup = finish.popup;
          const abort = () => life.abort();
          finish.signal?.addEventListener("abort", abort, { once: true });
          if (finish.signal?.aborted) life.abort();
          try {
            check();
            const collection = finish.collection ?? o.collection;
            if (collection !== undefined && !UUID.test(collection)) throw mdbaseError("invalid_request", "invalid approved collection", "authorization_binding");
            if (o.collection && collection !== o.collection) throw mdbaseError("forbidden", "a different collection was approved", "collection_mismatch");
            if (o.expectedAccountId && !collection) throw mdbaseError("invalid_request", "original Private choice required", "authorization_binding");
            const code = await callback; check();
            const exchanged = await this.request("/oauth/token", {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: registration.id, redirect_uri: this.redirect.href, code_verifier: verifier }),
            }, signal); check();
            const nativeCompletion = o.expectedAccountId ? nativeCompletionFromToken(exchanged.body, {
              accountId: o.expectedAccountId, authorizationRequestId: authorizationId,
              applicationId: registration.id, declarationId: binding.application_declaration_id,
              manifestDigest: registration.manifestDigest, applicationInstallationId: binding.application_installation_id,
              applicationOrigin: this.declaration.origin, collectionId: collection!,
              grantSigningPublicKey: grantSigning.publicKey, clientNoisePublicKey: b64u(noise.publicKey),
            }) : undefined;
            const collectionId = await this.saveTokens(exchanged, { noise, signing: grantSigning.privateKey, collection, check });
            check();
            return { collectionId, ...(nativeCompletion ? { nativeCompletion } : {}) };
          } finally { finish.signal?.removeEventListener("abort", abort); life.abort(); }
        },
      });
  }

  private awaitCallback(state: string, popup: AppGrantPopup, o: MdbaseAuthorizeOptions): Promise<string> {
    const timeoutMs = Math.min(Math.max(o.timeoutMs ?? 10 * 60_000, 1_000), 30 * 60_000);
    return new Promise<string>((resolve, reject) => {
      let closedSince: number | null = null;
      const finish = (f: () => void) => { unsubscribe(); clearTimeout(timer); clearInterval(watch); o.signal?.removeEventListener("abort", abort); f(); };
      const abort = () => finish(() => reject(mdbaseError("cancelled", "authorization cancelled", "authorization_cancelled")));
      const unsubscribe = this.callbacks.subscribe((raw) => {
        let url: URL;
        try { url = new URL(raw); } catch { return; }
        if (urlOrigin(url) !== urlOrigin(this.redirect) || url.username || url.password || url.hash || url.pathname !== this.redirect.pathname || url.searchParams.get("state") !== state) return;
        const error = url.searchParams.get("error");
        if (error) return finish(() => reject(mdbaseError("forbidden", "access was not approved", "authorization_denied")));
        const code = url.searchParams.get("code");
        if (!code) return finish(() => reject(mdbaseError("unavailable", "the authorization callback has no code", "authorization_callback")));
        finish(() => resolve(code));
      });
      const timer = setTimeout(() => finish(() => reject(mdbaseError("cancelled", "authorization timed out", "authorization_timed_out"))), timeoutMs);
      // A closed popup ends the wait after a short grace for its final callback.
      const watch = setInterval(() => {
        let closed = false;
        try { closed = popup.closed === true; } catch { closed = false; }
        if (!closed) { closedSince = null; return; }
        closedSince ??= Date.now();
        if (Date.now() - closedSince >= 3_000) finish(() => reject(mdbaseError("cancelled", "the authorization window was closed", "authorization_cancelled")));
      }, 500);
      o.signal?.addEventListener("abort", abort, { once: true });
      if (o.signal?.aborted) abort();
    });
  }

  private async saveTokens(
    res: { status: number; body: Record<string, unknown> | null },
    from: { noise?: { privateKey: CryptoKey; publicKey: Uint8Array }; signing?: CryptoKey; collection?: string | undefined; previous?: StoredAppGrant; check?: () => void },
  ): Promise<string> {
    const b = res.body;
    if (res.status !== 200 || !b) {
      if (res.status === 400 && b && (b.error === "invalid_grant" || fieldOf(b.error, "code") === "invalid_grant")) {
        throw mdbaseError("unauthenticated", "the grant is no longer valid", "grant_invalid");
      }
      if (res.status === 400) throw collectionUnavailableError("sync_required");
      throw mdbaseError("unavailable", `token request failed (${res.status})`, "token_error");
    }
    const access = b.access_token, refresh = b.refresh_token, collection = b.collection_id;
    const expiresIn = b.expires_in, refreshExpiresIn = b.refresh_expires_in;
    if (typeof access !== "string" || typeof refresh !== "string" || typeof collection !== "string" || !UUID.test(collection)
        || typeof expiresIn !== "number" || !(expiresIn > 0) || typeof refreshExpiresIn !== "number" || !(refreshExpiresIn > 0)) {
      throw mdbaseError("unavailable", "invalid token response", "token_response");
    }
    const id = collection.toLowerCase();
    if (from.collection && from.collection.toLowerCase() !== id) throw mdbaseError("forbidden", "a different collection was approved", "collection_mismatch");
    if (from.previous && from.previous.collection !== id) throw mdbaseError("unavailable", "the token names another collection", "token_response");
    const refreshKey = from.previous?.refreshKey
      ?? (await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])) as CryptoKey;
    const iv = random(12);
    const sealed = new Uint8Array(await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: this.aad(id) }, refreshKey, new TextEncoder().encode(refresh) as BufferSource));
    const noise = from.noise ?? { privateKey: from.previous!.noisePrivateKey, publicKey: from.previous!.noisePublicKey };
    const signing = from.signing ?? from.previous?.signingPrivateKey;
    const next: StoredAppGrant = {
      version: 1, collection: id, noisePrivateKey: noise.privateKey, noisePublicKey: noise.publicKey,
      refreshKey, refresh: concat(iv, sealed), refreshExpiresAt: Date.now() + refreshExpiresIn * 1000,
      ...(signing ? { signingPrivateKey: signing } : {}),
      ...(from.previous?.owner ? { owner: from.previous.owner } : {}),
    };
    const epoch = this.epoch;
    await this.withLock(id, "commit", async () => {
      const store = await this.store();
      if (epoch !== this.epoch) throw grantChanged();
      const stored = await store.getGrant(id);
      if (from.previous && !sameRevision(from.previous, stored)) throw grantChanged();
      from.check?.();
      // A refresh keeps the grant's push channel; a new consent starts without one.
      await store.putGrant(from.previous && stored?.timerChannel ? { ...next, timerChannel: stored.timerChannel } : next);
      const written = await store.getGrant(id);
      if (!written || !equalBytes(next.noisePublicKey, written.noisePublicKey) || !equalBytes(next.refresh, written.refresh)) throw grantChanged();
      // Commit and cache publication share the writer lock. The cache's original
      // identity is also checked on every use (including after another tab writes).
      from.check?.();
      this.tokens.set(id, { access, expiresAt: Date.now() + expiresIn * 1000, collection: id, owner: written.owner, noisePublicKey: written.noisePublicKey.slice() });
      this.forgotten.delete(id);
    });
    return id;
  }

  private aad(collection: string): Uint8Array<ArrayBuffer> {
    return new TextEncoder().encode(`mdbase.app-grant.v2\0${this.cpOrigin}\0${this.owner()}\0${collection}`);
  }

  /** A current access token for the collection's grant, refreshing when needed. */
  private async accessToken(collection: string, force = false): Promise<string> {
    const grant = await this.heldGrant(collection);
    const cached = this.tokens.get(collection);
    if (!force && cached && sameGrant(grant, cached) && cached.expiresAt - Date.now() > 60_000) return cached.access;
    const running = this.refreshing.get(collection);
    if (running && sameRevision(grant, running.grant)) {
      const token = await running.work;
      await this.assertCurrent(grant);
      return token;
    }
    const work = this.withLock(collection, "refresh", async () => {
      const current = await this.assertCurrent(grant);
      return this.refresh(collection, current);
    });
    const pending = { grant, work };
    this.refreshing.set(collection, pending);
    try {
      const token = await work;
      await this.assertCurrent(grant);
      return token;
    } finally { if (this.refreshing.get(collection) === pending) this.refreshing.delete(collection); }
  }

  // Network refresh serialization is separate from the short commit lock, so
  // explicit consent can commit while an old network response is held.
  private withLock<T>(collection: string, kind: "refresh" | "commit", f: () => Promise<T>): Promise<T> {
    // Original local declaration, not a network/registration alias. This broader
    // namespace also lets a fresh custom-store owner forget keys while offline.
    return exclusive(`mdbase.app-grant.${kind}:${JSON.stringify([this.cpOrigin, this.owner(), collection])}`, f);
  }

  private async heldGrant(collection: string): Promise<StoredAppGrant> {
    const grant = await (await this.store()).getGrant(collection);
    if (!grant) throw collectionUnavailableError("sync_required");
    return { ...grant, noisePublicKey: grant.noisePublicKey.slice(), refresh: grant.refresh.slice() };
  }

  private async assertCurrent(grant: StoredAppGrant): Promise<StoredAppGrant> {
    const current = await (await this.store()).getGrant(grant.collection);
    if (!sameGrant(grant, current)) throw grantChanged();
    return current!;
  }

  private async refresh(collection: string, grant: StoredAppGrant): Promise<string> {
    if (grant.refreshExpiresAt <= Date.now()) throw collectionUnavailableError("sync_required");
    let refresh: string;
    try {
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: grant.refresh.slice(0, 12), additionalData: this.aad(collection) }, grant.refreshKey, grant.refresh.slice(12));
      refresh = new TextDecoder().decode(plain);
    } catch {
      throw mdbaseError("unauthenticated", "the stored grant could not be read", "grant_storage");
    }
    const registration = await this.register();
    // Connect checks this field order when it verifies the proof over the body.
    const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: registration.id });
    // The grant's proof key is its signing key: Connect refuses an unsigned refresh.
    const proof = grant.signingPrivateKey ? await authorityProof(grant.signingPrivateKey, "/oauth/token", body.toString(), refresh) : {};
    const res = await this.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...proof },
      body,
    });
    try {
      await this.saveTokens(res, { previous: grant });
    } catch (e) {
      // A refused refresh token will never work again: forget the grant locally.
      if (isMdbaseError(e, "unauthenticated") && e.reason === "grant_invalid") {
        await this.withLock(collection, "commit", async () => {
          const store = await this.store();
          if (!sameRevision(grant, await store.getGrant(collection))) throw grantChanged();
          await store.deleteGrant(collection);
          this.forgotten.add(collection);
          const cached = this.tokens.get(collection);
          if (cached && sameGrant(grant, cached)) this.tokens.delete(collection);
        });
      }
      throw e;
    }
    // Never read a newer consent's cache as the result of this older refresh.
    return res.body!.access_token as string;
  }

  private invalidateCachedToken(collection: string, grant: StoredAppGrant, token: string): void {
    const cached = this.tokens.get(collection);
    if (cached?.access === token && sameGrant(grant, cached)) this.tokens.delete(collection);
  }

  /** Fetch the route; one forced refresh on 401. */
  private async route(collection: string, signal?: AbortSignal, forceRefresh = false): Promise<{ token: string; route: NextRouteResponse; availability: CollectionAvailability }> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.accessToken(collection, forceRefresh || attempt > 0);
      const res = await this.request(`/v1/next/collections/${encodeURIComponent(collection)}/route`, { headers: { authorization: `Bearer ${token}` } }, signal);
      if (res.status === 401 && !forceRefresh && attempt === 0) continue;
      if (res.status === 401) throw mdbaseError("unauthenticated", "the control plane refused the access token");
      if (res.status === 409) throw mdbaseError("unauthenticated", "this app's key is not registered with its grant", "client_key_required");
      if (res.status !== 200 || !res.body) throw mdbaseError("unavailable", `control plane answered ${res.status}`, "control_error");
      const route = res.body as unknown as NextRouteResponse;
      if (typeof route.collection !== "string" || route.collection.toLowerCase() !== collection || !Array.isArray(route.targets)) {
        throw mdbaseError("unauthenticated", "the route does not match this collection's grant", "route_mismatch");
      }
      const parsed = parseCollectionAvailability(route.availability);
      const availability: CollectionAvailability = parsed ?? (orderTargets(route, null).length
        ? { state: "available" } : { state: "unavailable", reason: route.reason === "no_device_registered" ? "no_device_registered" : "device_offline" });
      return { token, route, availability };
    }
  }

  /** Private collections this app has a grant for, with their availability. */
  async verifiedStoredNativeGrant(completion: NativeCompletion): Promise<boolean> {
    const registration=await this.register(),grant=await (await this.store()).getGrant(completion.collection_id);
    return !!grant && completion.application_id===registration.id && completion.application_origin===this.declaration.origin && grant.owner===this.owner() && b64u(grant.noisePublicKey)===completion.client_noise_public_key;
  }
  async collections(options: { signal?: AbortSignal; bindings?: readonly NativeCompletion[] } = {}): Promise<MdbasePrivateCollection[]> {
    const records = await (await this.store()).listGrants();
    const local:StoredAppGrant[]=[];
    for(const record of records){
      if(options.bindings===undefined || options.bindings.some(c=>c.collection_id===record.collection && c.application_origin===this.declaration.origin && b64u(record.noisePublicKey)===c.client_noise_public_key))local.push(record);
    }
    const held = new Set(local.map((g) => g.collection));
    const denied = new Set<string>();
    grants: for (const grant of local) {
      let res: Awaited<ReturnType<MdbaseAppGrants["request"]>>;
      for (let attempt = 0; ; attempt++) {
        let token: string;
        try { token = await this.accessToken(grant.collection); }
        catch (e) {
          if (isMdbaseError(e, "unauthenticated") && e.reason === "grant_invalid") {
            denied.add(grant.collection);
            continue grants;
          }
          if (isMdbaseError(e, "forbidden") && e.reason === "sync_required") continue grants;
          throw e;
        }
        await this.assertCurrent(grant);
        res = await this.request("/v1/next/apps/collections", { headers: { authorization: `Bearer ${token}` } }, options.signal);
        await this.assertCurrent(grant);
        if (res.status === 403) {
          denied.add(grant.collection);
          continue grants;
        }
        if (res.status !== 401) break;
        await this.withLock(grant.collection, "commit", async () => {
          await this.assertCurrent(grant);
          const cached = this.tokens.get(grant.collection);
          if (cached?.access !== token || !sameGrant(grant, cached)) throw grantChanged();
          this.tokens.delete(grant.collection);
        });
        // A rejected bearer can be expired. Refresh once to distinguish an
        // invalid grant from failed inventory without erasing the stored key.
        if (attempt > 0) throw mdbaseError("unauthenticated", "the control plane refused the collection listing token");
      }
      if (res.status !== 200 || !Array.isArray(res.body?.collections)) throw mdbaseError("unavailable", `control plane answered ${res.status}`, "control_error");
      const out: MdbasePrivateCollection[] = [];
      for (const raw of res.body.collections as Record<string, unknown>[]) {
        const id = typeof raw.collection === "string" ? raw.collection.toLowerCase() : "";
        if (!UUID.test(id) || denied.has(id) || out.some((c) => c.collectionId === id)) continue;
        const parsed = parseCollectionAvailability(raw.availability);
        if (raw.state !== "synced_e2e" && !parsed) continue; // other collections open through the installation
        const availability: CollectionAvailability = !held.has(id)
          ? { state: "unavailable", reason: "sync_required" } // no key in this browser
          : parsed ?? { state: "opening" }; // the grant is still being published to the collection
        const grantId = raw.authorization_grant ?? raw.grant;
        const record = local.find(g => g.collection === id);
        const reviewed = raw.reviewed_file_actions;
        const matches = record && options.bindings?.some(b => b.collection_id === id && b.grant_id === grantId
          && b.application_origin === this.declaration.origin && b.client_noise_public_key === b64u(record.noisePublicKey));
        out.push(Object.freeze({
          ...(matches && Array.isArray(reviewed) ? {fileActions:Object.freeze(FILE_ACTIONS.filter(action => reviewed.includes(action)))} : {}),
          collectionId: id,
          displayName: typeof raw.name === "string" ? raw.name : "Collection",
          operations: Object.freeze(Array.isArray(raw.operations) ? raw.operations.filter((x): x is string => typeof x === "string") : []),
          availability: Object.freeze(availability),
          role: ROLES.has(raw.role) ? raw.role as MdbaseCollectionRole : null,
        }));
      }
      return out;
    }
    return [];
  }

  /** The collection's availability now, from its route. Never throws for `unavailable`. */
  async availability(collection: string, options: { signal?: AbortSignal } = {}): Promise<CollectionAvailability> {
    const id = collection.toLowerCase();
    const probe: AvailabilityProbe = this.routeProbe = {};
    try {
      const { token, route, availability } = await this.route(id, options.signal);
      const credentials = this.tokens.get(id);
      if (availability.state === "available" && !options.signal?.aborted && credentials?.access === token) {
        probe.ready = { credentials, route, until: performance.now() + 3_000, signal: options.signal };
      }
      return availability;
    }
    catch (e) {
      const reason = isMdbaseError(e) ? fieldOf(e.details, "availability") : undefined;
      if (typeof reason === "string") {
        return parseCollectionAvailability({ state: "unavailable", reason })!;
      }
      throw e;
    }
  }

  /**
   * Wait, bounded, until the collection is available: e.g. while the person opens
   * the desktop app or approves this app there. Resolves with the last availability
   * (still `unavailable` on timeout); never waits on `sync_required` or `access_removed`.
   */
  async waitForAvailable(collection: string, o: MdbaseWaitOptions = {}): Promise<CollectionAvailability> {
    const deadline = Date.now() + Math.min(Math.max(o.timeoutMs ?? 60_000, 0), 10 * 60_000);
    const interval = Math.max(o.intervalMs ?? 3_000, 1_000);
    let last: CollectionAvailability | null = null;
    for (;;) {
      if (o.signal?.aborted) throw mdbaseError("cancelled", "wait cancelled");
      const now = await this.availability(collection, o.signal ? { signal: o.signal } : {});
      if (!last || now.state !== last.state || (now.state === "unavailable" && last.state === "unavailable" && now.reason !== last.reason)) o.onAvailability?.(now);
      last = now;
      if (now.state === "available" || (now.state === "unavailable" && (now.reason === "sync_required" || now.reason === "access_removed"))) return now;
      const left = deadline - Date.now();
      if (left <= 0) return now;
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, Math.min(interval, left));
        function done() { clearTimeout(t); o.signal?.removeEventListener("abort", done); resolve(); }
        o.signal?.addEventListener("abort", done, { once: true });
      });
    }
  }

  /**
   * A connector for `connect()`: each open uses a fresh route, refuses an
   * unavailable collection with its reason, and opens a Noise IK session through the
   * relay to a serving device (preferring the last reached device while it stays
   * online and serving, and failing over to another online target otherwise). The
   * first open pins its original consent/key identity; new consent requires a new
   * connector.
   */
  connector(collection: string): Connector & { readonly target: string | null } {
    const id = collection.toLowerCase();
    if (!UUID.test(id)) throw mdbaseError("invalid_request", "collection must be a UUID");
    let sticky: string | null = null;
    const webSocket = this.options.webSocket;
    let original: Promise<StoredAppGrant> | undefined;
    return registerNextRelayFence({
      description: `app-grant:${id}`,
      open: async (hello, signal) => {
        const primed = original === undefined ? this.routeProbe?.ready : undefined;
        this.routeProbe = undefined;
        const grant = await (original ??= this.heldGrant(id));
        await this.assertCurrent(grant);
        if (signal?.aborted) throw mdbaseError("cancelled", "connect aborted");
        for (let tokenAttempt = 0; tokenAttempt < 2; tokenAttempt++) {
          const { token, route, availability } = tokenAttempt === 0 && primed && !primed.signal?.aborted && performance.now() < primed.until &&
            primed.credentials === this.tokens.get(id) && sameGrant(grant, primed.credentials) && primed.credentials.expiresAt - Date.now() > 60_000
            ? { token: primed.credentials.access, route: primed.route, availability: { state: "available" } as const }
            : await this.route(id, signal, tokenAttempt > 0);
          await this.assertCurrent(grant);
          if (signal?.aborted) throw mdbaseError("cancelled", "connect aborted");
          if (availability.state === "unavailable") throw collectionUnavailableError(availability.reason);
          if (!UUID.test(route.grant)) throw mdbaseError("unauthenticated", "the route names no grant", "route_mismatch");
          const targets = attemptTargets(route, sticky);
          if (!targets.length) throw collectionUnavailableError("device_offline");
          let firstError: unknown;
          let retryWithFreshToken = false;
          for (const target of targets) {
            await this.assertCurrent(grant);
            const remoteStatic = new Uint8Array(32);
            for (let i = 0; i < 32; i++) remoteStatic[i] = parseInt(target.noise_pk.slice(2 * i, 2 * i + 2), 16);
            const connector = noiseConnector({
              description: `app-grant:${id}`,
              staticKey: staticKeyOf(grant),
              target: async () => ({
                prologue: clientPrologue(uuidToBytes(target.relay_collection!), uuidToBytes(route.grant), uuidToBytes(target.device)),
                remoteStatic,
                device: target.device,
                openCarrier: async (carrierSignal) => {
                  await this.assertCurrent(grant);
                  const carrier = await relayPipeCarrier(target.url, {
                    accessToken: token, collection: target.relay_collection!, grant: route.grant, device: target.device, devicePublicKey: remoteStatic,
                  }, webSocket, carrierSignal);
                  try { await this.assertCurrent(grant); }
                  catch (e) { carrier.close(); throw e; }
                  return onCarrierClose(carrier, (e) => {
                    if (isMdbaseError(e, "unavailable") && e.reason === "token_expired") {
                      this.invalidateCachedToken(id, grant, token);
                    }
                  });
                },
              }),
            });
            let opened;
            try {
              opened = await connector.open(hello, signal);
            } catch (error) {
              if (isMdbaseError(error, "unavailable") && error.reason === "token_expired") {
                this.invalidateCachedToken(id, grant, token);
                if (tokenAttempt === 0 && !signal?.aborted) {
                  retryWithFreshToken = true;
                  break;
                }
                throw error;
              }
              if (!isRetryableTargetError(error, signal)) throw error;
              if (sticky === target.device) sticky = null;
              firstError ??= error;
              continue;
            }
            try { await this.assertCurrent(grant); }
            catch (e) { opened.port.close(); throw e; }
            bindOriginalAppGrant(opened.port, grant);
            sticky = opened.device ?? null;
            return opened;
          }
          if (retryWithFreshToken) continue;
          throw firstError;
        }
        throw mdbaseError("unavailable", "relay access token expired", "token_expired");
      },
      get target() { return sticky; },
    });
  }

  /**
   * People metadata and Person records for a Private collection: the same
   * `MdbasePeopleClient` as cloud copies, over `client` (opened with
   * `connector(collection)`) and Connect's people metadata for this grant. Until a
   * computer approves the app, metadata fails with availability `approval_required`.
   */
  people(collection: string, client: Pick<MdbaseClient, "queryContract" | "readyForRead" | "currentSession">): MdbasePeopleClient {
    const id = collection.toLowerCase();
    if (!UUID.test(id)) throw mdbaseError("invalid_request", "collection must be a UUID");
    return new MdbasePeopleClient(client, appGrantPeopleAuthority(id, {
      cpOrigin: this.cpOrigin,
      fetch: this.fetcher,
      accessToken: (c, force) => this.accessToken(c, force),
      holds: (c) => !this.forgotten.has(c),
    }));
  }

  /**
   * Opaque timers for a Private collection, over `client` (opened with
   * `connector(collection)`) and this grant's access token: the same `TimersApi`
   * as a cloud copy's. Connect accepts them once a computer has reported
   * approving the grant with `background.schedule` (policy.md §5.1). The push
   * channel's registration is kept with the stored grant.
   */
  async timers(client: Pick<MdbaseClient, "collection" | "currentSession">, options: {
    readonly scope: Readonly<AppReplicaScope>; readonly generation: string; readonly criteria: readonly string[];
    readonly signal: AbortSignal; isCurrent(): boolean;
  }): Promise<TimersApi> {
    const session = client.currentSession(), original = session && originalAppGrant(session);
    if (!original || original.collection !== client.collection || options.scope.collection !== client.collection) throw grantChanged();
    let channel = (await this.assertCurrent(original)).timerChannel ?? null;
    const journal = {
      read: () => channel,
      write: (value: AppInstallationTimerChannel | null) => this.withLock(original.collection, "commit", async () => {
        const store = await this.store(), current = await this.assertCurrent(original);
        const { timerChannel: _previous, ...rest } = current;
        await store.putGrant(value === null ? rest : { ...rest, timerChannel: value });
        channel = value;
      }),
    };
    const port = new MessageChannel();
    attachAppTimerReceiver(port.port1, {
      scope: options.scope, generation: options.generation, grantId: original.collection, route: "grant", cpOrigin: this.cpOrigin,
      signal: options.signal, isCurrent: () => options.isCurrent(), fetch: this.fetcher, journal,
      bearer: async () => { await this.assertCurrent(original); return this.accessToken(original.collection); },
    });
    return new TimersApi(appTimerPortClient(port.port2, { scope: options.scope, generation: options.generation },
      { signal: options.signal, onClose: () => {} }), { criteria: options.criteria });
  }

  /**
   * Setup and readiness for a Private collection, over `client` (opened with
   * `connector(collection)`): the same plan, review wording and guarded apply as
   * a hosted collection's setup. Native verifies and plans the original signed
   * declaration; the SDK retains an encrypted original MID before apply and
   * reconciles receipts without replaying resource operations.
   */
  setup(client: MdbaseClient): MdbasePrivateSetup {
    const compiled = compileApplicationManifest(this.declaration);
    let original:StoredAppGrant|undefined;
    const grant=async()=>{
      const session=client.currentSession(),held=session&&originalAppGrant(session);
      if(!held || held.collection!==client.collection)throw grantChanged();
      original??=held;
      if(!sameGrant(original,held))throw grantChanged();
      return original;
    };
    const assertCurrent=async()=>this.assertCurrent(await grant());
    return privateCollectionSetup({
      assertCurrent,
      journal:protectedSetupJournal({store:()=>this.store(),grant,assertCurrent:g=>this.assertCurrent(g),aad:this.aad(client.collection)}),
      client, manifest: compiled.manifest, operations: compiled.operations,
    });
  }

  /** Forget a grant in this browser (its keys and refresh token). Does not revoke it at Connect. */
  async forget(collection: string, options: { readonly expectedNoisePublicKey?: string } = {}): Promise<void> {
    const id = collection.toLowerCase(), expected = options.expectedNoisePublicKey;
    await this.withLock(id, "commit", async () => {
      const store=await this.store(),current=await store.getGrant(id);
      if(expected!==undefined && current && b64u(current.noisePublicKey)!==expected)throw grantChanged();
      await store.deleteGrant(id);
      this.forgotten.add(id);
      this.tokens.delete(id);
      this.routeProbe = undefined;
    });
  }

  /**
   * Sign-out: wipe EVERY grant this browser holds (and their Native setup
   * attempts), not just ones a caller listed. Grants carry no account, so
   * anything left behind could be used while a different account is signed
   * in on a shared browser. The app identity stays (it is the app's
   * registration, not account authority). Idempotent and safe to run from
   * several tabs at once; throws when the wipe could not complete, so the
   * caller can tell the person some local data remains.
   *
   * Race safety: the epoch bump fences authorizations and token commits
   * prepared before the wipe; the wipe then clears the store while holding
   * every known grant's commit lock (sorted, the same order in every tab),
   * so a refresh committing at that moment either lands first and is wiped,
   * or runs after and fails its revision/epoch check instead of re-saving.
   */
  async forgetAllGrants(): Promise<void> {
    this.routeProbe = undefined;
    this.epoch++;
    const store = await this.store();
    let ids: string[] = [];
    // The list only picks the locks; clearGrants below is the authority.
    try { ids = (await store.listGrants()).map(g => g.collection).sort(); } catch { /* clearGrants reports */ }
    for (const id of ids) this.forgotten.add(id);
    const locked = async (rest: readonly string[], work: () => Promise<void>): Promise<void> =>
      rest.length ? this.withLock(rest[0]!, "commit", () => locked(rest.slice(1), work)) : work();
    await locked(ids, async () => {
      this.tokens.clear();
      if (typeof store.clearGrants === "function") { await store.clearGrants(); return; }
      // A store built before clearGrants existed: enumerate, delete, prove empty.
      for (const grant of await store.listGrants()) { await store.deleteGrant(grant.collection); this.forgotten.add(grant.collection); }
      if ((await store.listGrants()).length) throw mdbaseError("unavailable", "grant storage could not be cleared", "grant_storage");
    });
    this.tokens.clear();
  }
}

function onCarrierClose(carrier: MessageCarrier, onClose: (e?: MdbaseError) => void): MessageCarrier {
  let handler: MessageCarrier["onclose"] = null;
  let notified = false;
  const fire = (e?: MdbaseError) => {
    if (!notified) { notified = true; onClose(e); }
    handler?.(e);
  };
  return {
    get onmessage() { return carrier.onmessage; },
    set onmessage(f) { carrier.onmessage = f; },
    get onclose() { return handler; },
    set onclose(f) { handler = f; carrier.onclose = f ? fire : null; },
    send(m) { carrier.send(m); },
    close() { carrier.close(); },
  };
}
