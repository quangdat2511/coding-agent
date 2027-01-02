# xAI sign-in gates

Evidence for [CDA-386](https://datn-fit-hcmus.atlassian.net/browse/CDA-386) and the B4 provider
matrix from [CDA-267](https://datn-fit-hcmus.atlassian.net/browse/CDA-267). Verified on
**2026-12-29** against `origin/main` at `59b58ab`.

## Decision

Keep `xai-device` disabled (`enabled: false`) in `packages/ai/src/provider-login.ts`. `/login xai`
stays refused with a safe reason and directs users to `XAI_API_KEY`. No new API adapter, proxy
route, or CLI impersonation is added.

## B4 provider and flow matrix

| Model Provider | Flow | Kind | Subscription | State |
| --- | --- | --- | --- | --- |
| `openrouter` | PKCE (`S256`) with loopback callback and pasted URL/code | `permanent` | no | enabled (`CDA-377`) |
| `xai` | RFC 8628 device code (`xai-device`) | `expiring` | yes | disabled (gated, `CDA-386`) |
| `openai` | "Sign in with ChatGPT" PKCE (`openai-pkce`) | `expiring` | yes | dynamic registration, disabled pending [release checks](../adr/0024-login-storage.md) (CDA-634, CDA-645) |
| `anthropic` | Claude Pro/Max PKCE | `expiring` | yes | refused (impersonates Claude Code; disallowed for third-party apps) |
| `google`, `opencode` | none | n/a | n/a | Environment Credential only (`opencode` keeps its provider-level subscription marker) |

## Gate results

### Gate 1: OAuth access token compatibility with `api.x.ai/v1/chat/completions`

**Result: blocked / unverified.**

- No live xAI OAuth access token was tested against `https://api.x.ai/v1/chat/completions`, because
  this project has no registered client id (Gate 2) and no live Subscription Login was used in
  this verification.
- An ecosystem report checked on 2026-12-29
  ([can1357/oh-my-pi#5978](https://github.com/can1357/oh-my-pi/issues/5978)) documents that Grok
  Build CLI OAuth credentials fail against `https://api.x.ai/v1` with HTTP `402`
  (`personal-team-blocked:spending-limit`), and that routing through
  `https://cli-chat-proxy.grok.com/v1` fails with HTTP `426` unless official Grok CLI headers
  (`x-grok-client-version`, `x-grok-client-identifier: grok-shell`, `User-Agent: xai-grok-cli`)
  are sent.
- Another report checked on 2026-12-29
  ([router-for-me/CLIProxyAPI#6947](https://github.com/router-for-me/CLIProxyAPI/issues/6947))
  tracks `cli-chat-proxy.grok.com` version-floor checks on those headers.
- Coding Agent's xAI provider (`packages/ai/src/providers/xai.ts`) uses only the Chat Completions
  adapter at `https://api.x.ai/v1`. Under `CDA-386`, no separate API adapter or client
  impersonation is added.

### Gate 2: Registering this project's own client id

**Result: failed.**

- Live metadata check on 2026-12-29: `GET https://auth.x.ai/.well-known/openid-configuration`
  returned:
  - `issuer`: `https://auth.x.ai`
  - `authorization_endpoint`: `https://auth.x.ai/oauth2/authorize`
  - `device_authorization_endpoint`: `https://auth.x.ai/oauth2/device/code`
  - `token_endpoint`: `https://auth.x.ai/oauth2/token`
  - `revocation_endpoint`: `https://auth.x.ai/oauth2/revoke`
  - `grant_types_supported`: `["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"]`
  - `token_endpoint_auth_methods_supported`: `["client_secret_basic", "client_secret_post", "none"]`
  - `registration_endpoint`: **absent** (no RFC 7591 Dynamic Client Registration).
- Per the Grok Build documentation checked on 2026-12-29
  ([OAuth applications](https://docs.grok.com/build/agents-window/security/oauth-applications)),
  OAuth applications are currently available to select partners, use OAuth 2.0 Authorization Code
  with PKCE, and require storing a client secret, rather than offering self-serve public RFC 8628
  device-code clients for third-party CLIs targeting `api.x.ai/v1/chat/completions`.
- This project has no registered xAI OAuth client id of its own. Per `CDA-267` and `CDA-386`, Pi's
  client id is never reused.

## Generic lifecycle status

The generic lifecycle, lock, refresh, add-only redaction, and flow-derived `subscriptionBacked`
provenance already landed on `main` in `CDA-374`, `CDA-377`, `CDA-379`, and `CDA-381`, with offline
tests using temporary `CODING_AGENT_HOME`, synthetic credentials, and fake HTTP/OAuth endpoints.

## Reopening criteria

To enable `xai-device` in a future ticket, record:

1. A project-owned xAI OAuth client registration authorized for RFC 8628 device flow without reusing
   Pi's client id or confidential secrets.
2. Live verification (with no secrets committed to artifacts) that tokens issued to that client work
   directly on `https://api.x.ai/v1/chat/completions` without client impersonation or a new API
   adapter.
