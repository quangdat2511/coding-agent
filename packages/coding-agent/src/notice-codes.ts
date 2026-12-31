// The stable codes of the notices that name a Slash Command or a flag of the TUI (ADR 0025 §6), so
// that a Client without them can drop or reword the notice. The text stays as the TUI shows it.
//
// The notices come from many places, and most travel as plain text through the Extension Runner,
// the Settings Manager, the MCP client and Resource Diagnostics before they reach the Session
// Controller. So the code is found from the text where the controller adds the notice, and each
// pattern below matches the text of the code that builds it. tests/notice-codes.test.ts calls those
// builders, so a changed text that loses its code fails there.
//
// `/login` and `/logout` work only in the TUI (ADR 0025 §9), so the notices of those two commands
// have no code.

// Spelled out, not taken from `PATTERNS` with `keyof typeof`, because the RPC JSON Schema is
// generated from this type (scripts/generate-rpc-schema.ts), and its generator cannot read a
// regular expression. The `Record` type of `PATTERNS` keeps the two lists the same.
export type NoticeCode =
  | "repository_extensions_untrusted"
  | "repository_settings_untrusted"
  | "repository_mcp_untrusted"
  | "trust_reload_incomplete"
  | "authentication_failed"
  | "provider_configuration_blocked"
  | "model_unavailable"
  | "login_expired"
  | "login_invalid"
  | "mcp_auth_required"
  | "mcp_connect_failed"
  | "mcp_reconnect_failed"
  | "mcp_server_disabled"
  | "mcp_not_configured"
  | "mcp_usage"
  | "mcp_auth_store_ignored"
  | "diagnostics_omitted"
  | "skill_catalog_truncated"
  | "slash_command_help"
  | "powershell_omitted";

const PATTERNS: Readonly<Record<NoticeCode, RegExp>> = {
  // An Extension, the Repository Settings File or the Repository MCP Configuration File was
  // skipped because the repository is not trusted: "run /trust or pass --trust-project".
  repository_extensions_untrusted: /Repository Extensions? skipped\b.*not trusted.*\/trust/su,
  repository_settings_untrusted: /Repository Settings File skipped\b.*not trusted.*\/trust/su,
  repository_mcp_untrusted: /Repository MCP Configuration File skipped\b.*not trusted.*\/trust/su,
  // A trust choice was saved, but the reload after it did not finish: "Run /reload".
  trust_reload_incomplete: /^The trust choice is made, but the reload after it did not finish\b/u,
  // The model's Model Provider failed to authenticate, or its configuration is blocked.
  authentication_failed: /^Authentication failed for .+\. Run \/log(?:in|out) /su,
  provider_configuration_blocked: /^Fix the configuration for .+ in models\.json first\. Run \//su,
  // The Session's model left the inventory: "Choose another with /model".
  model_unavailable: /^Model .+ is no longer available\. Choose another with \/model\./su,
  // A Provider Login expired or cannot be read: "Run /login" and "run /logout", in a notice or in
  // the label of a Model Provider in `model.list`.
  login_expired: /\b(?:Sign-in for .+ has expired\. Run|sign-in expired: run) \/login /su,
  login_invalid:
    /\b(?:Invalid Provider Login entry for .+\. Fix or run|invalid login entry: fix or run) \/logout /su,
  // MCP Servers (ADR 0021 §7): each names a subcommand of `/mcp`. The state of a server can follow
  // another sentence, as in "Signed in to MCP server "x". MCP server "x" needs auth. Run /mcp login
  // x.", so those patterns do not start at the start of the text.
  mcp_auth_required:
    /\bMCP server ".+" (?:requires (?:additional OAuth scope|authentication)|needs auth|needs sign-in)\b.*\/mcp login /su,
  mcp_connect_failed: /\bMCP server ".+" failed to connect\. Run \/mcp status /su,
  mcp_reconnect_failed: /\bMCP server ".+" failed to reconnect after \d+ attempts\. Run \/mcp /su,
  mcp_server_disabled: /\bMCP server ".+" is disabled\. Run \/mcp enable /su,
  mcp_not_configured: /^No MCP server is configured\. Add one to .+ and run \/reload\.$/su,
  mcp_usage: /^Usage: \/mcp /u,
  mcp_auth_store_ignored: /^Ignored .+: it .+ Fix or remove it before running \/mcp login\.$/su,
  // Resource Diagnostics past the cap: "run /debug to view all" (ADR 0022 §7.1).
  diagnostics_omitted: /^\.\.\. and \d+ more diagnostics \(run \/debug to view all\)$/u,
  // The Skill Catalog left Skills out: "Invoke ... explicitly via /skill:<name>".
  skill_catalog_truncated: /^Skill Catalog (?:truncated|omitted completely):.*\/skill:<name>\.$/su,
  // A group of the `/help` output, which lists Slash Commands.
  slash_command_help: /^(?:Built-in commands|Extension commands|Skills|Prompt templates):\n {2}\//u,
  // No shell tool is left on Linux and macOS: "use --tools=+bash to enable bash".
  powershell_omitted: /^Tool "powershell" was omitted\b.*--tools=\+bash /su,
};

export const NOTICE_CODES = Object.keys(PATTERNS) as readonly NoticeCode[];

// The code of a notice's text, or undefined for a notice that names no TUI command or flag.
export function noticeCodeOf(text: string): NoticeCode | undefined {
  return NOTICE_CODES.find((code) => PATTERNS[code].test(text));
}
