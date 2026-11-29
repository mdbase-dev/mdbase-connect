import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectManagementClient, ManagementApiError } from "./index";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ConnectManagementClient", () => {
  it("retains the server problem code without copying diagnostic payloads", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: "account_collection_quota_exceeded", message: "Quota reached", diagnostic: "private" } }, { status: 429 })));
    await expect(new ConnectManagementClient("https://connect.example").overview()).rejects.toMatchObject({ status: 429, code: "http_error", details: { code: "account_collection_quota_exceeded" } });
  });
  it("accepts a pending grant revocation without retrying for immediate completion", async () => {
    const fetch = vi.fn(async () => Response.json({ revocation_status: "revoking" }));
    vi.stubGlobal("fetch", fetch);
    const client = new ConnectManagementClient("https://connect.example");
    await expect(client.revokeGrant("private-grant")).resolves.toEqual({ revocation_status: "revoking" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("binds durable mode intent/status to the collection and request, with account credentials only", async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ phase: "waiting_for_device" }));
    vi.stubGlobal("fetch", fetch);
    const client = new ConnectManagementClient("https://connect.example");
    await client.collectionModeStatus("collection");
    await client.requestCollectionMode("collection", { requestId: "request", targetMode: "private" });
    await client.collectionModeRequest("collection", "request");
    await client.cancelCollectionMode("collection", "request");
    await client.abandonCollectionMode("collection/1", "request/2");
    expect(fetch.mock.calls.map(call => String(call[0]))).toEqual([
      "https://connect.example/v1/next/collections/collection/mode",
      "https://connect.example/v1/next/collections/collection/mode",
      "https://connect.example/v1/next/collections/collection/mode/request",
      "https://connect.example/v1/next/collections/collection/mode/request",
      "https://connect.example/v1/next/collections/collection%2F1/mode/request%2F2/abandon"
    ]);
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({ credentials: "include", method: "POST", body: JSON.stringify({ request_id: "request", target_mode: "private" }) });
    expect(fetch.mock.calls[3]?.[1]).toMatchObject({ credentials: "include", method: "DELETE" });
    expect(fetch.mock.calls[4]?.[1]).toMatchObject({ credentials: "include", method: "POST" });
    expect(fetch.mock.calls[4]?.[1]?.body).toBeUndefined();
  });
  it("deletes a native collection with explicit name confirmation and browser credentials", async () => {
    const fetch = vi.fn(async () => Response.json({ collection_id: "col-1", deleted: true }));
    vi.stubGlobal("fetch", fetch);
    const client = new ConnectManagementClient("https://connect.example");
    await expect(client.deleteNativeCollection("col-1", "tasks")).resolves.toEqual({ collection_id: "col-1", deleted: true });
    expect(fetch).toHaveBeenCalledWith(new URL("https://connect.example/v1/next/collections/col-1"), expect.objectContaining({
      credentials: "include",
      method: "DELETE",
      body: JSON.stringify({ confirm_name: "tasks" })
    }));
  });
  it("uses the account origin with explicit browser credentials", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ user: { id: "person" } }), {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetch);
    const client = new ConnectManagementClient("https://connect.example/ignored/path");

    await client.overview();

    expect(fetch).toHaveBeenCalledWith(new URL("https://connect.example/v1/me"), expect.objectContaining({
      credentials: "include",
      headers: expect.objectContaining({ accept: "application/json" })
    }));
  });

  it("asks the account read to omit native storage only when told to", async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ user: { id: "person" } }));
    vi.stubGlobal("fetch", fetch);
    const client = new ConnectManagementClient("https://connect.example");
    await client.overview({ nativeStorage: false });
    await client.overview({ nativeStorage: true });
    await client.overview();
    expect(fetch.mock.calls.map(call => String(call[0]))).toEqual([
      "https://connect.example/v1/me?native_storage=omit",
      "https://connect.example/v1/me",
      "https://connect.example/v1/me"
    ]);
  });

  it("removes genuine installation scope with explicit confirmation and account credentials", async () => {
    const fetch = vi.fn(async () => Response.json({ ok: true, state: "revoking", collection_id: "collection" }));
    vi.stubGlobal("fetch", fetch);
    const client = new ConnectManagementClient("https://connect.example");
    await client.removeInstallationAccess("registered-app", "collection");
    expect(fetch).toHaveBeenCalledWith(new URL("https://connect.example/v1/account/applications/registered-app/remove-installation-access"), expect.objectContaining({
      credentials: "include", method: "POST", body: JSON.stringify({ collection_id: "collection", confirm: true })
    }));
  });

  it("keeps server failures typed for authentication recovery", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: { code: "not_authenticated", message: "Sign in first." }
    }), {
      status: 401,
      headers: { "content-type": "application/json" }
    })));
    const client = new ConnectManagementClient("https://connect.example");

    await expect(client.overview()).rejects.toEqual(
      expect.objectContaining<Partial<ManagementApiError>>({ status: 401, message: "Sign in first." })
    );
  });

  it("bounds a black-holed request with a typed timeout", async () => {
    vi.useFakeTimers();
    // Deliberately ignore AbortSignal to prove the public deadline is not
    // dependent on a cooperative fetch implementation.
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    const client = new ConnectManagementClient("https://connect.example");
    const pending = client.overview({ timeoutMs: 25 });
    const rejection = expect(pending).rejects.toMatchObject({ code: "timeout", status: 0 });
    await vi.advanceTimersByTimeAsync(25);
    await rejection;
  });

  it("does not dispatch a request cancelled by its caller in advance", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = new ConnectManagementClient("https://connect.example");
    const controller = new AbortController();
    controller.abort("navigation");

    await expect(client.revokeGrant("grant", { signal: controller.signal }))
      .rejects.toMatchObject({
        code: "cancelled",
        details: { operation_outcome: "not_sent" }
      });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects an invalid timeout before subscribing or dispatching", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { signal } = new AbortController();
    const subscribe = vi.spyOn(signal, "addEventListener");
    const client = new ConnectManagementClient("https://connect.example");

    await expect(client.overview({ signal, timeoutMs: 0 })).rejects.toThrow(TypeError);
    expect(subscribe).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("cleans up the subscribed signal when the caller reuses its options", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
    const { signal } = new AbortController();
    const unsubscribe = vi.spyOn(signal, "removeEventListener");
    const options = { signal };
    const pending = new ConnectManagementClient("https://connect.example").overview(options);
    options.signal = new AbortController().signal;
    await pending;
    expect(unsubscribe).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("reports a black-holed mutation as outcome unknown", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    const client = new ConnectManagementClient("https://connect.example");
    const pending = client.revokeGrant("grant", { timeoutMs: 25 });
    const rejection = expect(pending).rejects.toMatchObject({
      code: "outcome_unknown",
      details: { operation_outcome: "unknown" }
    });
    await vi.advanceTimersByTimeAsync(25);
    await rejection;
  });

  it("rejects an invalid successful response at the boundary", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>proxy error</html>", {
      status: 200,
      headers: { "content-type": "text/html" }
    })));
    const client = new ConnectManagementClient("https://connect.example");

    await expect(client.overview()).rejects.toMatchObject({
      code: "invalid_response",
      status: 200
    });
  });

  it("changes only the email preferences it is given", async () => {
    const fetch = vi.fn(async () => Response.json({
      email_preferences: { announcements: false, product_updates: false }
    }));
    vi.stubGlobal("fetch", fetch);
    const client = new ConnectManagementClient("https://connect.example");

    await expect(client.updateEmailPreferences({ announcements: false })).resolves.toEqual({
      email_preferences: { announcements: false, product_updates: false }
    });
    expect(fetch).toHaveBeenCalledWith(
      new URL("https://connect.example/v1/account/email-preferences"),
      expect.objectContaining({
        method: "PATCH",
        credentials: "include",
        body: JSON.stringify({ announcements: false })
      })
    );
  });

  it("revokes an application through one exact batch request", async () => {
    const fetch = vi.fn(async () => Response.json({
      ok: true,
      results: [
        { grant_id: "grant-a", status: "revoked" },
        { grant_id: "grant-b", status: "revoking" }
      ]
    }));
    vi.stubGlobal("fetch", fetch);
    const client = new ConnectManagementClient("https://connect.example");

    await expect(client.revokeApplication(["grant-a", "grant-b", "grant-a"]))
      .resolves.toMatchObject({ results: [{ grant_id: "grant-a" }, { grant_id: "grant-b" }] });
    expect(fetch).toHaveBeenCalledWith(
      new URL("https://connect.example/v1/grants/revoke-batch"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ grant_ids: ["grant-a", "grant-b"] })
      })
    );
  });

  it("reports exact partial batch completion", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ok: false,
      results: [
        { grant_id: "grant-a", status: "revoked" },
        { grant_id: "grant-b", status: "conflict" }
      ]
    })));
    const client = new ConnectManagementClient("https://connect.example");

    await expect(client.revokeApplication(["grant-a", "grant-b"]))
      .rejects.toMatchObject({
        code: "partial_failure",
        details: {
          results: [
            { grant_id: "grant-a", status: "revoked" },
            { grant_id: "grant-b", status: "conflict" }
          ]
        }
      });
  });

  it("uses exact collection sharing routes and payloads", async () => {
    const fetch = vi.fn(async () => Response.json({
      members: [],
      invitations: [],
      invitation: { token: "cinv_token" },
      membership: { id: "membership", collection_id: "collection" }
    }));
    vi.stubGlobal("fetch", fetch);
    const client = new ConnectManagementClient("https://connect.example");

    await client.collectionMembers("collection");
    await client.collectionInvitations("collection");
    await client.createCollectionInvitation("collection", {
      email: "member@example.com",
      role: "editor"
    });
    await client.changeCollectionMemberRole("collection", "membership", "viewer");
    await client.revokeCollectionMember("collection", "membership");
    await client.cancelCollectionInvitation("collection", "invitation");
    await client.acceptCollectionInvitation("cinv_token");

    expect(fetch).toHaveBeenNthCalledWith(3,
      new URL("https://connect.example/v1/hosted/collections/collection/invitations"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ email: "member@example.com", role: "editor" })
      })
    );
    expect(fetch).toHaveBeenNthCalledWith(4,
      new URL("https://connect.example/v1/hosted/collections/collection/members/membership"),
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ role: "viewer" }) })
    );
    expect(fetch).toHaveBeenNthCalledWith(7,
      new URL("https://connect.example/v1/hosted/collection-invitations/accept"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ token: "cinv_token" })
      })
    );
  });

  it("exposes account management without leaking editor URLs into OAuth state", async () => {
    const fetch = vi.fn(async () => Response.json({
      client_id: "google-client",
      nonce: "nonce",
      redirect_to: "/account?linked=google"
    }));
    vi.stubGlobal("fetch", fetch);
    const client = new ConnectManagementClient("https://connect.example");

    expect(client.githubAccountFlowUrl("link")).toBe(
      "https://connect.example/v1/account/identities/github/link?return_to=%2Faccount"
    );
    expect(client.githubAccountFlowUrl("reauth_delete")).toBe(
      "https://connect.example/v1/account/reauth/github?return_to=%2Faccount"
    );
    await client.startGoogleAccountFlow("link");
    await client.completeGoogleAccountFlow("credential");
    await client.disconnectIdentity("google");
    await client.changePassword("old password", "a sufficiently long new password");
    await client.deleteAccount({
      confirmation: "DELETE",
      currentPassword: "old password",
      reauthenticationToken: "act_token"
    });

    expect(fetch).toHaveBeenNthCalledWith(1,
      new URL("https://connect.example/v1/account/identities/google/link?return_to=%2Faccount"),
      expect.objectContaining({ credentials: "include" })
    );
    expect(fetch).toHaveBeenNthCalledWith(2,
      new URL("https://connect.example/auth/google/callback"),
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        headers: expect.objectContaining({ "x-mdbase-auth": "google" }),
        body: JSON.stringify({ credential: "credential" })
      })
    );
    expect(fetch).toHaveBeenNthCalledWith(3,
      new URL("https://connect.example/v1/account/identities/google"),
      expect.objectContaining({ method: "DELETE", credentials: "include" })
    );
    expect(fetch).toHaveBeenNthCalledWith(4,
      new URL("https://connect.example/v1/account/password"),
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({
          current_password: "old password",
          new_password: "a sufficiently long new password"
        })
      })
    );
    expect(fetch).toHaveBeenNthCalledWith(5,
      new URL("https://connect.example/v1/account"),
      expect.objectContaining({
        method: "DELETE",
        body: JSON.stringify({
          confirmation: "DELETE",
          current_password: "old password",
          reauth_token: "act_token"
        })
      })
    );
  });
});

