import { describe, expect, it } from "bun:test";
import type { SessionListEntry, SessionStatus } from "../src/session-list.ts";
import { sessionsJson, sessionsTable } from "../src/sessions-command.ts";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const FREE: SessionListEntry = {
  id: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
  name: "fix login redirect",
  lastActivity: NOW - 2 * HOUR,
  codingTasks: 3,
  model: { provider: "anthropic", id: "claude-sonnet-5-5" },
  status: { kind: "free" },
};

const OPEN_ELSEWHERE: SessionListEntry = {
  id: "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f",
  name: "add retry to fetch",
  lastActivity: NOW - DAY,
  codingTasks: 1,
  model: { provider: "google", id: "gemini-3-pro" },
  status: { kind: "openElsewhere", pid: 4242 },
};

const DAMAGED: SessionListEntry = {
  id: "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d",
  name: "refactor auth",
  lastActivity: NOW - 3 * DAY,
  model: { provider: "openai", id: "gpt-5" },
  status: { kind: "damaged" },
};

const NEWER: SessionListEntry = {
  id: "0c1d2e3f-4a5b-4c6d-8e7f-8a9b0c1d2e3f",
  lastActivity: NOW - 5 * DAY,
  status: { kind: "newer" },
};

describe("the table of a Repository Root's Sessions", () => {
  it("names the root, then gives a row per Session in the order listed", () => {
    expect(
      sessionsTable([FREE, OPEN_ELSEWHERE, DAMAGED, NEWER], { shownRoot: "~/shop", now: NOW }),
    ).toBe(
      [
        "Sessions in ~/shop",
        "ID        ACTIVE  TASKS  MODEL                        STATUS                     NAME",
        "1a2b3c4d  2h ago  3      anthropic/claude-sonnet-5-5                             fix login redirect",
        "9f8e7d6c  1d ago  1      google/gemini-3-pro          open elsewhere (PID 4242)  add retry to fetch",
        "5a6b7c8d  3d ago  -      openai/gpt-5                 damaged                    refactor auth",
        "0c1d2e3f  5d ago  -      -                            newer                      -",
        "",
      ].join("\n"),
    );
  });

  it.each([
    { status: { kind: "interrupted" }, shown: "interrupted" },
    {
      status: { kind: "openElsewhere", pid: 4242, hostname: "build-01" },
      shown: "open elsewhere (PID 4242 on build-01)",
    },
    { status: { kind: "openElsewhere" }, shown: "open elsewhere" },
  ] satisfies { status: SessionStatus; shown: string }[])(
    "words the status $shown",
    ({ status, shown }) => {
      const [, , row] = sessionsTable([{ ...FREE, status }], {
        shownRoot: "~/shop",
        now: NOW,
      }).split("\n");
      expect(row).toBe(
        `1a2b3c4d  2h ago  3      anthropic/claude-sonnet-5-5  ${shown}  fix login redirect`,
      );
    },
  );

  it("lengthens the ids of Sessions that share their first 8 characters until they differ", () => {
    const rows = sessionsTable(
      [
        { ...FREE, id: "1a2b3c4d-aaaa-4a7b-8c9d-0e1f2a3b4c5d" },
        { ...FREE, id: "1a2b3c4d-bbbb-4a7b-8c9d-0e1f2a3b4c5d" },
        OPEN_ELSEWHERE,
      ],
      { shownRoot: "~/shop", now: NOW },
    ).split("\n");
    expect(rows.slice(2, 5).map((row) => row.split(" ")[0])).toStrictEqual([
      "1a2b3c4d-a",
      "1a2b3c4d-b",
      "9f8e7d6c",
    ]);
  });

  it("lines up the columns by their width on a terminal, where a wide character takes two", () => {
    const rows = sessionsTable(
      [{ ...FREE, status: { kind: "openElsewhere", pid: 4242, hostname: "构建机" } }, FREE],
      { shownRoot: "~/shop", now: NOW },
    ).split("\n");
    const nameStarts = rows
      .slice(1, 4)
      .map((row) => Bun.stringWidth(row.slice(0, row.lastIndexOf("  ") + 2)));
    expect(new Set(nameStarts).size).toBe(1);
  });

  it("says so in one line when the root has no Session", () => {
    expect(sessionsTable([], { shownRoot: "~/shop", now: NOW })).toBe("No Sessions in ~/shop\n");
  });
});

