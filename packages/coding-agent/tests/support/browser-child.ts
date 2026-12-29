import type { ChildProcess } from "@coding-agent/tools";
import { createConfiguredChildLauncher } from "../../src/child-launcher.ts";
import { openBrowser } from "../../src/open-browser.ts";
import { bunLikeShebang } from "./process.ts";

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
  "https://example.com",
);
if (!browser) throw new Error("Could not launch browser stand-in");
browser.ref();
children.launcher.terminateAll();
if ((await browser.exited) !== 0) throw new Error("Cleanup killed the sign-in browser");
