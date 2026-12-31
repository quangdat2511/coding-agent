import { describe, expect, it } from "bun:test";
import type { LoginHost, ProviderLogins } from "../src/provider-logins.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  type ControllerUpdate,
  createSessionController,
  NO_PROJECT_TRUST,
  RELOAD_UNDER_WAY,
  type SessionControllerOptions,
  type SessionExtensionsReloadResult,
  type SessionSwitch,
  type SessionSwitcher,
  SWITCH_UNDER_WAY,
} from "../src/session-controller.ts";
import { createProjectTrust, type ProjectTrustService } from "../src/trust/project-trust.ts";
import { InMemoryTrustStore, type TrustStore } from "../src/trust/store.ts";
import { waitFor } from "./support/fake-tui.ts";
import { heldCompactions } from "./support/held-compactions.ts";
import { scriptedAgent } from "./support/scripted-agent.ts";
import { SAVED_SESSION_ID } from "./support/session-file.ts";

// `trust.decide` (ADR 0020 §7.1): the Trust dialog's choice saves through Project Trust and then
// runs the `/reload` pipeline. A refused choice changes nothing.

const ROOT = "/work/acme";
const NOW = new Date("2026-12-21T07:40:00.000Z");
const EXTENSION = `${ROOT}/.coding-agent/extensions/repo.ts`;
const RELOADED = { ok: true, loaded: [], failed: [], skipped: [] } as const;

const newStore = () => new InMemoryTrustStore({ platform: "linux", now: () => NOW });

// A resolved Project Trust over `store` for a root with one Repository Extension.
async function resolvedTrust(store: TrustStore = newStore()): Promise<ProjectTrustService> {
  const projectTrust = createProjectTrust({
    repoRoot: ROOT,
    store,
    defaultProjectTrust: () => "ask",
    platform: "linux",
  });
  projectTrust.registerResource({
    id: "extensions",
    label: "Repository Extensions",
    detect: async () => [EXTENSION],
  });
  await projectTrust.refresh();
  return projectTrust;
}

// A Trust Store whose saves wait for `release()`.
function heldStore() {
  const inner = newStore();
  const saving = Promise.withResolvers<void>();
  const store: TrustStore = {
    path: inner.path,
    read: () => inner.read(),
    save: async (root, decision) => {
      await saving.promise;
      return await inner.save(root, decision);
    },
  };
  return { store, release: () => saving.resolve() };
}

// A Session switcher whose `/new` opens the Session `new-1` once `lock` resolves.
function newSessions(lock: Promise<void> = Promise.resolve()): SessionSwitcher {
  const agent = scriptedAgent();
  return {
    list: async () => [],
    async openNew(current) {
      await lock;
      if (current.model === undefined) throw new Error("the Session has no model");
      const opened: SessionSwitch = {
        ...current,
        openRun: agent.open,
        open: () => ({ id: "new-1", systemPrompt: "prompt", file: undefined }),
        commit: () => {},
        abandon: () => {},
      };
      return { ok: true, opened };
    },
    resume: async () => ({ ok: false, reason: { code: "not_found" } }),
  };
}

const savedDecision = async (store: TrustStore) => {
  const read = await store.read();
  if (read.kind !== "loaded") throw new Error(read.problem);
  return [...read.roots.values()].map(({ decision }) => decision);
};

interface Setup {
  readonly projectTrust?: ProjectTrustService;
  // Each Extension Reload waits for it, when it is set.
  readonly holdReload?: () => Promise<void>;
  readonly reloadResult?: SessionExtensionsReloadResult;
  readonly options?: Partial<Omit<SessionControllerOptions, "session">>;
}

