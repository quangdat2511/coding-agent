import { describe, expect, it } from "bun:test";
import { formatCredentialLabel } from "../src/credential-status.ts";
import { invalidLoginMessage } from "../src/credentials-file.ts";
import { untrustedRepoNotice } from "../src/extensions/runtime.ts";
import { UNTRUSTED_REPO_EXTENSION_REASON } from "../src/extensions/trust.ts";
import { signInFailsNotice } from "../src/mcp/extension.ts";
import { authRequiredNotice } from "../src/mcp/oauth.ts";
import { MCP_UNTRUSTED_REPO_NOTICE } from "../src/mcp/trust.ts";
import { NOTICE_CODES, type NoticeCode, noticeCodeOf } from "../src/notice-codes.ts";
import { ProviderLoginExpiredError } from "../src/provider-directory.ts";
import { namesTuiControl } from "../src/refusal-sentences.ts";
import { reloadAfterTrustNotice } from "../src/session-controller.ts";
import { UNTRUSTED_REPO_SETTINGS_REASON } from "../src/settings/trust.ts";
import { formatHelpGroups } from "../src/slash-commands.ts";
import { resolveBuiltInTools } from "../src/tools-settings.ts";

const keep = (text: string) => text;

// One group of the `/help` output for each source of Slash Commands.
const HELP_GROUPS = formatHelpGroups([
  { name: "reload", source: { kind: "builtin" }, description: "Reload" },
  { name: "deploy", source: { kind: "extension", extensionId: "x" }, description: "" },
  { name: "skill:review", source: { kind: "skill", origin: "repo" }, description: "" },
  { name: "fix", source: { kind: "prompt", origin: "user" }, description: "", argumentHint: "<n>" },
]);

// The notice of the Built-in Tools when PowerShell is left out on Linux and no shell is left.
function powershellNotice(): string {
  const resolved = resolveBuiltInTools({
    settingsDefaultTools: ["read", "powershell"],
    platform: "linux",
  });
  return resolved.ok ? (resolved.notices[0] ?? "") : resolved.message;
}

