import { expect, it } from "bun:test";
import { join } from "node:path";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./support/process.ts";

it("terminateAll closes the grandchild's inherited pipe too", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const result = await runProcess(
      [...bunLikeShebang, join(import.meta.dir, "support/child-tree.ts")],
      { cwd, env: { CODING_AGENT_HOME: cwd } },
    );
    expect(result).toMatchObject({ exitCode: 0, stderr: "", stdout: "closed\n" });
  });
}, 10000);
