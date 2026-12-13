// Preloaded into a CLI child so tests can exercise collisions absent from the bundled catalog.
import { mock } from "bun:test";
import * as ai from "@coding-agent/ai";

const providers = ai.defaultProviders().reverse();
const modelIds: Readonly<Record<string, readonly string[]>> = {
  anthropic: ["shared", "google/route-3.5"],
  google: ["shared", "another-route-3.5"],
  openai: ["shared", "route-3.5"],
  opencode: ["shared", "route-3.5-long"],
  xai: ["ROUTE-3-5", "route-3.6-preview"],
};

mock.module("@coding-agent/ai", () => ({
  ...ai,
  defaultProviders: () =>
    providers.map((provider) => ({
      ...provider,
      getModels: () =>
        (modelIds[provider.id] ?? []).map((id) => ({ provider: provider.id, id, name: id })),
    })),
}));
