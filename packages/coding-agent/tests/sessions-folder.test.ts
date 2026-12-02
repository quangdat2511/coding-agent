import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  CODING_AGENT_HOME_ENV_VAR,
  codingAgentHome,
  sameRepoRoot,
  sessionFileName,
  sessionsFolder,
  sessionsFolderName,
} from "../src/sessions-folder.ts";

const sha12 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);

describe("CODING_AGENT_HOME", () => {
  it("defaults to .coding-agent in the home folder", () => {
    expect(codingAgentHome({}, "/work", "/home/ana", "linux")).toBe("/home/ana/.coding-agent");
    expect(codingAgentHome({}, "C:\\work", "C:\\Users\\Ana", "win32")).toBe(
      "C:\\Users\\Ana\\.coding-agent",
    );
  });

  it.each(["", "   ", "\t"])("treats the blank value %j as unset", (value) => {
    expect(
      codingAgentHome({ [CODING_AGENT_HOME_ENV_VAR]: value }, "/work", "/home/ana", "linux"),
    ).toBe("/home/ana/.coding-agent");
  });

  it("takes the variable, resolved against the working directory", () => {
    const env = (value: string) => ({ [CODING_AGENT_HOME_ENV_VAR]: value });
    expect(codingAgentHome(env("/srv/agent"), "/work", "/home/ana", "linux")).toBe("/srv/agent");
    expect(codingAgentHome(env("state"), "/work", "/home/ana", "linux")).toBe("/work/state");
  });

  it("accepts a Git Bash drive path on Windows", () => {
    expect(
      codingAgentHome(
        { [CODING_AGENT_HOME_ENV_VAR]: "/d/agent-home" },
        "C:\\work",
        "C:\\Users\\Ana",
        "win32",
      ),
    ).toBe("D:\\agent-home");
  });
});

describe("the sessions folder of a Repository Root", () => {
  it("is the basename, a dash and 12 hex digits of the root's SHA-256", () => {
    expect(sessionsFolderName("/home/ana/shop", "linux")).toBe(`shop-${sha12("/home/ana/shop")}`);
  });

  it("lies under sessions in CODING_AGENT_HOME", () => {
    expect(sessionsFolder("/home/ana/.coding-agent", "/home/ana/shop", "linux")).toBe(
      `/home/ana/.coding-agent/sessions/shop-${sha12("/home/ana/shop")}`,
    );
  });

  it("replaces each character outside A-Za-z0-9._- with an underscore", () => {
    expect(sessionsFolderName("/src/my shop (v2)+ü", "linux")).toBe(
      `my_shop__v2___-${sha12("/src/my shop (v2)+ü")}`,
    );
  });

  it("cuts the basename to 40 characters", () => {
    const root = `/src/${"a".repeat(60)}`;
    expect(sessionsFolderName(root, "linux")).toBe(`${"a".repeat(40)}-${sha12(root)}`);
  });

  it("names a filesystem or drive root `root`, so the name never starts with a dash", () => {
    expect(sessionsFolderName("/", "linux")).toBe(`root-${sha12("/")}`);
    expect(sessionsFolderName("C:\\", "win32")).toBe(`root-${sha12("c:\\")}`);
  });

  it("keeps a reserved name or a trailing dot off the end", () => {
    expect(sessionsFolderName("C:\\src\\CON", "win32")).toMatch(/^CON-[0-9a-f]{12}$/);
    expect(sessionsFolderName("/src/shop.", "linux")).toMatch(/^shop\.-[0-9a-f]{12}$/);
  });

  it("hashes a Windows root lowercased, since NTFS ignores case, but keeps the basename's case", () => {
    expect(sessionsFolderName("C:\\Src\\Shop", "win32")).toBe(`Shop-${sha12("c:\\src\\shop")}`);
    expect(sessionsFolderName("c:\\src\\shop", "win32")).toBe(`shop-${sha12("c:\\src\\shop")}`);
  });

  it("does not lowercase on Linux, where case matters", () => {
    expect(sessionsFolderName("/src/Shop", "linux")).toBe(`Shop-${sha12("/src/Shop")}`);
    expect(sessionsFolderName("/src/Shop", "linux")).not.toBe(
      sessionsFolderName("/src/shop", "linux"),
    );
  });

  it("normalizes Git Bash, MSYS, Cygwin and WSL drive paths on Windows", () => {
    const expected = sessionsFolderName("C:\\src\\shop", "win32");
    for (const spelling of ["/c/src/shop", "/cygdrive/c/src/shop", "/mnt/c/src/shop"]) {
      expect(sessionsFolderName(spelling, "win32")).toBe(expected);
    }
  });
});

describe("the name of a Session file", () => {
  it("is the creation time without the characters Windows forbids, then the Session id", () => {
    expect(
      sessionFileName("2026-12-02T10:43:07.910Z", "0b8f7a2e-4c1d-4e5f-9a6b-7c8d9e0f1a2b"),
    ).toBe("2026-12-02T10-43-07-910Z_0b8f7a2e-4c1d-4e5f-9a6b-7c8d9e0f1a2b.jsonl");
  });
});

describe("comparing Repository Roots", () => {
  it("ignores case only on Windows", () => {
    expect(sameRepoRoot("C:\\Src\\Shop", "c:\\src\\shop", "win32")).toBe(true);
    expect(sameRepoRoot("/src/Shop", "/src/shop", "linux")).toBe(false);
    expect(sameRepoRoot("/src/shop", "/src/shop", "linux")).toBe(true);
  });

  it("does not count a nested root", () => {
    expect(sameRepoRoot("/src/shop", "/src/shop/api", "linux")).toBe(false);
  });
});
