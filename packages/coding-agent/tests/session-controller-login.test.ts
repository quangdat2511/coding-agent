import { describe, expect, it } from "bun:test";
import type { LoginCommand, LoginHost, ProviderLogins } from "../src/provider-logins.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  type ControllerUpdate,
  createSessionController,
  type SessionControllerOptions,
  SIGN_IN_UNDER_WAY,
  signInElsewhere,
} from "../src/session-controller.ts";

const DIALOG = {
  kind: "signIn",
  loginId: "login-1",
  providerName: "OpenRouter",
  url: "https://openrouter.ai/auth?state=1",
  exchanging: false,
} as const;

// Sign-ins that end only when the test says so.
function heldLogins() {
  const started: { command: LoginCommand; provider: string | undefined }[] = [];
  const resolved: (string | null)[] = [];
  let host: LoginHost | undefined;
  let cancelled = 0;
  let done = Promise.withResolvers<void>();
  const logins: ProviderLogins = {
    start(command, provider, nextHost) {
      if (provider === "xai") return { ok: false, message: "xAI cannot sign in." };
      started.push({ command, provider });
      host = nextHost;
      done = Promise.withResolvers();
      host.changed();
      return { ok: true };
    },
    active: () => host !== undefined,
    dialog: () => (host === undefined ? undefined : DIALOG),
    resolve(loginId, value) {
      if (host === undefined || loginId !== DIALOG.loginId) return false;
      resolved.push(value);
      return true;
    },
    cancel: () => {
      cancelled++;
    },
    idle: () => (host === undefined ? Promise.resolve() : done.promise),
  };
  return {
    logins,
    started,
    resolved,
    cancelled: () => cancelled,
    end() {
      const ended = host;
      host = undefined;
      ended?.notice("Signed in to OpenRouter.", "meta");
      ended?.changed();
      done.resolve();
    },
  };
}

function setup(options: Partial<SessionControllerOptions> = {}) {
  const held = heldLogins();
  let opened = 0;
  const controller = createSessionController({
    session: { id: "session-1", systemPrompt: "prompt" },
    root: "/repo",
    model: { provider: "openrouter", id: "model" },
    limits: RUN_LIMITS_BY_PROFILE.default,
    openRun: () => {
      opened++;
      throw new Error("no run opens here");
    },
    logins: held.logins,
    extensions: {
      dispatchInput: async ({ text }) => ({ action: "continue", text, transformed: false }),
      reload: async () => ({ ok: false, message: "not reached" }),
    },
    sessions: {
      list: async () => [],
      openNew: async () => ({ ok: false, reason: { code: "failed", message: "not reached" } }),
      resume: async () => ({ ok: false, reason: { code: "not_found" } }),
    },
    ...options,
  });
  const updates: ControllerUpdate[] = [];
  controller.subscribe((update) => updates.push(update));
  const submit = (text: string) => controller.act("session.submit", { text, kind: "steer" });
  return { controller, held, submit, updates, opened: () => opened };
}

const signInOpen = {
  ok: false,
  reason: { code: "failed", message: SIGN_IN_UNDER_WAY },
  message: expect.any(String),
} as const;

describe("SessionController /login and /logout", () => {
  it("replies at once, publishes the dialog and drops it at the end", async () => {
    const { controller, held, submit, updates } = setup();
    expect(await submit("/login openrouter")).toEqual({ ok: true, handled: true });
    expect(held.started).toEqual([{ command: "login", provider: "openrouter" }]);
    expect(controller.state().loginDialog).toEqual(DIALOG);
    expect(await controller.act("login.resolve", { loginId: "login-1", value: "code" })).toEqual({
      ok: true,
    });
    expect(held.resolved).toEqual(["code"]);
    held.end();
    expect(controller.state().loginDialog).toBeUndefined();
    const last = updates.at(-1);
    expect(last?.type === "state" && "loginDialog" in last.state).toBe(false);
    expect(await controller.act("login.resolve", { loginId: "login-1", value: null })).toEqual({
      ok: false,
      reason: { code: "settled" },
      message: expect.any(String),
    });
    expect(await submit("/logout")).toEqual({ ok: true, handled: true });
    expect(held.started.at(-1)).toEqual({ command: "logout", provider: undefined });
  });

  it("refuses with the reason a provider cannot sign in", async () => {
    const { submit } = setup();
    expect(await submit("/login xai")).toEqual({
      ok: false,
      reason: { code: "invalid_args", command: "login", message: "xAI cannot sign in." },
      message: expect.any(String),
    });
  });

  it("refuses runs, switches, reloads, compactions and model changes until it ends", async () => {
    const { controller, held, submit, opened } = setup();
    await submit("/login");
    const signingIn = {
      ok: false,
      reason: { code: "signing_in" },
      message: expect.any(String),
    } as const;
    for (const text of ["a task", "/login", "/new", "/reload", "/compact"]) {
      expect(await submit(text)).toEqual(signingIn);
    }
    expect(await controller.act("session.new", { discard: 0 })).toEqual(signInOpen);
    expect(await controller.act("session.resume", { sessionId: "other", discard: 0 })).toEqual(
      signInOpen,
    );
    expect(await controller.act("extensions.reload", {})).toEqual(signInOpen);
    expect(await controller.act("session.compact", {})).toEqual(signInOpen);
    expect(await controller.act("model.select", { provider: "google", id: "other" })).toEqual(
      signInOpen,
    );
    expect(await controller.act("thinking.set", { level: "high" })).toEqual(signInOpen);
    const failed = { ok: false, code: "failed", message: SIGN_IN_UNDER_WAY } as const;
    expect(await controller.commandActions.newSession()).toEqual(failed);
    expect(await controller.commandActions.reload()).toEqual(failed);
    expect(await controller.commandActions.sendUserMessage("a task")).toEqual(failed);
    expect(opened()).toBe(0);
    held.end();
    await submit("a task");
    expect(opened()).toBe(1);
  });

  it("cancels on Quit and on a signal, and waits for it to settle", async () => {
    for (const leave of ["quit", "signal"] as const) {
      const { controller, held, submit } = setup();
      await submit("/login");
      if (leave === "quit") {
        expect(controller.act("app.quit", { discard: 0 })).toEqual({ ok: true });
      } else {
        controller.stop();
      }
      expect(held.cancelled()).toBe(1);
      let idle = false;
      const waited = controller.idle().then(() => {
        idle = true;
      });
      await Bun.sleep(5);
      expect(idle).toBe(false);
      held.end();
      await waited;
    }
  });

  it("refuses both commands where sign-ins are not wired", async () => {
    const { submit } = setup({ logins: undefined });
    expect(await submit("/login")).toEqual({
      ok: false,
      reason: { code: "failed", message: signInElsewhere("login") },
      message: expect.any(String),
    });
  });
});
