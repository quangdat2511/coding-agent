import { expect, it } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bunLikeShebang, withTemporaryDirectory } from "./support/process.ts";

const writer = join(import.meta.dir, "support", "write-trace-spans.ts");
const NAMES = ["a", "b", "c", "d", "e", "f"];
const ROUNDS = 50;

// Each process sees that the last line has no end. If each one ended it, the file would get blank
// lines, which are not JSON.
it("keeps one JSON value on each line when processes meet a last line without its end", async () => {
  await withTemporaryDirectory(async (home) => {
    const meeting = join(home, "meeting");
    await writeFile(meeting, "");
    const paths = Array.from({ length: ROUNDS }, (_, round) => join(home, `trace-${round}.jsonl`));
    for (const path of paths) await writeFile(path, '{"name":"0"}');
    const children = NAMES.map((name) =>
      Bun.spawn([...bunLikeShebang, writer, name, String(NAMES.length), meeting, ...paths], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "inherit",
        windowsHide: true,
      }),
    );
    try {
      const exits = await Promise.all(children.map((child) => child.exited));
      expect(exits).toEqual(NAMES.map(() => 0));
    } finally {
      for (const child of children) child.kill();
      await Promise.all(children.map((child) => child.exited));
    }

    const files = await Promise.all(
      paths.map(async (path) => (await readFile(path, "utf8")).trimEnd().split("\n")),
    );
    const withBlankLines = files.filter((lines) => lines.includes(""));
    expect(withBlankLines).toHaveLength(0);
    for (const lines of files) {
      const names = lines.map((line) => JSON.parse(line).name);
      expect(names.sort()).toEqual(["0", ...NAMES]);
    }
  });
}, 30_000);
