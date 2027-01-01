import { describe, expect, it } from "bun:test";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  createSessionController,
  type SessionControllerOptions,
} from "../src/session-controller.ts";
import { createSessionFile, type SessionFileSystem } from "../src/session-file.ts";
import type { SessionLogEntry } from "../src/session-log.ts";
import { waitFor } from "./support/fake-tui.ts";
import { heldCompactions } from "./support/held-compactions.ts";
import { scriptedAgent } from "./support/scripted-agent.ts";
import { SAVED_SESSION_ID, sessionFileOptions } from "./support/session-file.ts";

const PAGE = "/work/page.html";

type Export = [sessionId: string, path: string | undefined];

const sessionFile = (files: Partial<SessionFileSystem> = {}) =>
  createSessionFile(
    sessionFileOptions("/sessions", { files: { create() {}, append() {}, ...files } }),
  );

function start(options: Partial<SessionControllerOptions> = {}, file = sessionFile()) {
  const exports: Export[] = [];
  const controller = createSessionController({
    session: { id: SAVED_SESSION_ID, systemPrompt: "Test.", file },
    root: "/repo",
    model: { provider: "scripted", id: "scripted" },
    limits: RUN_LIMITS_BY_PROFILE.default,
    openRun: scriptedAgent().open,
    exportSession: async (sessionId, path) => {
      exports.push([sessionId, path]);
      return { ok: true, path: PAGE };
    },
    writeDebugLog: async (_, tui) => ({
      ok: true,
      path: tui.activeRunState,
      counts: { errors: 0, collisions: 0, warnings: 0 },
    }),
    writeBugReport: async (_, tui) => ({ ok: true, path: tui.activeRunState }),
    ...options,
  });
  const log: SessionLogEntry[] = [];
  controller.subscribe((update) => {
    if (update.type === "appended") log.push(update.entry);
  });
  const submit = (text: string) => controller.act("session.submit", { text, kind: "steer" });
  return { controller, exports, log, submit };
}

const EXPORTED = { ok: true, handled: true, exportedPath: PAGE } as const;

describe("the Action session.export", () => {
  it("exports the current Session to the given path, or to the default one", async () => {
    const { controller, exports } = start();

    expect(await controller.act("session.export", { path: "page.html" })).toEqual({
      ok: true,
      path: PAGE,
    });
    expect(await controller.act("session.export", {})).toEqual({ ok: true, path: PAGE });
    expect(exports).toEqual([
      [SAVED_SESSION_ID, "page.html"],
      [SAVED_SESSION_ID, undefined],
    ]);
  });

  it("passes on the refusal, also as the reply to /export", async () => {
    const reason = { code: "write_failed", errno: "EACCES" } as const;
    const { controller, submit } = start({ exportSession: async () => ({ ok: false, reason }) });

    expect(await controller.act("session.export", {})).toEqual({
      ok: false,
      reason,
      message: expect.any(String),
    });
    expect(await submit("/export")).toEqual({ ok: false, reason, message: expect.any(String) });
  });

  it("has nothing to export without an exporter", async () => {
    const { controller } = start({ exportSession: undefined });

    expect(await controller.act("session.export", {})).toEqual({
      ok: false,
      reason: { code: "nothing_to_export" },
      message: expect.any(String),
    });
  });

  it.each(["create", "append"] as const)(
    "is refused once a failed %s has stopped the saving, also as the reply to /export",
    async (failing) => {
      const file = sessionFile({
        [failing]: () => {
          throw new Error("ENOSPC: no space left on device, write");
        },
      });
      const { controller, exports, log, submit } = start({}, file);
      const opened = await submit("Fix login");
      if (!opened.ok || !("runId" in opened)) throw new Error(JSON.stringify(opened));
      await waitFor(() => log.some((entry) => entry.type === "approval_requested"), "an Approval");
      expect(log.filter((entry) => entry.type === "session_notice")).toMatchObject([
        { text: "This Session is no longer saved: ENOSPC: no space left on device, write" },
      ]);

      const refusal = {
        ok: false,
        reason: { code: "not_saved" },
        message: expect.any(String),
      } as const;
      expect(await controller.act("session.export", {})).toEqual(refusal);
      expect(await submit("/export page.html")).toEqual(refusal);
      expect(exports).toEqual([]);

      await controller.act("run.cancel", { runId: opened.runId });
      await controller.idle();
    },
  );

  it("is refused for a Session that was never saved", async () => {
    const { controller, exports } = start({
      session: { id: SAVED_SESSION_ID, systemPrompt: "Test." },
    });

    expect(await controller.act("session.export", {})).toEqual({
      ok: false,
      reason: { code: "not_saved" },
      message: expect.any(String),
    });
    expect(exports).toEqual([]);
  });

  it("is refused while Coding Agent is stopping", async () => {
    const { controller, exports } = start();
    controller.stop();

    expect(await controller.act("session.export", {})).toEqual({
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    });
    expect(exports).toEqual([]);
  });

  it("redacts the path it replies with", async () => {
    const { controller } = start({ redact: (text) => text.replaceAll("page", "[redacted]") });

    expect(await controller.act("session.export", {})).toEqual({
      ok: true,
      path: "/work/[redacted].html",
    });
  });
});

