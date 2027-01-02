import { describe, expect, it } from "bun:test";
import { readRequest } from "../../src/rpc/requests.ts";

const problemOf = (method: string, params: unknown): string | undefined => {
  const read = readRequest({ text: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return "error" in read ? read.error.message : undefined;
};

describe("the field that a refused request names", () => {
  it.each([
    [{ runId: 4711 }, 'The field "params.runId" has a wrong value.'],
    [{ commandId: 4711 }, 'The field "params.commandId" has a wrong value.'],
    [{ runId: "r", force: "x" }, 'The field "params.force" is unknown.'],
    [{ commandId: "c", force: "x" }, 'The field "params.force" is unknown.'],
    [{ force: "x" }, 'The field "params.force" is unknown.'],
    [{ runId: "r", commandId: "c" }, 'The field "params" has a wrong value.'],
    ["x", 'The field "params" has a wrong value.'],
    [{}, undefined],
    [{ runId: "r" }, undefined],
    [{ commandId: "c" }, undefined],
  ])("is right for run.cancel with %j", (params, problem) => {
    expect(problemOf("run.cancel", params)).toBe(problem);
  });

  it("is the field itself when its value may have several types", () => {
    const problem = 'The field "params.level" has a wrong value.';
    expect(problemOf("thinking.set", { level: 123 })).toBe(problem);
  });
});
