import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import {
  applicationInstallationId,
  decryptRelayResponse,
  encryptRelayRequest,
  signAuthorityRequest,
  signApplicationAuthorization,
  type GrantKeyRecord,
  type GrantKeyStore
} from "./grant-crypto.js";
import {
  APPLICATION_AUTHORIZATION_PROTOCOL_VERSION,
  APPLICATION_CAPABILITY_DEFINITIONS,
  CONNECT_PROBLEM_CATALOG,
  OPERATION_TRANSPORT_PROTOCOL_VERSION,
  applicationFileRequest,
  type ApplicationCapabilityId,
  type ApplicationFileRequest,
  type ApplicationFileRequirement,
  authorizationContractRequirements,
  type CollectionOperation,
  type EncryptedRelayOperationResponse,
  type GrantEncryption,
  type GrantScope,
  type MdbaseOperationRequest,
  type MdbaseAppManifest,
  type LegacyMdbaseAppManifest,
  serviceUrl,
  validAuthorityTokenResponse
} from "@mdbase-dev/connect-protocol";
import { NEXT_CAPABILITY_FILE_ACTIONS } from "@mdbase-dev/connect-protocol/next-authorization";
import { z } from "zod";
import type { DatabasePool, DatabaseQueryable } from "./db.js";
import { SecretBox } from "./security.js";
import { GatewayOperationError } from "./errors.js";
import { LEGACY, NextGateway } from "./next-gateway.js";
import { clientNoiseKeyField, NoiseKeyStore } from "./next-keys.js";
export { GatewayOperationError } from "./errors.js";

const grantEncryptionSchema = z.object({
  protocol_version: z.literal(1),
  suite: z.literal("P256-HKDF-SHA256-AES256GCM"),
  key_id: z.string().min(1),
  scope_epoch: z.number().int().positive(),
  connector_id: z.uuid(),
  collection_id: z.uuid(),
  application_agreement_public_key: z.string().min(80),
  connector_agreement_public_key: z.string().min(80)
}).strict();

const nativeCompletionSchema = z.object({
  version: z.literal(1),
  account_id: z.uuid(),
  authorization_request_id: z.uuid(),
  application_id: z.uuid(),
  application_declaration_id: z.string().min(1),
  application_manifest_digest: z.string().regex(/^[0-9a-f]{64}$/u),
  application_installation_id: z.uuid(),
  application_origin: z.url(),
  collection_id: z.uuid(),
  grant_id: z.uuid(),
  grant_signing_public_key: z.string().min(80).max(200),
  client_noise_public_key: z.string().regex(/^[A-Za-z0-9_-]{43}$/u)
}).strict();

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  token_type: z.literal("Bearer"),
  expires_in: z.number().int().positive(),
  refresh_expires_in: z.number().int().positive(),
  collection_id: z.uuid(),
  collection_name: z.string().trim().min(1).max(200).optional(),
  operations: z.array(z.string()),
  scope: z.object({
    contracts: z.array(z.object({ id: z.string(), version: z.number().int().positive() }))
  }),
  grant_id: z.uuid(),
  encryption: grantEncryptionSchema.nullable(),
  application_origin: z.url().optional(),
  native_completion: nativeCompletionSchema.optional(),
  authority: z.object({
    operations_url: z.url(),
    sync_url: z.url(),
    files_url: z.url(),
    replica_id: z.uuid(),
    access_token: z.string().min(1),
    proof_public_key: z.string().min(80).max(200)
  }).optional()
}).passthrough();

type ConnectTokenResponse = z.infer<typeof tokenResponseSchema>;

interface StoredCredentials {
  accessToken: string;
  refreshToken: string;
  nativeCompletion?: z.infer<typeof nativeCompletionSchema>;
  authority?: {
    operationsUrl: string;
    replicaId: string;
    accessToken: string;
    proofPublicKey: string;
  };
}

export interface ConnectionSummary {
  id: string;
  collection_id: string;
  display_name: string;
  operations: CollectionOperation[];
  scope: GrantScope;
  authority: "local" | "remote";
}

/** The Editor a Connect server names: where it runs, and the server origin it opens collections from. */
interface EditorEntry {
  readonly origin: string;
  readonly server: string;
}

interface ConnectionRow {
  id: string;
  connection_set_id: string;
  upstream_url: string;
  upstream_client_id: string;
  collection_id: string;
  grant_id: string;
  display_name: string;
  operations: CollectionOperation[];
  scope: GrantScope;
  encryption: GrantEncryption | null;
  key_handle: string | null;
  credentials_ciphertext: string;
  access_expires_at: Date | string;
  refresh_expires_at: Date | string;
}