describe("/export", () => {
  it("replies with the path of the page and adds nothing to the Session", async () => {
    const { exports, log, submit } = start();

    expect(await submit("/export my page.html")).toEqual(EXPORTED);
    expect(exports).toEqual([[SAVED_SESSION_ID, "my page.html"]]);
    expect(log).toEqual([]);
  });

  it("writes the page during an Agent Run, and the run goes on", async () => {
    const { controller, log, submit } = start();
    const opened = await submit("Fix login");
    if (!opened.ok || !("runId" in opened)) throw new Error(JSON.stringify(opened));
    let approvalId: string | undefined;
    await waitFor(() => {
      const asked = log.find((entry) => entry.type === "approval_requested");
      approvalId = asked?.data.approvalId;
      return approvalId !== undefined;
    }, "an Approval");

    expect(await submit("/debug")).toMatchObject({ ok: true, debugLog: { path: "running" } });
    expect(await submit("/bug-report")).toMatchObject({ ok: true, bugReportPath: "running" });
    expect(await submit("/export")).toEqual(EXPORTED);
    expect(controller.state().run?.id).toBe(opened.runId);
    expect(controller.state().queue.items).toEqual([]);

    await controller.act("run.resolveApproval", {
      runId: opened.runId,
      approvalId: approvalId ?? "",
      decision: "allow",
    });
    await controller.idle();
    const settled = log.find((entry) => entry.type === "run_settled");
    expect(settled?.data.result.outcome).toBe("succeeded");
  });

  it("writes the page during a Manual Compaction, which goes on", async () => {
    const held = heldCompactions();
    const { controller, submit } = start({ compact: held.compact });
    await controller.act("session.compact", {});

    expect(await submit("/debug")).toMatchObject({ ok: true, debugLog: { path: "compacting" } });
    expect(await submit("/bug-report")).toMatchObject({ ok: true, bugReportPath: "compacting" });
    expect(await submit("/export")).toEqual(EXPORTED);
    expect(await controller.act("session.export", {})).toEqual({ ok: true, path: PAGE });
    expect(await submit("/help")).toEqual({
      ok: false,
      reason: { code: "compacting" },
      message: expect.any(String),
    });
    expect(controller.state().compaction).toBeDefined();
    held.end();
    await controller.idle();
  });

  it("comes after the input hook, which can change it even during a Manual Compaction", async () => {
    const held = heldCompactions();
    let answer = "/export hooked.html";
    const seen: string[] = [];
    const { controller, exports, submit } = start({
      compact: held.compact,
      extensions: {
        dispatchInput: async ({ text }) => {
          seen.push(text);
          return { action: "continue", text: answer, transformed: true };
        },
      },
    });

    expect(await submit("/export page.html")).toEqual(EXPORTED);
    await controller.act("session.compact", {});
    expect(await submit("/export page.html")).toEqual(EXPORTED);
    expect(exports.map(([, path]) => path)).toEqual(["hooked.html", "hooked.html"]);

    answer = "Fix login";
    expect(await submit("/export page.html")).toEqual({
      ok: false,
      reason: { code: "compacting" },
      message: expect.any(String),
    });
    expect(seen).toHaveLength(3);
    held.end();
    await controller.idle();
  });
});
