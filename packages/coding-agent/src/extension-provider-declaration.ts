import {
  CustomProviderConfigSchema,
  checkComposedModel,
  createCustomProvider,
  type ThinkingLevel,
} from "@coding-agent/ai";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ExtensionProviderValidation } from "./extensions/providers.ts";
import {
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
const THINKING_LEVEL_SET = new Set<string>([
  "off",
  "low",
  "medium",
  "high",
  "max",
] satisfies readonly ThinkingLevel[]);

function formatPointerPath(pointer: string): string | undefined {
  if (pointer === "" || pointer === "/") return undefined;
  const segments = pointer.slice(1).split("/");
  if (segments[0] === "headers") return "headers";
  // Never echo arbitrary keys inside thinkingLevels when propertyNames validation fails.
  if (
    segments[0] === "models" &&
    segments[2] === "thinkingLevels" &&
    segments.length > 3 &&
    (segments[3] === undefined || !THINKING_LEVEL_SET.has(segments[3]))
  ) {
    return `models[${segments[1]}].thinkingLevels`;
  }
  let path = "";
  for (const segment of segments) {
    if (/^\d+$/.test(segment)) {
      path += `[${segment}]`;
    } else {
      path = path === "" ? segment : `${path}.${segment}`;
    }
  }
  return path || undefined;
}

function schemaErrorPath(data: unknown): string | undefined {
  for (const error of Value.Errors(declarationSchema, data)) {
    // Skip TypeBox's per-unknown-key child error so unknown property names are never echoed.
    if (error.keyword === "boolean" && error.schemaPath.endsWith("/additionalProperties")) {
      continue;
    }
    return formatPointerPath(error.instancePath);
  }
  return undefined;
}

// Copy data without invoking declaration getters or silently dropping extra fields.
export function copyDeclaration(value: unknown, parents = new Set<object>()): unknown {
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

export const invalidDeclaration = (message: string, path?: string) =>
  ({
    code: "invalid_declaration",
    ...(path === undefined ? {} : { path }),
    message,
  }) as const;

export const INVALID_PROVIDER_ID_MESSAGE =
  "Provider id must contain 1–64 lowercase letters, digits, underscores or hyphens and start with a letter or digit.";

export const reservedProviderId = (path: string) =>
  ({
    code: "reserved_provider_id",
    path,
    message: "Provider id is reserved by the built-in catalog or Models File.",
  }) as const;

export function validateExtensionProvider(
  input: unknown,
  reserved: ReadonlySet<string>,
  credentialNames: ReadonlySet<string>,
): ExtensionProviderValidation {
  let data: unknown;
  try {
    data = copyDeclaration(input);
  } catch {
    return { problem: invalidDeclaration("Provider declaration must contain plain data.") };
  }
  if (!Value.Check(declarationSchema, data)) {
    return {
      problem: invalidDeclaration(
        "Provider declaration does not match the supported fields and types.",
        schemaErrorPath(data),
      ),
    };
  }
  const { id, baseUrl, apiKeyEnv, headers, models, ...metadata } = data;
  if (!isCustomProviderId(id)) {
    return {
      problem: invalidDeclaration(INVALID_PROVIDER_ID_MESSAGE, "id"),
    };
  }
  if (reserved.has(id)) {
    return { problem: reservedProviderId("id") };
  }
  const endpoint = parseHttpUrl(baseUrl);
  if (endpoint === undefined) {
    return { problem: invalidDeclaration("Base URL must be an HTTP(S) URL.", "baseUrl") };
  }
  if (metadata.name?.trim() === "") {
    return { problem: invalidDeclaration("Provider name must be non-empty.", "name") };
  }
  if (
    headers !== undefined &&
    Object.entries(headers).some(
      ([name, value]) =>
        !HTTP_HEADER_NAME_RE.test(name) || typeof value !== "string" || !isHttpHeaderValue(value),
    )
  ) {
    return {
      problem: invalidDeclaration(
        "Headers must contain valid HTTP names and literal string values.",
        "headers",
      ),
    };
  }
  if (apiKeyEnv !== undefined && !credentialNames.has(apiKeyEnv)) {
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
        problem: invalidDeclaration(
          "Model id must be a unique non-empty trimmed string.",
          `${path}.id`,
        ),
      };
    }
    if (model.name?.trim() === "") {
      return { problem: invalidDeclaration("Model name must be non-empty.", `${path}.name`) };
    }
    if (
      Object.values(model.thinkingLevels ?? {}).some((level) => !TRIMMED_NON_EMPTY_RE.test(level))
    ) {
      return {
        problem: invalidDeclaration(
          "Thinking level values must be non-empty trimmed strings.",
          `${path}.thinkingLevels`,
        ),
      };
    }
    const check = checkComposedModel(model);
    if (!check.ok) {
      const problem = check.problems[0];
      return {
        problem: invalidDeclaration(
          "Model metadata has inconsistent limits or thinking levels.",
          problem === undefined ? path : `${path}.${problem.field.join(".")}`,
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
  return {
    value: { kind: "physical", provider, ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }) },
  };
}
