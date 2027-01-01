import { expect, it } from "bun:test";
import { join } from "node:path";
import programMessages from "../../src/rpc/program-messages.schema.json";

const page = Bun.file(join(import.meta.dir, "../../docs/rpc.md"));

it("lists every method of the protocol in docs/rpc.md", async () => {
  const methods = programMessages.definitions.RpcRequest.anyOf.map(
    ({ properties }) => properties.method.const,
  );
  const text = await page.text();
  expect(methods).toContain("initialize");
  expect(methods.filter((method) => !text.includes(`\n| \`${method}\` |`))).toEqual([]);
});
