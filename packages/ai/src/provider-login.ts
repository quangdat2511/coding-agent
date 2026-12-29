/** Metadata shared by a sign-in flow and the application that binds its stored logins. */
export interface ProviderLoginFlow {
  readonly id: string;
  readonly providerId: string;
  readonly kind: ProviderLogin["kind"];
  readonly subscriptionBacked: boolean;
  readonly enabled: boolean;
  readonly refresh?: ProviderLoginRefresh;
}

interface LoginBase {
  readonly flow: string;
  readonly access: string;
  readonly obtainedAt: number;
}

export type ProviderLogin = LoginBase &
  (
    | { readonly kind: "permanent" }
    | { readonly kind: "expiring"; readonly refresh: string; readonly expires: number }
  );

// The gated flows cannot authenticate requests until their provider gates are met (CDA-267).
export const providerLoginFlows: readonly ProviderLoginFlow[] = Object.freeze(
  (
    [
      {
        id: "openrouter-pkce",
        providerId: "openrouter",
        kind: "permanent",
        subscriptionBacked: false,
        enabled: true,
      },
      {
        id: "xai-device",
        providerId: "xai",
        kind: "expiring",
        subscriptionBacked: true,
        enabled: false,
      },
      {
        id: "openai-pkce",
        providerId: "openai",
        kind: "expiring",
        subscriptionBacked: true,
        enabled: false,
      },
    ] satisfies ProviderLoginFlow[]
  ).map((flow) => Object.freeze(flow)),
);

/** What the person sees while a sign-in waits. */
export interface ProviderLoginProgress {
  readonly url: string;
  // A code is being exchanged, so another one cannot be sent yet.
  readonly exchanging: boolean;
  // Why the last code was not accepted. The sign-in goes on. It never contains a code or a token.
  readonly problem?: string;
}

/** How a sign-in flow reaches the person. The application supplies it, so `ai` opens no browser. */
export interface ProviderLoginInteraction {
  // Aborting it cancels the sign-in, which then rejects.
  readonly signal: AbortSignal;
  // Called first with the URL to open, and again on each change.
  show(progress: ProviderLoginProgress): void;
  // Resolves with the next code or redirect URL the person pastes. `signal` aborts when the browser
  // callback finished first.
  readCode(signal: AbortSignal): Promise<string>;
}

export interface OpenRouterLoginFlowOptions {
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly now?: () => number;
  readonly exchangeTimeoutMs?: number;
}

export interface ProviderLoginRunner {
  login(interaction: ProviderLoginInteraction): Promise<ProviderLogin>;
}

// The callback server and PKCE code load only when a sign-in starts.
export function createOpenRouterLoginFlow(
  options: OpenRouterLoginFlowOptions = {},
): ProviderLoginRunner {
  return {
    async login(interaction) {
      const { loginOpenRouter } = await import("./auth/openrouter-login.ts");
      return loginOpenRouter(interaction, options);
    },
  };
}

export type ExpiringProviderLogin = Extract<ProviderLogin, { kind: "expiring" }>;

/** The token endpoint rejected the grant permanently. Other errors allow a later attempt. */
export class OAuthRefreshRejected extends Error {
  constructor() {
    super("The token endpoint rejected the sign-in");
  }
}

export type ProviderLoginRefresh = (
  login: ExpiringProviderLogin,
  signal: AbortSignal,
  addSecret: (value: string) => void,
) => Promise<Pick<ExpiringProviderLogin, "access" | "refresh" | "expires">>;

export interface OAuthLoginRefreshOptions {
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

/**
 * Builds a refresh grant for a public-client OAuth flow whose token endpoint returns a numeric
 * `expires_in`. A flow with another expiry contract supplies its own `ProviderLoginRefresh`.
 */
export function createOAuthLoginRefresh(options: OAuthLoginRefreshOptions): ProviderLoginRefresh {
  return async (login, signal, addSecret) => {
    const { refreshOAuthLogin } = await import("./auth/oauth-refresh.ts");
    return refreshOAuthLogin(options, login, signal, addSecret);
  };
}
