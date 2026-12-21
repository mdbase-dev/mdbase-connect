export interface AccountSession {
  id: string;
  provider: "google" | "github" | "password" | "session";
  client_name: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  current: boolean;
}

export interface AccountData {
  backend: "legacy" | "next";
  user: { id: string; name: string; email: string | null; login: string | null };
  authentication: {
    managed: boolean;
    current_provider: "google" | "github" | "password" | "tailscale" | "session";
    available_providers: {
      github: boolean;
      google: boolean;
      password: boolean;
    };
    identities: Array<{
      provider: "github" | "google";
      subject: string;
      login: string | null;
      email: string | null;
      email_verified: boolean;
      linked_at: string;
      current: boolean;
      removable: boolean;
    }>;
    password: {
      configured: boolean;
      email: string | null;
      current: boolean;
      change_available: boolean;
    };
  };
  storage: {
    status: "available" | "partial" | "unavailable";
    total_content_bytes: number | null;
    total_file_bytes: number | null;
    total_storage_bytes: number | null;
    total_stored_file_bytes: number | null;
    total_records: number | null;
    collections: Array<{
      id: string;
      display_name: string;
      usage: null | {
        collection_id: string;
        record_count: number;
        content_bytes: number;
        max_records: number;
        max_content_bytes: number;
        max_document_bytes: number;
        file_count: number;
        file_bytes: number;
        stored_file_bytes: number;
        max_files: number;
        max_file_bytes: number;
        max_stored_file_bytes: number;
        max_single_file_bytes: number;
      };
    }>;
  };
  email_preferences: EmailPreferences;
  deletion: {
    available: boolean;
    unavailable_reason: "managed_identity" | "temporarily_disabled" | null;
    owned_collections: number;
    hosted_collections: number;
    local_collections: number;
    computers: number;
    development_confirmation: boolean;
  };
}

/** Optional email. Essential account email cannot be turned off. */
export interface EmailPreferences {
  announcements: boolean;
  product_updates: boolean;
}

export interface CollectionContractDescriptor {
  id: string;
  version: string;
  digest: string;
  schema: Record<string, unknown>;
}

export interface HostedReplica {
  id: string;
  name: string;
  mode: "read_only" | "read_write";
  allowed_types: string[];
  revoked_at: string | null;
  revocation_status: "active" | "revoking" | "revoked";
  created_at: string;
  sync_status: {
    head: number;
    acknowledged_sequence: number;
    last_seen_at: string | null;
    token_expires_at: string;
  } | null;
}

export interface HostedCollectionAccess {
  relationship: "owner" | "member";
  role: "owner" | "viewer" | "editor";
  can_authorize_applications: boolean;
  can_manage_collection: boolean;
  can_rename_collection: boolean;
  can_delete_collection: boolean;
  can_manage_members: boolean;
}

export interface HostedCollectionMember {
  kind: "owner" | "member";
  id?: string;
  name: string;
  role: "owner" | "viewer" | "editor";
  state: "active" | "changing" | "revoking";
  accepted_at: string;
  revoked_at?: string | null;
}

export interface HostedCollectionInvitation {
  id: string;
  target_mode: "email" | "invitee_code";
  submitted_email: string | null;
  role: "viewer" | "editor";
  state: "pending" | "accepted" | "revoked" | "expired";
  expires_at: string;
  created_at: string;
}

export interface HostedCollection {
  id: string;
  display_name: string;
  /** Creation-time profile; changing templates does not update an existing collection. */
  template: "mdbase";
  provider_url: string;
  spec_version: string;
  contracts: CollectionContractDescriptor[];
  authority_state: "active" | "transferring" | "transferred";
  authority_epoch: number;
  transferred_collection_id: string | null;
  created_at: string;
  access: HostedCollectionAccess;
  replicas: HostedReplica[];
}