// A controller wired as the interactive path wires it: the Settings step of `/reload` reads Project
// Trust again first, and the Extension Reload reads whether the Repository Extensions may load.
function start({ projectTrust, holdReload, reloadResult, options }: Setup = {}) {
  const agent = scriptedAgent();
  const calls: string[] = [];
  const controller = createSessionController({
    session: { id: SAVED_SESSION_ID, systemPrompt: "prompt", file: undefined },
    root: ROOT,
    model: { provider: "google", id: "gemini-test" },
    limits: RUN_LIMITS_BY_PROFILE.default,
    openRun: agent.open,
    reloadSettings: async () => {
      calls.push("settings");
      await projectTrust?.refresh();
      return [];
    },
    extensions: {
      dispatchInput: async (event) => ({
        action: "continue",
        text: event.text,
        transformed: false,
      }),
      reload: async () => {
        calls.push(`extensions trusted=${projectTrust?.isTrusted("extensions")}`);
        await holdReload?.();
        return reloadResult ?? { ...RELOADED, systemPrompt: "reloaded" };
      },
    },
    ...(projectTrust === undefined ? {} : { projectTrust }),
    ...options,
  });
  const updates: ControllerUpdate[] = [];
  controller.subscribe((update) => updates.push(update));
  const log = () => updates.flatMap((update) => (update.type === "appended" ? [update.entry] : []));
  const notices = () =>
    log().flatMap((entry) =>
      entry.type === "session_notice" ? [{ text: entry.text, tone: entry.tone }] : [],
    );
  return { controller, calls, log, notices };
}

const undecided = (projectTrust: ProjectTrustService) => ({
  decision: projectTrust.state().decision,
  ask: projectTrust.state().ask,
});

