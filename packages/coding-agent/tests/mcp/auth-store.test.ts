import { afterEach, describe, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAddOnlyRedactor } from "../../src/diagnostics.ts";
import {
  canonicalizeServerUrl,
  deleteMcpAuthEntry,
  MCP_AUTH_STORE_MAX_BYTES,
  mcpAuthEntryKey,
  mcpAuthStorePath,
  normalizeServerNamespace,
  readMcpAuthStore,
  statMcpAuthStoreMtime,
  updateMcpAuthEntry,
} from "../../src/mcp/auth-store.ts";
import { noModeBits, permissionsIgnored, symlinksDisallowed } from "../support/platform.ts";

const noSymlinks = await symlinksDisallowed();
const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "coding-agent-mcp-auth-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("MCP Auth Store keying", () => {
  test("normalizes server namespace and canonicalizes server URL", () => {
    expect(normalizeServerNamespace("my-github-server")).toBe("my_github_server");
    expect(canonicalizeServerUrl("HTTPS://Example.COM:443/")).toBe("https://example.com");
    expect(canonicalizeServerUrl("https://Example.COM:443/mcp?foo=1#frag")).toBe(
      "https://example.com/mcp?foo=1",
    );
    expect(mcpAuthEntryKey("my-server", "https://api.example.com/mcp#section")).toBe(
      "my_server|https://api.example.com/mcp",
    );
  });
});

describe("MCP Auth Store read/write and redaction", () => {
  test("returns missing when mcp-auth.json does not exist", async () => {
    const home = await makeTempHome();
    const result = await readMcpAuthStore(home);
    expect(result).toEqual({ status: "missing" });
    expect(await statMcpAuthStoreMtime(home)).toBeUndefined();
  });

  test("saves, reads, updates, and deletes entries atomically with 0o600 permissions", async () => {
    const home = join(await makeTempHome(), "nested-home");
    const redactor = createAddOnlyRedactor();
    const key = mcpAuthEntryKey("github-mcp", "https://mcp.github.example/v1");

    const writeResult = await updateMcpAuthEntry(
      home,
      key,
      () => ({
        tokens: {
          accessToken: "mcp-access-secret-12345",
          tokenType: "Bearer",
          refreshToken: "mcp-refresh-secret-67890",
          expiresAt: 1_800_000_000_000,
          scope: "repo read:user",
        },
        client: {
          clientId: "dcr-client-id-1",
          clientSecret: "dcr-client-secret-abcde",
          clientIdIssuedAt: 1_700_000_000_000,
          clientSecretExpiresAt: 1_900_000_000_000,
        },
        discovery: {
          authorizationServerUrl: "https://auth.github.example",
          authorizationEndpoint: "https://auth.github.example/authorize",
          tokenEndpoint: "https://auth.github.example/token",
          registrationEndpoint: "https://auth.github.example/register",
          scopesSupported: ["repo", "read:user"],
          clientIdMetadataDocumentSupported: true,
        },
      }),
      { redactor },
    );

    expect(writeResult.ok).toBe(true);
    if (!writeResult.ok) return;
    expect(writeResult.changed).toBe(true);

    const storePath = mcpAuthStorePath(home);
    if (!noModeBits) {
      const dirStats = await stat(home);
      const fileStats = await lstat(storePath);
      expect(dirStats.mode & 0o777).toBe(0o700);
      expect(fileStats.mode & 0o777).toBe(0o600);
    }

    // Secrets registered on write.
    expect(redactor.redact("tok=mcp-access-secret-12345")).toBe("tok=[redacted]");
    expect(redactor.redact("ref=mcp-refresh-secret-67890")).toBe("ref=[redacted]");
    expect(redactor.redact("sec=dcr-client-secret-abcde")).toBe("sec=[redacted]");

    // Read back with a fresh redactor and verify secrets are registered on read too.
    const readRedactor = createAddOnlyRedactor();
    const loaded = await readMcpAuthStore(home, { redactor: readRedactor });
    expect(loaded.status).toBe("loaded");
    if (loaded.status !== "loaded") return;

    const entry = loaded.entries.get(key);
    expect(entry?.tokens?.accessToken).toBe("mcp-access-secret-12345");
    expect(entry?.tokens?.refreshToken).toBe("mcp-refresh-secret-67890");
    expect(entry?.client?.clientId).toBe("dcr-client-id-1");
    expect(entry?.client?.clientSecret).toBe("dcr-client-secret-abcde");
    expect(entry?.discovery?.tokenEndpoint).toBe("https://auth.github.example/token");
    expect(readRedactor.redact("mcp-access-secret-12345")).toBe("[redacted]");
    expect(readRedactor.redact("mcp-refresh-secret-67890")).toBe("[redacted]");
    expect(readRedactor.redact("dcr-client-secret-abcde")).toBe("[redacted]");

    // Verify mtime helper works.
    expect(typeof (await statMcpAuthStoreMtime(home))).toBe("number");

    // Delete entry removes the file when last entry is removed.
    const deleted = await deleteMcpAuthEntry(home, key);
    expect(deleted.ok).toBe(true);
    if (!deleted.ok) return;
    expect(deleted.changed).toBe(true);
    expect(await readMcpAuthStore(home)).toEqual({ status: "missing" });
  });

  test("never persists ephemeral code_verifier or state fields to disk", async () => {
    const home = await makeTempHome();
    const key = mcpAuthEntryKey("demo", "https://mcp.example.com");

    const entryWithExtra = {
      tokens: { accessToken: "tok-1", tokenType: "Bearer" },
      code_verifier: "ephemeral-pkce-verifier",
      state: "ephemeral-csrf-state",
    };

    const result = await updateMcpAuthEntry(home, key, () => entryWithExtra);
    expect(result.ok).toBe(true);

    const raw = await readFile(mcpAuthStorePath(home), "utf8");
    expect(raw).not.toContain("code_verifier");
    expect(raw).not.toContain("ephemeral-pkce-verifier");
    expect(raw).not.toContain("ephemeral-csrf-state");
  });
});

