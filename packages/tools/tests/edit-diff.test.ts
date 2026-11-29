import { describe, expect, it } from "bun:test";
import { type ChangedRegion, type EditChanges, editDiffDetails } from "../src/edit-diff.ts";

type EditDiffRowLike = NonNullable<ReturnType<typeof editDiffDetails>>["diff"][number];

type Replacement = readonly [oldText: string, newText: string];

// The changes applyEdits would report for replacements that appear once in `before`, given in the
// order they occur there.
function changesOf(before: string, ...replacements: Replacement[]): EditChanges {
  const regions: ChangedRegion[] = [];
  let after = "";
  let cursor = 0;
  for (const [oldText, newText] of replacements) {
    const oldStart = before.indexOf(oldText, cursor);
    if (oldStart === -1) throw new Error(`fixture: ${JSON.stringify(oldText)} not found`);
    after += before.slice(cursor, oldStart);
    const newStart = after.length;
    after += newText;
    cursor = oldStart + oldText.length;
    regions.push({ oldStart, oldEnd: cursor, newStart, newEnd: after.length });
  }
  after += before.slice(cursor);
  return { before, after, regions };
}

// "line1\nline2\n...\n"
function numbered(count: number, ending = "\n"): string {
  return Array.from({ length: count }, (_, index) => `line${index + 1}${ending}`).join("");
}

const context = (lineNumber: number, text: string) =>
  ({ kind: "context", lineNumber, text }) as const;
const removal = (lineNumber: number, text: string) =>
  ({ kind: "removal", lineNumber, text }) as const;
const addition = (lineNumber: number, text: string) =>
  ({ kind: "addition", lineNumber, text }) as const;
const gap = { kind: "gap" } as const;

describe("edit diff rows", () => {
  it("shows a replaced line between four lines of context on each side", () => {
    const details = editDiffDetails(changesOf(numbered(20), ["line10", "LINE10"]));

    expect(details).toEqual({
      diff: [
        context(6, "line6"),
        context(7, "line7"),
        context(8, "line8"),
        context(9, "line9"),
        removal(10, "line10"),
        addition(10, "LINE10"),
        context(11, "line11"),
        context(12, "line12"),
        context(13, "line13"),
        context(14, "line14"),
      ],
    });
  });

  it("keeps the whole run between two changes when their context touches", () => {
    // Eight unchanged lines, 3 to 10, sit between the changes.
    const details = editDiffDetails(changesOf(numbered(11), ["line2\n", "A\n"], ["line11", "B"]));

    expect(details?.diff).toEqual([
      context(1, "line1"),
      removal(2, "line2"),
      addition(2, "A"),
      ...[3, 4, 5, 6, 7, 8, 9, 10].map((line) => context(line, `line${line}`)),
      removal(11, "line11"),
      addition(11, "B"),
    ]);
  });

  it("replaces the unchanged lines between two changes with one gap", () => {
    // Nine unchanged lines, 3 to 11: line 7 is outside both contexts.
    const details = editDiffDetails(changesOf(numbered(12), ["line2\n", "A\n"], ["line12", "B"]));

    expect(details?.diff).toEqual([
      context(1, "line1"),
      removal(2, "line2"),
      addition(2, "A"),
      ...[3, 4, 5, 6].map((line) => context(line, `line${line}`)),
      gap,
      ...[8, 9, 10, 11].map((line) => context(line, `line${line}`)),
      removal(12, "line12"),
      addition(12, "B"),
    ]);
  });

  it("shows distant changes as separate hunks, numbering each side from its own file", () => {
    const details = editDiffDetails(
      changesOf(numbered(200), ["line20\n", "X\nY\n"], ["line180", "Z"]),
    );

    expect(details?.diff).toEqual([
      ...[16, 17, 18, 19].map((line) => context(line, `line${line}`)),
      removal(20, "line20"),
      addition(20, "X"),
      addition(21, "Y"),
      ...[21, 22, 23, 24].map((line) => context(line + 1, `line${line}`)),
      gap,
      ...[176, 177, 178, 179].map((line) => context(line + 1, `line${line}`)),
      removal(180, "line180"),
      addition(181, "Z"),
      ...[181, 182, 183, 184].map((line) => context(line + 1, `line${line}`)),
    ]);
  });

  it("shows each line once when the comparison windows of two changes overlap", () => {
    const details = editDiffDetails(changesOf(numbered(100), ["line30\n", "A\n"], ["line70", "B"]));

    expect(details?.diff).toEqual([
      ...[26, 27, 28, 29].map((line) => context(line, `line${line}`)),
      removal(30, "line30"),
      addition(30, "A"),
      ...[31, 32, 33, 34].map((line) => context(line, `line${line}`)),
      gap,
      ...[66, 67, 68, 69].map((line) => context(line, `line${line}`)),
      removal(70, "line70"),
      addition(70, "B"),
      ...[71, 72, 73, 74].map((line) => context(line, `line${line}`)),
    ]);
  });

  it("keeps both sides aligned when a replacement joins two lines", () => {
    const details = editDiffDetails(changesOf(numbered(100), ["line50\n", "joined "]));

    expect(details?.diff).toEqual([
      ...[46, 47, 48, 49].map((line) => context(line, `line${line}`)),
      removal(50, "line50"),
      removal(51, "line51"),
      addition(50, "joined line51"),
      ...[52, 53, 54, 55].map((line) => context(line - 1, `line${line}`)),
    ]);
  });
});