describe("Session Controller trust.decide", () => {
  it('saves "trust" in the Trust Store, then runs the /reload pipeline and replies with its result', async () => {
    const store = newStore();
    const projectTrust = await resolvedTrust(store);
    const { controller, calls } = start({ projectTrust });

    expect(await controller.act("trust.decide", { choice: "trust" })).toEqual({
      ok: true,
      reload: RELOADED,
    });
    expect(await savedDecision(store)).toEqual(["trusted"]);
    expect(projectTrust.state()).toMatchObject({
      decision: "trusted",
      source: "saved",
      decidedAt: NOW.toISOString(),
      ask: false,
    });
    // The reload reads the saved decision before the Extensions load.
    expect(calls).toEqual(["settings", "extensions trusted=true"]);
  });

  it('holds "trust_session" in memory and saves "distrust", and each reloads', async () => {
    const store = newStore();
    const projectTrust = await resolvedTrust(store);
    const { controller, calls } = start({ projectTrust });

    expect(await controller.act("trust.decide", { choice: "trust_session" })).toEqual({
      ok: true,
      reload: RELOADED,
    });
    expect(await savedDecision(store)).toEqual([]);
    expect(projectTrust.state()).toMatchObject({ decision: "trusted", source: "session" });

    expect(await controller.act("trust.decide", { choice: "distrust" })).toEqual({
      ok: true,
      reload: RELOADED,
    });
    expect(await savedDecision(store)).toEqual(["untrusted"]);
    expect(projectTrust.state()).toMatchObject({ decision: "untrusted", source: "saved" });
    expect(calls).toEqual([
      "settings",
      "extensions trusted=true",
      "settings",
      "extensions trusted=false",
    ]);
  });

  it('"later" saves nothing, runs no reload, and a later /reload does not ask again', async () => {
    const store = newStore();
    const projectTrust = await resolvedTrust(store);
    const { controller, calls } = start({ projectTrust });
    expect(undecided(projectTrust)).toEqual({ decision: "undecided", ask: true });

    expect(await controller.act("trust.decide", { choice: "later" })).toEqual({ ok: true });
    expect(await savedDecision(store)).toEqual([]);
    expect(calls).toEqual([]);
    expect(undecided(projectTrust)).toEqual({ decision: "undecided", ask: false });

    expect(await controller.act("extensions.reload", {})).toEqual(RELOADED);
    expect(calls).toEqual(["settings", "extensions trusted=false"]);
    expect(undecided(projectTrust)).toEqual({ decision: "undecided", ask: false });
  });

  it("refuses every choice with run_active during an Agent Run, and changes nothing", async () => {
    const store = newStore();
    const projectTrust = await resolvedTrust(store);
    const { controller, calls, log } = start({ projectTrust });
    const reply = await controller.act("session.submit", { text: "run the tests", kind: "steer" });
    if (!reply.ok || !("runId" in reply)) throw new Error(JSON.stringify(reply));
    // The scripted run waits at its Approval, so it stays active.
    await waitFor(() => log().some((entry) => entry.type === "approval_requested"), "an Approval");

    for (const choice of ["trust", "trust_session", "distrust", "later"] as const) {
      expect(await controller.act("trust.decide", { choice })).toEqual({
        ok: false,
        reason: { code: "run_active" },
        message: expect.any(String),
      });
    }
    expect(await savedDecision(store)).toEqual([]);
    expect(undecided(projectTrust)).toEqual({ decision: "undecided", ask: true });
    expect(calls).toEqual([]);

    expect(await controller.act("run.cancel", { runId: reply.runId })).toEqual({ ok: true });
    await controller.idle();
  });

  it("refuses with compacting during a Manual Compaction, and changes nothing", async () => {
    const store = newStore();
    const projectTrust = await resolvedTrust(store);
    const held = heldCompactions();
    const { controller, calls } = start({ projectTrust, options: { compact: held.compact } });
    expect(await controller.act("session.compact", {})).toMatchObject({ ok: true });

    expect(await controller.act("trust.decide", { choice: "trust" })).toEqual({
      ok: false,
      reason: { code: "compacting" },
      message: expect.any(String),
    });
    expect(await savedDecision(store)).toEqual([]);
    expect(undecided(projectTrust)).toEqual({ decision: "undecided", ask: true });
    expect(calls).toEqual([]);

    held.end();
    await controller.idle();
  });

  it("refuses with stopping once the controller stops", async () => {
    const projectTrust = await resolvedTrust();
    const { controller } = start({ projectTrust });
    controller.stop();

    expect(await controller.act("trust.decide", { choice: "trust" })).toEqual({
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    });
    expect(undecided(projectTrust)).toEqual({ decision: "undecided", ask: true });
  });

  it("refuses with write_failed when the Trust Store cannot be written, and runs no reload", async () => {
    const store = newStore();
    const problem = "Could not write trust.json (EACCES)";
    store.failWrites(problem);
    const projectTrust = await resolvedTrust(store);
    const { controller, calls } = start({ projectTrust });

    for (const choice of ["trust", "distrust"] as const) {
      expect(await controller.act("trust.decide", { choice })).toEqual({
        ok: false,
        reason: { code: "write_failed", message: problem },
        message: expect.any(String),
      });
    }
    expect(undecided(projectTrust)).toEqual({ decision: "undecided", ask: true });
    expect(calls).toEqual([]);
    // Nothing is held, so a Coding Task starts as before.
    expect(await controller.act("session.submit", { text: "hi", kind: "steer" })).toMatchObject({
      ok: true,
    });
    controller.stop();
    await controller.idle();
  });

  it("refuses with write_failed when it has no Project Trust", async () => {
    const { controller, calls } = start();
    expect(await controller.act("trust.decide", { choice: "trust" })).toEqual({
      ok: false,
      reason: { code: "write_failed", message: NO_PROJECT_TRUST },
      message: expect.any(String),
    });
    expect(calls).toEqual([]);
  });

  it("starts no Agent Run while it saves the choice", async () => {
    const held = heldStore();
    const projectTrust = await resolvedTrust(held.store);
    const { controller } = start({ projectTrust });

    const decided = controller.act("trust.decide", { choice: "trust" });
    expect(await controller.act("session.submit", { text: "hi", kind: "steer" })).toEqual({
      ok: false,
      reason: { code: "reloading" },
      message: expect.any(String),
    });
    held.release();
    expect(await decided).toEqual({ ok: true, reload: RELOADED });
    expect(controller.state().run).toBeUndefined();
  });

  it("refuses a /reload or a Session switch asked while it saves the choice, and still reloads", async () => {
    const held = heldStore();
    const projectTrust = await resolvedTrust(held.store);
    const { controller, calls } = start({ projectTrust, options: { sessions: newSessions() } });

    const decided = controller.act("trust.decide", { choice: "trust" });
    expect(await controller.act("extensions.reload", {})).toEqual({
      ok: false,
      reason: { code: "failed", message: RELOAD_UNDER_WAY },
      message: expect.any(String),
    });
    expect(await controller.act("session.new", { discard: 0 })).toEqual({
      ok: false,
      reason: { code: "failed", message: SWITCH_UNDER_WAY },
      message: expect.any(String),
    });

    held.release();
    expect(await decided).toEqual({ ok: true, reload: RELOADED });
    expect(await savedDecision(held.store)).toEqual(["trusted"]);
    expect(calls).toEqual(["settings", "extensions trusted=true"]);
  });

  it("runs one reload at a time when two choices come one right after the other", async () => {
    const store = newStore();
    const projectTrust = await resolvedTrust(store);
    let running = 0;
    let most = 0;
    const { controller, calls, notices } = start({
      projectTrust,
      holdReload: async () => {
        running += 1;
        most = Math.max(most, running);
        await Bun.sleep(5);
        running -= 1;
      },
    });

    const first = controller.act("trust.decide", { choice: "distrust" });
    const second = controller.act("trust.decide", { choice: "trust" });
    expect(await first).toEqual({ ok: true, reload: RELOADED });
    expect(await second).toEqual({ ok: true, reload: RELOADED });
    expect(most).toBe(1);
    expect(await savedDecision(store)).toEqual(["trusted"]);
    expect(calls).toEqual([
      "settings",
      "extensions trusted=false",
      "settings",
      "extensions trusted=true",
    ]);
    expect(notices().filter(({ tone }) => tone === "warning")).toEqual([]);
  });

  it("idle() waits for a choice that is still being saved, so a Quit keeps it", async () => {
    const held = heldStore();
    const projectTrust = await resolvedTrust(held.store);
    const { controller } = start({ projectTrust });

    const decided = controller.act("trust.decide", { choice: "trust" });
    controller.stop();
    let settled = false;
    const idle = controller.idle().then(() => {
      settled = true;
    });
    await Bun.sleep(10);
    expect(settled).toBe(false);

    held.release();
    await idle;
    expect(await savedDecision(held.store)).toEqual(["trusted"]);
    // The choice is kept, and the reload after it is refused, since the controller stops.
    expect(await decided).toEqual({
      ok: true,
      reload: { ok: false, reason: { code: "stopping" }, message: expect.any(String) },
    });
  });

  it("waits for a /reload under way, which read the old decision, and then reloads again", async () => {
    const store = newStore();
    const projectTrust = await resolvedTrust(store);
    const first = Promise.withResolvers<void>();
    let reloads = 0;
    const { controller, calls } = start({
      projectTrust,
      holdReload: () => (++reloads === 1 ? first.promise : Promise.resolve()),
    });

    const reloading = controller.act("extensions.reload", {});
    await waitFor(() => calls.length === 2, "the first reload");
    const decided = controller.act("trust.decide", { choice: "trust" });
    await Bun.sleep(10);
    expect(await savedDecision(store)).toEqual([]);

    first.resolve();
    expect(await reloading).toEqual(RELOADED);
    expect(await decided).toEqual({ ok: true, reload: RELOADED });
    expect(await savedDecision(store)).toEqual(["trusted"]);
    expect(calls).toEqual([
      "settings",
      "extensions trusted=false",
      "settings",
      "extensions trusted=true",
    ]);
  });

  it("waits for a Session switch under way, and then saves and reloads", async () => {
    const store = newStore();
    const projectTrust = await resolvedTrust(store);
    const lock = Promise.withResolvers<void>();
    const { controller, calls, notices } = start({
      projectTrust,
      options: { sessions: newSessions(lock.promise) },
    });

    const switched = controller.act("session.new", { discard: 0 });
    const decided = controller.act("trust.decide", { choice: "trust" });
    await Bun.sleep(10);
    expect(await savedDecision(store)).toEqual([]);

    lock.resolve();
    expect(await switched).toMatchObject({ ok: true });
    expect(await decided).toEqual({ ok: true, reload: RELOADED });
    expect(await savedDecision(store)).toEqual(["trusted"]);
    expect(calls).toEqual(["settings", "extensions trusted=true"]);
    expect(notices().filter(({ tone }) => tone === "warning")).toEqual([]);
  });

  it("waits for a sign-in under way, and then saves and reloads", async () => {
    const store = newStore();
    const projectTrust = await resolvedTrust(store);
    let host: LoginHost | undefined;
    const done = Promise.withResolvers<void>();
    const logins: ProviderLogins = {
      start(_command, _provider, nextHost) {
        host = nextHost;
        return { ok: true };
      },
      active: () => host !== undefined,
      dialog: () => undefined,
      resolve: () => false,
      cancel: () => {},
      idle: () => (host === undefined ? Promise.resolve() : done.promise),
    };
    const { controller, calls } = start({ projectTrust, options: { logins } });
    expect(await controller.act("session.submit", { text: "/login", kind: "steer" })).toEqual({
      ok: true,
      handled: true,
    });

    const decided = controller.act("trust.decide", { choice: "trust" });
    await Bun.sleep(10);
    expect(await savedDecision(store)).toEqual([]);

    const ended = host;
    host = undefined;
    ended?.changed();
    done.resolve();
    expect(await decided).toEqual({ ok: true, reload: RELOADED });
    expect(await savedDecision(store)).toEqual(["trusted"]);
    expect(calls).toEqual(["settings", "extensions trusted=true"]);
  });

  it("refuses with stopping, and saves nothing, when the controller stops while it waits", async () => {
    const store = newStore();
    const projectTrust = await resolvedTrust(store);
    const held = Promise.withResolvers<void>();
    const { controller, calls } = start({ projectTrust, holdReload: () => held.promise });

    const reloading = controller.act("extensions.reload", {});
    await waitFor(() => calls.length === 2, "the reload");
    const decided = controller.act("trust.decide", { choice: "trust" });
    controller.stop();

    expect(await decided).toEqual({
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    });
    expect(await savedDecision(store)).toEqual([]);
    held.resolve();
    expect(await reloading).toEqual({
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    });
  });

  it("keeps the choice and warns when the reload after it fails", async () => {
    const store = newStore();
    const projectTrust = await resolvedTrust(store);
    const { controller, log, notices } = start({
      projectTrust,
      reloadResult: { ok: false, message: "the Extension Runner could not start" },
    });

    expect(await controller.act("trust.decide", { choice: "trust" })).toEqual({
      ok: true,
      reload: {
        ok: false,
        reason: { code: "failed", message: "the Extension Runner could not start" },
        message: "The Extensions could not be reloaded: the Extension Runner could not start.",
      },
    });
    expect(await savedDecision(store)).toEqual(["trusted"]);
    expect(notices()).toContainEqual({
      text: "The trust choice is made, but the reload after it did not finish: the Extension Runner could not start. Run /reload to apply it.",
      tone: "warning",
    });
    // It names `/reload`, so it carries a code that another Client can drop or reword it by.
    expect(log()).toContainEqual(
      expect.objectContaining({ type: "session_notice", code: "trust_reload_incomplete" }),
    );
  });
});