describe("MCP Auth Store fail-closed conditions", () => {
  test.skipIf(noSymlinks)("rejects symlink on read and refuses to overwrite on write", async () => {
    const home = await makeTempHome();
    const target = join(home, "target.json");
    const storePath = mcpAuthStorePath(home);
    const original = JSON.stringify({ version: 1, entries: {} });
    await writeFile(target, original, { mode: 0o600 });
    await symlink(target, storePath);

    const loaded = await readMcpAuthStore(home);
    expect(loaded.status).toBe("file_error");
    if (loaded.status !== "file_error") return;
    expect(loaded.notice).toContain("mcp-auth.json");
    expect(loaded.notice).not.toContain(original);

    const written = await updateMcpAuthEntry(home, "srv|https://example.com", () => ({
      tokens: { accessToken: "new-tok", tokenType: "Bearer" },
    }));
    expect(written.ok).toBe(false);
    if (written.ok) return;
    expect(written.code).toBe("unreadable");

    // Neither symlink nor target was modified.
    expect((await lstat(storePath)).isSymbolicLink()).toBe(true);
    expect(await readFile(target, "utf8")).toBe(original);
  });

  test("rejects directory (non-regular file) on read and refuses to overwrite", async () => {
    const home = await makeTempHome();
    const storePath = mcpAuthStorePath(home);
    await mkdir(storePath, { mode: 0o700 });

    const loaded = await readMcpAuthStore(home);
    expect(loaded.status).toBe("file_error");

    const written = await updateMcpAuthEntry(home, "srv|https://example.com", () => ({
      tokens: { accessToken: "new-tok", tokenType: "Bearer" },
    }));
    expect(written.ok).toBe(false);
    expect((await lstat(storePath)).isDirectory()).toBe(true);
  });

  test("rejects file larger than 1 MiB on read and refuses to overwrite", async () => {
    const home = await makeTempHome();
    const storePath = mcpAuthStorePath(home);
    const oversized = " ".repeat(MCP_AUTH_STORE_MAX_BYTES + 16);
    await writeFile(storePath, oversized, { mode: 0o600 });

    const loaded = await readMcpAuthStore(home);
    expect(loaded.status).toBe("file_error");
    if (loaded.status !== "file_error") return;
    expect(loaded.notice).toContain("1 MiB");

    const written = await updateMcpAuthEntry(home, "srv|https://example.com", () => ({
      tokens: { accessToken: "new-tok", tokenType: "Bearer" },
    }));
    expect(written.ok).toBe(false);
    expect((await lstat(storePath)).size).toBe(oversized.length);
  });

  test.skipIf(permissionsIgnored)(
    "rejects POSIX 0o644 permissions on read with chmod 600 notice and refuses to overwrite",
    async () => {
      const home = await makeTempHome();
      const storePath = mcpAuthStorePath(home);
      const original = JSON.stringify({ version: 1, entries: {} });
      await writeFile(storePath, original, { mode: 0o644 });
      await chmod(storePath, 0o644);

      const loaded = await readMcpAuthStore(home);
      expect(loaded.status).toBe("file_error");
      if (loaded.status !== "file_error") return;
      expect(loaded.notice).toContain("chmod 600");

      const written = await updateMcpAuthEntry(home, "srv|https://example.com", () => ({
        tokens: { accessToken: "new-tok", tokenType: "Bearer" },
      }));
      expect(written.ok).toBe(false);
      if (written.ok) return;
      expect(written.code).toBe("unreadable");
      expect(await readFile(storePath, "utf8")).toBe(original);
    },
  );

  test("rejects corrupt JSON with value-free notice and refuses to overwrite", async () => {
    const home = await makeTempHome();
    const storePath = mcpAuthStorePath(home);
    const corrupt = '{"secret_leak_sentinel": "SUPER_SECRET_VALUE"';
    await writeFile(storePath, corrupt, { mode: 0o600 });

    const loaded = await readMcpAuthStore(home);
    expect(loaded.status).toBe("file_error");
    if (loaded.status !== "file_error") return;
    expect(loaded.notice).not.toContain("SUPER_SECRET_VALUE");
    expect(loaded.notice).not.toContain("secret_leak_sentinel");

    const written = await updateMcpAuthEntry(home, "srv|https://example.com", () => ({
      tokens: { accessToken: "new-tok", tokenType: "Bearer" },
    }));
    expect(written.ok).toBe(false);
    expect(await readFile(storePath, "utf8")).toBe(corrupt);
  });

  test("rejects unknown version with value-free notice and refuses to overwrite", async () => {
    const home = await makeTempHome();
    const storePath = mcpAuthStorePath(home);
    const futureVersion = JSON.stringify({ version: 99, entries: {} });
    await writeFile(storePath, futureVersion, { mode: 0o600 });

    const loaded = await readMcpAuthStore(home);
    expect(loaded.status).toBe("file_error");
    if (loaded.status !== "file_error") return;
    expect(loaded.notice).toContain("version");

    const written = await updateMcpAuthEntry(home, "srv|https://example.com", () => ({
      tokens: { accessToken: "new-tok", tokenType: "Bearer" },
    }));
    expect(written.ok).toBe(false);
    expect(await readFile(storePath, "utf8")).toBe(futureVersion);
  });
});
