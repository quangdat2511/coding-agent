import type { ModelBinding } from "./provider-directory.ts";

const attributionRules = [
  {
    providerId: "openrouter",
    domain: "openrouter.ai",
    headers: {
      "HTTP-Referer": "https://github.com/quangdat2511/coding-agent",
      "X-OpenRouter-Title": "Coding Agent",
      "X-OpenRouter-Categories": "cli-agent",
    },
  },
];

function hostnameOf(endpoint: string | undefined): string {
  if (!endpoint) return "";
  try {
    return new URL(endpoint).hostname;
  } catch {
    return "";
  }
}

export function providerHeaders(
  binding: ModelBinding,
  attributionEnabled: boolean,
  sessionId?: string,
) {
  const hostname = hostnameOf(binding.endpoint);
  const matches = (domain: string) => hostname === domain || hostname.endsWith(`.${domain}`);
  const headers: Record<string, string> = {};
  if (attributionEnabled) {
    for (const rule of attributionRules) {
      if (binding.model.provider === rule.providerId || matches(rule.domain)) {
        Object.assign(headers, rule.headers);
      }
    }
    if (Object.keys(binding.headers ?? {}).some((name) => name.toLowerCase() === "x-title")) {
      delete headers["X-OpenRouter-Title"];
    }
  }
  // The Go gateway uses this for prompt caching. Built-in and caller headers win at merge time.
  if (sessionId && matches("opencode.ai")) headers["x-opencode-session"] = sessionId;
  return headers;
}