// Each notice that names a Slash Command or a flag of the TUI, from the code that builds it where
// that code is exported, and otherwise as that code words it.
const NOTICES: readonly (readonly [NoticeCode, string])[] = [
  ["repository_extensions_untrusted", untrustedRepoNotice(["/repo/.coding-agent/x.ts"], keep)],
  ["repository_extensions_untrusted", `Extension x.ts skipped: ${UNTRUSTED_REPO_EXTENSION_REASON}`],
  ["repository_settings_untrusted", UNTRUSTED_REPO_SETTINGS_REASON],
  // settings/manager.ts
  [
    "repository_settings_untrusted",
    "Repository Settings File skipped (/repo/.coding-agent/settings.json): this repository is not trusted (run /trust or pass --trust-project).",
  ],
  ["repository_mcp_untrusted", MCP_UNTRUSTED_REPO_NOTICE],
  ["trust_reload_incomplete", reloadAfterTrustNotice({ code: "run_active" })],
  // session-controller.ts, when the model's Model Provider fails.
  ["authentication_failed", "Authentication failed for anthropic. Run /login anthropic."],
  ["authentication_failed", "Authentication failed for anthropic. Run /logout anthropic."],
  [
    "provider_configuration_blocked",
    "Fix the configuration for anthropic in models.json first. Run /login anthropic.",
  ],
  [
    "model_unavailable",
    "Model anthropic/claude-x is no longer available. Choose another with /model.",
  ],
  ["login_expired", new ProviderLoginExpiredError("anthropic").message],
  ["login_invalid", invalidLoginMessage("anthropic")],
  [
    "login_expired",
    formatCredentialLabel(
      { state: "failing", source: "login", failure: { kind: "login_expired" } } as never,
      { providerId: "anthropic" },
    ),
  ],
  [
    "login_invalid",
    formatCredentialLabel(
      { state: "failing", source: "login", failure: { kind: "login_invalid" } } as never,
      { providerId: "anthropic" },
    ),
  ],
  ["mcp_auth_required", authRequiredNotice("docs")],
  ["mcp_auth_required", authRequiredNotice("docs", "invalid_token")],
  // One-shot mode, where nobody can sign in (mcp/extension.ts).
  ["mcp_auth_required", signInFailsNotice("docs")],
  // mcp/client-manager.ts and mcp/command.ts
  ["mcp_auth_required", 'MCP server "docs" requires additional OAuth scope. Run /mcp login docs.'],
  ["mcp_auth_required", 'MCP server "docs" requires authentication. Run /mcp login docs.'],
  ["mcp_auth_required", 'MCP server "docs" needs auth. Run /mcp login docs.'],
  ["mcp_connect_failed", 'MCP server "docs" failed to connect. Run /mcp status docs for details.'],
  // `/mcp login` puts the state of the server after its own sentence. tests/mcp/command.test.ts
  // gets the first of these from the command itself.
  [
    "mcp_auth_required",
    'Signed in to MCP server "docs". MCP server "docs" needs auth. Run /mcp login docs.',
  ],
  [
    "mcp_connect_failed",
    'Signed in to MCP server "docs". MCP server "docs" failed to connect. Run /mcp status docs for details.',
  ],
  [
    "mcp_reconnect_failed",
    'MCP server "docs" failed to reconnect after 5 attempts. Run /mcp reconnect docs.',
  ],
  ["mcp_server_disabled", 'MCP server "docs" is disabled. Run /mcp enable docs first.'],
  [
    "mcp_not_configured",
    "No MCP server is configured. Add one to /home/me/.coding-agent/mcp.json and run /reload.",
  ],
  ["mcp_usage", "Usage: /mcp [list | status] [server] [--repo | --global]"],
  // mcp/auth-store.ts
  [
    "mcp_auth_store_ignored",
    "Ignored mcp-auth.json: it is not valid JSON. Fix or remove it before running /mcp login.",
  ],
  // resource-diagnostics.ts
  ["diagnostics_omitted", "... and 3 more diagnostics (run /debug to view all)"],
  // system-prompt.ts
  [
    "skill_catalog_truncated",
    "Skill Catalog truncated: omitted 2 of 9 model-visible skills (7 included). Invoke omitted skills explicitly via /skill:<name>.",
  ],
  [
    "skill_catalog_truncated",
    "Skill Catalog omitted completely: 1 model-visible skill was too large for the 8192-byte catalog limit. Invoke it explicitly via /skill:<name>.",
  ],
  ...HELP_GROUPS.map((text) => ["slash_command_help", text] as const),
  ["powershell_omitted", powershellNotice()],
];

describe("noticeCodeOf", () => {
  it("gives every notice that names a TUI command or flag its code", () => {
    for (const [code, text] of NOTICES) {
      expect({ text, named: namesTuiControl(text) || text.includes("--") }).toEqual({
        text,
        named: true,
      });
      expect({ text, code: noticeCodeOf(text) }).toEqual({ text, code });
    }
  });

  it("has a notice above for every code", () => {
    expect(HELP_GROUPS).toHaveLength(4);
    expect([...new Set(NOTICES.map(([code]) => code))].sort()).toEqual([...NOTICE_CODES].sort());
  });

  it("gives no code to a notice that names no TUI command or flag", () => {
    for (const text of [
      "Another Coding Agent is running in ~/shop (PID 4242).",
      "This Session is no longer saved: ENOSPC",
      'MCP server "docs" is connected (3 tools).',
      "A tool did not stop when the Coding Task was cancelled and may still be changing the repository.",
      'Signed in to MCP server "docs". MCP server "docs" is connected (3 tools).',
      'Tool "powershell" was omitted because it is only available on Windows.',
    ]) {
      expect({ text, code: noticeCodeOf(text) }).toEqual({ text, code: undefined });
    }
  });
});
