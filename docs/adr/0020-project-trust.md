# Project trust

Status: accepted

Date: 2026-12-21

## Context

A repository can hold files that make Coding Agent run code or change its behavior: repository
Extensions run in-process (ADR 0011 §2.6), and the Repository Settings File changes settings such as
`defaultTools` (ADR 0016). Opening a cloned repository must not run its code before the person
agrees. Item 16 of the Pi feature gap asks for one remembered decision for each project.

Until now two separate gates enforced this, each with its own flag: the Extension Trust Gate
(`--trust-repo-extensions`) and the Settings Trust Gate (`--trust-repo-settings`). ADR 0016 §1.2
promised that item 16 replaces only their implementations. ADR 0016 §1.4 reserved the global-only
key `defaultProjectTrust`, and §5.2 deferred `isProjectTrusted()` and `project_trust` to item 16.
This record keeps that promise.

This records the decisions of the map
[Wayfinder: Stage 5 Group 1, Session export and Project trust](https://datn-fit-hcmus.atlassian.net/browse/CDA-465):

- [Research Pi's project trust and trust in other agents](https://datn-fit-hcmus.atlassian.net/browse/CDA-467)
  read Pi at `earendil-works/pi` `main` `992d4b2`, Codex, Gemini CLI, Claude Code and VS Code, and
  wrote [`docs/research/project-trust.md`](../research/project-trust.md).
- [Decide the Project Trust store, decision order, and what it gates](https://datn-fit-hcmus.atlassian.net/browse/CDA-470)
  settled §§1–4.
- [Decide the Project Trust seam for other groups, the Extension API, and /trust](https://datn-fit-hcmus.atlassian.net/browse/CDA-471)
  settled §§5–7.
- [Prototype the Project Trust dialog in the Full-screen TUI](https://datn-fit-hcmus.atlassian.net/browse/CDA-472)
  settled §7.2 on branch `prototype/cda-472-trust-dialog`.

## Decision

### 1. What Project Trust gates

A Gated Resource is something in a repository that loads only when its Repository Root is trusted.

- Gated:
  - Repository Extensions (`<repo>/.coding-agent/extensions/`), through the Extension Trust Gate.
  - The Repository Settings File, through the Settings Trust Gate. This covers every
    repository-overridable key, `defaultTools` included.
  - Any resource that another feature registers through the seam (§5). Group 2 plans to register
    repository MCP configuration (item 15). This record does not decide its file or format.
- Not gated, unchanged:
  - Repository Skills ([ADR 0015](./0015-skills.md) §2.4) and Prompt Templates
    ([ADR 0014](./0014-slash-commands.md) §4.2). They are text that the model reads, not code that
    runs in the process. Group 2 owns those ADRs and may register them through the seam later.
  - `AGENTS.md` and the other context files (ADR 0003).
- Project Trust decides what loads. The Approval Policy and the Path Jail (ADR 0001) stay the
  boundary for what tools do.

### 2. Decision order

The first rule that matches decides, once at startup and again on every `/reload`:

1. `--no-trust-project`: untrusted for this process.
2. `--trust-project` (new): trusted for this process. Nothing is saved.
3. `--trust-repo-extensions` and `--trust-repo-settings`: each still allows its one resource for
   this process, as in Stage 2 and Stage 4. They do not trust the other resources.
4. The saved decision in the Trust Store (§3) for this Repository Root.
5. `defaultProjectTrust` from the Global Settings File: `"ask"` (default), `"always"` or `"never"`.
   A Repository Settings File that sets it is ignored with the global-only notice of ADR 0016 §1.4.
6. Ask the person (§7). Until the person answers, the Repository Root is untrusted.

`--trust-project` and `--no-trust-project` together are a usage error, exit code 2.

### 3. Trust Store

- One file: `<CODING_AGENT_HOME>/trust.json`.

  ```json
  {
    "version": 1,
    "roots": {
      "d:/work/acme-shop": { "decision": "trusted", "decidedAt": "2026-12-21T07:40:00.000Z" }
    }
  }
  ```

- The key is the Repository Root through the existing `canonicalPathKey` (lower case on Windows).
  Only an exact match counts. A decision for a parent folder does not apply to a child folder.
- A `--worktree` Session uses the Repository Root of the checkout that started it, so one decision
  covers its Worktrees.
- Writes take the ADR 0016 lock (a `wx` lock file), write a sibling temporary file and rename it
  into place, with mode `0o600`. Error messages name the file and never print its content.
- A damaged, unreadable or newer file counts as "no saved decisions". Coding Agent shows one
  notice and never overwrites that file. `/trust` then refuses to save with `write_failed`.
- "Trust this session only" is held in memory and never written.

### 4. When a decision is needed

- Coding Agent asks only when the Repository Root has at least one Gated Resource present. A root
  with none never asks, and nothing is saved for it.
- If a Gated Resource appears later and there is no decision, the next `/reload` asks.
- A saved "untrusted" decision never asks again. The person changes it with `/trust`.
- Headless `coding-agent run`, `--profile terminalbench` included, is unchanged. It never loads
  repository Extensions or the Repository Settings File, and it never reads the Trust Store.
  `coding-agent run` rejects unknown flags, so `--trust-project` there is a usage error.

### 5. The seam: `ProjectTrust`

`@coding-agent/coding-agent` owns an internal service under `src/trust/`. It is not exported from the
package root.

```typescript
type GatedResourceId = "extensions" | "settings" | (string & {});

interface GatedResource {
  readonly id: GatedResourceId; // "mcp" for Group 2
  readonly label: string; // shown in the Trust dialog, for example "MCP servers"
  detect(repoRoot: string): Promise<readonly string[]>; // paths found, [] when none
}

type ProjectTrustState = {
  readonly decision: "trusted" | "untrusted" | "undecided";
  readonly source: "flag" | "saved" | "session" | "default" | "none";
  readonly decidedAt?: string;
};

interface ProjectTrust {
  readonly repoRoot: string;
  state(): ProjectTrustState;
  isTrusted(resource: GatedResourceId): boolean;
  registerResource(resource: GatedResource): void;
  subscribe(listener: () => void): () => void;
  decide(choice: "trust" | "trust_session" | "distrust" | "later"): Promise<ProjectTrustDecideResult>;
}
```

- Coding Agent builds one `ProjectTrust` for each process from the Repository Root, the flags, the
  Trust Store and `defaultProjectTrust`.
- Coding Agent registers `"extensions"` and `"settings"` itself. Another feature registers its own
  id in the startup wiring, before the first resolve. `registerResource` after that throws.
  Extensions cannot register resources.
- `isTrusted(id)` follows §2. A per-resource flag makes only its own id true.
- `/reload` reads the Trust Store again, runs every `detect` again, and then evaluates both gates as
  today. A session-only choice survives `/reload`.
- `subscribe` listeners run after the new state is known and before resources load, so a feature can
  start or stop what it gates in the same reload.

### 6. The two gates and the Extension API

- `createProjectExtensionTrustGate(projectTrust)` and
  `createProjectSettingsTrustGate(projectTrust)` replace `createPreProjectTrustGate` and
  `createPreProjectSettingsTrustGate`. They read `isTrusted("extensions")` and
  `isTrusted("settings")`.
- The `ExtensionTrustGate` and `SettingsTrustGate` interfaces, their call sites, and the skip codes
  `untrusted_repo_extension` and `untrusted_repo_settings` do not change.
- The skip reasons change. They name `/trust` first and `--trust-project` second:
  - "Repository Extension skipped: this repository is not trusted (run /trust or pass
    --trust-project)"
  - "Repository Settings File skipped: this repository is not trusted (run /trust or pass
    --trust-project)"
- The same wording replaces the other texts that name `--trust-repo-*`: the Extension runtime hint,
  the Settings Manager notice, the `/settings` refusal and the `untrusted` explanation in the
  settings view.
- `ExtensionContext` gains read-only `isProjectTrusted(): boolean`, as ADR 0016 §5.2 named it. It is
  true only when the state is `trusted`. It stays false when only `--trust-repo-extensions` lets the
  Repository Extensions run.
- Pi's `project_trust` hook, an Extension that answers the trust question, is not added. Code would
  decide whether code runs.

### 7. `/trust` and the Trust dialog

#### 7.1 Model and Actions

- `TuiModel` gains `projectTrust?: TuiProjectTrust`: the Repository Root, the state, the Gated
  Resources found (label and paths) and `ask: boolean`.
- A new Built-in Slash Command `/trust`, `"Show or change whether this repository is trusted"`, no
  arguments. It returns the `TuiClientAction` `{ type: "open_trust" }`, which opens the Trust dialog
  with the current state, also when nothing needs a decision.
- A new JSON-only Action `trust.decide { choice }`, with `choice` one of `"trust"`,
  `"trust_session"`, `"distrust"` or `"later"`. The first three save (or, for `"trust_session"`,
  hold in memory) and then run the `/reload` pipeline. Its reply carries the reload result.
  `"later"` is the Esc answer: it saves nothing, runs no reload, and stops the question for this
  process.
- Refusals: `run_active` during an Agent Run, `compacting` during a Manual Compaction, `stopping`,
  and `write_failed` when the Trust Store cannot be written. A refused choice changes nothing.

#### 7.2 The Trust dialog

- When `ask` is true, the overlay slot shows the Trust dialog first, before Approvals and Extension
  Dialogs. The Prompt waits behind it.
- At startup, the dialog shows after the TUI mounts. The Gated Resources stay unloaded until the
  choice, and the choice's `/reload` loads them.
- Text: "Trust this folder?", the Repository Root, each Gated Resource with at most 3 paths and then
  "+N more", and the line "Skills, Prompt Templates and AGENTS.md load either way." When a decision
  exists, the first line names it, for example "Trusted, saved 2026-12-21".
- Options, in order: Trust (saved), Trust this session only (memory), Do not trust (saved). Each has
  a short description at 80 columns and wider.
- The cursor starts on "Do not trust", so a reflexive Enter never loads repository code. Keys typed
  within `QUIET_MS` of the dialog opening are ignored, as in Extension Dialogs.
- Esc decides later: the root stays untrusted, and Coding Agent asks again at the next start, not on
  `/reload` in this process. When `/trust` opened the dialog and `ask` is false, Esc only closes it
  and sends no Action, and the hint ends in "Esc close".
- The body wraps long lines and never cuts them. The hint reads
  "Up/Down move · Enter choose · Esc decide later".

### 8. Amendments to earlier ADRs

- **[ADR 0004](./0004-package-apis-and-dependency-direction.md) §5**: `TuiModel.projectTrust`, the
  Action `trust.decide` and the `TuiClientAction` `open_trust`. No new tui export.
- **[ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §7.3, §9.1**: the Action
  `trust.decide`, and the flags `--trust-project` and `--no-trust-project`.
- **[ADR 0011](./0011-extensions-api.md) §2.6**: the new `ExtensionTrustGate` implementation and
  `ExtensionContext.isProjectTrusted()`.
- **[ADR 0014](./0014-slash-commands.md) §1.2, §2.2, §2.3**: the Built-in Slash Command `/trust`
  and the `ClientAction` `open_trust`.
- **[ADR 0015](./0015-skills.md) §2.4**: a note that repository Skills stay ungated.
- **[ADR 0016](./0016-settings-manager.md) §1.2, §1.4, §5.2**: the new `SettingsTrustGate`
  implementation, the key `defaultProjectTrust`, and `isProjectTrusted()`.

Confirmed zero changes to:

- [ADR 0001](./0001-tool-contracts-and-safety-policy.md): the Approval Policy and the Path Jail.
- [ADR 0005](./0005-terminalbench-evaluation-protocol.md): headless `coding-agent run` and
  `--profile terminalbench`.
- Packages `@coding-agent/ai`, `@coding-agent/agent-core` and `@coding-agent/tools`.

### 9. Amendments

On 2026-12-30, [Wayfinder: Stage 6 Group 1, RPC mode, SDK and ACP](https://datn-fit-hcmus.atlassian.net/browse/CDA-543) ([ADR 0025](./0025-rpc-mode.md), [ADR 0026](./0026-one-shot-mode.md), [ADR 0028](./0028-acp-agent.md)) amended this record:

- **Who is asked** (§4, §7.2): the order of §2 holds for every Client. When nothing decides, the
  repository stays untrusted until someone answers. RPC mode puts the question into the state, and
  prompts do not wait for it. The ACP agent asks in the thread before the first prompt runs.
  One-shot mode never asks, and names what it skipped on standard error. See ADR 0025 §4.3,
  ADR 0026 §5 and ADR 0028 §6.
- **The question in the state** (§7.1): it moves into the Session Controller's state, with the
  resources it is about, and `trust.decide` is open to every Client. See ADR 0025 §§5.6, 5.8.
- **Flags of the ACP agent** (§2): `coding-agent acp` refuses `--trust-project`, because one process
  opens many repositories. `--no-trust-project` stays. See ADR 0028 §1.

On 2026-12-30, [Wayfinder: Stage 6 Group 2, Package manager](https://datn-fit-hcmus.atlassian.net/browse/CDA-566) ([ADR 0030](./0030-package-manager.md)) amended this record:

- **Dedicated `Gated Resource`: `"packages"` (`Repository Packages`)** (§1, §2, §5, §7.2): loading
  repository `Package`s (including Skills and Prompt Templates bundled inside them), applying
  repository `autoload: false` delta filters, and running mutating `--repository` package CLI
  commands require `projectTrust.isTrusted("packages")`, satisfied only by full `Project Trust`
  (never `--trust-repo-settings` or `--trust-repo-extensions` alone, with no `--trust-repo-packages`
  flag). `detect(repoRoot)` inspects both `<repoRoot>/.coding-agent/settings.json`
  (containment-checked, read-only) and `<repoRoot>/.coding-agent/packages/` and reports redacted
  canonical identities capped at 3 plus `"+N more"`. The `Trust dialog` line in §7.2 narrows to
  `"Standalone Skills, Prompt Templates and AGENTS.md load either way."` Cancelling or failing
  post-trust auto-install never reverts the saved `Project Trust` decision. See ADR 0030 §§3.2,
  3.3, 5.2.

## Considered options

- **Gate everything in the repository, like Pi**: it would reverse Group 2's ADR 0014 and ADR 0015
  and block plain text files. Rejected.
- **Gate only code**: it would leave `defaultTools` and the other repository settings open.
  Rejected.
- **Ancestor lookup, like Pi**: one choice on a home folder would trust every repository under it.
  Rejected.
- **Store the decision inside the repository**: the repository could write its own trust. Rejected.
- **The per-resource flags imply full trust**: old scripts would load more than they asked for.
  Rejected.
- **`defaultProjectTrust` in the Repository Settings File**: a repository could trust itself.
  Rejected.
- **Ask on stdin before the TUI mounts**: it breaks the one-screen rule of ADR 0009 and does nothing
  for `/reload`. Rejected.
- **Ask through a select Extension Dialog** (prototype variant A): it shows no paths, needs a fake
  `extensionId`, and an Extension could imitate it. Rejected.
- **A new generic gate interface that replaces both gates**: it breaks the ADR 0011 and ADR 0016
  call sites for no gain. Rejected.
- **Each feature reads `trust.json` itself**: three readers of one file and three decision orders.
  Rejected.
- **The `project_trust` Extension hook**: code would decide whether code runs. Rejected.

## Consequences

- One decision covers every Gated Resource of a Repository Root, and the person sees what it
  covers before choosing.
- The old flags keep working, so Stage 2 and Stage 4 scripts do not change.
- Group 2 registers MCP through the seam and reads `isTrusted("mcp")`. Skills and Prompt Templates
  stay as Group 2 decided, and Group 2 can opt them in later.
- Group 3's `defaultTools` is covered through the Settings Trust Gate with no change on their side.
- `packages/coding-agent/CONTEXT.md` updates **Project Trust** and gains **Trust Store** and
  **Gated Resource**. `packages/tui/CONTEXT.md` gains **Trust dialog**.
- Build tickets are in the epic "Build Stage 5: Session export and Project trust".
