import { expect, it } from "bun:test";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { bunLikeShebang, withTemporaryDirectory } from "./support/process.ts";

it("terminateAll closes the grandchild's inherited pipe too", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const children = createConfiguredChildLauncher();
    if (!children.ok) throw new Error(children.message);
    const grandchild = [
      ...bunLikeShebang,
      "-e",
      'console.log("ready"); setTimeout(() => {}, 15000)',
    ];
    const child = children.launcher.launch(
      [
        ...bunLikeShebang,
        "-e",
        `await Bun.spawn(${JSON.stringify(grandchild)}, {env:{},stdout:"inherit"}).exited`,
      ],
      { cwd, detached: process.platform !== "win32" },
    );
    try {
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
      children.launcher.terminateAll();
      children.launcher.terminateAll();
      await child.exited;
      expect((await reader.read()).done).toBe(true);
    } finally {
      child.kill();
    }
  });
}, 10000);
