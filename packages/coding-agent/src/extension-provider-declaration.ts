import {
  CustomProviderConfigSchema,
  checkComposedModel,
  createCustomProvider,
} from "@coding-agent/ai";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ExtensionProviderValidation } from "./extensions/providers.ts";
import type { ExtensionProviderProblem } from "./extensions/public.ts";
import {
  ENV_VAR_NAME_RE,
  HTTP_HEADER_NAME_RE,
  isCustomProviderId,
  isHttpHeaderValue,
  mergeHeadersCaseInsensitively,
  parseHttpUrl,
  TRIMMED_NON_EMPTY_RE,
} from "./models-file.ts";

const { apiKey: _apiKey, ...declarationFields } = CustomProviderConfigSchema.properties;
const declarationSchema = Type.Object(
  { ...declarationFields, baseUrl: Type.String() },
  { additionalProperties: false },
);

// Copy data without invoking declaration getters or silently dropping extra fields.
function copyDeclaration(value: unknown, parents = new Set<object>()): unknown {
  if (value === null || typeof value !== "object") return value;
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (
    parents.has(value) ||
    (prototype !== null && prototype !== (array ? Array.prototype : Object.prototype))
  ) {
    throw new Error("Expected a data declaration");
  }
  parents.add(value);
  const entries = Object.entries(Object.getOwnPropertyDescriptors(value)).filter(
    ([key]) => !array || key !== "length",
  );
  if (
    Object.getOwnPropertySymbols(value).length > 0 ||
    (array &&
      (entries.length !== value.length || entries.some(([key], index) => key !== String(index)))) ||
    entries.some(([, descriptor]) => !descriptor.enumerable || !Object.hasOwn(descriptor, "value"))
  ) {
    throw new Error("Expected a data declaration");
  }
  const copied = entries.map(
    ([key, descriptor]) => [key, copyDeclaration(descriptor.value, parents)] as const,
  );
  parents.delete(value);
  return array ? copied.map(([, entry]) => entry) : Object.fromEntries(copied);
}

const invalid = (message: string, path?: string): ExtensionProviderProblem => ({
  code: "invalid_declaration",
  ...(path === undefined ? {} : { path }),
  message,
});

export function validateExtensionProvider(
  input: unknown,
  reserved: ReadonlySet<string>,
  credentialNames: ReadonlySet<string>,
): ExtensionProviderValidation {
  let data: unknown;
  try {
    data = copyDeclaration(input);
  } catch {
    return { problem: invalid("Provider declaration must contain plain data.") };
  }
  if (!Value.Check(declarationSchema, data)) {
    return {
      problem: invalid("Provider declaration does not match the supported fields and types."),
    };
  }
  const { id, baseUrl, apiKeyEnv, headers, models, ...metadata } = data;
  if (!isCustomProviderId(id)) {
    return {
      problem: invalid(
        "Provider id must contain 1–64 lowercase letters, digits, underscores or hyphens and start with a letter or digit.",
        "id",
      ),
    };
  }
  if (reserved.has(id)) {
    return {
      problem: {
        code: "reserved_provider_id",
        path: "id",
        message: "Provider id is reserved by the built-in catalog or Models File.",
      },
    };
  }
  const endpoint = parseHttpUrl(baseUrl);
  if (endpoint === undefined) {
    return { problem: invalid("Base URL must be an HTTP(S) URL.", "baseUrl") };
  }
  if (metadata.name?.trim() === "") {
    return { problem: invalid("Provider name must be non-empty.", "name") };
  }
  if (
    headers !== undefined &&
    Object.entries(headers).some(
      ([name, value]) =>
        !HTTP_HEADER_NAME_RE.test(name) || typeof value !== "string" || !isHttpHeaderValue(value),
    )
  ) {
    return {
      problem: invalid(
        "Headers must contain valid HTTP names and literal string values.",
        "headers",
      ),
    };
  }
  if (
    apiKeyEnv !== undefined &&
    (!ENV_VAR_NAME_RE.test(apiKeyEnv) || !credentialNames.has(apiKeyEnv))
  ) {
    return {
      problem: {
        code: "credential_not_snapshotted",
        path: "apiKeyEnv",
        message: "Credential name was not captured in the startup snapshot.",
      },
    };
  }
  const modelIds = new Set<string>();
  for (const [index, model] of models.entries()) {
    const path = `models[${index}]`;
    if (!TRIMMED_NON_EMPTY_RE.test(model.id) || modelIds.has(model.id)) {
      return {
        problem: invalid("Model id must be a unique non-empty trimmed string.", `${path}.id`),
      };
    }
    if (model.name?.trim() === "") {
      return { problem: invalid("Model name must be non-empty.", `${path}.name`) };
    }
    if (
      Object.values(model.thinkingLevels ?? {}).some((level) => !TRIMMED_NON_EMPTY_RE.test(level))
    ) {
      return {
        problem: invalid(
          "Thinking level values must be non-empty trimmed strings.",
          `${path}.thinkingLevels`,
        ),
      };
    }
    const check = checkComposedModel(model);
    if (!check.ok) {
      const problem = check.problems[0];
      return {
        problem: invalid(
          "Model metadata has inconsistent limits or thinking levels.",
          problem === undefined ? path : `${path}.${problem.field[0]}`,
        ),
      };
    }
    modelIds.add(model.id);
  }
  const provider = createCustomProvider({
    ...metadata,
    id,
    baseUrl: endpoint,
    models,
    ...(headers === undefined
      ? {}
      : { headers: mergeHeadersCaseInsensitively(undefined, headers) }),
  });
  return { value: { provider, ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }) } };
}
