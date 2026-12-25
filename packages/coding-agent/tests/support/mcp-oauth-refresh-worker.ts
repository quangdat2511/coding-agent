import { refreshMcpOAuthTokens } from "../../src/mcp/oauth.ts";

// Child-process worker for real cross-process MCP OAuth refresh lock tests.
const [home, serverName, serverUrl, staleAccessToken] = process.argv.slice(2);
if (
  home === undefined ||
  serverName === undefined ||
  serverUrl === undefined ||
  staleAccessToken === undefined
) {
  process.stderr.write(
    "usage: mcp-oauth-refresh-worker <home> <serverName> <serverUrl> <staleToken>\n",
  );
  process.exit(2);
}

const result = await refreshMcpOAuthTokens({
  home,
  serverName,
  serverUrl,
  staleAccessToken,
});

process.stdout.write(`${JSON.stringify(result)}\n`);