describe("line endings in the edit diff", () => {
  it.each([
    ["a\nb\nc\n", "b\n", "b\r\n", "b [LF]", "b [CRLF]"],
    ["a\r\nb\r\nc\r\n", "b\r\n", "b\n", "b [CRLF]", "b [LF]"],
    ["a\nb\nc\n", "b\n", "b\r", "b [LF]", "b [CR]"],
  ])("marks a change to the ending alone: %j", (before, oldText, newText, oldRow, newRow) => {
    expect(editDiffDetails(changesOf(before, [oldText, newText]))?.diff).toEqual([
      context(1, "a"),
      removal(2, oldRow),
      addition(2, newRow),
      context(3, "c"),
    ]);
  });

  it("marks a removed final newline", () => {
    expect(editDiffDetails(changesOf("a\nb\n", ["b\n", "b"]))?.diff).toEqual([
      context(1, "a"),
      removal(2, "b [LF]"),
      addition(2, "b [no newline]"),
    ]);
  });

  it("marks an added final newline", () => {
    expect(editDiffDetails(changesOf("a\nb", ["b", "b\n"]))?.diff).toEqual([
      context(1, "a"),
      removal(2, "b [no newline]"),
      addition(2, "b [LF]"),
    ]);
  });

  it.each([
    ["removed", "a\nb\n", "b\n", "c", "b", "c [no newline]"],
    ["added", "a\nb", "b", "c\n", "b [no newline]", "c"],
  ])(
    "marks the line without a final newline when it is %s beside a text change",
    (_, before, oldText, newText, oldRow, newRow) => {
      expect(editDiffDetails(changesOf(before, [oldText, newText]))?.diff).toEqual([
        context(1, "a"),
        removal(2, oldRow),
        addition(2, newRow),
      ]);
    },
  );

  it("marks an appended last line that leaves the file without a final newline", () => {
    expect(editDiffDetails(changesOf("a\n", ["a\n", "a\nc"]))?.diff).toEqual([
      context(1, "a"),
      addition(2, "c [no newline]"),
    ]);
  });

  it("marks a removed last line that had no final newline", () => {
    expect(editDiffDetails(changesOf("a\nc", ["\nc", "\n"]))?.diff).toEqual([
      context(1, "a"),
      removal(2, "c [no newline]"),
    ]);
  });

  it("leaves the last line unmarked when the file still has no final newline", () => {
    expect(editDiffDetails(changesOf("a\nb", ["b", "c"]))?.diff).toEqual([
      context(1, "a"),
      removal(2, "b"),
      addition(2, "c"),
    ]);
  });

  it("pairs each removed line with the added line in the same position", () => {
    expect(editDiffDetails(changesOf("a\nb\n", ["a\nb\n", "a\r\nB\n"]))?.diff).toEqual([
      removal(1, "a [LF]"),
      removal(2, "b"),
      addition(1, "a [CRLF]"),
      addition(2, "B"),
    ]);
  });

  it("marks a line that only lost its final newline beside a removed line", () => {
    expect(editDiffDetails(changesOf("a\nx\nb\n", ["x\nb\n", "b"]))?.diff).toEqual([
      context(1, "a"),
      removal(2, "x"),
      removal(3, "b [LF]"),
      addition(2, "b [no newline]"),
    ]);
  });

  it("marks a line that only lost its final newline beside an added line", () => {
    expect(editDiffDetails(changesOf("a\nb\n", ["b\n", "y\nb"]))?.diff).toEqual([
      context(1, "a"),
      removal(2, "b [LF]"),
      addition(2, "y"),
      addition(3, "b [no newline]"),
    ]);
  });

  it("pairs each line at most once", () => {
    expect(editDiffDetails(changesOf("b\nb\n", ["b\nb\n", "b\r\n"]))?.diff).toEqual([
      removal(1, "b [LF]"),
      removal(2, "b"),
      addition(1, "b [CRLF]"),
    ]);
  });

  it("leaves a line whose text changed unmarked", () => {
    expect(editDiffDetails(changesOf("b\n", ["b\n", "c\r\n"]))?.diff).toEqual([
      removal(1, "b"),
      addition(1, "c"),
    ]);
  });

  it("counts a lone carriage return as a line break", () => {
    const details = editDiffDetails(changesOf(numbered(10, "\r"), ["line5", "LINE5"]));

    expect(details?.diff).toEqual([
      ...[1, 2, 3, 4].map((line) => context(line, `line${line}`)),
      removal(5, "line5"),
      addition(5, "LINE5"),
      ...[6, 7, 8, 9].map((line) => context(line, `line${line}`)),
    ]);
  });
});

