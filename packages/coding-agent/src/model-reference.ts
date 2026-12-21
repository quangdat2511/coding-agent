interface InventoryModel {
  readonly provider: string;
  readonly id: string;
  readonly name: string;
}

interface ModelInventory<Model extends InventoryModel> {
  readonly providers: readonly string[];
  readonly models: readonly Model[];
}

type Resolution<Model extends InventoryModel> =
  | { readonly ok: true; readonly model: Model }
  | {
      readonly ok: false;
      readonly code: "unknown_provider" | "unknown_model" | "ambiguous";
      readonly field: "--model" | "--provider";
      // Quotes the given text, so only a message about a command line flag may use it.
      readonly message: string;
    };

export function hasModelReferenceSyntax(text: string): boolean {
  return text !== "" && text.trim() === text && !text.startsWith("/") && !text.endsWith("/");
}

const referenceOf = ({ provider, id }: InventoryModel): string => `${provider}/${id}`;

const compareReferences = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// Suggestions use Levenshtein distance. Stop once a row cannot reach the two-edit limit.
export function editDistanceWithinTwo(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 2) return false;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let row = 1; row <= a.length; row++) {
    const current = [row];
    let minimum = row;
    for (let column = 1; column <= b.length; column++) {
      const distance = Math.min(
        (previous[column] ?? Infinity) + 1,
        (current[column - 1] ?? Infinity) + 1,
        (previous[column - 1] ?? Infinity) + (a[row - 1] === b[column - 1] ? 0 : 1),
      );
      current.push(distance);
      minimum = Math.min(minimum, distance);
    }
    if (minimum > 2) return false;
    previous = current;
  }
  return (previous[b.length] ?? Infinity) <= 2;
}

const foldCaseAndDots = (id: string): string => id.toLowerCase().replaceAll(".", "-");

function suggestionsFor(
  models: readonly InventoryModel[],
  text: string,
  id: string,
  provider: string | undefined,
): string[] {
  const foldedId = foldCaseAndDots(id);
  const lowerId = id.toLowerCase();
  function rank(model: InventoryModel): number {
    if (model.provider !== provider && model.id === text) return 0;
    if (model.provider !== provider && model.id === id) return 1;
    if (foldCaseAndDots(model.id) === foldedId) return 2;
    if (model.id.toLowerCase().includes(lowerId) || model.name.toLowerCase().includes(lowerId)) {
      return 3;
    }
    return editDistanceWithinTwo(id, model.id) ? 4 : Infinity;
  }
  return models
    .map((model) => ({ reference: referenceOf(model), rank: rank(model) }))
    .filter(({ rank }) => Number.isFinite(rank))
    .sort((a, b) => a.rank - b.rank || compareReferences(a.reference, b.reference))
    .slice(0, 3)
    .map(({ reference }) => reference);
}

export function suggestModelsWithinProvider(
  models: readonly InventoryModel[],
  provider: string,
  id: string,
): string[] {
  const providerModels = models.filter((model) => model.provider === provider);
  const foldedId = foldCaseAndDots(id);
  const lowerId = id.toLowerCase();
  function rank(model: InventoryModel): number {
    if (foldCaseAndDots(model.id) === foldedId) return 2;
    if (model.id.toLowerCase().includes(lowerId) || model.name.toLowerCase().includes(lowerId)) {
      return 3;
    }
    return editDistanceWithinTwo(id, model.id) ? 4 : Infinity;
  }
  return providerModels
    .map((model) => ({ id: model.id, rank: rank(model) }))
    .filter(({ rank }) => Number.isFinite(rank))
    .sort((a, b) => a.rank - b.rank || compareReferences(a.id, b.id))
    .slice(0, 3)
    .map(({ id: modelId }) => modelId);
}

// Splits an explicit or `<provider>/<model-id>` provider prefix against a known provider list.
export function providerOfModelReference(
  text: string,
  knownProviders: readonly string[],
  explicitProvider?: string,
): string | undefined {
  if (explicitProvider !== undefined) return explicitProvider;
  const slash = text.indexOf("/");
  const prefix = slash < 0 ? undefined : text.slice(0, slash);
  return prefix !== undefined && knownProviders.includes(prefix) ? prefix : undefined;
}

// The inventory includes every known model. Callers check credentials only after resolution.
export function resolveModelReference<Model extends InventoryModel>(
  inventory: ModelInventory<Model>,
  text: string,
  explicitProvider?: string,
): Resolution<Model> {
  const { providers, models } = inventory;
  if (explicitProvider !== undefined && !providers.includes(explicitProvider)) {
    return {
      ok: false,
      code: "unknown_provider",
      field: "--provider",
      message: `--provider ${JSON.stringify(explicitProvider)} is not a known provider`,
    };
  }

  const provider = providerOfModelReference(text, providers, explicitProvider);
  const prefixed = explicitProvider === undefined && provider !== undefined;
  const id = prefixed ? text.slice(provider.length + 1) : text;
  const matches = models.filter(
    (model) => model.id === id && (provider === undefined || model.provider === provider),
  );
  const model = matches[0];
  const subject = `--model ${JSON.stringify(text)}`;
  if (matches.length > 1) {
    const candidates = matches.map(referenceOf).sort(compareReferences).join(", ");
    return {
      ok: false,
      code: "ambiguous",
      field: "--model",
      message: `${subject} names more than one model: ${candidates}. Write it as <provider>/<model-id>`,
    };
  }
  if (model !== undefined) return { ok: true, model };

  const suggested = suggestionsFor(models, text, id, provider);
  const hint = suggested.length === 0 ? "" : `; did you mean ${suggested.join(" or ")}?`;
  const kind = provider === undefined ? "model" : `${provider} model`;
  return {
    ok: false,
    code: "unknown_model",
    field: "--model",
    message: `${subject} is not a known ${kind}${hint}`,
  };
}
