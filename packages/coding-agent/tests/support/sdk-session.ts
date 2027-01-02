import { type StartSessionOptions, startSession } from "@coding-agent/coding-agent/sdk";
import type { RpcFixture } from "./rpc-process.ts";

export const MODEL = "anthropic/claude-haiku-4-5";

// Removes every variable of this process, so a developer's own provider keys take no part.
export const isolatedEnv = (fixture: RpcFixture): Record<string, string | undefined> => ({
  ...Object.fromEntries(Object.keys(process.env).map((name) => [name, undefined])),
  PATH: process.env.PATH ?? "",
  ...fixture.env,
});

export const startIn = (fixture: RpcFixture, { env, ...options }: StartSessionOptions = {}) =>
  startSession({
    repoRoot: fixture.root,
    model: MODEL,
    env: { ...isolatedEnv(fixture), ...env },
    ...options,
  });
