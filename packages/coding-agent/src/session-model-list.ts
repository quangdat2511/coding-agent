import type { ThinkingLevel } from "@coding-agent/ai";
import type { Redact } from "./diagnostics.ts";
import { resolveModelReference } from "./model-reference.ts";
import { type NoticeCode, noticeCodeOf } from "./notice-codes.ts";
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
    readonly kind: "physical" | "virtual";
    readonly name: string;
    readonly available: boolean;
    readonly blocked: boolean;
    readonly refusal: string | null;
    // Set when the refusal names a Slash Command of the TUI (ADR 0025 §6).
    readonly refusalCode?: NoticeCode;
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
    // Set when the label names a Slash Command of the TUI (ADR 0025 §6).
    readonly code?: NoticeCode;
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
  const inventory = modelInventoryOf(snapshot);
  const configured =
    defaultRef === undefined ? undefined : resolveModelReference(inventory, defaultRef);
  const available = new Set(listAvailableModels(snapshot));
  const providers = new Map(snapshot.providers.map((provider) => [provider.id, provider]));
  return {
    providers: snapshot.providers.map(
      ({ id, configuration, credentialStatus, credentialLabel }) => {
        const code = noticeCodeOf(credentialLabel);
        return {
          provider: redact(id),
          state: credentialStatus.state,
          label: redact(
            configuration.usable ? credentialLabel : `blocked (configuration) · ${credentialLabel}`,
          ),
          ...(code === undefined ? {} : { code }),
        };
      },
    ),
    problems: snapshot.problems.map(({ message }) => redact(message)),
    models: inventory.models.map((model) => {
      const { id, name } = model;
      const provider = providers.get(model.provider);
      const shownProvider = redact(model.provider);
      const shownId = redact(id);
      const identityHidden = shownProvider !== model.provider || shownId !== id;
      const blocked = provider?.configuration.usable === false;
      const canSelect = available.has(model) && !identityHidden;
      const { contextWindow, maxOutputTokens, thinkingLevels, cost } =
        model.kind === "physical" ? model : {};
      const refusal = identityHidden
        ? "This model's reference is redacted."
        : canSelect
          ? null
          : modelUnavailable(`${model.provider}/${id}`, blocked, provider?.credentialLabel ?? "");
      const refusalCode = refusal === null ? undefined : noticeCodeOf(refusal);
      return {
        provider: shownProvider,
        id: shownId,
        kind: model.kind,
        name: redact(name),
        available: canSelect,
        blocked,
        refusal: refusal === null ? null : redact(refusal),
        ...(refusalCode === undefined ? {} : { refusalCode }),
        current: current?.provider === model.provider && current.id === id,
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
  };
}

export function redactModel<T extends ModelId>(model: T, redact: Redact): T {
  return { ...model, provider: redact(model.provider), id: redact(model.id) };
}
