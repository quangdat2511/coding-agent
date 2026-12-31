// A Session that `openSession` builds for a Client that waits (ADR 0025 §8): an Agent Run starts
// only once each MCP Server has connected or failed. Real stdio MCP Server processes, the real
// Agent Run factory and a model on a loopback port.
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { join } from "node:path";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { type ComposedSession, type OpenSessionOptions, openSession } from "../src/open-session.ts";
import { captureCredentialSnapshot } from "../src/run-config.ts";
import {
  MCP_WAIT_CANCELLED,
  MCP_WAIT_UNDER_WAY,
  type SessionController,
} from "../src/session-controller.ts";
import type { SessionLogEntry } from "../src/session-log.ts";
import { waitFor } from "./support/fake-tui.ts";
import { type LoopbackModel, toolNames } from "./support/loopback-model.ts";
import {
  eventually,
  type McpFixture,
  type StdioServerBehavior,
  stdioServer,
  stdioTool,
  withMcpFixture,
  writeMcpConfig,
} from "./support/mcp-agent.ts";

// Each server takes a few seconds on purpose, and Windows starts processes slowly.
setDefaultTimeout(60_000);

// The provider's SDK reads its base URL from the process, not from the environment that
// `openSession` gets, so each fixture's loopback model goes there too while this file runs.
let savedBaseUrl: string | undefined;
beforeAll(() => {
  savedBaseUrl = process.env.ANTHROPIC_BASE_URL;
});
afterAll(() => {
  if (savedBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
  else process.env.ANTHROPIC_BASE_URL = savedBaseUrl;
});

const withFixture = (body: (fixture: McpFixture) => Promise<void>) =>
  withMcpFixture(async (fixture) => {
    process.env.ANTHROPIC_BASE_URL = fixture.env.ANTHROPIC_BASE_URL;
    await body(fixture);
  });

const ECHO = { tools: [stdioTool("echo")] } satisfies StdioServerBehavior;

function launcher() {
  const created = createConfiguredChildLauncher();
  if (!created.ok) throw new Error(created.message);
  return created.launcher;
}

// The TUI leaves `waitForMcp` out.
async function openWith(
  fixture: McpFixture,
  { waits = true }: { readonly waits?: boolean } = {},
): Promise<ComposedSession> {
  const result = await openSession({
    args: {
      model: { provider: "anthropic", id: "claude-haiku-4-5" },
      repoRoot: fixture.root,
      approvalPolicy: "ask",
    },
    cwd: fixture.root,
    env: fixture.env,
    credentials: captureCredentialSnapshot(fixture.env),
    userHome: join(fixture.directory, "home"),
    signal: new AbortController().signal,
    launcher: launcher(),
    onProgress: () => {},
    hasUI: true,
    ...(waits ? { waitForMcp: { signIn: true } } : {}),
  } satisfies OpenSessionOptions);
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  return result;
}

// The Session Log as a new subscriber gets it.
const logOf = (controller: SessionController): readonly SessionLogEntry[] => {
  let log: readonly SessionLogEntry[] = [];
  controller.subscribe((update) => {
    if (update.type === "opened") log = update.log;
  })();
  return log;
};

const noticesOf = (controller: SessionController): string[] =>
  logOf(controller).flatMap((entry) => (entry.type === "session_notice" ? [entry.text] : []));

const outcomesOf = (controller: SessionController): string[] =>
  logOf(controller).flatMap((entry) =>
    entry.type === "run_settled" ? [entry.data.result.outcome] : [],
  );

const submit = (controller: SessionController, text: string) =>
  controller.act("session.submit", { text, kind: "followUp" });

async function settledRuns(controller: SessionController, count: number): Promise<void> {
  await waitFor(() => outcomesOf(controller).length >= count, `${count} settled runs`, 20_000);
}

const firstRequestTools = (model: LoopbackModel): string[] => {
  const [first] = model.requests;
  if (first === undefined) throw new Error("the model was sent no request");
  return toolNames(first);
};

describe("an Agent Run in a Client that waits for MCP Servers", () => {
  it("starts once a slow server has connected, with that server's tools", async () => {
    await withFixture(async (fixture) => {
      const docs = await stdioServer(fixture.directory, "docs", { ...ECHO, holdInitialize: true });
      await writeMcpConfig(fixture.home, { docs: docs.config });
      const session = await openWith(fixture);
      try {
        const submitted = submit(session.controller, "Use the docs");
        await eventually(async () => (await docs.starts()).length > 0, "the server", 10_000);
        await Bun.sleep(500);
        expect(fixture.model.requests).toEqual([]);
        expect(await submit(session.controller, "Another one")).toMatchObject({
          ok: false,
          reason: { code: "failed", message: MCP_WAIT_UNDER_WAY },
        });

        await docs.behave(ECHO);
        expect(await submitted).toMatchObject({ ok: true });
        await settledRuns(session.controller, 1);
        expect(firstRequestTools(fixture.model)).toContain("mcp__docs__echo");
      } finally {
        await session.close();
      }
    });
  });

  it("waits for a server that never answers only as long as its connectTimeout, and names it after 3 s", async () => {
    await withFixture(async (fixture) => {
      const silent = await stdioServer(fixture.directory, "silent", {
        ...ECHO,
        holdInitialize: true,
      });
      await writeMcpConfig(fixture.home, { silent: { ...silent.config, connectTimeout: 4 } });
      const session = await openWith(fixture);
      try {
        const started = Date.now();
        expect(await submit(session.controller, "Work without it")).toMatchObject({ ok: true });
        const waited = Date.now() - started;
        await settledRuns(session.controller, 1);

        expect(waited).toBeGreaterThanOrEqual(3_000);
        expect(waited).toBeLessThan(15_000);
        expect(noticesOf(session.controller)).toContain(
          "[builtin:mcp] Waiting for MCP servers to connect: silent.",
        );
        expect(firstRequestTools(fixture.model)).not.toContain("mcp__silent__echo");
      } finally {
        await session.close();
      }
    });
  });

  it("starts at once after a server failed, which gives a notice", async () => {
    await withFixture(async (fixture) => {
      const docs = await stdioServer(fixture.directory, "docs", ECHO);
      await writeMcpConfig(fixture.home, {
        docs: docs.config,
        broken: { command: join(fixture.directory, "no-such-server") },
      });
      const session = await openWith(fixture);
      try {
        expect(await submit(session.controller, "Use what works")).toMatchObject({ ok: true });
        await settledRuns(session.controller, 1);

        expect(firstRequestTools(fixture.model)).toContain("mcp__docs__echo");
        expect(noticesOf(session.controller)).toContain(
          '[builtin:mcp] MCP server "broken" failed to connect. Run /mcp status broken for details.',
        );
      } finally {
        await session.close();
      }
    });
  });

  it("opens no run when the Client stops the Session during the wait", async () => {
    await withFixture(async (fixture) => {
      const docs = await stdioServer(fixture.directory, "docs", { ...ECHO, holdInitialize: true });
      await writeMcpConfig(fixture.home, { docs: docs.config });
      const session = await openWith(fixture);
      try {
        const submitted = submit(session.controller, "Never runs");
        await Bun.sleep(300);

        session.controller.stop("cancelled by the Client");

        expect(await submitted).toMatchObject({
          ok: false,
          reason: { code: "failed", message: MCP_WAIT_CANCELLED },
        });
        await session.controller.idle();
        expect(fixture.model.requests).toEqual([]);
        expect(outcomesOf(session.controller)).toEqual([]);
      } finally {
        await session.close();
      }
    });
  });

  it("waits again for the servers after /reload", async () => {
    await withFixture(async (fixture) => {
      const docs = await stdioServer(fixture.directory, "docs", ECHO);
      await writeMcpConfig(fixture.home, { docs: docs.config });
      const session = await openWith(fixture);
      try {
        await docs.behave({ ...ECHO, holdInitialize: true });
        expect(await session.controller.act("extensions.reload", {})).toMatchObject({ ok: true });
        const submitted = submit(session.controller, "After the reload");
        await Bun.sleep(500);
        expect(fixture.model.requests).toEqual([]);

        await docs.behave(ECHO);
        expect(await submitted).toMatchObject({ ok: true });
        await settledRuns(session.controller, 1);
        expect(firstRequestTools(fixture.model)).toContain("mcp__docs__echo");
      } finally {
        await session.close();
      }
    });
  });

  it("does not wait in the TUI, whose runs start at once", async () => {
    await withFixture(async (fixture) => {
      const docs = await stdioServer(fixture.directory, "docs", { ...ECHO, holdInitialize: true });
      await writeMcpConfig(fixture.home, { docs: docs.config });
      const session = await openWith(fixture, { waits: false });
      try {
        expect(await submit(session.controller, "Work at once")).toMatchObject({ ok: true });
        await settledRuns(session.controller, 1);
        expect(firstRequestTools(fixture.model)).not.toContain("mcp__docs__echo");
      } finally {
        await docs.behave(ECHO);
        await session.close();
      }
    });
  });
});
