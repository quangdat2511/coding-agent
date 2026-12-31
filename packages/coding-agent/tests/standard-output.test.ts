import { describe, expect, it } from "bun:test";
import { closeSync, constants, openSync } from "node:fs";
import { join } from "node:path";
import { protocolLines } from "../src/standard-output.ts";
import { noFifos } from "./support/platform.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./support/process.ts";

const source = join(import.meta.dir, "../src/standard-output.ts");

const written = async (shared: boolean) => {
  const chunks: Uint8Array[] = [];
  const writer = protocolLines({
    shared,
    write: async (chunk) => void chunks.push(chunk),
  }).getWriter();
  for (const line of ['{"id":1}\n', '{"id":2}\n']) await writer.write(Buffer.from(line));
  return Buffer.concat(chunks).toString();
};

it("starts each protocol line with a line end only where others can write to the output", async () => {
  expect(await written(false)).toBe('{"id":1}\n{"id":2}\n');
  expect(await written(true)).toBe('\n{"id":1}\n\n{"id":2}\n');
});

it("sends what the console and process.stdout print to standard error where the output is shared", async () => {
  const script = `
    const { sendPrintedTextToStandardError } = await import(${JSON.stringify(source)});
    sendPrintedTextToStandardError();
    console.log("log %d", 1);
    console.info("info");
    console.debug("debug");
    process.stdout.write("write\\n");
  `;
  expect(await runProcess([...bunLikeShebang, "-e", script])).toMatchObject({
    exitCode: 0,
    stdout: "",
    stderr: "log 1\ninfo\ndebug\nwrite\n",
  });
});

describe.skipIf(noFifos)("the real standard output", () => {
  const withPipe = async (
    body: (open: (flags: number) => number, closeAll: () => void) => Promise<void>,
  ) => {
    await withTemporaryDirectory(async (directory) => {
      const path = join(directory, "output");
      expect((await runProcess(["mkfifo", path])).exitCode).toBe(0);
      const opened: number[] = [];
      const closeAll = () => {
        for (const fd of opened.splice(0)) closeSync(fd);
      };
      const open = (flags: number) => {
        const fd = openSync(path, flags);
        opened.push(fd);
        return fd;
      };
      try {
        await body(open, closeAll);
      } finally {
        closeAll();
      }
    });
  };
  const startWriter = (stdout: number, lines: number, size: number) =>
    Bun.spawn(
      [
        ...bunLikeShebang,
        "-e",
        `const { takeStandardOutput } = await import(${JSON.stringify(source)});
         const output = takeStandardOutput();
         await Bun.stdin.text();
         for (let line = 0; line < ${lines}; line++) {
           await output.write(Buffer.alloc(${size}, "a")).catch(() => {});
         }
         console.error(output.failure());`,
      ],
      { stdin: "pipe", stdout, stderr: "pipe" },
    );

  it("waits for a slow reader of a pipe that does not block", async () => {
    await withPipe(async (open, closeAll) => {
      open(constants.O_RDWR);
      const writer = startWriter(open(constants.O_WRONLY | constants.O_NONBLOCK), 5, 100_000);
      const reader = Bun.spawn(["sh", "-c", "sleep 1; wc -c"], {
        stdin: open(constants.O_RDONLY),
        stdout: "pipe",
      });
      closeAll();
      writer.stdin.end();
      expect(await new Response(writer.stderr).text()).toBe("undefined\n");
      expect(Number(await new Response(reader.stdout).text())).toBe(500_000);
    });
  });

  it.each([10, 200_000])(
    "tells that the reader has gone, with a line of %d bytes",
    async (size) => {
      await withPipe(async (open, closeAll) => {
        open(constants.O_RDWR);
        const writer = startWriter(open(constants.O_WRONLY), 1, size);
        closeAll();
        writer.stdin.end();
        expect(await new Response(writer.stderr).text()).toBe("reader_closed\n");
        expect(await writer.exited).toBe(0);
      });
    },
  );
});
