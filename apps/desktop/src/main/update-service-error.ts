const SERVICE_UNAVAILABLE = "update_service_unavailable";

export class UpdateServiceUnavailable extends Error {
  readonly code = SERVICE_UNAVAILABLE;
}

export function isUpdateServiceUnavailable(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === SERVICE_UNAVAILABLE;
}

const transportCodes = new Set([
  "EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EPIPE",
  "ETIMEDOUT", "ENETDOWN", "ENETUNREACH", "EHOSTUNREACH",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"
]);

export function temporaryServiceStatus(status: unknown): boolean {
  return status === 502 || status === 503 || status === 504;
}

/** Undici and Sigstore can wrap transport failures in causes. */
export function transportFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (isUpdateServiceUnavailable(error) || error.name === "AbortError" || error.name === "TimeoutError") return true;
  if ("code" in error && typeof error.code === "string" && transportCodes.has(error.code)) return true;
  if ("statusCode" in error && temporaryServiceStatus(error.statusCode)) return true;
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(transportFailure);
  return transportFailure(error.cause);
}
