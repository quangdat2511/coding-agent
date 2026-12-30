import { expect, test } from "bun:test";
import { allowAddedFields, inlineUnstableDefinitions } from "../generate-rpc-schema.ts";

test("added fields are allowed everywhere, and maps keep the type of their values", () => {
  expect(
    allowAddedFields({
      type: "object",
      additionalProperties: false,
      properties: {
        items: { type: "array", items: { type: "object", additionalProperties: false } },
        details: { type: "object", additionalProperties: { type: "string" } },
      },
    }),
  ).toEqual({
    type: "object",
    properties: {
      items: { type: "array", items: { type: "object" } },
      details: { type: "object", additionalProperties: { type: "string" } },
    },
  });
});

test("definitions named after source offsets are written where they are used", () => {
  expect(
    inlineUnstableDefinitions({
      $ref: "#/definitions/Started",
      definitions: {
        Started: { $ref: '#/definitions/Envelope<"started",structure-1-2>' },
        'Envelope<"started",structure-1-2>': {
          type: "object",
          properties: {
            task: { $ref: "#/definitions/Task" },
            by: { $ref: "#/definitions/Box<x>" },
          },
        },
        "Box<x>": { type: "string" },
        Task: { type: "string" },
      },
    }),
  ).toEqual({
    $ref: "#/definitions/Started",
    definitions: {
      Started: {
        type: "object",
        properties: { task: { $ref: "#/definitions/Task" }, by: { type: "string" } },
      },
      Task: { type: "string" },
    },
  });
});

test("a reference to a missing definition is an error", () => {
  expect(() =>
    inlineUnstableDefinitions({
      $ref: "#/definitions/A",
      definitions: { A: { $ref: "#/definitions/B<x>" } },
    }),
  ).toThrow("#/definitions/B<x>");
});
