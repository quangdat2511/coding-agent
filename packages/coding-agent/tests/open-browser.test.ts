import { expect, it } from "bun:test";
import { browserCommand, openBrowser } from "../src/open-browser.ts";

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
