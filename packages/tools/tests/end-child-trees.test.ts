import { describe, expect, it } from "bun:test";
import { endWindowsTrees } from "../src/child-process.ts";
import { createChildProcessLauncher } from "../src/index.ts";

describe("ending every child at once", () => {
  const children = (killed: number[]) =>
    [11, 22, 33].map((pid) => ({ pid, kill: () => void killed.push(pid) }));

  it("gives all Windows trees to one taskkill, so that its limit holds for them together", () => {
    const killed: number[] = [];
    const calls: { command: readonly string[]; timeout: number }[] = [];
    endWindowsTrees(children(killed), {}, (command, { timeout }) => {
      calls.push({ command: command.slice(1), timeout });
      return { success: true };
    });
    expect(calls).toEqual([
      { command: ["/T", "/F", "/PID", "11", "/PID", "22", "/PID", "33"], timeout: 5_000 },
    ]);
    expect(killed).toEqual([]);
  });

  it.each([
    { why: "times out or fails", run: () => ({ success: false }) },
    {
      why: "does not start",
      run: () => {
        throw new Error("no taskkill");
      },
    },
  ])("ends each Windows child itself when taskkill $why", ({ run }) => {
    const killed: number[] = [];
    endWindowsTrees(children(killed), {}, run);
    expect(killed).toEqual([11, 22, 33]);
  });

  it("leaves nothing of three trees that hang", async () => {
    const configured = createChildProcessLauncher(["CDA68_PROVIDER_KEY"]);
    if (!configured.ok) throw new Error(configured.message);
    const { launcher } = configured;
    const hangs = "setTimeout(() => {}, 60_000);";
    const tree = `
      const grandchild = Bun.spawn([process.execPath, "--no-env-file", "-e", ${JSON.stringify(hangs)}]);
      console.log(grandchild.pid);
      ${hangs}`;
    const pids: number[] = [];
    const alive = () =>
      pids.filter((pid) => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      });
    try {
      const started = [1, 2, 3].map(() =>
        launcher.launch([process.execPath, "--no-env-file", "-e", tree], {
          detached: process.platform !== "win32",
        }),
      );
      for (const child of started) {
        const { value } = await child.stdout.getReader().read();
        pids.push(child.pid, Number(new TextDecoder().decode(value)));
      }
      expect(alive()).toEqual(pids);

      launcher.terminateAll();
      for (const end = Date.now() + 10_000; alive().length > 0 && Date.now() < end; ) {
        await Bun.sleep(25);
      }
      expect(alive()).toEqual([]);
    } finally {
      for (const pid of alive()) process.kill(pid, "SIGKILL");
    }
  }, 30_000);
});
