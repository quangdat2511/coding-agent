import { expect, it } from "bun:test";
import { closeSync, constants, openSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { protocolLines } from "../src/standard-output.ts";
import { noFifos } from "./support/platform.ts";
import { bunLikeShebang, removeDirectory, runProcess } from "./support/process.ts";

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

it.skipIf(noFifos)("waits for a slow reader of a pipe that does not block", async () => {
  const directory = await mkdtemp(join(tmpdir(), "coding-agent-standard-output-"));
  const path = join(directory, "output");
  const opened: number[] = [];
  const open = (flags: number) => {
    const fd = openSync(path, flags);
    opened.push(fd);
    return fd;
  };
  try {
    expect((await runProcess(["mkfifo", path])).exitCode).toBe(0);
    open(constants.O_RDWR);
    const script = `
      const { takeStandardOutput } = await import(${JSON.stringify(source)});
      const output = takeStandardOutput();
      for (let line = 0; line < 5; line++) await output.write(Buffer.alloc(100_000, "a"));
      console.error(output.failure());
    `;
    const writer = Bun.spawn([...bunLikeShebang, "-e", script], {
      stdout: open(constants.O_WRONLY | constants.O_NONBLOCK),
      stderr: "pipe",
    });
    const reader = Bun.spawn(["sh", "-c", "sleep 1; wc -c"], {
      stdin: open(constants.O_RDONLY),
      stdout: "pipe",
    });
    for (const fd of opened.splice(0)) closeSync(fd);
    expect(await new Response(writer.stderr).text()).toBe("undefined\n");
    expect(Number(await new Response(reader.stdout).text())).toBe(500_000);
  } finally {
    for (const fd of opened) closeSync(fd);
    await removeDirectory(directory);
  }
});
