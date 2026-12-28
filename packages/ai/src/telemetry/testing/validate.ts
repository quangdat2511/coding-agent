import type { AttributeValue } from "../contract.ts";
import type { RecordedTelemetrySpan } from "../memory.ts";
import type {
  TelemetryAttributeDefinition,
  TelemetrySchemaDefinition,
  TelemetrySpanDefinition,
  TelemetryStartAttributeDefinition,
} from "../schema.ts";

export interface TelemetrySchemaViolation {
  readonly spanName: string;
  readonly spanId?: number;
  readonly message: string;
}

function matches(value: AttributeValue, definition: TelemetryAttributeDefinition): boolean {
  const array = definition.type.endsWith("[]");
  if (Array.isArray(value) !== array) return false;
  const type = array ? definition.type.slice(0, -2) : definition.type;
  const choices: readonly AttributeValue[] | undefined =
    "elementValues" in definition
      ? definition.elementValues
      : "values" in definition
        ? definition.values
        : undefined;
  for (const item of Array.isArray(value) ? value : [value]) {
    if (
      typeof item !== type ||
      (type === "number" && !Number.isFinite(item)) ||
      (choices && !choices.includes(item))
    )
      return false;
  }
  return true;
}

function validateAttributes(
  report: (message: string) => void,
  attributes: RecordedTelemetrySpan["attributes"],
  start: Readonly<Record<string, TelemetryStartAttributeDefinition>>,
  end: TelemetrySpanDefinition["endAttributes"] = {},
) {
  for (const [key, field] of Object.entries(start)) {
    if (field.required && !Object.hasOwn(attributes, key))
      report(`Missing required attribute ${key}`);
  }
  for (const [key, value] of Object.entries(attributes)) {
    const definition = Object.hasOwn(start, key)
      ? start[key]
      : Object.hasOwn(end, key)
        ? end[key]
        : undefined;
    if (!definition) report(`Undeclared attribute ${key}`);
    else if (!matches(value, definition)) report(`Invalid attribute ${key}`);
  }
}

export function validateRecordedSpans(
  spans: readonly RecordedTelemetrySpan[],
  schemas: readonly TelemetrySchemaDefinition[],
): readonly TelemetrySchemaViolation[] {
  const violations: TelemetrySchemaViolation[] = [];
  const definitions = new Map<string, TelemetrySpanDefinition>();
  for (const schema of schemas) {
    for (const [spanName, definition] of Object.entries(schema.spans)) {
      if (definitions.has(spanName))
        violations.push({ spanName, message: "Duplicate span definition" });
      else definitions.set(spanName, definition);
    }
  }
  const names = new Map(spans.map((span) => [span.id, span.name]));
  for (const span of spans) {
    const report = (message: string) => {
      violations.push({ spanName: span.name, spanId: span.id, message });
    };
    if (span.settled !== true) report("Unsettled span");
    const definition = definitions.get(span.name);
    if (!definition) {
      report("Unknown span");
      continue;
    }
    const { parents, startAttributes, endAttributes, events } = definition;
    if (parents.kind === "root_or_external" && span.parentId !== null)
      report("Expected root or external parent");
    if (parents.kind === "spans") {
      const parent = span.parentId === null ? undefined : names.get(span.parentId);
      if (parent === undefined || !parents.spans.includes(parent))
        report("Missing or disallowed parent");
    }
    validateAttributes(report, span.attributes, startAttributes, endAttributes);
    for (const event of span.events) {
      const declaration =
        events && Object.hasOwn(events, event.name) ? events[event.name] : undefined;
      if (!declaration) report(`Undeclared event ${event.name}`);
      else
        validateAttributes(
          (message) => report(`${event.name}: ${message}`),
          event.attributes,
          declaration.attributes,
        );
    }
  }
  return violations;
}

export function assertRecordedSpansMatchSchemas(
  spans: readonly RecordedTelemetrySpan[],
  schemas: readonly TelemetrySchemaDefinition[],
): void {
  const violations = validateRecordedSpans(spans, schemas);
  if (violations.length)
    throw new Error(
      violations.map((v) => `${v.spanName} ${v.spanId ?? ""}: ${v.message}`).join("\n"),
    );
}