const CONNECTION_SELECT = `SELECT id, connection_set_id, upstream_url, upstream_client_id, collection_id,
  grant_id, display_name, operations, scope, encryption, key_handle,
  credentials_ciphertext, access_expires_at, refresh_expires_at
  FROM mcp_connections WHERE id = $1 AND connection_set_id = $2`;

const { version: MCP_PACKAGE_VERSION } = createRequire(import.meta.url)("../package.json") as { version: string };

export class ConnectGateway {
  private readonly applicationOrigin: string;
  private readonly noise: NoiseKeyStore;
  readonly next: NextGateway;
  /** Each Connect server's Editor, as its UI configuration names it, for five minutes. */
  private readonly editors = new Map<string, { readonly expires: number; readonly editor: Promise<EditorEntry | null> }>();

  constructor(
    private readonly db: DatabasePool,
    private readonly secrets: SecretBox,
    private readonly keyStore: GrantKeyStore,
    readonly connectUrl: string,
    private readonly manifest: MdbaseAppManifest | LegacyMdbaseAppManifest,
    readonly callbackUrl: string,
    private readonly warn: (fields: { event: string; reason: string }) => void = fields => console.warn(fields)
  ) {
    this.applicationOrigin = new URL(callbackUrl).origin;
    this.noise = new NoiseKeyStore(db, secrets);
    this.next = new NextGateway({ keyStore, noise: this.noise, version: MCP_PACKAGE_VERSION });
  }

