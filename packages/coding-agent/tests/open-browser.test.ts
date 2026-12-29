import { expect, it } from "bun:test";
import { join } from "node:path";
import { browserCommand, openBrowser } from "../src/open-browser.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./support/process.ts";

const URL_WITH_SHELL_CHARACTERS = "https://openrouter.ai/auth?a=1&calc.exe&b=%PATH%";

it("passes the URL as one argument to a program that is no shell", () => {
  expect(browserCommand(URL_WITH_SHELL_CHARACTERS, "win32", "D:\\Win")).toEqual([
    "D:\\Win\\System32\\rundll32.exe",
    "url.dll,FileProtocolHandler",
    URL_WITH_SHELL_CHARACTERS,
  ]);
  expect(browserCommand(URL_WITH_SHELL_CHARACTERS, "darwin")).toEqual([
    "open",
    URL_WITH_SHELL_CHARACTERS,
  ]);
  expect(browserCommand(URL_WITH_SHELL_CHARACTERS, "linux")).toEqual([
    "xdg-open",
    URL_WITH_SHELL_CHARACTERS,
  ]);
});

it("ignores a browser that cannot be started", () => {
  const launcher = {
    terminateAll() {},
    launch: () => {
      throw new Error("ENOENT");
    },
  };
  expect(() => openBrowser(launcher, "https://openrouter.ai/auth")).not.toThrow();
});

it("lets the sign-in browser outlive child cleanup", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const result = await runProcess(
      [...bunLikeShebang, join(import.meta.dir, "support/browser-child.ts")],
      { cwd, env: { CODING_AGENT_HOME: cwd, HOME: cwd, USERPROFILE: cwd } },
    );
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
  });
});
