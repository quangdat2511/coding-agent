// The options of One-shot mode (ADR 0026 §§1, 3, 4.3): `-p [<prompt>]` or `--print [<prompt>]`,
// `--allow`, `--json`, and every flag of the interactive path except `--resume`. Like
// interactive-args.ts, this decides usage errors before any file or environment access. Which names
// `--allow` may give is known only once the Session has loaded its tools, so one-shot.ts checks the
// names; when `-p` has no inline prompt, one-shot.ts reads it from standard input.
import { fail, flagTable, problem, type UsageError } from "./flags.ts";
import {
  type InteractiveArgs,
  parseInteractiveArgs,
  sessionFlagsTable,
  sessionFlagsUsage,
} from "./interactive-args.ts";

export const PRINT_FLAG = "--print";
export const PRINT_SHORT_FLAG = "-p";
export const ALLOW_FLAG = "--allow";
export const ALLOW_ALL = "all";
export const JSON_FLAG = "--json";

const RESUME_FLAGS: ReadonlySet<string> = new Set(["--resume", "-r"]);

// The tools whose Approvals a rule allows: every one, or these names.
export type AllowedTools = typeof ALLOW_ALL | readonly string[];

export type OneShotArgs = Omit<InteractiveArgs, "pickSession"> & {
  // Absent when the prompt comes from standard input (ADR 0026 §2).
  readonly prompt?: string;
  // Left out, every Approval is denied.
  readonly allow?: AllowedTools;
  // Writes `session`, Session log entries (without streamed pieces), and `result` as JSON lines.
  readonly json?: true;
};

export type ParseOneShotArgsResult = { readonly ok: true; readonly args: OneShotArgs } | UsageError;

const WITHOUT_PICKER = { picker: false } as const;

const FLAGS_LINE = `${PRINT_SHORT_FLAG} [<prompt>] [${ALLOW_FLAG} <list> | ${ALLOW_FLAG} ${ALLOW_ALL}] [${JSON_FLAG}]`;

export const ONE_SHOT_USAGE = `${sessionFlagsUsage(`coding-agent ${FLAGS_LINE}`, WITHOUT_PICKER)}

Runs one prompt in a saved Session, prints the answer on standard output, and exits.

${flagTable([
  [
    `${PRINT_SHORT_FLAG}, ${PRINT_FLAG} [<prompt>]`,
    "required  the prompt as one argument, or read from standard input when omitted",
  ],
  [
    `${ALLOW_FLAG} <list>`,
    `optional  tools that may run without an Approval, separated by commas, or ${ALLOW_ALL}; an allowed bash command can read the provider key`,
  ],
  [
    JSON_FLAG,
    "optional  write session, Session log entries and result as JSON lines on standard output",
  ],
])}
${sessionFlagsTable(WITHOUT_PICKER)}`;

// Whether the tokens ask for One-shot mode. A value never starts with "-", so a flag's value can
// never be taken for `-p`.
export const asksForOneShot = (argv: readonly string[]): boolean =>
  argv.some(
    (token) =>
      token === PRINT_SHORT_FLAG || token === PRINT_FLAG || token.startsWith(`${PRINT_FLAG}=`),
  );

interface TakenFlag {
  readonly flag: string;
  readonly value?: string;
}

// Takes `-p`, `--print`, `--allow` and `--json` out of the tokens, and returns the rest for the
// flags of the interactive path. A token right after a taken flag (and its value, if it takes one)
// that is not a flag is `stray`: no flag before the taken one may take it as its value, so it is a
// second prompt.
function takeOwnFlags(argv: readonly string[]): {
  readonly print: TakenFlag[];
  readonly allow: TakenFlag[];
  readonly json: TakenFlag[];
  readonly rest: string[];
  readonly stray?: string;
} {
  const print: TakenFlag[] = [];
  const allow: TakenFlag[] = [];
  const json: TakenFlag[] = [];
  const rest: string[] = [];
  let stray: string | undefined;
  let afterTaken = false;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index] ?? "";
    const separator = token.startsWith("--") ? token.indexOf("=") : -1;
    const flag = separator === -1 ? token : token.slice(0, separator);
    const taken =
      flag === PRINT_SHORT_FLAG || flag === PRINT_FLAG
        ? print
        : flag === ALLOW_FLAG
          ? allow
          : flag === JSON_FLAG
            ? json
            : undefined;
    if (taken === undefined) {
      if (afterTaken && !token.startsWith("-")) stray ??= token;
      afterTaken = false;
      rest.push(token);
      continue;
    }
    afterTaken = true;
    if (separator !== -1) {
      taken.push({ flag, value: token.slice(separator + 1) });
      continue;
    }
    if (taken === json) {
      taken.push({ flag });
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("-")) {
      taken.push({ flag, value: next });
      index++;
    } else {
      taken.push({ flag });
    }
  }
  return { print, allow, json, rest, ...(stray === undefined ? {} : { stray }) };
}

