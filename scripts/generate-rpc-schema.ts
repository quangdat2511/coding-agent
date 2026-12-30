import { join } from "node:path";
import {
  type BaseType,
  type ChainNodeParser,
  Context,
  createFormatter,
  createParser,
  createProgram,
  DEFAULT_CONFIG,
  derefType,
  MappedTypeNodeParser,
  SchemaGenerator,
  UnionType,
} from "ts-json-schema-generator";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const ROOT = join(import.meta.dir, "..");
const PACKAGE = join(ROOT, "packages", "coding-agent");
const RPC = join(PACKAGE, "src", "rpc");
const REF = "#/definitions/";

interface RpcSchemaFile {
  readonly file: string;
  readonly root: string;
  readonly otherTypes: readonly string[];
  readonly strict: boolean;
}

const FILES: readonly RpcSchemaFile[] = [
  {
    file: "program-messages.schema.json",
    root: "RpcRequest",
    otherTypes: [],
    strict: true,
  },
  {
    file: "agent-messages.schema.json",
    root: "RpcAgentMessage",
    otherTypes: ["RpcResults", "RpcRefusals"],
    strict: false,
  },
];

export function allowAddedFields(schema: Json): Json {
  if (Array.isArray(schema)) return schema.map(allowAddedFields);
  if (schema === null || typeof schema !== "object") return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key, value]) => !(key === "additionalProperties" && value === false))
      .map(([key, value]) => [key, allowAddedFields(value)]),
  );
}

// The generator names a generic type after source offsets, so its name changes with any edit.
const isStableName = (name: string): boolean => /^\w+$/.test(name);

export function inlineUnstableDefinitions(schema: JsonObject): JsonObject {
  const definitions = schema.definitions as { readonly [name: string]: JsonObject };
  const inline = (value: Json): Json => {
    if (Array.isArray(value)) return value.map(inline);
    if (value === null || typeof value !== "object") return value;
    const { $ref, ...rest } = value;
    if (typeof $ref !== "string") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, inline(item)]));
    }
    const name = $ref.slice(REF.length);
    if (isStableName(name)) return value;
    const definition = definitions[name];
    if (definition === undefined) throw new Error(`No definition for ${$ref}`);
    return { ...(inline(definition) as JsonObject), ...rest };
  };
  return {
    ...schema,
    definitions: Object.fromEntries(
      Object.entries(definitions)
        .filter(([name]) => isStableName(name))
        .map(([name, definition]) => [name, inline(definition)]),
    ),
  };
}

type MappedTypeNode = Parameters<MappedTypeNodeParser["createType"]>[0];

// The generator turns Readonly<A | B> into one object that requires the fields of both A and B.
class UnionMappedTypeNodeParser extends MappedTypeNodeParser {
  override createType(node: MappedTypeNode, context: Context): BaseType {
    const mapped = /^keyof (\w+)$/.exec(node.typeParameter.constraint?.getText() ?? "")?.[1];
    const argument = mapped === undefined ? undefined : context.getArgument(mapped);
    const union = argument === undefined ? undefined : derefType(argument);
    if (!(union instanceof UnionType)) return super.createType(node, context);
    const members = union.getFlattenedTypes(derefType).map((member) => {
      const memberContext = new Context(node);
      for (const parameter of context.getParameters()) {
        memberContext.pushParameter(parameter);
        memberContext.pushArgument(parameter === mapped ? member : context.getArgument(parameter));
      }
      return super.createType(node, memberContext);
    });
    return new UnionType(members);
  }
}

function generate({ root, otherTypes, strict }: RpcSchemaFile): Json {
  const config = {
    ...DEFAULT_CONFIG,
    path: join(RPC, "protocol.ts"),
    tsconfig: join(PACKAGE, "tsconfig.json"),
    type: [root, ...otherTypes],
    encodeRefs: false,
    skipTypeCheck: true,
  };
  const program = createProgram(config);
  const parser = createParser(program, config, (chain) => {
    chain.addNodeParser(new UnionMappedTypeNodeParser(chain as ChainNodeParser, false));
  });
  const generator = new SchemaGenerator(program, parser, createFormatter(config), config);
  const generated = generator.createSchema(config.type) as JsonObject;
  const schema = inlineUnstableDefinitions({ ...generated, $ref: `${REF}${root}` });
  return strict ? schema : allowAddedFields(schema);
}

async function format(json: string): Promise<string> {
  const biome = Bun.spawn(
    [process.execPath, "x", "biome", "format", "--stdin-file-path=schema.json"],
    { cwd: ROOT, stdin: new Blob([json]), stdout: "pipe", stderr: "inherit" },
  );
  const formatted = await new Response(biome.stdout).text();
  if ((await biome.exited) !== 0) throw new Error("Biome could not format the RPC schema.");
  return formatted;
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  await Promise.all(
    FILES.map(async (schemaFile) => {
      const path = join(RPC, schemaFile.file);
      const expected = await format(JSON.stringify(generate(schemaFile), null, 2));
      if (!check) {
        await Bun.write(path, expected);
        return;
      }
      const file = Bun.file(path);
      const committed = (await file.exists()) ? (await file.text()).replaceAll("\r\n", "\n") : "";
      if (committed !== expected) {
        console.error(`${schemaFile.file} is out of date. Run bun run update:rpc-schema.`);
        process.exitCode = 1;
      }
    }),
  );
}
