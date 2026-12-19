/** Metadata shared by a sign-in flow and the application that binds its stored logins. */
export interface ProviderLoginFlow {
  readonly id: string;
  readonly providerId: string;
  readonly kind: ProviderLogin["kind"];
  readonly subscriptionBacked: boolean;
  readonly enabled: boolean;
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
