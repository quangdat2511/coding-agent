import {
  copyDeclaration,
  INVALID_PROVIDER_ID_MESSAGE,
  invalidDeclaration,
  reservedProviderId,
} from "./extension-provider-declaration.ts";
import type {
  ExtensionVirtualModelsValidation,
  ValidatedExtensionVirtualModel,
} from "./extensions/providers.ts";
import { isCustomProviderId, TRIMMED_NON_EMPTY_RE } from "./models-file.ts";

type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const hasOnly = (fields: Fields, known: readonly string[]): boolean =>
  Object.keys(fields).every((name) => known.includes(name));

const refused = (message: string, path?: string) => ({
  problem: invalidDeclaration(message, path),
});

// Checks the declaration of one group of Virtual Models (ADR 0011 §7.2). A problem names a field
// path and never repeats a declared value, which can be a credential in the wrong place.
export function validateExtensionVirtualModels(
  input: unknown,
  reserved: ReadonlySet<string>,
): ExtensionVirtualModelsValidation {
  let data: unknown;
  try {
    data = copyDeclaration(input);
  } catch {
    return refused("Virtual Models declaration must contain plain data and route functions.");
  }
  if (!isFields(data) || !hasOnly(data, ["provider", "models"])) {
    return refused("Virtual Models declaration takes only provider and models.");
  }
  const { provider, models } = data;
  if (typeof provider !== "string" || !isCustomProviderId(provider)) {
    return refused(INVALID_PROVIDER_ID_MESSAGE, "provider");
  }
  if (reserved.has(provider)) return { problem: reservedProviderId("provider") };
  if (!Array.isArray(models) || models.length === 0) {
    return refused("Virtual Models declaration must have at least one model.", "models");
  }
  const validated = new Map<string, ValidatedExtensionVirtualModel>();
  for (const [index, model] of (models as readonly unknown[]).entries()) {
    const path = `models[${index}]`;
    if (!isFields(model) || !hasOnly(model, ["id", "name", "route"])) {
      return refused("A Virtual Model takes only id, name and route.", path);
    }
    const { id, name = id, route } = model;
    if (typeof id !== "string" || !TRIMMED_NON_EMPTY_RE.test(id) || validated.has(id)) {
      return refused("Model id must be a unique non-empty trimmed string.", `${path}.id`);
    }
    if (typeof name !== "string" || name.trim() === "") {
      return refused("Model name must be non-empty.", `${path}.name`);
    }
    if (typeof route !== "function") {
      return refused("A Virtual Model must have a route function.", `${path}.route`);
    }
    validated.set(id, {
      id,
      name,
      route: route as ValidatedExtensionVirtualModel["route"],
    });
  }
  return { value: { kind: "virtual", provider, models: [...validated.values()] } };
}
