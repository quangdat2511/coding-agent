import { describe, expect, it } from "bun:test";
import type { DefaultProjectTrust } from "../../src/settings/default-project-trust.ts";
import {
  createProjectTrust,
  type GatedResource,
  type ProjectTrustFlags,
  type ProjectTrustOptions,
} from "../../src/trust/project-trust.ts";
import { InMemoryTrustStore } from "../../src/trust/store.ts";

const ROOT = "/work/acme";
const DECIDED_AT = "2026-12-20T10:00:00.000Z";
const NOW = new Date("2026-12-21T07:40:00.000Z");

// A Gated Resource whose paths a test sets, and that records each root it was asked about.
function fakeResource(id: string, paths: readonly string[] = [`${ROOT}/${id}`]) {
  const asked: string[] = [];
  let found = paths;
  const resource: GatedResource = {
    id,
    label: `${id} label`,
    async detect(repoRoot) {
      asked.push(repoRoot);
      return found;
    },
  };
  return {
    resource,
    asked,
    setPaths: (next: readonly string[]) => {
      found = next;
    },
  };
}

interface Setup {
  readonly flags?: ProjectTrustFlags;
  readonly saved?: "trusted" | "untrusted";
  readonly defaultTrust?: DefaultProjectTrust;
  readonly present?: boolean;
  readonly options?: Partial<ProjectTrustOptions>;
}

async function resolvedTrust(setup: Setup = {}) {
  const store = new InMemoryTrustStore({ platform: "linux", now: () => NOW });
  if (setup.saved !== undefined) {
    store.set(ROOT, { decision: setup.saved, decidedAt: DECIDED_AT });
  }
  let defaultTrust: DefaultProjectTrust = setup.defaultTrust ?? "ask";
  const projectTrust = createProjectTrust({
    repoRoot: ROOT,
    store,
    ...(setup.flags === undefined ? {} : { flags: setup.flags }),
    defaultProjectTrust: () => defaultTrust,
    platform: "linux",
    ...setup.options,
  });
  const present = setup.present ?? true;
  const extensions = fakeResource("extensions", present ? [`${ROOT}/.coding-agent/x.ts`] : []);
  const settings = fakeResource("settings", present ? [`${ROOT}/.coding-agent/settings.json`] : []);
  const mcp = fakeResource("mcp", []);
  projectTrust.registerResource(extensions.resource);
  projectTrust.registerResource(settings.resource);
  projectTrust.registerResource(mcp.resource);
  await projectTrust.refresh();
  return {
    projectTrust,
    store,
    extensions,
    settings,
    mcp,
    setDefault: (next: DefaultProjectTrust) => {
      defaultTrust = next;
    },
  };
}

const trustedIds = (projectTrust: { isTrusted(id: string): boolean }) =>
  ["extensions", "settings", "mcp"].filter((id) => projectTrust.isTrusted(id));

