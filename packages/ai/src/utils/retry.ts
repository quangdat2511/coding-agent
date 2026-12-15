/**
 * Normalizes the transport retry bound:
 * - Defaults to 0 when omitted, undefined, null, or non-finite (e.g. NaN, Infinity).
 * - Clamps negative numbers to 0.
 * - Truncates floating-point numbers to integers.
 */
export function sanitizeMaxRetries(maxRetries?: number): number {
  if (typeof maxRetries !== "number" || !Number.isFinite(maxRetries)) {
    return 0;
  }
  return Math.max(0, Math.floor(maxRetries));
}

/**
 * Wraps `globalThis.fetch` so HTTP 401/403 responses never trigger SDK retries even if the server
 * sends `x-should-retry: true`.
 */
export async function fetchWithoutAuthRetry(
  url: Parameters<typeof globalThis.fetch>[0],
  init?: Parameters<typeof globalThis.fetch>[1],
): Promise<Response> {
  const response = await globalThis.fetch(url, init);
  if (
    (response.status === 401 || response.status === 403) &&
    response.headers.get("x-should-retry") === "true"
  ) {
    const headers = new Headers(response.headers);
    headers.set("x-should-retry", "false");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  return response;
}