  async registerApplication(): Promise<{ id: string; manifestDigest: string }> {
    const response = await fetch(`${this.connectUrl}/v1/apps/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ manifest: this.manifest })
    });
    const body = await response.json().catch(() => null);
    if (
      !response.ok
      || typeof body?.application?.id !== "string"
      || typeof body?.application?.manifest_digest !== "string"
      || !/^[0-9a-f]{64}$/u.test(body.application.manifest_digest)
    ) {
      throw new GatewayOperationError("application_registration_failed", "Connect could not register the MCP application.");
    }
    return {
      id: body.application.id,
      manifestDigest: body.application.manifest_digest
    };
  }

  async createAuthorizationRequest(input: {
    authorizationId: string;
    state: string;
    codeChallenge: string;
    operations: CollectionOperation[];
    collectionId: string | null;
    grantKey: GrantKeyRecord;
    connectionSetId: string;
  }): Promise<string> {
    const application = await this.registerApplication();
    const installation = await this.installationIdentity(input.connectionSetId);
    const files = this.manifest.requirements?.files;
    const requestedFiles = files
      ? ("actions" in files ? files : scopedFileRequest(files, input.operations))
      : undefined;
    const issuedAt = new Date();
    const authorizationId = input.authorizationId;
    // mdbase-next: register this connection's Noise key with the grant at consent.
    const clientNoiseKey = await clientNoiseKeyField(input.grantKey, authorizationId, await this.noise.create(input.grantKey.handle));
    const proof = await signApplicationAuthorization({
      protocol_version: APPLICATION_AUTHORIZATION_PROTOCOL_VERSION,
      authorization_id: authorizationId,
      application_id: application.id,
      application_declaration_id: this.manifest.id,
      application_manifest_digest: application.manifestDigest,
      application_installation_id: await applicationInstallationId(installation),
      installation_signing_public_key: installation.signingPublicKey,
      grant_agreement_public_key: input.grantKey.agreementPublicKey,
      grant_signing_public_key: input.grantKey.signingPublicKey,
      flow: "authorization_code",
      authorization_nonce: randomBytes(32).toString("base64url"),
      issued_at: issuedAt.toISOString(),
      expires_at: new Date(issuedAt.getTime() + 10 * 60_000).toISOString(),
      redirect_uri: this.callbackUrl,
      state: input.state,
      code_challenge: input.codeChallenge,
      contracts: authorizationContractRequirements(
        input.operations,
        requestedFiles,
        [],
        this.manifest.requirements?.capabilities?.contract_version ?? 1
      ),
      requested_operations: input.operations,
      ...(requestedFiles ? { requested_files: requestedFiles } : {}),
      ...(input.collectionId ? { collection_id: input.collectionId } : {})
    }, installation);
    const response = await fetch(`${this.connectUrl}/oauth/authorization_request`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: application.id,
        redirect_uri: this.callbackUrl,
        code_challenge: input.codeChallenge,
        code_challenge_method: "S256",
        state: input.state,
        operations: input.operations.join(","),
        ...(input.collectionId ? { collection_id: input.collectionId } : {}),
        application_authorization: JSON.stringify(proof),
        client_noise_key: clientNoiseKey
      })
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || typeof body?.authorization_uri !== "string") {
      throw new GatewayOperationError("authorization_start_failed", "Connect authorization could not be started.");
    }
    return z.url().parse(body.authorization_uri);
  }

  async exchangeAuthorization(input: {
    authorizationId: string;
    manifestDigest: string;
    code: string;
    verifier: string;
    applicationId: string;
    connectionSetId: string;
    keyHandle: string;
  }): Promise<ConnectionSummary> {
    const response = await fetch(`${this.connectUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: input.code,
        client_id: input.applicationId,
        redirect_uri: this.callbackUrl,
        code_verifier: input.verifier
      })
    });
    const raw = await response.json().catch(() => null);
    if (!response.ok) throw new GatewayOperationError("authorization_exchange_failed", "Connect authorization could not be completed.");
    const token = tokenResponseSchema.parse(raw);
    await this.assertTokenBinding(token, input.keyHandle, input.applicationId, input);
    const connection = await this.saveConnection(input.connectionSetId, input.applicationId, input.keyHandle, token);
    return summary({ ...connection, encrypted: connection.encryption !== null });
  }

  /**
   * The application installation one connection set (one MCP client sign-in)
   * presents to Connect. Connect keeps one live grant per installation and
   * collection, so a shared installation let one MCP client's approval replace
   * another client's grant; reconnecting a collection inside a set still
   * replaces that set's own grant, matching its one connection per collection.
   */
  private async installationIdentity(connectionSetId: string): Promise<GrantKeyRecord> {
    const handle = `${INSTALLATION_HANDLE_PREFIX}${connectionSetId}`;
    const existing = await this.keyStore.get(handle);
    if (existing) return existing;
    try {
      return await this.keyStore.create(handle);
    } catch (error) {
      const raced = await this.keyStore.get(handle);
      if (raced) return raced;
      throw error;
    }
  }

  async listConnections(connectionSetId: string): Promise<ConnectionSummary[]> {
    return (await this.connectionSummaries(connectionSetId)).map(summary);
  }

  private async connectionSummaries(connectionSetId: string) {
    const result = await this.db.query<ConnectionSummaryRow & { upstream_url: string }>(
      `SELECT id, upstream_url, collection_id, display_name, operations, scope, encryption IS NOT NULL AS encrypted
       FROM mcp_connections WHERE connection_set_id = $1 ORDER BY display_name, id`,
      [connectionSetId]
    );
    return result.rows;
  }

  /**
   * Each connection's link to its collection in the Editor its Connect server names, or null when
   * the server names none or cannot say right now (the link is a convenience, not access).
   */
  async listConnectionsWithEditorLinks(connectionSetId: string): Promise<Array<ConnectionSummary & { editor_url: string | null }>> {
    const rows = await this.connectionSummaries(connectionSetId);
    return Promise.all(rows.map(async (row) => {
      let editorUrl: string | null = null;
      try {
        const editor = await this.editor(new URL(row.upstream_url).origin);
        if (editor) {
          const link = new URL("/", editor.origin);
          link.searchParams.set("server", editor.server);
          link.searchParams.set("collection", row.collection_id);
          editorUrl = link.href;
        }
      } catch (error) {
        this.warn({ event: "editor_link_unavailable", reason: error instanceof Error ? error.message : String(error) });
      }
      return { ...summary(row), editor_url: editorUrl };
    }));
  }

  private editor(server: string): Promise<EditorEntry | null> {
    const cached = this.editors.get(server);
    if (cached && cached.expires > Date.now()) return cached.editor;
    const editor = fetch(`${server}/v1/ui-configuration`, {
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(3_000)
    }).then(async (response) => {
      if (!response.ok) throw new Error(`${server} UI configuration answered ${response.status}`);
      const { editor_url: url } = await response.json() as { editor_url?: unknown };
      if (url === null) return null;
      if (typeof url !== "string") throw new Error(`${server} UI configuration has no editor_url`);
      const named = serviceUrl(url);
      if (!named) throw new Error(`${server} UI configuration has an invalid editor_url`);
      return { origin: named.origin, server: named.searchParams.get("server") ?? server };
    });
    this.editors.set(server, { expires: Date.now() + 300_000, editor });
    // A server that could not answer is asked again next time.
    editor.catch(() => this.editors.delete(server));
    return editor;
  }

  async operation<Result>(
    connectionSetId: string,
    connectionId: string,
    operation: CollectionOperation,
    input: unknown,
    options: { requestId?: string; signal?: AbortSignal } = {}
  ): Promise<Result> {
    const requestId = options.requestId ?? randomUUID();
    let rejectedCredentials: string | undefined;
    for (const retry of [false, true]) {
      const connection = await this.freshConnection(connectionSetId, connectionId, rejectedCredentials, options.signal);
      options.signal?.throwIfAborted();
      if (!connection.operations.includes(operation)) {
        throw new GatewayOperationError(
          "insufficient_collection_access",
          `${connection.display_name} was not approved for ${operation}. Reconnect it with broader access.`
        );
      }
      const credentials = this.credentials(connection);
      const completion = credentials.nativeCompletion;
      try {
        if (completion) {
          if (credentials.authority || connection.encryption) throw new GatewayOperationError("authorization_changed", "Native access cannot use legacy credentials.");
          await this.assertNativeBinding(nativeCompletionSchema.parse(completion), connection.key_handle,
            connection.upstream_client_id, connection.connection_set_id, connection.collection_id, connection.grant_id);
        }
        const next = await this.next.run(
          { ...connection, ...(completion ? { native: { collection: completion.collection_id, authorizationGrant: completion.grant_id } } : {}) }, credentials.accessToken, operation,
          (input ?? {}) as Record<string, unknown>, requestId, options.signal
        );
        if (next !== LEGACY) return next as Result;
        if (completion) throw new GatewayOperationError("control_error", "Native collection routing is unavailable. Try again shortly.");
        // Legacy authorities predate field removal; refuse rather than let them ignore it.
        if (operation === "update" && (input as { unset?: unknown } | undefined)?.unset !== undefined) {
          throw new GatewayOperationError("unsupported_operation", `${connection.display_name} cannot remove fields through unset. Pass the whole file as document instead.`);
        }
        await this.requireQueryOutput(connection, credentials, operation, input, options.signal);
        const attempt = await this.sendOperation(connection, credentials, operation, input, requestId, options.signal);
        if (attempt.status === 401) throw new GatewayOperationError("authority_authentication_expired", "Collection access expired. Reconnect the collection and retry.");
        return await this.operationResult<Result>(connection, attempt, requestId);
      } catch (error) {
        if (!retry && error instanceof GatewayOperationError && error.code === "authority_authentication_expired") {
          rejectedCredentials = connection.credentials_ciphertext;
          continue;
        }
        if (completion) {
          const reason = error instanceof GatewayOperationError && ["no_device_registered", "device_offline", "sync_required", "access_removed", "desktop_update_required", "old_connector_running", "collection_not_yet_migrated"].includes(error.code)
            ? error.code : "native_route_failed";
          this.warn({ event: "mcp_native_routing_failed", reason });
        }
        // The legacy authority retired this collection for mdbase-next; this
        // connection's grant predates the move and must be approved again.
        throw error;
      }
    }
    throw new Error("Unreachable operation authentication retry.");
  }

  private async operationResult<Result>(
    connection: ConnectionRow,
    attempt: Awaited<ReturnType<ConnectGateway["sendOperation"]>>,
    requestId: string
  ): Promise<Result> {
    if (!attempt.ok) {
      const problem = attempt.body?.error;
      if (problem?.details?.reason === "moved_to_next_runtime") throw GatewayOperationError.reconnectRequired(connection);
      throw operationProblem(problem?.code);
    }
    if (!attempt.request) {
      if (
        attempt.body?.protocol_version !== OPERATION_TRANSPORT_PROTOCOL_VERSION
        || attempt.body?.request_id !== requestId
        || attempt.body?.ok !== true
        || !("result" in attempt.body)
      ) {
        throw new GatewayOperationError(
          "invalid_operation_response",
          "The hosted authority returned an invalid or mismatched operation response."
        );
      }
      return attempt.body.result as Result;
    }
    if (!connection.encryption || !connection.key_handle) {
      throw new GatewayOperationError("missing_grant_key", "The encrypted collection grant is incomplete.");
    }
    const envelope = attempt.body?.envelope as EncryptedRelayOperationResponse | undefined;
    if (!envelope) throw new GatewayOperationError("invalid_encrypted_response", "Connect returned no encrypted response.");
    const decrypted = await decryptRelayResponse<Result>(
      this.keyStore,
      connection.key_handle,
      {
        grantId: connection.grant_id,
        applicationId: connection.upstream_client_id,
        encryption: connection.encryption
      },
      attempt.request,
      envelope
    );
    if (!decrypted.ok) {
      throw operationProblem(decrypted.problem.code);
    }
    return decrypted.result;
  }

  private async requireQueryOutput(connection: ConnectionRow, credentials: StoredCredentials, operation: CollectionOperation, input: unknown, signal?: AbortSignal): Promise<void> {
    if (operation !== "query" || !input || typeof input !== "object" || !("output" in input)) return;
    if (input.output !== "metadata" || ("include_body" in input && input.include_body === true)) {
      throw new GatewayOperationError("invalid_request", "Metadata output cannot include body hydration.");
    }
    // MCP hosts on late-updated authorities keep ordinary queries. Retire this
    // gate only after B1's minimum-authority, consumer-pin and rollback windows.
    // No global/persistent cache: evidence belongs to this selected grant/route.
    if (!connection.operations.includes("describe")) throw new GatewayOperationError("unsupported_authority_feature", "Metadata output requires authenticated describe discovery.");
    const id = randomUUID();
    const attempt = await this.sendOperation(connection, credentials, "describe", {}, id, signal);
    if (attempt.status === 401) throw new GatewayOperationError("authority_authentication_expired", "Collection access expired. Reconnect the collection and retry.");
    const description = await this.operationResult<{ protocol_version: number; collection_id: string; authority_capabilities?: unknown }>(connection, attempt, id);
    if (description?.protocol_version !== 1 || description.collection_id !== connection.collection_id) throw new GatewayOperationError("invalid_operation_response", "Invalid authority description.");
    const flags = capabilityFlags(description.authority_capabilities);
    if (!flags.includes("query-metadata-v1") || !flags.includes("query-record-revisions-v1")) {
      throw new GatewayOperationError("unsupported_authority_feature", "This authority does not advertise metadata query output. Use an ordinary query instead.");
    }
  }

  private async sendOperation(
    connection: ConnectionRow,
    credentials: StoredCredentials,
    operation: CollectionOperation,
    input: unknown,
    requestId: string,
    signal?: AbortSignal
  ): Promise<{
    ok: boolean;
    status: number;
    body: any;
    request?: Awaited<ReturnType<typeof encryptRelayRequest>>;
  }> {
    let request: Awaited<ReturnType<typeof encryptRelayRequest>> | undefined;
    let body: unknown = input ?? {};
    let url: string;
    let bearer: string;
    if (credentials.authority) {
      url = `${credentials.authority.operationsUrl}/${operation}`;
      bearer = credentials.authority.accessToken;
      const operationRequest: MdbaseOperationRequest = {
        protocol_version: OPERATION_TRANSPORT_PROTOCOL_VERSION,
        request_id: requestId,
        input
      };
      body = operationRequest;
    } else {
      if (!connection.encryption || !connection.key_handle) {
        throw new GatewayOperationError("encryption_required", "Local collection access requires an encrypted grant.");
      }
      request = await encryptRelayRequest(
        this.keyStore,
        connection.key_handle,
        {
          grantId: connection.grant_id,
          applicationId: connection.upstream_client_id,
          encryption: connection.encryption
        },
        operation,
        input,
        requestId
      );
      body = request;
      url = `${connection.upstream_url}/v1/authorities/${encodeURIComponent(connection.collection_id)}/operations/${operation}`;
      bearer = credentials.accessToken;
    }
    const serializedBody = JSON.stringify(body);
    const proof = credentials.authority
      ? await this.authorityProof(
          connection,
          credentials.authority.proofPublicKey,
          "POST",
          url,
          serializedBody,
          bearer
        )
      : {};
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        origin: this.applicationOrigin,
        ...proof
      },
      body: serializedBody,
      signal
    });
    return {
      ok: response.ok,
      status: response.status,
      body: await response.json().catch(() => null),
      request
    };
  }

  private async freshConnection(
    setId: string,
    connectionId: string,
    rejectedCredentials?: string,
    signal?: AbortSignal
  ): Promise<ConnectionRow> {
    signal?.throwIfAborted();
    const parameters = [connectionId, setId];
    const select = async (db: DatabaseQueryable, lock: string): Promise<ConnectionRow> => {
      const { rows: [row] } = await db.query<ConnectionRow>(CONNECTION_SELECT + lock, parameters);
      if (!row) throw new GatewayOperationError("connection_not_found", "That collection connection is unavailable. Call list_connections for the current connections.");
      return row;
    };
    const usable = (row: ConnectionRow) => row.credentials_ciphertext !== rejectedCredentials && new Date(row.access_expires_at).getTime() > Date.now() + 30_000;
    if (rejectedCredentials === undefined) {
      const connection = await select(this.db, "");
      if (usable(connection)) return connection;
    }
    const client = await this.db.connect();
    try {
      await client.query("BEGIN");
      const connection = await select(client, " FOR UPDATE");
      if (usable(connection)) {
        await client.query("COMMIT");
        return connection;
      }
      if (new Date(connection.refresh_expires_at).getTime() <= Date.now()) {
        throw GatewayOperationError.reconnectRequired(connection, "Its collection access expired.");
      }
      const credentials = this.credentials(connection);
      const refreshUrl = `${connection.upstream_url}/oauth/token`;
      const refreshBody = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: credentials.refreshToken,
        client_id: connection.upstream_client_id
      }).toString();
      const proofPublicKey = credentials.authority?.proofPublicKey
        ?? credentials.nativeCompletion?.grant_signing_public_key;
      const proof = proofPublicKey
        ? await this.authorityProof(
            connection,
            proofPublicKey,
            "POST",
            refreshUrl,
            refreshBody,
            credentials.refreshToken,
            client
          )
        : {};
      signal?.throwIfAborted();
      // Once Connect starts rotating the token, finish saving it even if this tool call is cancelled.
      const response = await fetch(refreshUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          ...proof
        },
        body: refreshBody,
        signal: AbortSignal.timeout(10_000),
        redirect: "error"
      }).catch(() => { throw new GatewayOperationError("refresh_unavailable", "Connect could not renew collection access. Retry the tool call shortly."); });
      const raw = await response.json().catch(() => null);
      if (!response.ok) {
        if (raw?.error === "invalid_grant" || raw?.error?.code === "invalid_grant") {
          throw GatewayOperationError.reconnectRequired(connection, "Its collection access expired or was withdrawn.");
        }
        throw new GatewayOperationError("refresh_unavailable", "Connect could not renew collection access. Retry the tool call shortly.");
      }
      const parsed = tokenResponseSchema.safeParse(raw);
      if (!parsed.success) throw new GatewayOperationError("invalid_operation_response", "Connect returned an invalid credential renewal. Reconnect the collection to restore access.");
      const token = parsed.data;
      if (token.collection_id !== connection.collection_id || token.grant_id !== connection.grant_id) {
        throw new GatewayOperationError("authorization_changed", "Connect returned a different collection grant.");
      }
      if (credentials.nativeCompletion && !isDeepStrictEqual(credentials.nativeCompletion, token.native_completion)) {
        throw new GatewayOperationError("authorization_changed", "Connect returned a different native authorization.");
      }
      await this.assertTokenBinding(token, connection.key_handle, connection.upstream_client_id,
        credentials.nativeCompletion ? {
          authorizationId: credentials.nativeCompletion.authorization_request_id,
          manifestDigest: credentials.nativeCompletion.application_manifest_digest,
          connectionSetId: connection.connection_set_id
        } : undefined, client);
      const updated = await client.query<ConnectionRow>(
        `UPDATE mcp_connections
         SET display_name = $2, operations = $3::jsonb, scope = $4::jsonb,
             encryption = $5::jsonb, credentials_ciphertext = $6,
             access_expires_at = $7, refresh_expires_at = $8, updated_at = now()
         WHERE id = $1
         RETURNING id, connection_set_id, upstream_url, upstream_client_id, collection_id,
                   grant_id, display_name, operations, scope, encryption, key_handle,
                   credentials_ciphertext, access_expires_at, refresh_expires_at`,
        [
          connection.id,
          token.collection_name ?? connection.display_name,
          JSON.stringify(token.operations),
          JSON.stringify(token.scope),
          token.encryption ? JSON.stringify(token.encryption) : null,
          this.secrets.encrypt(JSON.stringify(credentialsFromToken(token))),
          new Date(Date.now() + token.expires_in * 1_000),
          new Date(Date.now() + token.refresh_expires_in * 1_000)
        ]
      );
      await client.query("COMMIT");
      return updated.rows[0]!;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async authorityProof(
    connection: ConnectionRow,
    publicKey: string,
    method: string,
    url: string,
    body: string,
    credential: string,
    db?: DatabaseQueryable
  ): Promise<Record<string, string>> {
    if (!connection.key_handle) {
      throw new GatewayOperationError(
        "missing_grant_key",
        `Reconnect ${connection.display_name} to restore signed authority access.`
      );
    }
    const target = new URL(url);
    return signAuthorityRequest(
      { get: handle => this.keyStore.get(handle, db) },
      connection.key_handle,
      publicKey,
      {
        method,
        target: `${target.pathname}${target.search}`,
        body,
        credential
      }
    );
  }

  private async assertTokenBinding(
    token: ConnectTokenResponse,
    keyHandle: string | null,
    applicationId: string,
    expectedNative?: { authorizationId: string; manifestDigest: string; connectionSetId: string },
    db?: DatabaseQueryable
  ): Promise<void> {
    if (token.native_completion) {
      const completion = token.native_completion;
      if (
        !expectedNative || token.authority || token.encryption
        || completion.authorization_request_id !== expectedNative.authorizationId
        || completion.application_manifest_digest !== expectedNative.manifestDigest
        || token.application_origin !== this.applicationOrigin
      ) {
        throw new GatewayOperationError("grant_key_mismatch", "Connect returned a native grant for a different authorization.");
      }
      await this.assertNativeBinding(completion, keyHandle, applicationId, expectedNative.connectionSetId, token.collection_id, token.grant_id, db);
      return;
    }
    if (token.authority) {
      if (!validAuthorityTokenResponse(token.authority, token.collection_id)) {
        throw new GatewayOperationError(
          "invalid_operation_response",
          "Connect returned a remote authority capability for another service or collection."
        );
      }
      const key = keyHandle ? await this.keyStore.get(keyHandle, db) : null;
      if (
        !key
        || token.authority.proof_public_key !== key.signingPublicKey
      ) {
        throw new GatewayOperationError(
          "grant_key_mismatch",
          "Connect returned a remote authority grant for a different signing key."
        );
      }
      return;
    }
    if (!token.encryption || !keyHandle) {
      throw new GatewayOperationError("encryption_required", "Connect did not establish encrypted local access.");
    }
    const key = await this.keyStore.get(keyHandle, db);
    if (
      !key
      || key.agreementPublicKey
        !== token.encryption.application_agreement_public_key
    ) {
      throw new GatewayOperationError("grant_key_mismatch", "Connect returned a grant for a different encryption key.");
    }
    if (token.encryption.connector_id.length === 0 || applicationId.length === 0) {
      throw new GatewayOperationError("invalid_encryption_binding", "Connect returned an incomplete encryption binding.");
    }
  }

  private async saveConnection(
    setId: string,
    applicationId: string,
    keyHandle: string,
    token: ConnectTokenResponse
  ): Promise<ConnectionRow> {
    const previous = await this.db.query<{ key_handle: string | null }>(
      `SELECT key_handle FROM mcp_connections
       WHERE connection_set_id = $1 AND upstream_url = $2 AND collection_id = $3`,
      [setId, this.connectUrl, token.collection_id]
    );
    const previousKey = previous.rows[0]?.key_handle ?? null;
    // Hosted authority access is bearer-and-proof bound. Keep the same grant
    // signing key used during authorization so operations and refreshes can be
    // signed for the lifetime of this connection.
    const storedKey = keyHandle;
    const result = await this.db.query<ConnectionRow>(
      `INSERT INTO mcp_connections
         (id, connection_set_id, upstream_url, upstream_client_id, collection_id,
          grant_id, display_name, operations, scope, encryption, key_handle,
          credentials_ciphertext, access_expires_at, refresh_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11, $12, $13, $14)
       ON CONFLICT(connection_set_id, upstream_url, collection_id) DO UPDATE
       SET upstream_client_id = excluded.upstream_client_id,
           grant_id = excluded.grant_id,
           display_name = excluded.display_name,
           operations = excluded.operations,
           scope = excluded.scope,
           encryption = excluded.encryption,
           key_handle = excluded.key_handle,
           credentials_ciphertext = excluded.credentials_ciphertext,
           access_expires_at = excluded.access_expires_at,
           refresh_expires_at = excluded.refresh_expires_at,
           updated_at = now()
       RETURNING id, connection_set_id, upstream_url, upstream_client_id, collection_id,
                 grant_id, display_name, operations, scope, encryption, key_handle,
                 credentials_ciphertext, access_expires_at, refresh_expires_at`,
      [
        randomUUID(),
        setId,
        this.connectUrl,
        applicationId,
        token.collection_id,
        token.grant_id,
        token.collection_name ?? `Collection ${token.collection_id.slice(0, 8)}`,
        JSON.stringify(token.operations),
        JSON.stringify(token.scope),
        token.encryption ? JSON.stringify(token.encryption) : null,
        storedKey,
        this.secrets.encrypt(JSON.stringify(credentialsFromToken(token))),
        new Date(Date.now() + token.expires_in * 1_000),
        new Date(Date.now() + token.refresh_expires_in * 1_000)
      ]
    );
    if (previousKey && previousKey !== storedKey) {
      this.next.drop(result.rows[0].id);
      await this.noise.delete(previousKey);
      await this.keyStore.delete(previousKey);
    }
    return result.rows[0];
  }

  private credentials(connection: ConnectionRow): StoredCredentials {
    return JSON.parse(this.secrets.decrypt(connection.credentials_ciphertext)) as StoredCredentials;
  }

  private async assertNativeBinding(completion: z.infer<typeof nativeCompletionSchema>, keyHandle: string | null, applicationId: string, connectionSetId: string, collectionId: string, grantId: string, db?: DatabaseQueryable): Promise<void> {
    const key = keyHandle ? await this.keyStore.get(keyHandle, db) : null;
    const noise = keyHandle ? await this.noise.get(keyHandle, db) : null;
    if (!key || !noise
      || completion.application_id !== applicationId
      || completion.application_declaration_id !== this.manifest.id
      || !await this.isOwnInstallation(completion.application_installation_id, connectionSetId, applicationId, db)
      || completion.application_origin !== this.applicationOrigin
      || completion.collection_id !== collectionId || completion.grant_id !== grantId
      || completion.grant_signing_public_key !== key.signingPublicKey
      || completion.client_noise_public_key !== Buffer.from(noise.publicKey).toString("base64url")) {
      throw new GatewayOperationError("grant_key_mismatch", "Connect returned a native grant for a different authorization.");
    }
  }

  private async isOwnInstallation(installationId: string, connectionSetId: string, applicationId: string, db?: DatabaseQueryable): Promise<boolean> {
    const own = await this.keyStore.get(`${INSTALLATION_HANDLE_PREFIX}${connectionSetId}`, db);
    if (own && installationId === await applicationInstallationId(own)) return true;
    // Compatibility: native connections approved before installations were per
    // connection set are bound to the one installation the whole gateway used.
    // Remove this, and delete that key, once Connect holds no live grant of the
    // MCP application under that installation id.
    const shared = await this.keyStore.get(`mcp-application-identity:v3:${this.connectUrl}:${applicationId}`, db);
    return shared !== null && installationId === await applicationInstallationId(shared);
  }
}

