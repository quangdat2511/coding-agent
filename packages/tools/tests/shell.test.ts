import { describe, expect, it } from "bun:test";
import { findPowerShell, findShell, isExecutablePath, type ShellHost } from "../src/shell.ts";

describe("checking executable paths", () => {
  it("rejects a Windows directory when stat succeeds", () => {
    expect(
      isExecutablePath(
        "win32",
        () => false,
        () => {
          throw new Error("access must not be used when stat succeeds");
        },
      ),
    ).toBe(false);
  });

  it("accepts an MSIX alias when stat fails but existence access succeeds", () => {
    const modes: number[] = [];
    expect(
      isExecutablePath(
        "win32",
        () => {
          throw new Error("unsupported reparse point");
        },
        (mode) => modes.push(mode),
      ),
    ).toBe(true);
    expect(modes).toEqual([0]);
  });

  it("rejects an MSIX alias when the fallback access check fails", () => {
    expect(
      isExecutablePath(
        "win32",
        () => {
          throw new Error("unsupported reparse point");
        },
        () => {
          throw new Error("missing");
        },
      ),
    ).toBe(false);
  });
});

function host(
  platform: NodeJS.Platform,
  executables: readonly string[],
  env: Record<string, string> = {},
): ShellHost {
  return { platform, env, isExecutable: (path) => executables.includes(path) };
}

describe("finding a shell on Linux and macOS", () => {
  it("uses the first bash on PATH", () => {
    const found = findShell(
      host("linux", ["/bin/sh", "/usr/bin/bash", "/opt/bin/bash"], {
        PATH: "/usr/local/bin:/usr/bin:/opt/bin",
      }),
    );

    expect(found).toEqual({ ok: true, shell: "/usr/bin/bash" });
  });

  it("falls back to /bin/sh when bash is not on PATH", () => {
    expect(findShell(host("darwin", ["/bin/sh"], { PATH: "/usr/bin" }))).toEqual({
      ok: true,
      shell: "/bin/sh",
    });
  });

  it("fails when there is no shell at all", () => {
    expect(findShell(host("linux", [], { PATH: "/usr/bin" }))).toEqual({
      ok: false,
      message: "no shell found: neither bash on PATH nor /bin/sh exists",
    });
  });
});

describe("finding Git Bash on Windows", () => {
  const env = {
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
    LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
  };
  const wslBash = "C:\\Windows\\System32\\bash.exe";

  it("prefers the standard Git for Windows install over PATH", () => {
    const found = findShell(
      host("win32", ["C:\\Program Files\\Git\\bin\\bash.exe", "D:\\tools\\bash.exe"], {
        ...env,
        PATH: "D:\\tools",
      }),
    );

    expect(found).toEqual({ ok: true, shell: "C:\\Program Files\\Git\\bin\\bash.exe" });
  });

  it("finds a per-user Git install", () => {
    const userBash = "C:\\Users\\dev\\AppData\\Local\\Programs\\Git\\bin\\bash.exe";

    expect(findShell(host("win32", [userBash], env))).toEqual({ ok: true, shell: userBash });
  });

  it("finds Git Bash beside a git.exe on PATH when Git is installed elsewhere", () => {
    // Git for Windows' recommended PATH option adds only <install>\cmd, which has git.exe but no
    // bash.exe; the installer puts bash.exe in <install>\bin.
    const gitBash = "D:\\Apps\\Git\\bin\\bash.exe";
    const found = findShell(
      host("win32", [wslBash, "D:\\Apps\\Git\\cmd\\git.exe", gitBash], {
        ...env,
        Path: "C:\\Windows\\System32;D:\\Apps\\Git\\cmd",
      }),
    );

    expect(found).toEqual({ ok: true, shell: gitBash });
  });

  it("prefers Git Bash beside git.exe over another bash.exe on PATH", () => {
    const gitBash = "D:\\Apps\\Git\\bin\\bash.exe";
    const found = findShell(
      host("win32", ["C:\\msys64\\usr\\bin\\bash.exe", "D:\\Apps\\Git\\cmd\\git.exe", gitBash], {
        ...env,
        PATH: "C:\\msys64\\usr\\bin;D:\\Apps\\Git\\cmd",
      }),
    );

    expect(found).toEqual({ ok: true, shell: gitBash });
  });

  it("goes on to PATH when a git.exe on PATH has no Git Bash beside it", () => {
    const portable = "D:\\PortableGit\\bin\\bash.exe";
    const found = findShell(
      host("win32", ["C:\\scoop\\shims\\git.exe", portable], {
        ...env,
        PATH: "C:\\scoop\\shims;D:\\PortableGit\\bin",
      }),
    );

    expect(found).toEqual({ ok: true, shell: portable });
  });

  it("uses a Git bash.exe found on PATH after WSL's", () => {
    const portable = "D:\\PortableGit\\bin\\bash.exe";
    const found = findShell(
      host("win32", [wslBash, portable], {
        ...env,
        Path: "C:\\Windows\\System32;D:\\PortableGit\\bin",
      }),
    );

    expect(found).toEqual({ ok: true, shell: portable });
  });

  it("preserves the existing Bash PATH spelling precedence", () => {
    const shell = "D:\\Tools\\bash.exe";
    const win = host("win32", ["C:\\Other\\bash.exe", shell], {
      path: "C:\\Other",
      Path: "D:\\Tools",
    });
    expect(findShell(win)).toEqual({ ok: true, shell });
  });

  it("never uses WSL's bash.exe", () => {
    const appAlias = "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe";
    const found = findShell(
      host("win32", [wslBash, appAlias], {
        ...env,
        PATH: "C:\\Windows\\System32;C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps",
      }),
    );

    expect(found.ok).toBe(false);
  });

  it("tells the user to install Git for Windows when no Git Bash is found", () => {
    expect(findShell(host("win32", [], env))).toEqual({
      ok: false,
      message:
        "no shell found: install Git for Windows so Git Bash is available, " +
        "or put its bash.exe on PATH (WSL's bash.exe is not used)",
    });
  });
});

