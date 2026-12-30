import type { ModelCost, ThinkingLevel } from "@coding-agent/ai";
import type { CredentialStatus } from "./credential-status.ts";
import type { Redact } from "./diagnostics.ts";
import {
  type ListedModel,
  listAvailableModels,
  listModels,
  type ProviderDirectorySnapshot,
} from "./provider-directory.ts";
import { CONTROL_CHARACTERS, padTo } from "./sessions-command.ts";

// The rows of `coding-agent models` and their two formats (ADR 0009 §9.5). Each row names the
// fields it shows, so nothing else of the snapshot can reach the output.

export interface ModelsFilter {
  readonly provider?: string;
  readonly search?: string;
  // Includes the models that are not Available Models.
  readonly all: boolean;
}

interface ListingRow {
  readonly kind: "physical" | "virtual";
  readonly provider: string;
  readonly id: string;
  readonly reference: string;
  readonly name: string;
  readonly available: boolean;
  readonly statusLabel: string;
  readonly credentialStatus: ReturnType<typeof listedCredentialStatus> | null;
  readonly configuration: {
    readonly usable: boolean;
    readonly blockingProblemIds: readonly string[];
  } | null;
  readonly contextWindow: number | null;
  readonly maxOutputTokens: number | null;
  readonly thinkingLevels: readonly ThinkingLevel[] | null;
  readonly cost: Readonly<ModelCost> | null;
}

export interface ListingProblem {
  readonly id: string;
  readonly code: string;
  // An error makes the command exit 2, and a warning alone does not.
  readonly severity: "warning" | "error";
  readonly source: string;
  readonly provider: string | null;
  readonly field: string | null;
  readonly message: string;
  readonly blocking: boolean;
}

const LEVEL_ORDER: readonly ThinkingLevel[] = ["off", "low", "medium", "high", "max"];

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const referenceOf = ({ provider, id }: ListedModel): string => `${provider}/${id}`;

function listedCredentialStatus(status: CredentialStatus) {
  const { state, source, note = null } = status;
  if (status.state !== "failing") return { state, source, note, failure: null };
  const { failure } = status;
  const httpStatus = failure.kind === "request_rejected" ? failure.httpStatus : null;
  return { state, source, note, failure: { code: failure.kind, httpStatus } };
}

// Filters match the text as it was declared. Only what is shown is redacted.
export function listedModels(
  snapshot: ProviderDirectorySnapshot,
  { provider: wantedProvider, search, all }: ModelsFilter,
  redact: Redact,
): readonly ListingRow[] {
  const available = new Set(listAvailableModels(snapshot));
  const wantedText = search?.toLowerCase() ?? "";
  const matches = (model: ListedModel): boolean =>
    (all || available.has(model)) &&
    [referenceOf(model), model.name].some((text) => text.toLowerCase().includes(wantedText));
  const providers = new Map(snapshot.providers.map((provider) => [provider.id, provider]));
  return listModels(snapshot)
    .filter(
      (model) =>
        (wantedProvider === undefined || model.provider === wantedProvider) && matches(model),
    )
    .toSorted((a, b) => compare(a.provider, b.provider) || compare(a.id, b.id))
    .map((model) => {
      const common = {
        kind: model.kind,
        provider: redact(model.provider),
        id: redact(model.id),
        reference: redact(referenceOf(model)),
        name: redact(model.name),
        available: available.has(model),
      };
      if (model.kind === "virtual")
        return {
          ...common,
          statusLabel: "virtual",
          credentialStatus: null,
          configuration: null,
          contextWindow: null,
          maxOutputTokens: null,
          thinkingLevels: null,
          cost: null,
        };
      const provider = providers.get(model.provider);
      if (!provider) throw new Error("Physical model missing its provider");
      const { credentialStatus, credentialLabel, configuration } = provider;
      return {
        ...common,
        statusLabel: configuration.usable ? redact(credentialLabel) : "blocked (configuration)",
        credentialStatus: listedCredentialStatus(credentialStatus),
        configuration: {
          usable: configuration.usable,
          blockingProblemIds: configuration.blockingProblemIds.map(redact),
        },
        contextWindow: model.contextWindow ?? null,
        maxOutputTokens: model.maxOutputTokens ?? null,
        // The level names only: their values are what the provider takes on the wire.
        thinkingLevels: LEVEL_ORDER.filter((level) => model.thinkingLevels?.[level] !== undefined),
        cost: model.cost ?? null,
      };
    });
}

const JSON_SCHEMA_VERSION = 1;

export function modelsJson(
  models: readonly ListingRow[],
  problems: readonly ListingProblem[],
): string {
  return `${JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, models, problems }, null, 2)}\n`;
}

// Shows a control character as an escape. Dropping it would show another model's reference.
export const escapeControls = (text: string): string =>
  text.replace(
    CONTROL_CHARACTERS,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

const GAP = "  ";

export function modelsTable(models: readonly ListingRow[]): string {
  if (models.length === 0) return "";
  const rows = [
    ["MODEL", "NAME", "STATUS"],
    ...models.map(({ reference, name, statusLabel }) =>
      [reference, name, statusLabel].map(escapeControls),
    ),
  ];
  const widthOf = (column: number): number =>
    Math.max(...rows.map((cells) => Bun.stringWidth(cells[column] ?? "")));
  const widths = [widthOf(0), widthOf(1)];
  const lines = rows.map((cells) =>
    cells.map((cell, column) => padTo(cell, widths[column] ?? 0)).join(GAP),
  );
  return `${lines.join("\n")}\n`;
}
