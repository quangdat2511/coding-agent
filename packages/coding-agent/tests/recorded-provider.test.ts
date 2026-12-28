import { expect, it } from "bun:test";
import { join } from "node:path";
import { startProcess } from "./support/process.ts";

const PROBE = "timed-out-provider-probe.ts";
// The probe takes well under a second. One that hangs is ended before this test times out, so that
// the failure shows what the probe printed.
const PROBE_LIMIT_MS = 20_000;

it("keeps the provider of a test that timed out away from the tests after it", async () => {
  const probe = startProcess([process.execPath, "test", `./${PROBE}`], {
    cwd: join(import.meta.dir, "support"),
  });
  const limit = setTimeout(() => probe.signal("SIGKILL"), PROBE_LIMIT_MS);
  const { exitCode, stderr } = await probe.finished.finally(() => clearTimeout(limit));

  expect(stderr).toContain(" 3 pass");
  expect(stderr).toContain(" 1 fail");
  expect(stderr).toContain("(fail) times out while its provider is replaced");
  expect(stderr).toContain("this test timed out after 50ms");
  expect(exitCode).toBe(1);
}, 30_000);
