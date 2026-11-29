import { isNativeRedirectUri } from "@mdbase-dev/connect-protocol";
import { randomUUID } from "node:crypto";
import type { DatabaseQueryable } from "../../db.js";
import { RequestValidationError } from "../../platform/http-errors.js";
import { randomToken, tokenHash } from "../../security.js";

export function deniedAuthorizationRedirect(input: { redirect_uri: string; state: string | null }): string {
  const redirect = new URL(input.redirect_uri);
  redirect.searchParams.set("error", "access_denied");
  if (input.state) redirect.searchParams.set("state", input.state);
  return redirect.href;
}

export function applicationOriginForRedirect(redirectUri: string, homepage: string, pairedOrigin?: string): string {
  const redirect = new URL(redirectUri);
  // Only the original attested pairing supplies this origin. An app-specific
  // callback identifies the delivery address, while the grant names its installation.
  if (pairedOrigin?.startsWith("capacitor://") && isNativeRedirectUri(redirect)) return normalizedApplicationOrigin(pairedOrigin);
  if (redirect.protocol === "capacitor:") return normalizedApplicationOrigin(`capacitor://${redirect.host}`);
  return ["http:", "https:"].includes(redirect.protocol)
    ? redirect.origin
    : new URL(homepage).origin;
}

export function normalizedApplicationOrigin(value: string): string {
  if (value === "null") return "null";
  const url = new URL(value);
  if (url.protocol === "capacitor:" && /^capacitor:\/\/[a-z0-9.-]{1,253}$/u.test(value) && value === `capacitor://${url.hostname}`) return value;
  if (["chrome-extension:", "moz-extension:"].includes(url.protocol)) {
    if (
      !/^[a-z0-9-]+$/.test(url.hostname)
      || url.port
      || url.username
      || url.password
      || (url.pathname !== "" && url.pathname !== "/")
      || url.search
      || url.hash
    ) {
      throw new TypeError("The browser extension origin is invalid.");
    }
    return `${url.protocol}//${url.host}`;
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new TypeError("The application origin scheme is unsupported.");
  }
  return url.origin;
}

export function applicationOriginForDeviceRequest(origin: string | undefined): string {
  if (!origin || origin === "null") return "null";
  try {
    if (new URL(origin).protocol === "capacitor:") throw new TypeError("Device codes do not bind a Capacitor pairing.");
    return normalizedApplicationOrigin(origin);
  } catch {
    throw new RequestValidationError("The application origin must be null, HTTP(S), or a valid browser extension origin.");
  }
}

export async function createAuthorizationRedirect(
  db: DatabaseQueryable,
  publicUrl: string,
  input: {
    application_id: string;
    grant_id: string;
    redirect_uri: string;
    state: string | null;
    code_challenge: string;
  }
): Promise<string> {
  const code = randomToken("code");
  await db.query(
    `INSERT INTO authorization_codes
       (id, code_hash, grant_id, application_id, redirect_uri, code_challenge, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() + interval '2 minutes')`,
    [randomUUID(), tokenHash(code), input.grant_id, input.application_id, input.redirect_uri, input.code_challenge]
  );
  const redirect = new URL(input.redirect_uri);
  redirect.searchParams.set("code", code);
  if (input.state) redirect.searchParams.set("state", input.state);
  redirect.searchParams.set("iss", publicUrl);
  return redirect.href;
}
