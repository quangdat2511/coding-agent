import { expect, it } from "bun:test";
import { join } from "node:path";
import { runProcess } from "./support/process.ts";

const PROBE = "timed-out-provider-probe.ts";

it("keeps the provider of a test that timed out away from the tests after it", async () => {
  const { exitCode, stderr } = await runProcess([process.execPath, "test", `./${PROBE}`], {
    cwd: join(import.meta.dir, "support"),
  });
  const failed = stderr.split("\n").filter((line) => line.startsWith("(fail)"));
  expect(failed).toEqual([
    expect.stringContaining("(fail) times out while its provider is replaced"),
  ]);
  expect(stderr).toContain("this test timed out after 50ms");
  expect(stderr).toContain(" 3 pass");
  expect(exitCode).toBe(1);
});
