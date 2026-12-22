import { expect, it } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { bunLikeShebang, withTemporaryDirectory } from "./support/process.ts";

const writer = join(import.meta.dir, "support", "write-credentials.ts");
const ROUNDS = 8;

// Two real processes sign their own provider in and out at once. A write that did not read the file
// again under the lock would drop the other one's login.
it("keeps the logins of two processes that change the file at once", async () => {
  await withTemporaryDirectory(async (home) => {
    const children = ["openrouter", "xai"].map((provider) =>
      Bun.spawn([...bunLikeShebang, writer, home, provider, String(ROUNDS)], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      }),
    );
    try {
      const outputs = children.map(async (child) => {
        const reader = child.stdout.getReader();
        const decoder = new TextDecoder();
        let text = decoder.decode((await reader.read()).value);
        expect(text.trim()).toBe("ready");
        return {
          go: () => {
            child.stdin.write("go\n");
            child.stdin.end();
          },
          rest: async () => {
            text = "";
            for (;;) {
              const { value, done } = await reader.read();
              if (done) return text.trim();
              text += decoder.decode(value, { stream: true });
            }
          },
        };
      });
      const ready = await Promise.all(outputs);
      for (const child of ready) child.go();
      expect(await Promise.all(ready.map((child) => child.rest()))).toEqual(["[]", "[]"]);
      const { logins } = JSON.parse(await readFile(join(home, "credentials.json"), "utf8"));
      expect(logins.openrouter.access).toBe(`synthetic-openrouter-${ROUNDS - 1}`);
      expect(logins.xai.access).toBe(`synthetic-xai-${ROUNDS - 1}`);
      expect(await readdir(home)).toEqual(["credentials.json"]);
    } finally {
      for (const child of children) child.kill();
      await Promise.all(children.map((child) => child.exited));
    }
  });
}, 30_000);