/** Key handles of connection set installation identities: this prefix and the set id. */
export const INSTALLATION_HANDLE_PREFIX = "mcp-installation:";


function credentialsFromToken(token: ConnectTokenResponse): StoredCredentials {
  return {
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    ...(token.native_completion ? { nativeCompletion: token.native_completion } : {}),
    ...(token.authority ? {
      authority: {
        operationsUrl: token.authority.operations_url,
        replicaId: token.authority.replica_id,
        accessToken: token.authority.access_token,
        proofPublicKey: token.authority.proof_public_key
      }
    } : {})
  };
}

type ConnectionSummaryRow = Pick<ConnectionRow, "id" | "collection_id" | "display_name" | "operations" | "scope"> & { encrypted: boolean };

function summary(connection: ConnectionSummaryRow): ConnectionSummary {
  return {
    id: connection.id,
    collection_id: connection.collection_id,
    display_name: connection.display_name,
    operations: connection.operations,
    scope: connection.scope,
    authority: connection.encrypted ? "local" : "remote"
  };
}

function operationProblem(code: unknown): GatewayOperationError {
  if (typeof code !== "string" || !Object.hasOwn(CONNECT_PROBLEM_CATALOG, code)) {
    return new GatewayOperationError("operation_outcome_unknown", "The collection did not confirm the request. For a change, check the record before retrying with the same mutation ID.");
  }
  const { recovery } = CONNECT_PROBLEM_CATALOG[code as keyof typeof CONNECT_PROBLEM_CATALOG];
  switch (recovery) {
    case "reauthorize": return new GatewayOperationError(code, "Collection access was refused. Reconnect the collection and retry.");
    case "refresh":
    case "resolve_conflict": return new GatewayOperationError(code, "Collection data changed. Read the latest record or restart the query before retrying.");
    case "fix_request": return new GatewayOperationError(code, "The collection rejected the request. Check the tool arguments and collection schema before retrying.");
    case "retry": return new GatewayOperationError(code, "The collection could not complete the request. Try again shortly.");
    case "choose_collection": return new GatewayOperationError(code, "The collection is unavailable. Call list_connections to check which collections are available.");
    default: return new GatewayOperationError(code, "The collection could not confirm the request. Check the latest collection state before retrying.");
  }
}

function capabilityFlags(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(flag => typeof flag !== "string")) throw new GatewayOperationError("invalid_operation_response", "Invalid authority capabilities.");
  return value;
}

/** Request only the file actions paired with capabilities whose operations are all requested. */
function scopedFileRequest(files: ApplicationFileRequirement, operations: readonly CollectionOperation[]): ApplicationFileRequest {
  const requested = new Set<string>(operations);
  const paired = new Set((Object.keys(NEXT_CAPABILITY_FILE_ACTIONS) as ApplicationCapabilityId[])
    .filter(id => APPLICATION_CAPABILITY_DEFINITIONS[id].every(operation => requested.has(operation)))
    .flatMap(id => NEXT_CAPABILITY_FILE_ACTIONS[id] ?? []));
  const request = applicationFileRequest(files);
  return { ...request, actions: request.actions.filter(action => paired.has(action)) };
}