describe("text in the edit diff", () => {
  it("keeps Unicode and control characters as data", () => {
    // U+2028 and a form feed are not line breaks here.
    const old = "\u{1F600} caf\u00e9\u2028\u000c\u001b[31m\ufeff\u0000\t";
    const details = editDiffDetails(changesOf(`${old}\n`, ["caf", "CAF"]));

    expect(details?.diff).toEqual([removal(1, old), addition(1, old.replace("caf", "CAF"))]);
  });
});

describe("the edit diff output limits", () => {
  const truncated = { kind: "truncated" } as const;

  function rewritten(count: number, oldLine: string, newLine: string): EditChanges {
    const block = (name: string) =>
      Array.from({ length: count }, (_, index) => `${name}${index + 1}\n`).join("");
    return changesOf(block(oldLine), [block(oldLine), block(newLine)]);
  }

  function serializedBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value));
  }

  const long = (name: string) => `${name}${"x".repeat(5000)}\n`;
  const block = (...names: string[]) => names.map(long).join("");
  it("keeps exactly 400 rows whole", () => {
    const rows = editDiffDetails(rewritten(200, "old", "new"))?.diff;

    expect(rows).toHaveLength(400);
    expect(rows).not.toContainEqual(truncated);
  });

  it("keeps 400 rows from both ends, marker included, when there are more", () => {
    const rows = editDiffDetails(rewritten(300, "old", "new"))?.diff;

    expect(rows).toHaveLength(400);
    expect(rows?.slice(0, 2)).toEqual([removal(1, "old1"), removal(2, "old2")]);
    expect(rows?.slice(199, 202)).toEqual([
      removal(200, "old200"),
      truncated,
      addition(102, "new102"),
    ]);
    expect(rows?.at(-1)).toEqual(addition(300, "new300"));
  });

  it("fits the whole serialized details in 40960 bytes, keeping both ends", () => {
    const wide = "w".repeat(1000);
    const details = editDiffDetails(rewritten(50, `old${wide}`, `new${wide}`));

    expect(serializedBytes(details)).toBeLessThanOrEqual(40_960);
    expect(serializedBytes(details)).toBeGreaterThan(39_000);
    expect(details?.diff[0]).toEqual(removal(1, `old${wide}1`));
    expect(details?.diff).toContainEqual(truncated);
    expect(details?.diff.at(-1)).toEqual(addition(50, `new${wide}50`));
  });

  // Rows of 5000-character lines, clipped to 4 KiB, written as `c1`, `r5`, `a7`, `…` and `T`.
  function shape(rows: readonly EditDiffRowLike[]): string {
    return rows
      .map((row) => {
        if (!("text" in row)) return row.kind === "truncated" ? "T" : "\u2026";
        return `${row.kind[0]}${row.lineNumber}${row.text.slice(0, row.text.indexOf("x"))}`;
      })
      .join(" ");
  }

  it("gives up outer context to keep a change at each end, marking every place rows are missing", () => {
    const middle = block("a", "b", "c");
    const before = `${block("1", "2", "3", "4")}${middle}${block("5", "6", "7", "8")}`;

    const details = editDiffDetails(changesOf(before, [middle, block("A", "B", "C")]));

    expect(serializedBytes(details)).toBeLessThanOrEqual(40_960);
    expect(shape(details?.diff ?? [])).toBe("c11 c22 c33 c44 r5a T a7C c85 c96 c107 T");
  });

  it("marks the end it shortened when nothing is left out between the ends", () => {
    const before = `${block("1", "2", "3", "4", "a")}${block("5", "6", "7", "8")}`;

    const details = editDiffDetails(changesOf(before, [long("a"), long("A")]));

    expect(serializedBytes(details)).toBeLessThanOrEqual(40_960);
    expect(shape(details?.diff ?? [])).toBe("c11 c22 c33 c44 r5a a5A c65 c76 c87 T");
  });

  it("keeps a row of exactly 4096 serialized bytes whole", () => {
    const envelope = serializedBytes(addition(1, ""));
    const exact = "z".repeat(4096 - envelope);

    expect(editDiffDetails(changesOf("o\n", ["o", exact]))?.diff.at(-1)).toEqual(
      addition(1, exact),
    );
  });

  it.each([
    ["ASCII", "z"],
    ["four-byte characters", "\u{1F600}"],
    ["escaped control characters", "\u0001"],
    ["quotes", '"'],
  ])("clips a longer row to its start and end, in %s", (_, unit) => {
    const long = `start${unit.repeat(5000)}end`;
    const row = editDiffDetails(changesOf("o\n", ["o", long]))?.diff.at(-1);
    if (row?.kind !== "addition") throw new Error("expected the added row");

    expect(row.clipped).toBe(true);
    expect(serializedBytes(row)).toBeLessThanOrEqual(4096);
    expect(serializedBytes(row)).toBeGreaterThan(4080);
    const [head = "", tail = ""] = row.text.split("\u2026");
    expect(long.startsWith(head) && head.startsWith("start")).toBe(true);
    expect(long.endsWith(tail) && tail.endsWith("end")).toBe(true);
    expect(row.text.isWellFormed()).toBe(true);
  });
});