describe("the Project Trust decision order of ADR 0020 §2", () => {
  it("1. --no-trust-project leaves the root untrusted, over every other rule", async () => {
    const { projectTrust } = await resolvedTrust({
      flags: { noTrustProject: true, trustRepoExtensions: true, trustRepoSettings: true },
      saved: "trusted",
      defaultTrust: "always",
    });
    expect(projectTrust.state()).toMatchObject({
      decision: "untrusted",
      source: "flag",
      ask: false,
    });
    expect(trustedIds(projectTrust)).toEqual([]);
  });

  it("2. --trust-project trusts the root for this process and saves nothing", async () => {
    const { projectTrust, store } = await resolvedTrust({
      flags: { trustProject: true },
      saved: "untrusted",
      defaultTrust: "never",
    });
    expect(projectTrust.state()).toMatchObject({ decision: "trusted", source: "flag", ask: false });
    expect(trustedIds(projectTrust)).toEqual(["extensions", "settings", "mcp"]);
    const read = await store.read();
    expect(read.kind === "loaded" && read.roots.get(ROOT)?.decision).toBe("untrusted");
  });

  it("3. --trust-repo-extensions trusts only the extensions, over a saved untrusted decision", async () => {
    const { projectTrust } = await resolvedTrust({
      flags: { trustRepoExtensions: true },
      saved: "untrusted",
    });
    expect(projectTrust.state()).toMatchObject({ decision: "untrusted", source: "saved" });
    expect(trustedIds(projectTrust)).toEqual(["extensions"]);
  });

  it("3. --trust-repo-settings trusts only the Repository Settings File", async () => {
    const { projectTrust } = await resolvedTrust({
      flags: { trustRepoSettings: true },
      defaultTrust: "never",
    });
    expect(projectTrust.state()).toMatchObject({ decision: "untrusted", source: "default" });
    expect(trustedIds(projectTrust)).toEqual(["settings"]);
  });

  it("4. a saved decision decides before defaultProjectTrust", async () => {
    const trusted = await resolvedTrust({ saved: "trusted", defaultTrust: "never" });
    expect(trusted.projectTrust.state()).toMatchObject({
      decision: "trusted",
      source: "saved",
      decidedAt: DECIDED_AT,
      ask: false,
    });
    expect(trustedIds(trusted.projectTrust)).toEqual(["extensions", "settings", "mcp"]);

    const untrusted = await resolvedTrust({ saved: "untrusted", defaultTrust: "always" });
    expect(untrusted.projectTrust.state()).toMatchObject({
      decision: "untrusted",
      source: "saved",
      decidedAt: DECIDED_AT,
      ask: false,
    });
    expect(trustedIds(untrusted.projectTrust)).toEqual([]);
  });

  it("5. defaultProjectTrust always or never decides a root with no saved decision", async () => {
    const always = await resolvedTrust({ defaultTrust: "always" });
    expect(always.projectTrust.state()).toMatchObject({
      decision: "trusted",
      source: "default",
      ask: false,
    });
    expect(trustedIds(always.projectTrust)).toEqual(["extensions", "settings", "mcp"]);
    expect(always.projectTrust.state().decidedAt).toBeUndefined();

    const never = await resolvedTrust({ defaultTrust: "never" });
    expect(never.projectTrust.state()).toMatchObject({
      decision: "untrusted",
      source: "default",
      ask: false,
    });
    expect(trustedIds(never.projectTrust)).toEqual([]);
  });

  it("6. otherwise it asks, and the root stays untrusted until the person answers", async () => {
    const { projectTrust } = await resolvedTrust();
    expect(projectTrust.state()).toEqual({
      decision: "undecided",
      source: "none",
      ask: true,
      resources: [
        { id: "extensions", label: "extensions label", paths: [`${ROOT}/.coding-agent/x.ts`] },
        {
          id: "settings",
          label: "settings label",
          paths: [`${ROOT}/.coding-agent/settings.json`],
        },
      ],
    });
    expect(trustedIds(projectTrust)).toEqual([]);
  });
});

describe("when Project Trust asks", () => {
  it("does not ask when no Gated Resource is present", async () => {
    const { projectTrust } = await resolvedTrust({ present: false });
    expect(projectTrust.state()).toMatchObject({
      decision: "undecided",
      ask: false,
      resources: [],
    });
    expect(trustedIds(projectTrust)).toEqual([]);
  });

  it("does not ask when its own --trust-repo-* flag allows every present resource", async () => {
    const both = await resolvedTrust({
      flags: { trustRepoExtensions: true, trustRepoSettings: true },
    });
    expect(both.projectTrust.state()).toMatchObject({ decision: "undecided", ask: false });
    expect(trustedIds(both.projectTrust)).toEqual(["extensions", "settings"]);

    // The Repository Settings File is present too, and no flag allows it.
    const one = await resolvedTrust({ flags: { trustRepoExtensions: true } });
    expect(one.projectTrust.state()).toMatchObject({ decision: "undecided", ask: true });
  });

  it("asks on the next refresh once a Gated Resource appears", async () => {
    const { projectTrust, mcp } = await resolvedTrust({ present: false });
    mcp.setPaths(["/work/acme/.mcp.json"]);
    await projectTrust.refresh();
    expect(projectTrust.state()).toMatchObject({
      ask: true,
      resources: [{ id: "mcp", paths: ["/work/acme/.mcp.json"] }],
    });
  });

  it("stops asking for this process after Esc, also across a refresh", async () => {
    const { projectTrust, store } = await resolvedTrust();
    expect(await projectTrust.decide("later")).toMatchObject({
      ok: true,
      state: { decision: "undecided", source: "none", ask: false },
    });
    await projectTrust.refresh();
    expect(projectTrust.state().ask).toBe(false);
    expect(trustedIds(projectTrust)).toEqual([]);
    const read = await store.read();
    expect(read.kind === "loaded" && read.roots.size).toBe(0);
  });

  it("reads defaultProjectTrust again at each refresh", async () => {
    const { projectTrust, setDefault } = await resolvedTrust();
    setDefault("always");
    await projectTrust.refresh();
    expect(projectTrust.state()).toMatchObject({ decision: "trusted", source: "default" });
  });
});

