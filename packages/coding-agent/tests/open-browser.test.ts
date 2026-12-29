import { expect, it } from "bun:test";
import type { ChildProcess } from "@coding-agent/tools";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { browserCommand, openBrowser } from "../src/open-browser.ts";
import { bunLikeShebang } from "./support/process.ts";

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
  const children = createConfiguredChildLauncher();
  if (!children.ok) throw new Error(children.message);
  let browser: ChildProcess | undefined;
  openBrowser(
    {
      ...children.launcher,
      launch(_, options) {
        browser = children.launcher.launch(
          [...bunLikeShebang, "-e", "setTimeout(() => process.exit(0), 200)"],
          options,
        );
        return browser;
      },
    },
    URL_WITH_SHELL_CHARACTERS,
  );
  if (!browser) throw new Error("Could not launch browser stand-in");
  browser.ref();
  children.launcher.terminateAll();
  expect(await browser.exited).toBe(0);
});
