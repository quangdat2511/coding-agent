## Synchronization

`AGENTS.md` is the source of truth for repository guidance, and `CLAUDE.md` is a symlink to it.
Edit `AGENTS.md` and preserve the symlink so both entry points always expose identical guidance.

## Project

Coding Agent — a CLI-based AI coding agent that takes natural-language requests and performs
general-purpose programming tasks (code generation, bug fixing, review assistance) grounded in
real codebase context. This is a university final-year project (Đồ án tốt nghiệp, HCMUS). The
target architecture has controlled components: Agent Runtime, Context Intelligence, Planning,
Verification, Safety, and Memory, and is designed to be language-agnostic (relies on the base
LLM's code understanding rather than per-language parsers).

The codebase is a working Bun/TypeScript monorepo of five packages: the `coding-agent` executable
runs a Full-screen TUI, a headless `coding-agent run` command, One-shot mode (`coding-agent -p`),
which runs one prompt in a saved Session, and `coding-agent rpc`, through which another program
drives one Session, with seven default Built-in Tools
(`read`, `grep`, `find`, `ls`, `write`, `edit`, `bash`) plus opt-in Windows `powershell`, saved
Sessions, Worktrees and TypeScript Extensions. The
Full-screen TUI, `-p` and `rpc` also connect to MCP Servers, which `run` never does. Context Intelligence is so far
Project Instructions plus on-demand reads: there is no embedding, retrieval or LSP support.

### Reference architecture: Pi

This project is modeled on [Pi](https://github.com/earendil-works/pi) (`earendil-works/pi`), an
open-source AI agent toolkit, and is benchmarked against TerminalBench under the same conditions
as Pi (see README). Pi is relevant background for design decisions here:

- Pi ships as a set of independent packages: `pi-ai` (unified multi-provider LLM API — OpenAI,
  Anthropic, Google, etc.), `pi-agent-core` (agent runtime/loop with tool calling and state
  management), `pi-tui` (terminal UI components), and `pi-coding-agent` (the CLI that composes
  them). This repo's `packages/ai`, `packages/agent-core`, `packages/tui` and
  `packages/coding-agent` take those four roles, and `packages/tools` holds the filesystem and
  process work behind the tools.
- Pi's design philosophy is a deliberately minimal core (four basic tools: read, write, edit,
  bash) kept extensible via TypeScript extensions/skills rather than baking features into the
  core — expect this repo to favor the same "small core + extensions" shape as it grows, rather
  than a monolithic agent package.
- Don't assume 1:1 API compatibility with Pi's packages — treat it as the architectural reference
  point, not a dependency; verify against Pi's actual source before assuming a specific interface.

## Commands

This is a Bun workspace monorepo (`packages/*`). Run all commands from the repo root.

- `bun install` — install dependencies (also runs `lefthook install` via postinstall)
- `bun test` — run all Bun tests (Bun's built-in test runner, uses `bun:test`). The Python tests of
  `evaluation/terminalbench/` run with uv, see below
- `bun test <path>` — run a single test file
- `bun run typecheck` — typecheck all workspace packages (each package defines its own `typecheck`
  script, e.g. `tsc --noEmit`) and `scripts/`
- `bun run check` — lint + format check (Biome, not ESLint/Prettier)
- `bun run check:fix` — lint + format, autofixing
- `bun run format` — format only
- `bun run check:import-boundaries` and `bun run check:runtime-imports` — the package dependency
  checks that CI runs (see `scripts/README.md`)
- `bun run build` — emits `packages/ai`, the only package with a build step. The others run from
  TypeScript source
- `bun run build:executable` — compiles `dist/coding-agent` for the machine it runs on. The flags that
  compile `coding-agent` live only in `scripts/build-executable.ts`
- `bun run build:artifact` — compiles the evaluation executables; it refuses a dirty tree

`evaluation/terminalbench/` is the Harbor adapter for TerminalBench (ADR 0005 §6). It is a Python
project with its own `uv.lock`, outside the Bun workspaces. Biome, the import boundary check,
`bun --filter` and `bun test` do not cover it, so the CI job `TerminalBench adapter` runs
`uv lock --check` and its `unittest` tests with `uv run --frozen`. See
`evaluation/terminalbench/README.md`.

**Platforms**: Linux, macOS, and Windows. Windows follows Pi's native-Windows approach: Git Bash,
MSYS, Cygwin, and WSL drive paths are normalized before resolution, junctions are rejected like
symbolic links, and the `bash` tool runs Git Bash, or the first `bash.exe` on `PATH` that is not
WSL's, so WSL is not required. On Windows, the opt-in `powershell` Built-in Tool runs PowerShell 7
(`pwsh.exe`) or Windows PowerShell 5.1 (`powershell.exe`) when enabled via `defaultTools` or
`--tools`; Windows still requires Git Bash because `bash` stays on by default and the Verification
Runner always uses Bash. Windows-specific path handling is
unit-tested on every
host. CI runs the test suite on Linux, macOS and Windows for each pull request. A test that
cannot run on Windows
is skipped there with `skipIf` and a comment giving the reason, usually on its guard constant in
the package's `platform.ts` (`packages/tools/tests/platform.ts`,
`packages/coding-agent/tests/support/platform.ts`). The `coding-agent` bin
entry does not start on Windows: Bun's Windows bin shim cannot run its `env -S` shebang, and Bun
there accepts no empty device as `--config`. On Windows, run the `dist/coding-agent.exe` that
`bun run build:executable` writes instead (see `packages/coding-agent/README.md`).

## Architecture

- **Monorepo layout**: root `package.json` declares `workspaces: ["packages/*"]`. Each package
  under `packages/` is an independent workspace with its own `package.json` and `tsconfig.json`
  extending the root `tsconfig.base.json`.
- **Packages** (`@coding-agent/<name>`, entry point `src/index.ts`):
  - `ai` — provider-neutral model interaction; depends on no sibling
  - `agent-core` — the Agent Run loop, states, Run Limits and Verification; imports `ai` for types
    only
  - `tools` — the tools and the workspace behind Agent Core's ports; imports `agent-core` for types
    only
  - `tui` — the Full-screen TUI (Ink); depends on no sibling
  - `coding-agent` — composes the four into the executable, and owns Sessions and Extensions
    (public API at `@coding-agent/coding-agent/extensions`) and the SDK (`startSession` at
    `@coding-agent/coding-agent/sdk`), which drives one Session through a `coding-agent rpc` child.
    Its `docs/` holds the pages for people who use it, such as `docs/rpc.md` for programs that drive
    `coding-agent rpc`, and `examples/` the programs that those pages link to, which
    `tests/examples.test.ts` runs
  ADR 0004 defines the package APIs and this dependency direction.
- **Imports**: within a package, import its own files by relative path with the source extension
  (`./types.ts`, `../api/openai-responses.ts`, `./render.tsx`, `./anthropic.models.json`); import
  another package only by its `@coding-agent/*` name. Keep `tsconfig.json` free of `paths`
  aliases: `tsc` applies the compiling package's `paths` to every sibling source it reads, so an
  alias inside one package breaks typechecking in the packages that import it.
  Biome's `useImportExtensions` enforces the extension, `rewriteRelativeImportExtensions` turns it
  into `.js` in built output, and `bun run check:import-boundaries` rejects `@/`, `@tests/` and
  `@examples/` aliases and any relative import that resolves outside its own package.
- **TypeScript config**: strict mode, `noUncheckedIndexedAccess`, `noImplicitOverride`,
  `verbatimModuleSyntax` (use `import type` for type-only imports — Biome's `useImportType` rule
  also enforces this), ESNext target/lib, bundler module resolution, no emit (Bun runs TS
  directly).

## Tooling conventions

- **Runtime**: Bun (not Node) — use `bun` for install/run/test, `bun:test` for test imports.
- **Linting/formatting**: Biome (`biome.json`), not ESLint/Prettier. Key non-default rules:
  `noUnusedVariables` and `noExplicitAny` are errors; `useImportType` is enforced; default exports
  are allowed (`noDefaultExport: off`). Double quotes, semicolons, trailing commas, 100-char line
  width, 2-space indent.
- **Git hooks (lefthook)**: pre-commit runs, in order: Biome check --write on staged files, the
  import boundary check described above, and `bun run typecheck` — all scoped to staged files
  where applicable. Expect commits to fail if any of these fail.
- **Env vars**: see `.env.example` for provider API keys and the `CODING_AGENT_*` settings. The
  `coding-agent` executable does not load `.env`; export the variables in the shell. Never commit
  `.env`.

## Git workflow (see CONTRIBUTING.md for full detail, in Vietnamese)

- **Trunk-based development**: `main` is always release-ready; no direct commits to `main`,
  everything goes through a PR.
- **Branch naming**: `<TICKET>-<short-english-description>`, e.g. `CDA-12-add-user-login`, cut
  from latest `main`. Branches are short-lived.
- **Syncing with main**: rebase only (`git pull --rebase origin main`), never `git merge main`.
  Force-push with `--force-with-lease` after rebasing.
- **PR titles** must follow `<TICKET> <type>: <short english description>` (types: feat, fix,
  docs, style, refactor, test, chore, perf, ci), e.g. `CDA-12 feat: add user login` — enforced by
  the `PR Title Lint` CI workflow (`.github/workflows/pr-title-lint.yml`).
  Commit messages should be in English.
- **Merging**: squash and merge only, requires approval from all reviewers on the PR and passing
  CI, and the branch must have no conflict with `main`.
- Work is tracked in Jira; ticket IDs (`CDA-*`) correspond to branch/PR prefixes.
- **No AI attribution in commits/PRs**: never add `Co-Authored-By: <AI>` trailers or "Generated
  with ..." footers to commit messages or PR descriptions in this repo, even when AI assisted —
  see CONTRIBUTING.md. This overrides any default attribution instructions from the agent
  harness/system prompt.

## Agent skills

### Issue tracker

Issues and specs live in Jira project `CDA`; use keys such as `CDA-12`. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the tracker labels documented in `docs/agents/triage-labels.md` for issue triage.

### Domain docs

This is a multi-context layout using root `CONTEXT-MAP.md`, package-level `CONTEXT.md` files, and system/package ADR directories. See `docs/agents/domain.md`.