/** Management visibility never enrolls a device or authorizes content reads. */
export interface NativeCollection {
  id: string;
  display_name: string | null;
  sync: "private" | "cloud_copy";
  /** Own enrolled, unrevoked computers; presence does not establish content readiness. */
  computer_ids?: string[];
  access: Pick<HostedCollectionAccess, "relationship" | "role" | "can_manage_members">;
}

/** Durable owner intent/progress, never content authority or native key proof. */
export interface CollectionModeChange {
  collection_id: string;
  request_id: string;
  current_mode: "private" | "cloud_copy";
  source_mode: "private" | "cloud_copy";
  target_mode: "private" | "cloud_copy";
  phase: "waiting_for_device" | "waiting_for_token_expiry" | "publishing_policy" | "finishing" | "complete" | "cancelled" | "abandoned";
  retry_at?: string;
}
export interface CollectionModeStatus {
  /** Absent/false on intent-only or older servers; controls must stay hidden. */
  execution_available?: boolean;
  collection_id: string;
  current_mode: "private" | "cloud_copy";
  change: CollectionModeChange | null;
}

export type PlusInterval = "month" | "year";

export interface ManagementOverview {
  user: { id: string; name: string; email: string | null; login: string | null };
  /** Plus checkout and the account's subscription. Absent on servers before Plus. */
  billing?: {
    /** Whether this account can buy Plus here; false when the server doesn't sell plans. */
    available: boolean;
    /** Plus's limits, for the upgrade offer; null when billing is unavailable. */
    plus_limits: null | {
      hosted_storage_bytes: number;
      max_hosted_collections: number;
      max_single_file_bytes: number;
      max_collection_member_seats: number;
    };
    /** The subscription giving this account Plus, while its Plus lasts. */
    plus: null | {
      /** Stripe's subscription status, such as active, past_due or canceled. */
      status: string;
      /** When the subscription next renews. */
      current_period_end: string;
      /** When a scheduled cancellation ends it, normally the period end; null while it renews. */
      cancels_at: string | null;
      /** When Plus stops unless another payment goes through, including the grace for a failed payment. */
      access_ends_at: string;
    };
  };
  subscription: null | {
    kind: "beta" | "entitled";
    profiles: string[];
    permanent: boolean;
    limits: {
      hosted_storage_bytes: number;
      retained_file_bytes: number;
      max_document_bytes: number;
      max_single_file_bytes: number;
      max_mirror_replicas_per_collection: number;
      max_application_replicas_per_collection: number;
      max_hosted_collections: number;
      max_files_per_collection: number;
      max_collection_member_seats: number;
    };
    /** Legacy accounts: the storage provider's figures. Native accounts: the count
     * the collection limit enforces, with null byte figures (see `native_storage_bytes`). */
    usage: null | {
      hosted_collections: number;
      /** Member seats the account holds across the collections it owns; absent on servers before seat counts. */
      collection_member_seats?: number;
      live_content_bytes: number | null;
      live_file_bytes: number | null;
      live_storage_bytes: number | null;
      retained_file_bytes: number | null;
    };
    /** Uploaded file bytes across this account's native collections; notes and history don't count. Null when unknown; absent when the read omitted it. */
    native_storage_bytes?: number | null;
    /** A storage trial raising hosted_storage_bytes until ends_at. Absent on older servers. */
    trial?: null | {
      ends_at: string;
      /** hosted_storage_bytes once the trial ends; files already stored are kept. */
      hosted_storage_bytes_after: number;
    };
    reconciliation: null | {
      entitlement_revision: number;
      provider_revision: number;
    };
  };
  hosted_collections_available?: boolean;
  /** A desktop/CLI is linked to this account; Native creation stays on that device. */
  native_collection_creation_available?: boolean;
  collection_creation_available?: boolean;
  collection_sharing_available?: boolean;
  authentication: {
    provider: "google" | "github" | "password" | "tailscale" | "session";
    registration: "closed" | "invite" | "open";
  };
  connectors: Array<{
    id: string;
    name: string;
    last_seen_at: string | null;
    created_at: string;
    connector_version?: string | null;
    compatibility?: "compatible" | "unknown" | "upgrade_required";
    last_incompatible_at?: string | null;
    minimum_connector_version?: string | null;
    update_url?: string | null;
    update_recommended?: boolean;
  }>;
  collections: Array<{
    id: string;
    connector_id: string;
    local_id: string;
    connector_name: string;
    display_name: string;
    spec_version: string;
    enabled: boolean;
    /** Set when the connector reports why the collection is unavailable. */
    unavailable_reason?: "claimed_by_newer_runtime" | null;
    contracts: CollectionContractDescriptor[];
    last_seen_at: string;
  }>;
  hosted_collections: HostedCollection[];
  /** Absent on control planes predating native management discovery. */
  native_collections?: NativeCollection[];
  /** Absent on control planes predating installation access management. */
  installation_access?: Array<{
    application_id: string;
    application_family_id: string;
    application_name: string;
    application_origin: string;
    icon: string | null;
    connector_id: string;
    installation_id: string;
    device_kind: "app-runtime" | "mobile";
    created_at: string;
    create_collections: boolean;
    collection_id: string | null;
    collection_name: string | null;
    sync: "private" | "cloud_copy" | null;
    /** Metadata visibility, not device or data-route availability. */
    available: boolean;
    role: "owner" | "editor" | "viewer" | null;
    /** SDK consent metadata, not a restriction on device collection keys. */
    approved_optional_file_actions: string[];
    /** The installation may keep this Private collection on its own device: once
     * unlocked there, it has had the account's encryption key. Absent on control
     * planes predating Private device access. */
    private_device?: boolean;
  }>;
  grants: Array<{
    id: string;
    operations: string[];
    /** Optional file actions shown at Private relay approval. Older servers omit this field. */
    reviewed_file_actions?: string[] | null;
    scope: { contracts: CollectionContractDescriptor[]; access: "contract" | "full_collection" };
    created_at: string;
    revoked_at: string | null;
    revocation_status: "active" | "revoking" | "revoked";
    reauthorization_required_at: string | null;
    reauthorization_reason: string | null;
    collection_id: string;
    collection_name: string;
    collection_kind: "local" | "hosted" | "private" | "cloud_copy";
    application_id: string;
    application_family_id?: string;
    application_name: string;
    distribution: "web" | "portable";
    homepage: string;
    project_url: string | null;
    application_origin: string;
    icon: string | null;
  }>;
  pending_authorizations: Array<{
    id: string;
    flow: "authorization_code" | "device_code";
    user_code?: string | null;
    requested_operations: string[];
    collection_id?: string | null;
    expires_at: string;
    application_id: string;
    application_name: string;
    distribution: "web" | "portable";
    homepage: string;
    project_url: string | null;
    icon: string | null;
  }>;
}