describe("the edit diff input budget", () => {
  const filler = `${"x".repeat(99)}\n`.repeat(20_000);

  it("compares only the windows around a change, so a large file still gets a diff", () => {
    const details = editDiffDetails(changesOf(`${filler}old\n${filler}`, ["old", "new"]));

    expect(details?.diff).toContainEqual(removal(20_001, "old"));
    expect(details?.diff).toContainEqual(addition(20_001, "new"));
  });

  it("omits the details when the windows hold more than 1 MiB", () => {
    const huge = "y".repeat(1024 * 1024);

    expect(editDiffDetails(changesOf("old\n", ["old", huge]))).toBeUndefined();
  });

  it("counts the 1 MiB across all windows and in UTF-8 bytes", () => {
    // Before and after, each window holds about 600 KB of UTF-8 but 300 K UTF-16 units.
    const wide = `${"é".repeat(150_000)}\n`;
    const between = "k\n".repeat(100);
    const before = `${wide}a\n${between}${wide}b\n`;

    expect(editDiffDetails(changesOf(before, ["a", "A"]))).toBeDefined();
    expect(editDiffDetails(changesOf(before, ["a", "A"], ["b", "B"]))).toBeUndefined();
  });
});

describe("the edit diff time budget", () => {
  // Every reading is 100 ms after the one before it.
  function ticking() {
    let reading = -100;
    return {
      now: () => {
        reading += 100;
        return reading;
      },
      budgetMs: 250,
    };
  }

  it("is shared: later windows get only what earlier ones left", () => {
    const apart = (...lines: number[]) =>
      changesOf(numbered(300), ...lines.map((line): Replacement => [`line${line}\n`, "new\n"]));

    expect(editDiffDetails(apart(50, 150), ticking())).toBeDefined();
    expect(editDiffDetails(apart(50, 150, 250), ticking())).toBeUndefined();
  });

  it("omits the details when a comparison outlasts the time left", () => {
    const block = (name: string) =>
      Array.from({ length: 10_000 }, (_, index) => `${name}${index}\n`).join("");
    const changes = changesOf(block("o"), [block("o"), block("n")]);

    expect(editDiffDetails(changes, { now: () => 0, budgetMs: 1 })).toBeUndefined();
  });

  it("omits the details instead of throwing when generation fails", () => {
    const broken = {
      now: (): number => {
        throw new Error("no clock");
      },
      budgetMs: 250,
    };

    expect(editDiffDetails(changesOf("a\n", ["a", "b"]), broken)).toBeUndefined();
  });
});
