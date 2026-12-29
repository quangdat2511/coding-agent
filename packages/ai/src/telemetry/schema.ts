import type {
  AttributeValue,
  SpanAttributes,
  TelemetryContext,
  TelemetrySpan,
} from "./contract.ts";

interface Scalars {
  string: string;
  number: number;
  boolean: boolean;
}
type Scalar = keyof Scalars;
export type TelemetryAttributeType = Scalar | `${Scalar}[]`;
export interface TelemetryAttributeMetadata {
  readonly description: string;
  readonly cardinality?: "low" | "high";
  readonly sensitive?: boolean;
  readonly examples?: readonly AttributeValue[];
}
export type TelemetryAttributeDefinition = TelemetryAttributeMetadata &
  {
    [K in Scalar]:
      | { readonly type: K; readonly values?: readonly Scalars[K][] }
      | { readonly type: `${K}[]`; readonly elementValues?: readonly Scalars[K][] };
  }[Scalar];
export type TelemetryStartAttributeDefinition = TelemetryAttributeDefinition & {
  readonly required: boolean;
};
export type TelemetryEventAttributeDefinition = TelemetryStartAttributeDefinition;
type Fields = Readonly<Record<string, TelemetryAttributeDefinition>>;
export interface TelemetryEventDefinition {
  readonly description: string;
  readonly attributes: Readonly<Record<string, TelemetryEventAttributeDefinition>>;
}
export type TelemetryParentDefinition =
  | { readonly kind: "any" | "root_or_external" }
  | { readonly kind: "spans"; readonly spans: readonly string[] };
export interface TelemetrySpanDefinition {
  readonly description: string;
  readonly parents: TelemetryParentDefinition;
  readonly startAttributes: Readonly<Record<string, TelemetryStartAttributeDefinition>>;
  readonly endAttributes: Readonly<
    Record<string, TelemetryAttributeDefinition & { readonly required?: never }>
  >;
  readonly events?: Readonly<Record<string, TelemetryEventDefinition>>;
  readonly status: { readonly default: "ok"; readonly errorWhen: string };
}
export interface TelemetrySchemaDefinition {
  readonly version: number;
  readonly spans: Readonly<Record<string, TelemetrySpanDefinition>>;
}
export function defineTelemetrySchema<const S extends TelemetrySchemaDefinition>(schema: S): S {
  return schema;
}

type FieldValue<D extends TelemetryAttributeDefinition> = D extends { values: readonly (infer V)[] }
  ? V
  : D extends { elementValues: readonly (infer V)[] }
    ? readonly V[]
    : D["type"] extends keyof Scalars
      ? Scalars[D["type"]]
      : D["type"] extends `${infer K extends Scalar}[]`
        ? readonly Scalars[K][]
        : never;
export type TelemetryAttributes<F extends Fields> = {
  [K in keyof F as F[K] extends { required: true } ? K : never]: FieldValue<F[K]>;
} & {
  [K in keyof F as F[K] extends { required: true } ? never : K]?: FieldValue<F[K]>;
};
type KeysOfUnion<T> = T extends unknown ? keyof T : never;
export type ExactTelemetryAttributes<Allowed, Actual extends Allowed> = Actual &
  Record<Exclude<KeysOfUnion<Actual>, keyof Allowed>, never>;
type UnionToIntersection<U> = (U extends unknown ? (item: U) => void : never) extends (
  item: infer I,
) => void
  ? I
  : never;

type EventWriter<Events extends Readonly<Record<string, TelemetryEventDefinition>>> =
  UnionToIntersection<
    {
      [K in keyof Events]: <const A extends TelemetryAttributes<Events[K]["attributes"]>>(
        name: K,
        ...args: Record<never, never> extends TelemetryAttributes<Events[K]["attributes"]>
          ? [attributes?: ExactTelemetryAttributes<TelemetryAttributes<Events[K]["attributes"]>, A>]
          : [attributes: ExactTelemetryAttributes<TelemetryAttributes<Events[K]["attributes"]>, A>]
      ) => void;
    }[keyof Events]
  >;
export type SchemaTelemetrySpan<S extends TelemetrySpanDefinition> = Omit<
  TelemetrySpan,
  "setAttributes" | "addEvent"
> & {
  setAttributes<const A extends TelemetryAttributes<S["endAttributes"]>>(
    attributes: ExactTelemetryAttributes<TelemetryAttributes<S["endAttributes"]>, A>,
  ): void;
  addEvent: EventWriter<NonNullable<S["events"]>>;
};

type Schemas = readonly TelemetrySchemaDefinition[];
// Carry the names seen so far through the tuple before intersecting overloads.
export type UniqueTelemetrySchemas<
  S extends Schemas,
  Seen extends PropertyKey = never,
> = S extends readonly [infer Head extends TelemetrySchemaDefinition, ...infer Tail extends Schemas]
  ? keyof Head["spans"] & Seen extends never
    ? UniqueTelemetrySchemas<Tail, Seen | keyof Head["spans"]> extends never
      ? never
      : S
    : never
  : S;

type Starter<S extends TelemetrySchemaDefinition> = S extends unknown
  ? {
      [K in keyof S["spans"]]: <
        T,
        const A extends TelemetryAttributes<S["spans"][K]["startAttributes"]>,
      >(
        name: K,
        attributes: ExactTelemetryAttributes<
          TelemetryAttributes<S["spans"][K]["startAttributes"]>,
          A
        >,
        callback: (span: SchemaTelemetrySpan<S["spans"][K]>) => T | Promise<T>,
      ) => Promise<T>;
    }[keyof S["spans"]]
  : never;
export type TypedSpanStarter<S extends Schemas> = UnionToIntersection<Starter<S[number]>>;
export function createTypedSpanStarter<const S extends Schemas>(
  context: TelemetryContext,
  _schemas: S & UniqueTelemetrySchemas<S>,
): TypedSpanStarter<S> {
  const start = <T>(
    name: string,
    attributes: SpanAttributes,
    callback: (span: TelemetrySpan) => T | Promise<T>,
  ) => context.startSpan({ name, attributes }, callback);
  return start as TypedSpanStarter<S>;
}