export class ManagementApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: "cancelled" | "http_error" | "invalid_response" | "outcome_unknown" | "partial_failure" | "timeout",
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "ManagementApiError";
  }
}

export interface ManagementRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number | null;
}

/** Read the creating browser's IANA zone. An unavailable zone stays unset. */
export function browserCollectionTimezone(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (timezone.length > 100 || !/^(?:UTC|[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*)+)$/.test(timezone)) return null;
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    return timezone;
  } catch {
    return null;
  }
}

export class ConnectManagementClient {
  readonly baseUrl: string;

  constructor(baseUrl: string) {
    const normalized = new URL(baseUrl);
    normalized.pathname = "/";
    normalized.search = "";
    normalized.hash = "";
    this.baseUrl = normalized.href;
  }

  /** `nativeStorage: false` skips the native storage figure, which asks every held collection's log. */
  overview(options?: ManagementRequestOptions & { nativeStorage?: boolean }): Promise<ManagementOverview> {
    return this.request(options?.nativeStorage === false ? "/v1/me?native_storage=omit" : "/v1/me", {}, options);
  }

  collectionModeStatus(collectionId: string, options?: ManagementRequestOptions): Promise<CollectionModeStatus> {
    return this.request(`/v1/next/collections/${encodeURIComponent(collectionId)}/mode`, {}, options);
  }