// ADR 0025 §4.3, §5.8: the Project Trust question is in the state for every Client, with the
// resources it is about, and a new state follows each change of Project Trust.
describe("Session Controller Project Trust state", () => {
  it("holds the open question with its resources until trust.decide answers it", async () => {
    const projectTrust = await resolvedTrust();
    const { controller } = start({
      projectTrust,
      options: { redact: (text) => text.replaceAll("repo.ts", "[redacted]") },
    });
    const states: unknown[] = [];
    controller.subscribe((update) => {
      if (update.type === "state") states.push(update.state.projectTrust);
    });

    expect(controller.state().projectTrust).toEqual({
      repoRoot: ROOT,
      decision: "undecided",
      source: "none",
      ask: true,
      resources: [
        {
          id: "extensions",
          label: "Repository Extensions",
          paths: [`${ROOT}/.coding-agent/extensions/[redacted]`],
        },
      ],
    });

    expect(await controller.act("trust.decide", { choice: "trust_session" })).toMatchObject({
      ok: true,
    });
    expect(controller.state().projectTrust).toMatchObject({
      decision: "trusted",
      source: "session",
      ask: false,
    });
    // The choice was published as a state of its own, before the reload after it ended.
    expect(states).toContainEqual(
      expect.objectContaining({ decision: "trusted", source: "session", ask: false }),
    );
  });

  it("publishes a change that does not come from trust.decide, such as a refresh", async () => {
    const store = newStore();
    const projectTrust = await resolvedTrust(store);
    const { controller } = start({ projectTrust });
    const asks: boolean[] = [];
    controller.subscribe((update) => {
      if (update.type === "state" && update.state.projectTrust !== undefined) {
        asks.push(update.state.projectTrust.ask);
      }
    });

    // Another process saved a decision; the next resolve reads it.
    await store.save(ROOT, "untrusted");
    await projectTrust.refresh();

    expect(asks).toEqual([false]);
    expect(controller.state().projectTrust).toMatchObject({
      decision: "untrusted",
      source: "saved",
      decidedAt: NOW.toISOString(),
    });
  });

  it("stops publishing Project Trust once the controller stops", async () => {
    const projectTrust = await resolvedTrust();
    const { controller } = start({ projectTrust });
    let states = 0;
    controller.subscribe((update) => {
      if (update.type === "state") states += 1;
    });
    controller.stop("quit");
    states = 0;

    await projectTrust.decide("later");

    expect(states).toBe(0);
  });

  it("leaves projectTrust out of the state without a Project Trust", () => {
    const { controller } = start();
    expect(controller.state().projectTrust).toBeUndefined();
  });
});
