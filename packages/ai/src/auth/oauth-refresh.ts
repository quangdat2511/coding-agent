import {
  type ExpiringProviderLogin,
  type OAuthLoginRefreshOptions,
  OAuthRefreshRejected,
  type ProviderLoginRefresh,
} from "../provider-login.ts";

export async function refreshOAuthLogin(
  options: OAuthLoginRefreshOptions,
  login: ExpiringProviderLogin,
  signal: AbortSignal,
  addSecret: (value: string) => void,
): ReturnType<ProviderLoginRefresh> {
  const request = options.fetch ?? globalThis.fetch;
  let response: Response | undefined;
  let body: unknown;
  try {
    response = await request(options.tokenEndpoint, {
      method: "POST",
      redirect: "error",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: login.refresh,
        client_id: options.clientId,
      }),
      signal,
    });
    body = await response.json();
  } catch {
    if (response?.status === 401 || response?.status === 403) throw new OAuthRefreshRejected();
    throw new Error("The token endpoint did not return an OAuth response");
  }
  const data = body !== null && typeof body === "object" ? body : {};
  const access = "access_token" in data ? data.access_token : undefined;
  const refresh = "refresh_token" in data ? data.refresh_token : undefined;
  for (const value of [access, refresh]) {
    if (typeof value === "string" && value !== "") addSecret(value);
  }
  if (
    response.status === 401 ||
    response.status === 403 ||
    (response.status < 500 && !response.ok && "error" in data && data.error === "invalid_grant")
  ) {
    throw new OAuthRefreshRejected();
  }
  const lifetime = "expires_in" in data ? data.expires_in : undefined;
  const expires = typeof lifetime === "number" ? Date.now() + lifetime * 1000 : NaN;
  if (
    !response.ok ||
    typeof access !== "string" ||
    !/^[!-~]+$/.test(access) ||
    (refresh !== undefined && (typeof refresh !== "string" || !/^[!-~]+$/.test(refresh))) ||
    !Number.isSafeInteger(expires) ||
    expires <= Date.now()
  ) {
    throw new Error("The token endpoint did not return a usable OAuth response");
  }
  return { access, refresh: refresh ?? login.refresh, expires };
}