  requestCollectionMode(collectionId: string, input: {requestId: string; targetMode: "private" | "cloud_copy"}, options?: ManagementRequestOptions): Promise<CollectionModeChange> {
    return this.request(`/v1/next/collections/${encodeURIComponent(collectionId)}/mode`, {method:"POST",body:JSON.stringify({request_id:input.requestId,target_mode:input.targetMode})}, options);
  }

  cancelCollectionMode(collectionId: string, requestId: string, options?: ManagementRequestOptions): Promise<CollectionModeChange> {
    return this.request(`/v1/next/collections/${encodeURIComponent(collectionId)}/mode/${encodeURIComponent(requestId)}`, {method:"DELETE"}, options);
  }

  abandonCollectionMode(collectionId: string, requestId: string, options?: ManagementRequestOptions): Promise<{ request_id: string; phase: "abandoned" }> {
    return this.request(`/v1/next/collections/${encodeURIComponent(collectionId)}/mode/${encodeURIComponent(requestId)}/abandon`, { method: "POST" }, options);
  }

  collectionModeRequest(collectionId: string, requestId: string, options?: ManagementRequestOptions): Promise<CollectionModeChange> {
    return this.request(`/v1/next/collections/${encodeURIComponent(collectionId)}/mode/${encodeURIComponent(requestId)}`, {}, options);
  }

  sessions(options?: ManagementRequestOptions): Promise<{ sessions: AccountSession[] }> {
    return this.request("/v1/account/sessions", {}, options);
  }

  account(options?: ManagementRequestOptions): Promise<AccountData> {
    return this.request("/v1/account", {}, options);
  }

  githubAccountFlowUrl(purpose: "link" | "reauth_delete"): string {
    const path = purpose === "link"
      ? "/v1/account/identities/github/link"
      : "/v1/account/reauth/github";
    const url = new URL(path, this.baseUrl);
    url.searchParams.set("return_to", "/account");
    return url.href;
  }

  startGoogleAccountFlow(purpose: "link" | "reauth_delete", options?: ManagementRequestOptions): Promise<{
    client_id: string;
    nonce: string;
  }> {
    const path = purpose === "link"
      ? "/v1/account/identities/google/link"
      : "/v1/account/reauth/google";
    return this.request(`${path}?return_to=${encodeURIComponent("/account")}`, {}, options);
  }

  completeGoogleAccountFlow(credential: string, options?: ManagementRequestOptions): Promise<{ redirect_to: string }> {
    return this.request("/auth/google/callback", {
      method: "POST",
      headers: { "x-mdbase-auth": "google" },
      body: JSON.stringify({ credential })
    }, options);
  }

  disconnectIdentity(provider: "github" | "google", options?: ManagementRequestOptions): Promise<void> {
    return this.request(`/v1/account/identities/${provider}`, { method: "DELETE" }, options);
  }

  changePassword(currentPassword: string, newPassword: string, options?: ManagementRequestOptions): Promise<void> {
    return this.request("/v1/account/password", {
      method: "PATCH",
      body: JSON.stringify({
        current_password: currentPassword,
        new_password: newPassword
      })
    }, options);
  }

  updateEmailPreferences(
    changes: Partial<EmailPreferences>,
    options?: ManagementRequestOptions
  ): Promise<{ email_preferences: EmailPreferences }> {
    return this.request("/v1/account/email-preferences", {
      method: "PATCH",
      body: JSON.stringify(changes)
    }, options);
  }

  /** A Stripe Checkout URL for Plus; the browser returns to /account?checkout=success or cancelled. */
  startPlusCheckout(
    interval: PlusInterval,
    options?: ManagementRequestOptions
  ): Promise<{ url: string }> {
    return this.request("/v1/billing/checkout", {
      method: "POST",
      body: JSON.stringify({ interval })
    }, options);
  }

