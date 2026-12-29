import { homedir } from "node:os";
import { win32 } from "node:path";
import type { ChildProcessLauncher } from "@coding-agent/tools";

// No shell reads the URL on any platform, and on Windows the program is named by its full path.
export function browserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
  systemRoot: string = process.env.SystemRoot ?? "C:\\Windows",
): readonly string[] {
  switch (platform) {
    case "win32":
      return [
        win32.join(systemRoot, "System32", "rundll32.exe"),
        "url.dll,FileProtocolHandler",
        url,
      ];
    case "darwin":
      return ["open", url];
    default:
      return ["xdg-open", url];
  }
}

const discard = (stream: ReadableStream<Uint8Array>): void => {
  stream.pipeTo(new WritableStream()).catch(() => undefined);
};

// Best effort: the sign-in dialog shows the URL anyway, so a failure is not reported. The browser may
// itself be the child on Linux, so it gets its own process group and is never waited for.
export function openBrowser(launcher: ChildProcessLauncher, url: string): void {
  try {
    const child = launcher.launch(browserCommand(url), {
      cwd: homedir(),
      detached: true,
      untracked: true,
    });
    discard(child.stdout);
    discard(child.stderr);
    child.unref();
  } catch {}
}