describe("finding PowerShell on Windows", () => {
  const systemPath = "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

  it("follows all four discovery steps and sees changes to executables on every call", () => {
    const pathPwsh = "D:\\portable\\pwsh.exe";
    const installedPwsh = "D:\\Program Files\\PowerShell\\7\\pwsh.exe";
    const pathPowerShell = "C:\\legacy\\powershell.exe";
    const systemPowerShell = `D:\\Windows${systemPath}`;
    const ordered = [pathPwsh, installedPwsh, pathPowerShell, systemPowerShell];
    const available = new Set(ordered);
    const win: ShellHost = {
      platform: "win32",
      // Windows PowerShell is first on PATH, but both PowerShell 7 locations outrank it.
      env: {
        pAtH: "C:\\legacy;D:\\portable",
        programFILES: "D:\\Program Files",
        systemROOT: "D:\\Windows",
        windir: "E:\\Windows",
      },
      isExecutable: (path) => available.has(path),
    };

    for (const shell of ordered) {
      expect(findPowerShell(win)).toEqual({ ok: true, shell });
      available.delete(shell);
    }
    expect(findPowerShell(win).ok).toBe(false);
  });

  it.each([
    [{ wInDiR: "E:\\Windows" }, "E:\\Windows"],
    [{ SystemRoot: "" }, "C:\\Windows"],
    [{}, "C:\\Windows"],
  ])("finds a usable system install with environment %j", (env, root) => {
    const shell = root + systemPath;
    expect(findPowerShell(host("win32", [shell], env))).toEqual({ ok: true, shell });
  });

  it("does not select a shell whose path would depend on the command cwd", () => {
    const shell = `E:\\Windows${systemPath}`;
    const win = host(
      "win32",
      ["portable\\pwsh.exe", "C:tools\\PowerShell\\7\\pwsh.exe", `\\Windows${systemPath}`, shell],
      { PATH: "portable", ProgramFiles: "C:tools", SystemRoot: "\\Windows", windir: "E:\\Windows" },
    );
    expect(findPowerShell(win)).toEqual({ ok: true, shell });
  });

  it("skips a directory called pwsh.exe and accepts a WindowsApps alias", () => {
    const directory = "C:\\tools\\pwsh.exe";
    const alias = "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe";
    const win: ShellHost = {
      platform: "win32",
      env: { PATH: "C:\\tools;C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps" },
      isExecutable: (candidate) =>
        isExecutablePath(
          "win32",
          () => {
            if (candidate === directory) return false;
            throw new Error("stat cannot follow this alias");
          },
          () => {
            if (candidate !== alias) throw new Error("missing");
          },
        ),
    };

    expect(findPowerShell(win)).toEqual({ ok: true, shell: alias });
  });
});