  /** A Stripe customer portal URL for changing or cancelling Plus. */
  openBillingPortal(options?: ManagementRequestOptions): Promise<{ url: string }> {
    return this.request("/v1/billing/portal", { method: "POST" }, options);
  }

  deleteAccount(input: {
    confirmation: string;
    currentPassword?: string;
    reauthenticationToken?: string;
  }, options?: ManagementRequestOptions): Promise<void> {
    return this.request("/v1/account", {
      method: "DELETE",
      body: JSON.stringify({
        confirmation: input.confirmation,
        ...(input.currentPassword ? { current_password: input.currentPassword } : {}),
        ...(input.reauthenticationToken ? { reauth_token: input.reauthenticationToken } : {})
      })
    }, options);
  }

  createCollection(
    input: {accountId: string; requestId: string; displayName: string; timezone?: string | null},
    options?: ManagementRequestOptions
  ): Promise<{ collection: { id: string; display_name: string } }> {
    return this.request("/v1/account/collections", {
      method: "POST",
      body: JSON.stringify({account_id:input.accountId, request_id:input.requestId, display_name:input.displayName, timezone:input.timezone === undefined ? browserCollectionTimezone() : input.timezone})
    }, options);
  }

  renameHostedCollection(id: string, displayName: string, options?: ManagementRequestOptions): Promise<void> {
    return this.request(`/v1/hosted/collections/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ display_name: displayName })
    }, options);
  }

  deleteHostedCollection(id: string, options?: ManagementRequestOptions): Promise<void> {
    return this.request(`/v1/hosted/collections/${encodeURIComponent(id)}`, { method: "DELETE" }, options);
  }

  deleteNativeCollection(id: string, confirmName: string, options?: ManagementRequestOptions): Promise<{ collection_id: string; deleted: true }> {
    return this.request(`/v1/next/collections/${encodeURIComponent(id)}`, {
      method: "DELETE",
      body: JSON.stringify({ confirm_name: confirmName })
    }, options);
  }

  collectionMembers(
    collectionId: string,
    options?: ManagementRequestOptions
  ): Promise<{ members: HostedCollectionMember[] }> {
    return this.request(
      `/v1/hosted/collections/${encodeURIComponent(collectionId)}/members`,
      {},
      options
    );
  }

  collectionInvitations(
    collectionId: string,
    options?: ManagementRequestOptions
  ): Promise<{ invitations: HostedCollectionInvitation[] }> {
    return this.request(
      `/v1/hosted/collections/${encodeURIComponent(collectionId)}/invitations`,
      {},
      options
    );
  }

  createCollectionInvitation(
    collectionId: string,
    input:
      | { email: string; role: "viewer" | "editor" }
      | { invitee_code: string; role: "viewer" | "editor" },
    options?: ManagementRequestOptions
  ): Promise<{
    invitation: HostedCollectionInvitation & { collection_id: string; token: string };
  }> {
    return this.request(
      `/v1/hosted/collections/${encodeURIComponent(collectionId)}/invitations`,
      { method: "POST", body: JSON.stringify(input) },
      options
    );
  }

  cancelCollectionInvitation(
    collectionId: string,
    invitationId: string,
    options?: ManagementRequestOptions
  ): Promise<void> {
    return this.request(
      `/v1/hosted/collections/${encodeURIComponent(collectionId)}/invitations/${encodeURIComponent(invitationId)}`,
      { method: "DELETE" },
      options
    );
  }

  changeCollectionMemberRole(
    collectionId: string,
    membershipId: string,
    role: "viewer" | "editor",
    options?: ManagementRequestOptions
  ): Promise<void> {
    return this.request(
      `/v1/hosted/collections/${encodeURIComponent(collectionId)}/members/${encodeURIComponent(membershipId)}`,
      { method: "PATCH", body: JSON.stringify({ role }) },
      options
    );
  }

  revokeCollectionMember(
    collectionId: string,
    membershipId: string,
    options?: ManagementRequestOptions
  ): Promise<void> {
    return this.request(
      `/v1/hosted/collections/${encodeURIComponent(collectionId)}/members/${encodeURIComponent(membershipId)}`,
      { method: "DELETE" },
      options
    );
  }

  acceptCollectionInvitation(
    token: string,
    options?: ManagementRequestOptions
  ): Promise<{ membership: { id: string; collection_id: string; role: "viewer" | "editor"; state: "active" } }> {
    return this.request("/v1/hosted/collection-invitations/accept", {
      method: "POST",
      body: JSON.stringify({ token })
    }, options);
  }

  createCollectionInvitationCode(
    options?: ManagementRequestOptions
  ): Promise<{ invitation_code: string; expires_at: string }> {
    return this.request("/v1/hosted/collection-invitation-codes", {
      method: "POST"
    }, options);
  }

  revokeReplica(id: string, options?: ManagementRequestOptions): Promise<void> {
    return this.request(`/v1/hosted/replicas/${encodeURIComponent(id)}`, { method: "DELETE" }, options);
  }

  renameConnector(id: string, name: string, options?: ManagementRequestOptions): Promise<void> {
    return this.request(`/v1/connectors/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ name })
    }, options);
  }

  revokeConnector(id: string, options?: ManagementRequestOptions): Promise<void> {
    return this.request(`/v1/connectors/${encodeURIComponent(id)}`, { method: "DELETE" }, options);
  }

  updateGrant(id: string, operations: string[], options?: ManagementRequestOptions): Promise<void> {
    return this.request(`/v1/grants/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ operations })
    }, options);
  }

  revokeGrant(id: string, options?: ManagementRequestOptions): Promise<void> {
    return this.request(`/v1/grants/${encodeURIComponent(id)}`, { method: "DELETE" }, options);
  }

  uiConfiguration(options?: ManagementRequestOptions): Promise<{ editor_url: string | null }> {
    return this.request("/v1/ui-configuration", {}, options);
  }

  async revokeInstallation(connectorId: string, options?: ManagementRequestOptions): Promise<void> {
    await this.request(`/v1/account/installations/${encodeURIComponent(connectorId)}`, { method: "DELETE" }, options);
  }

  removeInstallationAccess(applicationId: string, collectionId: string, options?: ManagementRequestOptions): Promise<{ ok: true; state: "revoking"; collection_id: string }> {
    return this.request(`/v1/account/applications/${encodeURIComponent(applicationId)}/remove-installation-access`, {
      method: "POST",
      body: JSON.stringify({ collection_id: collectionId, confirm: true })
    }, options);
  }

  async revokeApplication(
    grantIds: string[],
    options?: ManagementRequestOptions
  ): Promise<{ results: Array<{ grant_id: string; status: "revoked" | "revoking" | "conflict" }> }> {
    const result = await this.request<{
      ok: boolean;
      results: Array<{ grant_id: string; status: "revoked" | "revoking" | "conflict" }>;
    }>("/v1/grants/revoke-batch", {
      method: "POST",
      body: JSON.stringify({ grant_ids: [...new Set(grantIds)] })
    }, options);
    const failed = result.results.filter(({ status }) => status === "conflict");
    if (failed.length > 0) {
      throw new ManagementApiError(
        200,
        "partial_failure",
        `${result.results.length - failed.length} grants were revoked; ${failed.length} changed concurrently. The current state has been refreshed.`,
        { results: result.results }
      );
    }
    return result;
  }

  revokeSession(id: string, options?: ManagementRequestOptions): Promise<void> {
    return this.request(`/v1/account/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }, options);
  }

  revokeOtherSessions(options?: ManagementRequestOptions): Promise<void> {
    return this.request("/v1/account/sessions/revoke-others", { method: "POST" }, options);
  }

  logout(options?: ManagementRequestOptions): Promise<void> {
    return this.request("/v1/logout", { method: "POST" }, options);
  }

  private async request<T = void>(
    path: string,
    init: RequestInit = {},
    options: ManagementRequestOptions = {}
  ): Promise<T> {
    const deadline = managementDeadline(options);
    const method = (init.method ?? "GET").toUpperCase();
    const mutation = !["GET", "HEAD", "OPTIONS"].includes(method);
    let dispatched = false;
    try {
      if (deadline.signal.aborted) throw deadline.signal.reason;
      const request = fetch(new URL(path, this.baseUrl), {
        ...init,
        signal: deadline.signal,
        credentials: "include",
        headers: {
          accept: "application/json",
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...init.headers
        }
      });
      dispatched = true;
      const response = await deadline.wait(request);
      const text = await deadline.wait(response.text());
      let body: unknown = {};
      if (text.trim() !== "") {
        try {
          body = JSON.parse(text);
        } catch {
          throw new ManagementApiError(
            response.status,
            "invalid_response",
            `The management service returned invalid JSON (HTTP ${response.status}).`
          );
        }
      } else if (response.ok && response.status !== 204) {
        throw new ManagementApiError(
          response.status,
          "invalid_response",
          `The management service returned an empty response (HTTP ${response.status}).`
        );
      }
      if (!response.ok) {
        const message = body && typeof body === "object"
          && "error" in body
          && body.error && typeof body.error === "object"
          && "message" in body.error
          && typeof body.error.message === "string"
          ? body.error.message
          : `Request failed with HTTP ${response.status}.`;
        const code = body && typeof body === "object" && "error" in body
          && body.error && typeof body.error === "object" && "code" in body.error
          && typeof body.error.code === "string" ? body.error.code : undefined;
        throw new ManagementApiError(response.status, "http_error", message, code ? { code } : undefined);
      }
      return body as T;
    } catch (cause) {
      if (cause instanceof ManagementApiError) throw cause;
      if (deadline.signal.aborted) {
        if (mutation && dispatched) {
          throw new ManagementApiError(
            0,
            "outcome_unknown",
            deadline.timedOut()
              ? "The request timed out after it may have reached the service. Refresh to confirm the current state before trying again."
              : "The request was cancelled after it may have reached the service. Refresh to confirm the current state before trying again.",
            { operation_outcome: "unknown" }
          );
        }
        if (mutation) {
          throw new ManagementApiError(
            0,
            deadline.timedOut() ? "timeout" : "cancelled",
            deadline.timedOut()
              ? "The management request timed out before it changed server state."
              : "The management request was cancelled before dispatch.",
            { operation_outcome: "not_sent" }
          );
        }
        throw new ManagementApiError(
          0,
          deadline.timedOut() ? "timeout" : "cancelled",
          deadline.timedOut() ? "The management request timed out." : "The management request was cancelled."
        );
      }
      throw cause;
    } finally {
      deadline.dispose();
    }
  }
}

function managementDeadline(options: ManagementRequestOptions): {
  signal: AbortSignal;
  timedOut(): boolean;
  wait<T>(promise: Promise<T>): Promise<T>;
  dispose(): void;
} {
  const timeoutMs = options.timeoutMs === null ? null : options.timeoutMs ?? 30_000;
  if (timeoutMs !== null && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
    throw new TypeError("timeoutMs must be a positive safe integer or null.");
  }
  const signal = options.signal;
  const controller = new AbortController();
  let timeout = false;
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timer = timeoutMs === null ? undefined : setTimeout(() => {
    timeout = true;
    controller.abort();
  }, timeoutMs);
  const wait = <T>(promise: Promise<T>): Promise<T> => {
    if (controller.signal.aborted) return Promise.reject(controller.signal.reason);
    return new Promise<T>((resolve, reject) => {
      const aborted = () => reject(controller.signal.reason);
      controller.signal.addEventListener("abort", aborted, { once: true });
      promise.then(resolve, reject).finally(() => {
        controller.signal.removeEventListener("abort", aborted);
      });
    });
  };
  return {
    signal: controller.signal,
    timedOut: () => timeout,
    wait,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  };
}
