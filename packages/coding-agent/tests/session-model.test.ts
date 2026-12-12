import { describe, expect, it } from "bun:test";
import { redactorOfAll } from "../src/diagnostics.ts";
import { createProviderDirectoryOwner } from "../src/provider-directory.ts";
import { captureCredentialSnapshot, scrubProcessCredentials } from "../src/run-config.ts";
import type { SessionListEntry } from "../src/session-list.ts";
import { type ChosenModel, checkModel, chooseModel } from "../src/session-model.ts";

const free = { kind: "free" } as const;

const entry = (
  id: string,
  lastActivity: number,
  model?: { provider: string; id: string },
  name = `Session ${id}`,
): SessionListEntry => ({
  id,
  name,
  lastActivity,
  codingTasks: 1,
  ...(model === undefined ? {} : { model }),
  status: free,
});

const sonnet = { provider: "anthropic", id: "claude-sonnet-4-5" };
const flash = { provider: "google", id: "gemini-3.5-flash-lite" };
const gpt = { provider: "openai", id: "gpt-5" };

describe("choosing the Session's model", () => {
  it("takes the given flags over the resumed Session's model and every listed one", () => {
    expect(
      chooseModel({
        given: { provider: "openai", id: "gpt-5" },
        opened: { id: "1a2b", name: "fix login redirect", model: sonnet },
        listed: [entry("9f8e", 300, flash)],
      }),
    ).toEqual({ ...gpt, from: { kind: "flags" } });
  });

  it("takes the resumed Session's own model over a newer Session's", () => {
    expect(
      chooseModel({
        opened: { id: "1a2b", name: "fix login redirect", model: sonnet },
        listed: [entry("9f8e", 300, flash), entry("1a2b", 200, sonnet)],
      }),
    ).toEqual({ ...sonnet, from: { kind: "session", id: "1a2b", name: "fix login redirect" } });
  });

  it("gives a new Session the model of the newest Session with a Model Turn, by last activity", () => {
    expect(
      chooseModel({
        listed: [
          entry("0c1d", 100, sonnet),
          entry("5a6b", 400),
          entry("9f8e", 300, flash),
          entry("3e4f", 200, gpt),
        ],
      }),
    ).toEqual({ ...flash, from: { kind: "session", id: "9f8e", name: "Session 9f8e" } });
  });

  it("gives a resumed Session with no Model Turn the newest model in the Repository Root", () => {
    expect(
      chooseModel({
        opened: { id: "1a2b", name: "add retry to fetch" },
        listed: [entry("1a2b", 500), entry("9f8e", 300, flash)],
      }),
    ).toEqual({ ...flash, from: { kind: "session", id: "9f8e", name: "Session 9f8e" } });
  });

  it("searches the starting checkout's Sessions when none in the Worktree has a Model Turn", () => {
    expect(
      chooseModel({
        listed: [entry("1a2b", 900)],
        startingCheckout: [entry("0c1d", 100, sonnet), entry("9f8e", 300, flash)],
      }),
    ).toEqual({ ...flash, from: { kind: "session", id: "9f8e", name: "Session 9f8e" } });
  });

  it("keeps the Worktree's own model over a newer one in the starting checkout", () => {
    expect(
      chooseModel({
        listed: [entry("1a2b", 100, sonnet)],
        startingCheckout: [entry("9f8e", 900, flash)],
      }),
    ).toEqual({ ...sonnet, from: { kind: "session", id: "1a2b", name: "Session 1a2b" } });
  });

  it("finds no model when no Session in the Repository Root has a Model Turn", () => {
    const newer: SessionListEntry = { id: "0c1d", lastActivity: 600, status: { kind: "newer" } };
    expect(chooseModel({ listed: [] })).toBeUndefined();
    expect(chooseModel({ opened: { id: "1a2b" }, listed: [entry("1a2b", 500), newer] })).toBe(
      undefined,
    );
  });
});

describe("checking the chosen model", () => {
  const owner = createProviderDirectoryOwner(
    captureCredentialSnapshot({ GOOGLE_API_KEY: "sk-google" }),
  );
  const ofSession = (model: { provider: string; id: string }, name?: string): ChosenModel => ({
    ...model,
    from: {
      kind: "session",
      id: "0b8f7a2e-4c1d-4e5f-9a6b-7c8d9e0f1a2b",
      ...(name === undefined ? {} : { name }),
    },
  });

  it("resolves a known model with its provider's credential", () => {
    const checked = checkModel(ofSession(flash, "fix login redirect"), owner, (text) => text);

    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.value.model).toMatchObject(flash);
    expect(checked.value.credential.variable).toBe("GOOGLE_API_KEY");
    expect(checked.value.credential.reveal()).toBe("sk-google");
  });

  it.each([
    {
      name: "an unknown model given by the flags",
      chosen: { provider: "google", id: "no-such-model", from: { kind: "flags" } } as const,
      message: '--model "no-such-model" is not a known google model',
    },
    {
      name: "a given model without its credential",
      chosen: { ...sonnet, from: { kind: "flags" } } as const,
      message: "no credential for --provider anthropic: set ANTHROPIC_API_KEY",
    },
    {
      name: "an unknown model of a Session",
      chosen: ofSession({ provider: "scripted", id: "scripted-1" }, "fix login redirect"),
      message:
        'scripted/scripted-1, the model of Session "fix login redirect", is not a known model',
    },
    {
      name: "a Session's model whose provider is unknown",
      chosen: ofSession({ provider: "mistral", id: "large" }, "fix login redirect"),
      message: 'mistral/large, the model of Session "fix login redirect", is not a known model',
    },
    {
      name: "a Session's model without its credential",
      chosen: ofSession(sonnet, "fix login redirect"),
      message:
        'anthropic/claude-sonnet-4-5, the model of Session "fix login redirect", has no ' +
        "credential: set ANTHROPIC_API_KEY",
    },
    {
      name: "the model of a Session with no name",
      chosen: ofSession({ provider: "scripted", id: "scripted-1" }),
      message: "scripted/scripted-1, the model of Session 0b8f7a2e, is not a known model",
    },
  ])("says where the model came from on $name", ({ chosen, message }) => {
    expect(checkModel(chosen, owner, (text) => text)).toEqual({ ok: false, message });
  });

  it("redacts a Session name before it cuts it, so no part of a credential shows", () => {
    const name = `${"x".repeat(55)} sk-ant-credential-value`;
    const redact = redactorOfAll([{ reveal: () => "sk-ant-credential-value" }]);

    const checked = checkModel(ofSession(sonnet, name), owner, redact);

    expect(checked).toEqual({
      ok: false,
      message: `anthropic/claude-sonnet-4-5, the model of Session "${"x".repeat(55)} [re…", has no credential: set ANTHROPIC_API_KEY`,
    });
  });

  it("checks a resumed Session model for another provider from a scrubbed startup CredentialSnapshot", () => {
    const mutableEnv: Record<string, string | undefined> = {
      GOOGLE_API_KEY: "sk-google",
      ANTHROPIC_API_KEY: "sk-ant-for-resume",
    };
    const snapshot = captureCredentialSnapshot(mutableEnv);
    scrubProcessCredentials(mutableEnv);

    const checked = checkModel(
      ofSession(sonnet, "resumed anthropic session"),
      createProviderDirectoryOwner(snapshot),
      redactorOfAll(snapshot),
    );

    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.value.credential.variable).toBe("ANTHROPIC_API_KEY");
    expect(checked.value.credential.reveal()).toBe("sk-ant-for-resume");
  });
});