describe("the names in the table", () => {
  // Each row's name starts in column 62, so a 90-column terminal leaves it 28.
  const rowOf = (name: string, columns?: number) =>
    sessionsTable([{ ...FREE, name }], { shownRoot: "~/shop", now: NOW, columns }).split("\n")[2];
  const before = "1a2b3c4d  2h ago  3      anthropic/claude-sonnet-5-5          ";
  const long = "fix the login redirect after the session cookie expires";

  it("keeps the whole name when no terminal width is given", () => {
    expect(rowOf(long)).toBe(`${before}${long}`);
  });

  it("cuts a name with an ellipsis to the terminal width", () => {
    expect(rowOf(long, 90)).toBe(`${before}fix the login redirect afte…`);
    expect(rowOf("fix the login redirect after ", 90)).toBe(
      `${before}fix the login redirect afte…`,
    );
    expect(rowOf("fix the login redirect after", 90)).toBe(`${before}fix the login redirect after`);
  });

  it("counts a wide character as two columns", () => {
    expect(rowOf("修复登录重定向问题并添加测试用例", 90)).toBe(
      `${before}修复登录重定向问题并添加测…`,
    );
  });

  it("keeps 20 columns for a name on a terminal too narrow for them, and lets the line wrap", () => {
    expect(rowOf(long, 80)).toBe(`${before}fix the login redir…`);
    expect(rowOf(long, 40)).toBe(`${before}fix the login redir…`);
  });

  it("keeps the NAME heading and every name when a long status fills an 80-column terminal", () => {
    const [, heading, ...rows] = sessionsTable([FREE, OPEN_ELSEWHERE], {
      shownRoot: "~/shop",
      now: NOW,
      columns: 80,
    }).split("\n");
    expect(heading).toEndWith("  NAME");
    expect(rows.slice(0, 2).map((row) => row.slice(row.lastIndexOf("  ") + 2))).toStrictEqual([
      "fix login redirect",
      "add retry to fetch",
    ]);
  });

  it("drops control characters, which a terminal would act on", () => {
    expect(rowOf("fix the \u001b[2Jlogin\u0007 redirect")).toBe(
      `${before}fix the [2Jlogin redirect`,
    );
  });

  it("drops bidirectional controls, which would reorder the rest of the line", () => {
    expect(rowOf("fix \u202Etoh\u202C \u2066login\u2069")).toBe(`${before}fix toh login`);
  });
});

describe("the Sessions as JSON", () => {
  it("gives the root and each Session with its full id, its activity in epoch ms and its status", () => {
    const json = sessionsJson({
      root: "/home/ana/shop",
      sessions: [FREE, OPEN_ELSEWHERE, DAMAGED, NEWER],
    });

    expect(JSON.parse(json)).toStrictEqual({
      schemaVersion: 1,
      root: "/home/ana/shop",
      sessions: [
        {
          id: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
          name: "fix login redirect",
          lastActivity: 1796464800000,
          codingTasks: 3,
          model: { provider: "anthropic", id: "claude-sonnet-5-5" },
          status: { kind: "free" },
        },
        {
          id: "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f",
          name: "add retry to fetch",
          lastActivity: 1796385600000,
          codingTasks: 1,
          model: { provider: "google", id: "gemini-3-pro" },
          status: { kind: "openElsewhere", pid: 4242 },
        },
        {
          id: "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d",
          name: "refactor auth",
          lastActivity: 1796212800000,
          model: { provider: "openai", id: "gpt-5" },
          status: { kind: "damaged" },
        },
        {
          id: "0c1d2e3f-4a5b-4c6d-8e7f-8a9b0c1d2e3f",
          lastActivity: 1796040000000,
          status: { kind: "newer" },
        },
      ],
    });
  });

  it("gives an empty list for a root with no Session, as one document ended by a newline", () => {
    expect(sessionsJson({ root: "/home/ana/shop", sessions: [] })).toBe(
      '{\n  "schemaVersion": 1,\n  "root": "/home/ana/shop",\n  "sessions": []\n}\n',
    );
  });
});