describe("deciding", () => {
  it("saves a trust decision, and the saved decision replaces a session-only one", async () => {
    const { projectTrust, store } = await resolvedTrust();
    await projectTrust.decide("trust_session");
    expect(await projectTrust.decide("trust")).toEqual({
      ok: true,
      state: {
        decision: "trusted",
        source: "saved",
        decidedAt: NOW.toISOString(),
        ask: false,
        resources: projectTrust.state().resources,
      },
    });
    const read = await store.read();
    expect(read.kind === "loaded" && read.roots.get(ROOT)).toEqual({
      decision: "trusted",
      decidedAt: NOW.toISOString(),
    });
  });

  it("saves a distrust decision", async () => {
    const { projectTrust, store } = await resolvedTrust({ saved: "trusted" });
    expect(await projectTrust.decide("distrust")).toMatchObject({
      ok: true,
      state: { decision: "untrusted", source: "saved", decidedAt: NOW.toISOString() },
    });
    expect(trustedIds(projectTrust)).toEqual([]);
    const read = await store.read();
    expect(read.kind === "loaded" && read.roots.get(ROOT)?.decision).toBe("untrusted");
  });

  it("holds a session-only trust in memory, over a saved untrusted decision, across a refresh", async () => {
    const { projectTrust, store } = await resolvedTrust({ saved: "untrusted" });
    expect(await projectTrust.decide("trust_session")).toMatchObject({
      ok: true,
      state: { decision: "trusted", source: "session", ask: false },
    });
    await projectTrust.refresh();
    expect(projectTrust.state()).toMatchObject({ decision: "trusted", source: "session" });
    expect(trustedIds(projectTrust)).toEqual(["extensions", "settings", "mcp"]);
    const read = await store.read();
    expect(read.kind === "loaded" && read.roots.get(ROOT)?.decision).toBe("untrusted");
  });

  it("refuses with write_failed when the Trust Store cannot be written, and changes nothing", async () => {
    const { projectTrust, store } = await resolvedTrust();
    store.failWrites(
      "Could not save the Project Trust decision to trust.json: it cannot be written.",
    );
    const before = projectTrust.state();
    expect(await projectTrust.decide("trust")).toEqual({
      ok: false,
      code: "write_failed",
      message: "Could not save the Project Trust decision to trust.json: it cannot be written.",
    });
    expect(projectTrust.state()).toBe(before);
  });

  it("tells each listener after the new state is known, until it unsubscribes", async () => {
    const { projectTrust } = await resolvedTrust();
    const seen: string[] = [];
    const stop = projectTrust.subscribe(() => {
      seen.push(projectTrust.state().decision);
    });
    await projectTrust.decide("trust");
    await projectTrust.refresh();
    stop();
    await projectTrust.decide("distrust");
    expect(seen).toEqual(["trusted", "trusted"]);
  });
});

