import type { ThinkingLevel } from "@coding-agent/ai";
import type { Redact } from "./diagnostics.ts";
import { resolveModelReference } from "./model-reference.ts";
import {
  listAvailableModels,
  modelInventoryOf,
  type ProviderDirectorySnapshot,
} from "./provider-directory.ts";
import type { ModelId } from "./run-config.ts";

type CredentialState = "ready" | "keyless" | "missing" | "failing";
const LEVELS: readonly ThinkingLevel[] = ["off", "low", "medium", "high", "max"];

export interface SessionModelList {
  readonly models: readonly (ModelId & {
    readonly kind: "physical";
    readonly name: string;
    readonly available: boolean;
    readonly blocked: boolean;
    readonly refusal: string | null;
    readonly current: boolean;
    readonly isDefault: boolean;
    readonly contextWindow: number | null;
    readonly maxOutputTokens: number | null;
    readonly thinkingLevels: readonly ThinkingLevel[] | null;
    readonly cost: {
      readonly input: number;
      readonly output: number;
      readonly cacheRead: number;
      readonly cacheWrite: number;
    } | null;
  })[];
  readonly providers: readonly {
    readonly provider: string;
    readonly state: CredentialState;
    readonly label: string;
  }[];
  readonly problems: readonly string[];
}

export type ModelSelectionRefusal = {
  readonly code: "not_found" | "no_credential" | "blocked";
  readonly message: string;
};

export function modelUnavailable(ref: string, blocked: boolean, label: string): string {
  if (blocked) return `${ref} is blocked (configuration): run coding-agent models --all`;
  return label.replace(/^no credential/u, () => `no credential for ${ref}`);
}

export function projectSessionModelList(
  snapshot: ProviderDirectorySnapshot,
  current: ModelId | undefined,
  defaultRef: string | undefined,
  redact: Redact,
): SessionModelList {
  const configured =
    defaultRef === undefined
      ? undefined
      : resolveModelReference(modelInventoryOf(snapshot), defaultRef);
  const available = new Set(listAvailableModels(snapshot));
  return {
    providers: snapshot.providers.map(
      ({ id, configuration, credentialStatus, credentialLabel }) => ({
        provider: redact(id),
        state: credentialStatus.state,
        label: redact(
          configuration.usable ? credentialLabel : `blocked (configuration) · ${credentialLabel}`,
        ),
      }),
    ),
    problems: snapshot.problems.map(({ message }) => redact(message)),
    models: snapshot.providers.flatMap((provider) =>
      provider.models.map((model) => {
        const { id, name, contextWindow, maxOutputTokens, thinkingLevels, cost } = model;
        const shownProvider = redact(provider.id);
        const shownId = redact(id);
        const identityHidden = shownProvider !== provider.id || shownId !== id;
        const blocked = !provider.configuration.usable;
        const canSelect = available.has(model) && !identityHidden;
        return {
          provider: shownProvider,
          id: shownId,
          kind: "physical",
          name: redact(name),
          available: canSelect,
          blocked,
          refusal: identityHidden
            ? "This model's reference is redacted."
            : canSelect
              ? null
              : redact(modelUnavailable(`${provider.id}/${id}`, blocked, provider.credentialLabel)),
          current: current?.provider === provider.id && current.id === id,
          isDefault: configured?.ok === true && configured.model === model,
          contextWindow: contextWindow ?? null,
          maxOutputTokens: maxOutputTokens ?? null,
          thinkingLevels:
            thinkingLevels === undefined
              ? null
              : LEVELS.filter((level) => Object.hasOwn(thinkingLevels, level)),
          cost:
            cost === undefined
              ? null
              : {
                  input: cost.input,
                  output: cost.output,
                  cacheRead: cost.cacheRead,
                  cacheWrite: cost.cacheWrite,
                },
        } as const;
      }),
    ),
  };
}

export function redactModel<T extends ModelId>(model: T, redact: Redact): T {
  return { ...model, provider: redact(model.provider), id: redact(model.id) };
}