describe("management transport boundaries", () => {
  it("round-trips seeded grant batches with first-seen ordering and one dispatch", async () => {
    const grantIds = ["alpha", "team/blue", "grant?name#1", "café", "two words"];
    const client = new ConnectManagementClient("https://connect.example/ignored?query=ignored");
    let seed = 0xa193;
    for (let round = 0; round < 32; round++) {
      const input = Array.from({ length: round + 1 }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return grantIds[(seed >>> 16) % grantIds.length];
      });
      const unique = input.filter((id, index) => input.indexOf(id) === index);
      const results = unique.map((grant_id, index) => ({
        grant_id,
        status: (round + index) % 4 === 0 ? "conflict" : "revoking"
      }));
      const fetch = vi.fn(async (url: URL, init: RequestInit) => {
        expect(url.href).toBe("https://connect.example/v1/grants/revoke-batch");
        expect(init).toMatchObject({ method: "POST", credentials: "include" });
        expect(JSON.parse(String(init.body))).toEqual({ grant_ids: unique });
        return Response.json({ ok: true, results });
      });
      vi.stubGlobal("fetch", fetch);

      const operation = client.revokeApplication(input, { timeoutMs: null });
      if (results.some(({ status }) => status === "conflict")) {
        await expect(operation, `round ${round}`).rejects.toMatchObject({
          code: "partial_failure",
          status: 200,
          details: { results }
        });
      } else {
        await expect(operation, `round ${round}`).resolves.toEqual({ ok: true, results });
      }
      expect(fetch, `round ${round}`).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    { status: 200, body: " \t\n", code: "invalid_response" },
    { status: 200, body: '{"ok":', code: "invalid_response" },
    { status: 403, body: "<html>Unavailable</html>", code: "invalid_response" },
    { status: 403, body: '{"error":{"message":7,"code":false}}', code: "http_error" },
    { status: 409, body: null, code: "http_error" },
    { status: 204, body: null, code: null }
  ])("classifies the response body for HTTP $status as $code", async ({ status, body, code }) => {
    const fetch = vi.fn(async () => new Response(body, { status }));
    vi.stubGlobal("fetch", fetch);
    const operation = new ConnectManagementClient("https://connect.example").revokeGrant("grant-1");
    if (code === null) {
      await expect(operation).resolves.toEqual({});
    } else {
      await expect(operation).rejects.toMatchObject({ status, code });
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