describe("the Trust Store as Project Trust reads it", () => {
  it("uses no saved decision from a damaged store, and gives its problem once", async () => {
    const store = new InMemoryTrustStore({ platform: "linux" });
    store.set(ROOT, { decision: "trusted", decidedAt: DECIDED_AT });
    store.damage("Ignored trust.json: it is not valid JSON.");
    const projectTrust = createProjectTrust({
      repoRoot: ROOT,
      store,
      defaultProjectTrust: () => "ask",
      platform: "linux",
    });
    projectTrust.registerResource(fakeResource("extensions").resource);
    await projectTrust.refresh();
    expect(projectTrust.state()).toMatchObject({ decision: "undecided", ask: true });
    expect(projectTrust.drainNotices()).toEqual(["Ignored trust.json: it is not valid JSON."]);
    await projectTrust.refresh();
    expect(projectTrust.drainNotices()).toEqual([]);
    expect(await projectTrust.decide("trust")).toMatchObject({ ok: false, code: "write_failed" });
  });

  it("matches only the exact key, lower case on Windows", async () => {
    const store = new InMemoryTrustStore({ platform: "win32" });
    store.set("D:/work", { decision: "trusted", decidedAt: DECIDED_AT });
    const stateOf = async (repoRoot: string) => {
      const projectTrust = createProjectTrust({
        repoRoot,
        store,
        defaultProjectTrust: () => "ask",
        platform: "win32",
      });
      await projectTrust.refresh();
      return projectTrust.state().decision;
    };
    expect(await stateOf("d:\\WORK")).toBe("trusted");
    expect(await stateOf("D:/work/app")).toBe("undecided");
    expect(await stateOf("D:/")).toBe("undecided");
  });

  it("keys a Worktree Session by the starting checkout, and looks for resources in the Worktree", async () => {
    const store = new InMemoryTrustStore({ platform: "linux" });
    store.set(ROOT, { decision: "trusted", decidedAt: DECIDED_AT });
    const worktreeRoot = "/home/me/.coding-agent/worktrees/acme/fix-login";
    const projectTrust = createProjectTrust({
      repoRoot: ROOT,
      sessionRoot: worktreeRoot,
      store,
      defaultProjectTrust: () => "ask",
      platform: "linux",
    });
    const extensions = fakeResource("extensions");
    projectTrust.registerResource(extensions.resource);
    await projectTrust.refresh();
    expect(projectTrust.repoRoot).toBe(ROOT);
    expect(projectTrust.state()).toMatchObject({ decision: "trusted", source: "saved" });
    expect(extensions.asked).toEqual([worktreeRoot]);
  });
});

describe("registering Gated Resources", () => {
  it("throws after the first resolve, and for an id that is already registered", async () => {
    const { projectTrust } = await resolvedTrust();
    expect(() => projectTrust.registerResource(fakeResource("late").resource)).toThrow(
      'Gated Resource "late" must be registered before Project Trust resolves',
    );

    const fresh = createProjectTrust({
      repoRoot: ROOT,
      store: new InMemoryTrustStore(),
      defaultProjectTrust: () => "ask",
    });
    fresh.registerResource(fakeResource("mcp").resource);
    expect(() => fresh.registerResource(fakeResource("mcp").resource)).toThrow(
      'Gated Resource "mcp" is already registered',
    );
  });

  it("throws on a read before the first resolve", () => {
    const fresh = createProjectTrust({
      repoRoot: ROOT,
      store: new InMemoryTrustStore(),
      defaultProjectTrust: () => "ask",
    });
    expect(() => fresh.state()).toThrow("Project Trust is not resolved yet");
    expect(() => fresh.isTrusted("extensions")).toThrow("Project Trust is not resolved yet");
  });

  it("leaves a resource whose detect throws out of the dialog, with a notice", async () => {
    const projectTrust = createProjectTrust({
      repoRoot: ROOT,
      store: new InMemoryTrustStore(),
      defaultProjectTrust: () => "ask",
    });
    projectTrust.registerResource({
      id: "mcp",
      label: "MCP servers",
      detect: async () => {
        throw new Error("secret detail");
      },
    });
    await projectTrust.refresh();
    expect(projectTrust.state()).toMatchObject({ ask: false, resources: [] });
    expect(projectTrust.isTrusted("mcp")).toBe(false);
    expect(projectTrust.drainNotices()).toEqual([
      "Could not look for MCP servers in this repository.",
    ]);
  });
});