const secondPrompt = (word: string): UsageError =>
  fail(
    problem(
      undefined,
      `${PRINT_SHORT_FLAG} takes one prompt, but "${word}" came after it; quote the whole prompt as one argument`,
    ),
  );

function parseAllow(
  value: string,
):
  | { readonly ok: true; readonly allow: AllowedTools }
  | { readonly ok: false; readonly message: string } {
  const names = value.split(",").map((name) => name.trim());
  if (names.some((name) => name === "")) {
    return {
      ok: false,
      message: `${ALLOW_FLAG} "${value}" has an empty name; separate the tool names with commas`,
    };
  }
  if (!names.includes(ALLOW_ALL)) return { ok: true, allow: [...new Set(names)] };
  return names.length === 1
    ? { ok: true, allow: ALLOW_ALL }
    : { ok: false, message: `${ALLOW_FLAG} ${ALLOW_ALL} allows every tool, so give it alone` };
}

export function parseOneShotArgs(
  argv: readonly string[],
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): ParseOneShotArgsResult {
  const { print, allow, json, rest, stray: afterPrompt } = takeOwnFlags(argv);
  const [first, second] = print;
  if (first === undefined) {
    return fail(problem(PRINT_FLAG, `${PRINT_SHORT_FLAG} is required`));
  }
  if (second !== undefined) {
    return fail(problem(second.flag, `${PRINT_SHORT_FLAG} takes one prompt and was given twice`));
  }
  // An explicit empty prompt is still a usage error; an omitted one is read from standard input.
  if (first.value !== undefined && first.value.trim() === "") {
    return fail(
      problem(
        first.flag,
        `${first.flag} requires a non-empty prompt (for a prompt that starts with "-", use ${PRINT_FLAG}=<prompt>)`,
      ),
    );
  }
  const [jsonFlag, secondJson] = json;
  if (secondJson !== undefined) {
    return fail(problem(JSON_FLAG, `${JSON_FLAG} was given more than once`));
  }
  if (jsonFlag?.value !== undefined) {
    return fail(problem(JSON_FLAG, `${JSON_FLAG} takes no value`));
  }
  if (afterPrompt !== undefined) return secondPrompt(afterPrompt);
  const resume = rest.find((token) => RESUME_FLAGS.has(token));
  if (resume !== undefined) {
    return fail(
      problem(
        resume,
        `${resume} opens the Session picker, which ${PRINT_SHORT_FLAG} has not; use --continue or --session <id>`,
      ),
    );
  }
  const stray = rest.find((token) => !token.startsWith("-"));
  let allowed: AllowedTools | undefined;
  const [allowFlag, secondAllow] = allow;
  if (secondAllow !== undefined) {
    return fail(problem(ALLOW_FLAG, `${ALLOW_FLAG} was given more than once`));
  }
  if (allowFlag !== undefined) {
    if (allowFlag.value === undefined) {
      return fail(problem(ALLOW_FLAG, `${ALLOW_FLAG} requires a value`));
    }
    const parsed = parseAllow(allowFlag.value);
    if (!parsed.ok) return fail(problem(ALLOW_FLAG, parsed.message));
    allowed = parsed.allow;
  }
  const parsed = parseInteractiveArgs(rest, cwd, platform, WITHOUT_PICKER);
  if (!parsed.ok) {
    // A second prompt shows as an argument that no flag takes.
    if (stray !== undefined && parsed.message === `unexpected argument "${stray}"`) {
      return secondPrompt(stray);
    }
    return parsed;
  }
  const { pickSession: _pickSession, ...args } = parsed.args;
  return {
    ok: true,
    args: {
      ...args,
      ...(first.value === undefined ? {} : { prompt: first.value }),
      ...(allowed === undefined ? {} : { allow: allowed }),
      ...(jsonFlag === undefined ? {} : { json: true as const }),
    },
  };
}

// `--allow` or `--json` without `-p` is a usage error of the interactive path.
export const oneShotFlagWithoutPrint = (argv: readonly string[]): UsageError | undefined => {
  if (argv.some((token) => token === ALLOW_FLAG || token.startsWith(`${ALLOW_FLAG}=`))) {
    return fail(problem(ALLOW_FLAG, `${ALLOW_FLAG} works only with ${PRINT_SHORT_FLAG}`));
  }
  if (argv.some((token) => token === JSON_FLAG || token.startsWith(`${JSON_FLAG}=`))) {
    return fail(problem(JSON_FLAG, `${JSON_FLAG} works only with ${PRINT_SHORT_FLAG}`));
  }
  return undefined;
};
