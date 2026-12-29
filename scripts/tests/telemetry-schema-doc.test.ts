import { expect, test } from "bun:test";
import { renderTelemetrySchema } from "../generate-telemetry-schema-doc.ts";

test("the checked-in telemetry catalog documents all nine spans", async () => {
  const doc = renderTelemetrySchema();
  expect(doc.match(/^## coding_agent\./gm)).toHaveLength(9);
  expect(doc).toContain("transport.retry");
  expect(doc).not.toContain("\r");
  expect(
    (await Bun.file(new URL("../../docs/telemetry-schema.md", import.meta.url)).text()).replaceAll(
      "\r\n",
      "\n",
    ),
  ).toBe(doc);
});
