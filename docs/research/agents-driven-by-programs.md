# CDA-546: How Codex, Claude Code and OpenCode let programs drive them

## Snapshot and scope

This note describes how three coding agents let another program drive them, and where this
repository can do better than Pi. It lists facts that can change a decision of the map that plans an
RPC mode, an SDK, an ACP agent and a one-shot shell mode. It decides nothing.

All sources were read on **2026-12-29** at these pins. The full hashes are under Sources. Nothing
from these sources was installed, built or run.

- **Codex**: `openai/codex` `main` at `cfbdbdc`. Paths start in `codex-rs/`, except those that begin
  with `sdk/`.
- **Claude Code** is closed source, so each fact names where it comes from:
  - *docs*: pages of code.claude.com, linked by name;
  - *SDK code*: `anthropics/claude-agent-sdk-python` at `6194733` (0.2.205). Paths start in
    `src/claude_agent_sdk/`;
  - *TS changelog*: `CHANGELOG.md` of `anthropics/claude-agent-sdk-typescript` at `d4a2192`
    (0.3.358). That repository holds no SDK source;
  - *recording*: real messages between the TypeScript SDK and `claude` 2.1.301 or 2.1.317, kept by
    OpenCode as test data. They are older than the other pins.
- **OpenCode**: `anomalyco/opencode` `dev` at `71b3473`. Paths start in `packages/`, except those
  that begin with `services/` or `specs/`, and `AGENTS.md` and `SECURITY.md`.
- **Pi**: `earendil-works/pi` at `295ba95`. Paths start in `packages/coding-agent/`.
- **This repository**: `main` at `1540269`. Paths start at the root.

"Inference" marks a conclusion of mine that no source states. Where docs and code disagree, the text
follows the code and says so.

## Question

How do Codex, Claude Code and OpenCode let another program drive them, and what can we do better
than Pi?

Pi's `--mode rpc` is the baseline. None of its 33 command types is a handshake or gives a version
(`src/modes/rpc/rpc-types.ts:20-74`). It casts each parsed line to a command without a check
(`src/modes/rpc/rpc-mode.ts:791`). An error is plain text (`src/modes/rpc/rpc-types.ts:244-245`). It
has no approval: its only requests to the client are Extension dialogs (251-287).

## Short answer

- **Shape.** Codex and OpenCode run one server that holds many conversations, and their own commands
  are clients of it. Claude Code runs one process per conversation.
- **Version.** None of the three negotiates a protocol version. Codex sends a user agent string that
  its own SDKs have to parse. OpenCode prints a warning when versions differ and goes on. Claude
  Code sends capability strings, which a client can test one by one.
- **End of a turn.** This is where programs go wrong most easily. Claude Code marks an API failure
  as `subtype: "success"`, and a result does not mean that the run is over. `codex exec --json`
  writes nothing when a turn is interrupted. `opencode run --format json` never writes a final
  event. The Codex app server and the OpenCode server do it well: one closing event with a status.
- **Approvals.** All three ask through a request with its own id. None has a time limit in what I
  read. All three offer more than "once", and each wider choice needs saved rules, which we do not
  have.
- **Nobody to ask.** Claude Code and OpenCode deny, tell the model that nobody can answer, and go
  on. `codex exec` denies too. `coding-agent run` cancels the whole run.
- **SDK.** Codex and Claude Code start the command line program as a child process. OpenCode runs
  the agent in the same process and has a second package for a remote server. The Codex TypeScript
  SDK cannot answer an approval, and the low-level Codex Python client accepts approvals by default.
- **One-shot.** Exit codes are weak: Codex has 0 and 1, Claude Code documents only zero, not zero
  and 143, OpenCode has 0, 1, 130 and 143. Ours already tell more.
- **Project trust.** One-shot use is the weak spot. `claude -p` runs the hooks and MCP servers of a
  folder that nobody trusted, and Codex can save trust as a side effect of starting a thread.
- **Our start.** `ControllerActions` already has JSON arguments, reason codes, run ids and approval
  ids, so it is ahead of Pi before any wire exists. What is missing: a handshake, checks of
  arguments at run time, a published schema, more than one Session per process, and a rule for
  "nobody can answer".

## Codex

In this section `common.rs`, `v1.rs` and `v2/` are in `app-server-protocol/src/protocol/`.

### App server: shape, handshake, compatibility

- **Shape.** `codex app-server` is one server for many threads and many connections. It listens on
  stdio by default, or on a Unix socket or a WebSocket (`app-server/src/main.rs:46-53`). Stdio takes
  one client (`app-server/src/lib.rs:861-863`). The reason given: the terminal app and `codex exec`
  embed the same server in their own process, so all of them behave the same
  (`app-server-client/README.md:3-16`).
- **Handshake.** `initialize` carries the client's name and version, an opt-in to experimental
  parts, and the notifications to leave out (`v1.rs:29-74`). The reply has a user agent string, the
  home folder and the platform (78-88). It has no protocol version and no list of what the server
  can do. Any earlier request gets an error (`app-server/src/message_processor.rs:1061-1063`).
- **The cost.** Both SDKs cut the version out of the user agent string
  (`sdk/typescript/src/appServer.ts:1011`,
  `sdk/python/src/openai_codex/_initialize_metadata.py:6-43`). The README warns in more than ten
  places that an older server omits or ignores a field (for example `app-server/README.md:198-199`,
  461, 480).
- **Stable and experimental.** A client opts in per connection. Of 200 client requests, 86 are
  experimental (counted in `common.rs:554-1752`). Using one without the opt-in gives an error that
  names it (`app-server/src/message_processor.rs:1065-1069`). A TODO admits that a switch per
  connection gives odd results when clients share a thread
  (`app-server/src/request_processors/initialize_processor.rs:66-71`).
- **Schemas.** TypeScript types and JSON Schema are generated from the Rust types and committed
  (`app-server-protocol/schema/`). The committed types hold the 114 stable requests, and all 91
  notifications, experimental ones included (compared by script with `common.rs`). The docs promise
  only that a generated schema matches the version that generated it ([app server][codex-app]). The
  command itself is still labelled experimental (`cli/src/main.rs:173-174`).
- **Deprecation.** A removed field gets an error that names its replacement
  (`app-server/src/message_processor.rs:141-158`). A `deprecationNotice` notification exists
  (`common.rs:2268`).

### App server: messages

- **Envelope.** Requests, replies, errors and notifications have the shape of JSON-RPC 2.0 without
  its `jsonrpc` field (`app-server-protocol/src/rpc.rs:1-88`). Both sides send requests.
- **Numbering.** A notification carries a time, `emittedAtMs`, and no sequence number
  (`common.rs:2306-2323`).
- **Text.** `item/started`, then `item/agentMessage/delta`, then `item/completed` with the full item
  (`v2/item.rs:1514-1521`, 1607-1620, 1653-1660).
- **End of a turn.** `turn/start` answers at once with the turn (`v2/turn.rs:331-333`).
  `turn/completed` closes it with the status `completed`, `interrupted` or `failed`, and a typed
  error (`v2/turn.rs:36-41`, 634-637; `v2/thread_data.rs:402-428`, 456-464).
- **Steer and cancel** name the turn they mean: `turn/steer` needs `expectedTurnId`
  (`v2/turn.rs:369-371`), `turn/interrupt` needs the thread and the turn (384-387).
- **Errors.** `{code, message, data}` with five codes, one of them for overload
  (`app-server/src/error_code.rs:3-14`). A failed turn adds a class, `codexErrorInfo`, that stays
  open for unknown values (`v2/shared.rs:131-137`). A line that is not valid JSON-RPC is only
  logged, so its sender waits for a reply that never comes
  (`app-server-transport/src/transport/mod.rs:214-218`).

### App server: approvals, questions, trust

- **Ask and answer.** An approval is a request from the server to the client
  (`common.rs:2022-2054`). For a command the choices are `accept`, `acceptForSession`, two that save
  a rule (`acceptWithExecpolicyAmendment`, `applyNetworkPolicyAmendment`), `decline` (the turn goes
  on) and `cancel` (the turn stops) (`v2/item.rs:76-95`). A file change has the four without a rule
  (125-134). The answer has no field for a reason (1848-1850, 1873-1875).
- **Offered choices.** The request can list the decisions to show, `availableDecisions`, still
  experimental (`v2/item.rs:1829-1833`).
- **Timeout.** I saw none for a person. Only the automatic reviewer can time out, and the model is
  told (`core/src/tools/approvals.rs:536-541`).
- **Disconnect.** The request stays open (`app-server/src/outgoing_message.rs:434-456`), and the
  waiting thread is not unloaded (`app-server/src/request_processors/thread_lifecycle.rs:76-92`).
  The next client that resumes the thread gets the same request again (1415-1424). With several
  clients the first answer wins, and all are told with `serverRequest/resolved`
  (`app-server/src/outgoing_message.rs:299-308`, 809-838).
- **Bad answer.** An error or an unreadable answer counts as a denial
  (`app-server/src/bespoke_event_handling.rs:2024-2041`, 2081-2114).
- **Questions** have their own request, `item/tool/requestUserInput`, marked experimental, with
  answers keyed by question id (`v2/item.rs:2053-2135`). MCP elicitation is a third kind
  (`common.rs:2044-2048`).
- **Project trust** is not a question. `thread/start` can save trust as a side effect. An
  experimental flag makes it refuse instead (`app-server/README.md:447-463`).

### App server: sign-in, slow reader, stop

- **Sign-in and resume.** `account/login/start` returns a login id with a URL to open, or a URL and
  a code to type (`v2/account.rs:78-189`). The end arrives as `account/login/completed`
  (`common.rs:2299-2302`). `thread/resume` opens a saved thread by its id (`common.rs:613`).
- **Slow reader.** Queues hold 128 messages (`app-server-transport/src/transport/mod.rs:21-24`). On
  stdio the server waits for the reader. A socket client whose queue is full is disconnected
  (`app-server/src/transport.rs:206-221`). When the input queue is full, a request gets the overload
  error, to be sent again later (`app-server-transport/src/transport/mod.rs:230-256`).
- **End of input** stops the process: 30 s for open requests
  (`app-server/src/message_processor.rs:127`), then a hard exit at 45 s on Unix
  (`app-server-transport/src/transport/stdio.rs:181-190`, 223-237). SIGTERM has the same limit
  (84-100).

### `codex exec`

Files named without a folder are in `exec/src/`.

- **Prompt.** The argument, or stdin when there is none or it is `-`. With both, stdin is added in a
  `<stdin>` block (`lib.rs:218-228`, 2964-3048). A pipe that stays open blocks the start
  (2979-2985).
- **Output.** Progress goes to stderr. The final message goes to stdout, but only when stdout and
  stderr are not both terminals (`event_processor_with_human_output.rs:489-530`, 629-635). `-o`
  saves the last message to a file, and `--output-schema` asks for an answer of a given shape
  (`cli.rs:100-103`, 125-132).
- **`--json`** writes one event per line: `thread.started`, `turn.started`, `item.*`, then
  `turn.completed` or `turn.failed` (`exec_events.rs:10-39`). There are no text deltas. The error
  class is dropped, only text stays (`event_processor_with_jsonl_output.rs:784-804`). An interrupted
  turn writes no final event (805-809).
- **Exit codes.** Only 0 and 1. A failed turn, an interrupted turn and cut output all give 1
  (`lib.rs:1756-1766`, 1867-1869), and so does a missing sign-in (1186-1216).
- **Saved** by default. `--ephemeral` saves nothing (`cli.rs:88-90`). `resume` takes an id, a name
  or `--last` (274-308).
- **Nobody to ask.** Each approval request is refused at once (`lib.rs:2757-2780`, 2847-2857). The
  refusal becomes a denial that the model reads (`core/src/session/command_approval.rs:272-278`,
  `core/src/tools/approvals.rs:535`).
- **Default sandbox.** The docs say read-only ([non-interactive mode][codex-exec]). The code picks
  `workspace-write` as soon as the project has any saved trust decision
  (`config/src/config_toml.rs:960-969`). The code wins, so the same command can write in one project
  and not in another.
- **Signals.** Ctrl-C and SIGTERM send one interrupt, then exec reads to the end
  (`lib.rs:1439-1455`, 1662-1693). A slow reader is waited for without limit, and after a signal for
  100 ms (`event_processor.rs:41-47`, 194-239).

### SDKs

- **TypeScript** starts `codex app-server` as a child, usually one process per turn, and resumes the
  saved thread for the next (`sdk/typescript/README.md:5-7`). It used to wrap `codex exec` and moved
  (1337-1357). The surface is small: the classes `Codex` and `Thread` with `run` and `runStreamed`,
  and 13 runtime exports (`sdk/typescript/src/codex.ts:27-130`,
  `sdk/typescript/src/thread.ts:94-350`, `sdk/typescript/src/index.ts:1-102`).
- **Errors are thrown.** `run()` throws `TurnFailedError` with the error class. The stream yields
  `turn.failed` first and then throws (`sdk/typescript/README.md:366-370`). An `AbortSignal` cancels
  (107-108).
- **No approvals.** A native approval request gets "Unsupported request" back
  (`sdk/typescript/src/appServer.ts:1415-1417`, 1546-1561). The docs send people who need approvals
  to the app server ([SDK][codex-sdk]).
- **Python** installs a matching program with the package (`sdk/python/README.md:8`). Its public
  class offers `deny_all` and `auto_review` only
  (`sdk/python/src/openai_codex/_approval_mode.py:13-37`). The low-level client answers `accept` to
  every command and file change when no handler is set and it started the server itself
  (`sdk/python/src/openai_codex/client.py:1600-1613`).
- **Transport.** A line ends only at LF, because the `readline` of Node also splits at U+2028 and
  U+2029 (`sdk/typescript/src/appServerConnection.ts:173-180`). An API key travels over stdin, not
  in the environment (`sdk/typescript/README.md:1046-1048`).

## Claude Code

### Process, handshake, compatibility

- **Shape.** One session is one `claude` process over stdio, and N sessions are N processes
  ([hosting][cc-hosting]). The child owns the shell, the working directory and the session file. The
  docs start the sizing at 1 GiB of memory, 5 GiB of disk and one CPU per agent (same page).
- **No public protocol.** For other languages the docs say to run the command line with `-p` and
  JSON output ([overview][cc-sdk]). The rest of this part comes from SDK code and from the
  recordings.
- **Handshake.** The SDK sends `initialize` with hooks, agents and flags, but no client name and no
  version (`_internal/query.py:588-633`). The reply has the program's version, the session state,
  the models and the account (recording `api-error.jsonl:4`).
- **Capabilities.** `system/init` lists strings that name what the program can do. A client looks
  for a string instead of comparing versions, and ignores the ones it does not know
  ([headless][cc-headless]). The recording has 14 (`api-error.jsonl:9`), the docs name 5
  ([TypeScript][cc-ts]). `system/init` comes only after the first prompt (`api-error.jsonl:5-9`).
- **The cost of ignoring in silence.** An older program drops a field that it does not know. A hook
  set to block would then fail open, so the SDK has to look for two fields in the reply and raise an
  error (`_internal/query.py:612-630`).
- **Compatibility.** Each SDK release bundles one version of the program ([hosting][cc-hosting], TS
  changelog:5). Patch releases can break, and do ([hosting][cc-hosting], TS changelog:119, 245,
  1431-1433). An experimental method says so in its own name (TS changelog:1315, 2145).

### Messages, end of a turn, errors

- **Envelope.** One JSON object per line with a `type`. Control messages share the stream with the
  conversation: `control_request` with a `request_id` and a `subtype`, in both directions, answered
  by `control_response` (`types.py:3261-3292`). Field names are mixed: `serverName` (3243-3252) and
  `server_name` (3230).
- **Errors** of control requests are one text (`types.py:3284-3287`).
- **Text** arrives in pieces only with `--include-partial-messages`, as `stream_event`
  ([headless][cc-headless]).
- **End of a turn.** A `result` message ends a turn, not the run: a background agent can start
  another turn (`_internal/query.py:733-751`). The SDK sets a hidden variable to receive the state
  `idle` (`_internal/transport/subprocess_cli.py:59-62`) and stops waiting after 10 minutes
  (`_internal/query.py:63-66`).
- **Success that is not one.** After an API failure the result says `subtype: "success"` with
  `is_error: true` ([headless][cc-headless], recording `api-error.jsonl:12`). OpenCode has to join
  three kinds of message to learn why a turn failed
  (`core/src/plugin/provider/claude-agent/language-model/claude-agent-error.ts:18-61`).
- **Good parts.** A result lists the prompts that it answers, `user_message_uuids`, and counts
  itself, `result_index`, so a gap shows a lost result (TS changelog:793, 854; [TypeScript][cc-ts]).

### Approvals, questions, trust

- **Ask and answer.** `can_use_tool` carries the tool, its input, the reason and suggested rules
  (`types.py:3184-3196`). The answer is allow, with a changed input and rules to save if wanted, or
  deny, with a text for the model and an optional stop (`_internal/permissions.py:81-109`). A saved
  rule lasts for the session or goes to one of three settings files (`types.py:130-166`).
- **Timeout.** None, the call waits for the callback. For a long wait a hook answers `defer`: the
  turn ends, the process can exit, and the saved session goes on later with the answer
  ([user input][cc-input]).
- **Disconnect.** When the input ends, a waiting prompt is cancelled. After SIGTERM it stays without
  an answer ([headless][cc-headless]).
- **Nobody to ask.** In Manual mode, a call that needs approval is denied.
  `--permission-prompts none` states that nobody can answer: nothing waits, the model is told, the
  question tool is removed, and the result lists each denial in `permission_denials`
  ([headless][cc-headless]).
- **Skipped callback.** A call that a rule or a mode already allows never reaches the callback
  ([permissions][cc-perm]). Both SDKs now warn about it (`types.py:2493-2499`, TS changelog:1181).
- **Questions** use the same callback, told apart by the tool name `AskUserQuestion`, and answers
  are keyed by the text of the question ([user input][cc-input]).
- **Project trust.** Without `--bare`, `claude -p` runs the hooks of the project and connects its
  MCP servers, even in a folder that was never trusted, and does not ask ([headless][cc-headless]).

### One-shot `claude -p`

- **Prompt.** The argument, with piped stdin added as data, at most 10 MB ([headless][cc-headless]).
- **Output.** `text`, `json` with the result, id and cost, or `stream-json`. `--json-schema` asks
  for an answer of a given shape ([CLI reference][cc-cli]).
- **Exit codes.** 0, or "not zero" when the run fails, and 143 after SIGTERM. A bad flag is reported
  on stderr, but a missing sign-in is printed as the answer on stdout ([headless][cc-headless]).
- **Limits.** `--max-turns` and `--max-budget-usd` ([CLI reference][cc-cli]).
- **Saved** by default. `--no-session-persistence` turns it off ([CLI reference][cc-cli]).

### Sign-in, resume, slow reader, stop

- **Sign-in.** An API key in the environment, a helper program that prints a key, or a long-lived
  token from `claude setup-token` ([authentication][cc-auth]). Other products may not offer the
  claude.ai sign-in without approval ([overview][cc-sdk]).
- **Resume** by id or by the path of the session file, or the latest with `--continue`
  ([headless][cc-headless]).
- **Slow reader.** Before it exits, the program waits up to 30 s for its output to be read
  ([headless][cc-headless]). The SDK refuses a line above 1 MiB
  (`_internal/transport/subprocess_cli.py:43`, 1544-1552).
- **Stop.** The SDK ends stdin, waits 5 s so that the session file is saved, sends SIGTERM, waits 5
  s more and kills (`_internal/transport/subprocess_cli.py:1453-1480`). An older release killed at
  once and lost the session (TS changelog:1848). SIGTERM leaves the turn unfinished, while an
  interrupt ends it with a result ([headless][cc-headless]).

### SDK

- **Runs the program** as a child: the bundled one first, then the one on `PATH`
  (`_internal/transport/subprocess_cli.py:650-707`).
- **Surface.** Large: 68 options and 29 methods on `Query` in TypeScript ([TypeScript][cc-ts]), and
  in Python 52 options, 15 client methods and 168 exported names (counted in `types.py`, `client.py`
  and `__init__.py`).
- **Errors.** A single `query()` yields the error result and then throws ([agent loop][cc-loop]).
  With streaming input TypeScript throws and Python does not ([streaming][cc-stream]). `env`
  replaces the environment in TypeScript and is merged in Python ([hosting][cc-hosting]).
- **Isolation is hard.** OpenCode sets or clears 16 environment variables, and more options, to keep
  the user's own setup out (`core/src/plugin/provider/claude-agent/claude/query-options.ts:13-40`,
  90-110).

## OpenCode

### Server: shape, handshake, compatibility

- **Shape.** One HTTP server holds the sessions of all folders, and every command is a client of it.
  `opencode run` uses the shared background server when one is up, and starts a private one if not
  (`cli/src/commands/handlers/run.ts:9-12`, `cli/src/services/server-connection.ts:51-61`). No
  source gives the reason. Inference: several clients can follow the same session.
- **Private server for a parent.** `serve --stdio` prints one JSON line with its URL and lives until
  its stdin closes (`cli/src/server-process.ts:237-243`, 262-275). The pipe is a lease: the server
  ends even when the parent is killed (`cli/src/services/standalone.ts:19-72`).
- **Handshake.** None. `GET /api/info` gives the version and a small object of capabilities, all
  optional so that new clients can read old servers (`protocol/src/groups/server.ts:5-21`). When a
  client is pointed at a server of another version, it prints a warning and goes on
  (`cli/src/services/server-connection.ts:45-48`).
- **Schemas.** The OpenAPI file and the clients are generated and committed, with a check for drift
  (`protocol/package.json:26`, `client/package.json:33`). The file has 216 operations (counted in
  `protocol/openapi.json`).
- **Stable and experimental.** The path decides: 100 operations live under `/api/experimental/`.
  Contributor rules say that new endpoints start there, a test compares path and name, and they
  change without an alias. A shipped SDK or plugin name that moves is kept as an alias until the
  next minor release (`AGENTS.md:181-190`). The marks still contradict each other: a route on a
  stable path is described as experimental (`protocol/src/groups/permission.ts:164`).

### Server: messages

- **Two streams.** `GET /api/event` sends everything live. Events during a disconnect are lost, and
  the contract says so (`protocol/src/groups/event.ts:69-78`). The session log can be read from a
  given number on and then followed (`protocol/src/groups/session.ts:878-901`), but it leaves out
  deltas (`specs/v2/session.md:106-112`).
- **Numbering.** Saved events carry a number per session and a version per event type. Deltas and
  approval events carry neither (`schema/src/event.ts:34`, 67-78, 128-150).
- **Text.** `session.text.started`, `session.text.delta`, then `session.text.ended` with the full
  text (`schema/src/session-event.ts:409-433`).
- **End of a run.** `session.execution.succeeded`, `failed` with an error, or `interrupted` with one
  of four reasons (`schema/src/session-event.ts:244-264`).
- **Prompt.** The client may choose the id. The same id again returns the first prompt, so a retry
  is safe (`protocol/src/groups/session.ts:437-456`). The reply comes when the prompt is queued, not
  when the run ends (460-466).
- **Errors.** 43 typed errors with an HTTP status (`protocol/src/errors.ts:5-398`). A bad argument
  names its field (11-19), and a model error can carry a time to wait (327-344). An unexpected
  failure returns a reference to look up in the server log
  (`server/src/middleware/schema-error.ts:20-42`).

### Server: approvals, questions, trust

- **Ask and answer.** The request names an action, resources and the patterns that "always" would
  save. The answer is `once`, `always` or `reject`, with an optional message
  (`schema/src/permission.ts:17-54`). `always` saves the patterns for the project and settles other
  requests that match (`core/src/permission.ts:493-519`). Saved approvals can be listed, changed and
  removed (`protocol/src/groups/permission.ts:43-90`).
- **`reject` has two meanings.** With a message, the model reads it and the run goes on. Without
  one, the run stops (`core/src/permission.ts:430-433`, 469-473;
  `core/src/session/runner/step.ts:425-430`). It also rejects the other open requests of the same
  message (475-489 of `core/src/permission.ts`). The docs say of the whole session
  (`services/site/src/docs/content/permissions.mdx:283`). The code wins.
- **Timeout.** I found none in the service (`core/src/permission.ts`). Open questions are kept
  without limit (`core/src/form.ts:111-118`).
- **Disconnect.** Requests belong to the server, not to a connection (`core/src/permission.ts:231`),
  and any client can list them (`protocol/src/groups/permission.ts:28-42`). Inference: after a
  disconnect another client can answer. A second answer gets "not found"
  (`core/src/permission.ts:461-462`). A request that ends with an interrupt disappears without an
  event (434-438), and the ACP adapter has to work around it (`cli/src/acp/turn.ts:314-325`).
- **Default.** Everything is allowed, only `.env` files ask (`schema/src/agent.ts:55-59`).
- **Questions** are typed forms with their own routes and events, and answers keyed by field
  (`schema/src/form.ts:42-177`, `protocol/src/groups/session.ts:953-1034`).
- **Project trust.** I found no such step in the core. The security notes call a bad config file out
  of scope (`SECURITY.md:33`).

### Server: sign-in, resume, slow reader, stop

- **Sign-in.** A client gives a key, or starts an OAuth attempt with an id, sends the code if there
  is one, and polls the status (`protocol/src/groups/integration.ts:62-161`).
- **Resume.** The id of a session is enough. `opencode run` takes `--session` with an id, which it
  creates when it does not exist, or `--continue` for the last one
  (`cli/src/commands/commands.ts:428-441`).
- **Slow reader.** The live stream fails when 4,096 events wait for its client
  (`server/src/event-feed.ts:8`, 66-70).
- **Cancel.** A route interrupts a session (`protocol/src/groups/session.ts:903-921`).
  `opencode run` uses it after SIGINT or SIGTERM, and stops the background jobs of its prompt too
  (`cli/src/run/run.ts:54`, `cli/src/run/noninteractive.ts:286-316`).

### `opencode run`

- **Prompt.** The words of the command. Without them stdin is read to its end. With them stdin is
  extra text, and a silent open pipe is waited for only 1 s (`cli/src/run/run.ts:51-52`, 64-74).
- **Output.** The answer goes to stdout, but only when stdout is not a terminal. The rest goes to
  stderr (`cli/src/run/ui.ts:10-12`, `cli/src/run/noninteractive.ts:436-441`). `--format json`
  writes one object per line (396-400), without deltas, without a number and without a final event
  (548-559, 329-334).
- **Exit codes.** 0, 1, 130 after SIGINT and 143 after SIGTERM, once both streams are written out
  (`cli/src/index.ts:135-138`, 201-211). The docs page lists none
  (`services/site/src/docs/content/cli/commands.mdx:8-87`).
- **Nobody to ask.** A request is rejected with a text that tells the model that nobody can answer
  and to go on (`cli/src/run/noninteractive.ts:58-62`, 102-118). `--auto` answers `once`, except
  when a policy demands a person (103). A question is cancelled in the same way, any other form
  fails the run (120-146).
- **End of the run.** It waits for the session, then for background jobs of this prompt
  (`cli/src/run/noninteractive.ts:190-223`, 267-284), and reads the saved messages again to print
  what the live stream missed (274, 330).
- **Saved** by default. `--archived` keeps scripted runs out of the lists
  (`cli/src/commands/commands.ts:420-471`).

### SDK, client and ACP

- **`@opencode/sdk`** runs the agent in the same process. It calls the HTTP router in memory,
  without a port (`sdk/src/internal/host.ts:62-113`). **`@opencode/client`** speaks to a server over
  the network. Both have the same values, errors and streams (`sdk/README.md:3`, 16).
- **Surface.** 33 groups of resources (`protocol/src/client.ts:36-70`). Errors are thrown, and their
  type is lost in a `catch` (`services/site/src/docs/content/build/client/index.mdx:120-124`). An
  `AbortSignal` works per request (40-57).
- **Trap.** The database of the SDK is in memory unless a path is given, so nothing is saved
  (`sdk/src/internal/host.ts:80`, `sdk/README.md:74`).
- **`opencode acp`** starts a private server and is an HTTP client of it. It serves many ACP
  sessions on one stdio connection (`cli/src/commands/handlers/acp.ts:24-35`,
  `services/site/src/docs/content/cli/acp.mdx:80-87`). The adapter is 20 files (`cli/src/acp/`).
- **ACP and approvals.** It offers `allow_once`, `allow_always` and `reject_once`, and leaves out
  `allow_always` when nothing can be saved (`cli/src/acp/permission.ts:39-43`). Any failure counts
  as a rejection (77-80; `cli/src/acp/turn.ts:174-223`). A question is asked only when the client
  says that it supports forms (`cli/src/acp/elicitation.ts:19-36`).

## This repository today

- **Actions.** `ControllerActions` has 25 Actions
  (`packages/coding-agent/src/session-controller.ts:295-517`). State, arguments and replies are JSON
  only (127-137), and a refusal carries a reason code (221-291). ADR 0009 §7.1 says that another
  client can attach later (`docs/adr/0009-multi-prompt-sessions-and-session-resume.md:879-888`).
- **No check at run time.** `act` calls the Action with the arguments as they come
  (`packages/coding-agent/src/session-controller.ts:3479-3481`). The types protect the TUI, not a
  wire.
- **Updates.** `subscribe` sends the whole log and state, then each change, with the whole state
  again (`packages/coding-agent/src/session-controller.ts:212-219`, 538-540). A Run Event has a
  `sequence` that counts per Agent Run (`packages/agent-core/src/events.ts:26-32`). Deltas are sent
  but never saved (`docs/adr/0009-multi-prompt-sessions-and-session-resume.md:938-940`).
- **One Session at a time.** `session.new` and `session.resume` switch the current Session and are
  refused during an Agent Run (`packages/coding-agent/src/session-controller.ts:325-354`). A waiting
  Follow-up opens the next Agent Run without a new Action (133-134).
- **Approval.** `run.resolveApproval` takes `allow` or `deny` with a reason
  (`packages/coding-agent/src/session-controller.ts:432-440`). The Approval Policy is `ask` or
  `auto-approve`, and a denial goes to the model
  (`docs/adr/0001-tool-contracts-and-safety-policy.md:92-98`). No choice lasts longer than one call.
- **Sign-in.** `/login` is sent as a prompt, the state then holds a dialog, and `login.resolve`
  answers it (`packages/coding-agent/src/session-controller.ts:192-193`, 458-463, 2080-2097).
- **Client Actions.** A submitted Slash Command can answer with a `clientAction`, an effect that
  only a screen can show, such as opening the model selector
  (`packages/coding-agent/src/session-controller.ts:356-370`, 2143-2150).
- **`coding-agent run`** cancels the Agent Run at the first Approval
  (`packages/coding-agent/src/headless.ts:101-111`), answers Extension Dialogs with "no answer"
  (`docs/adr/0011-extensions-api.md:657-660`), never reads the Trust Store
  (`docs/adr/0020-project-trust.md:97-99`), writes no Session file
  (`docs/adr/0011-extensions-api.md:735`), and ends with 0, 1, 2, 70 or 130
  (`packages/coding-agent/src/exit-codes.ts:2`).

## Comparison

The sections above hold the sources. The Pi column rests on the Question section and, in Pi, on
`docs/rpc.md:67-69` and `src/modes/rpc/rpc-mode.ts:56-57`, 95-136, 335-337. "None" means that I
found none.

| Point | Codex | Claude Code | OpenCode | Pi RPC | This repository |
| --- | --- | --- | --- | --- | --- |
| Conversations per process | many | one | many | one at a time | one at a time |
| Version and capabilities | user agent string | version, strings | `GET /api/info` | none | none |
| Experimental parts | opt-in per connection | name of the method | path of the route | none | none |
| Published schema | generated, committed | none | generated, committed | none | none, TypeScript types only |
| Event numbers | none | on results only | on saved events | none | `sequence` per Agent Run |
| End of a turn | `turn/completed` | `result`, more can follow | `session.execution.*` | `agent_settled` | `run_settled` |
| Error | code, text, data | text | type, status, fields | text | reason code |
| Approval choices | once, session, rule, decline, cancel | allow, deny, saved rules | once, always, reject | none | allow, deny |
| Denial text to the model | no | yes | yes | none | yes |
| Time limit for an answer | none | none | none | Extension dialogs only | none |
| Client goes away | kept and sent again | prompt cancelled | kept in the server | no approvals | no wire yet |
| Nobody to ask | denied, goes on | denied, goes on | denied, goes on | no approvals | Agent Run cancelled |
| Questions | own request type | approval callback | typed forms | Extension dialogs | Extension Dialogs |
| SDK runs the agent | child process | child process | same process, or HTTP | not checked | no SDK |
| SDK errors | thrown | yielded, then thrown | thrown | not checked | no SDK |
| One-shot exit codes | 0, 1 | 0, not 0, 143 | 0, 1, 130, 143 | not checked | 0, 1, 2, 70, 130 |
| One-shot saves | yes | yes | yes | not checked | no |
| Project Trust without a person | a start can save it | loads without asking | no such step | not checked | never loads |
| Slow reader | waits; sockets are cut | waits 30 s at exit | stream fails at 4,096 events | waits | no wire yet |

## What to copy and what to avoid

Each reason is my inference from the cited fact.

### RPC protocol

Copy:

- **A first reply with version, capability strings and state** (Claude Code, recording
  `api-error.jsonl:4`, 9). A client can test for a feature, and needs no second call. ACP adds a
  plain protocol number (`cli/src/acp/service.ts:136-162` in OpenCode).
- **Requests in both directions with ids** (Codex, `app-server-protocol/src/rpc.rs:1-88`). An
  Approval is then a request with a reply, and ACP uses the same JSON-RPC shape.
- **Reply at once, then one closing event with a status and a reason** (Codex, `v2/turn.rs:331-333`,
  634-637; OpenCode, `schema/src/session-event.ts:244-264`). A program never has to guess.
- **The full text at the end of each stream** (Codex, `v2/item.rs:1607-1620`; OpenCode,
  `schema/src/session-event.ts:432-435`). A client can ignore deltas or lose one.
- **Numbers on saved events, none on deltas, and a read "after number N"** (OpenCode,
  `schema/src/event.ts:67-78`, `protocol/src/groups/session.ts:878-901`). A client that comes back
  catches up without the whole log. Our `sequence` works the same way inside one Agent Run.
- **A prompt id from the client** (OpenCode, `protocol/src/groups/session.ts:440-443`). A retry
  after a lost reply does not send the prompt twice.
- **Errors with a code, the bad field and a time to wait** (OpenCode,
  `protocol/src/errors.ts:11-19`, 327-344), and for a removed field the name of its replacement
  (Codex, `app-server/src/message_processor.rs:141-158`). A program can act without reading words.
- **A generated schema in the repository, with a check for drift** (Codex,
  `app-server-protocol/schema/`; OpenCode, `protocol/package.json:26`). Other languages can generate
  their types, and a change of the wire shows in review.
- **"Experimental" in the method name, enforced by a test** (OpenCode, `AGENTS.md:181-190`). It is
  visible at the call and needs no state per connection.
- **Lines that end only at LF, and an answer to a line that cannot be read** (Pi,
  `src/modes/rpc/jsonl.ts:4-20`, `src/modes/rpc/rpc-mode.ts:759-773`; Codex SDK,
  `sdk/typescript/src/appServerConnection.ts:173-180`). Text may hold U+2028, and no sender waits
  for a reply that cannot come.
- **Bounded queues with an overload error** (Codex,
  `app-server-transport/src/transport/mod.rs:220-259`). Memory stays bounded, and the sender knows
  that it may try again.

Avoid:

- **No version, or a warning only** (Codex, `v1.rs:78-88`; OpenCode,
  `cli/src/services/server-connection.ts:45-48`). Clients end up parsing a user agent.
- **Dropping a bad line in silence** (Codex, `app-server-transport/src/transport/mod.rs:214-218`).
  The sender waits for ever.
- **Ignoring an unknown field in silence** (Claude Code, `_internal/query.py:612-630`; Codex,
  `app-server/README.md:459-462`). A safety setting then fails open.
- **Errors as text** (Claude Code, `types.py:3284-3287`; Pi). A program has to match words.
- **Two fields that disagree about success** (Claude Code, `_internal/query.py:156-181`). The error
  is easily shown as the answer.
- **A final message that is not final** (Claude Code, `_internal/query.py:733-751`). It took a
  hidden variable and a limit of 10 minutes to repair.
- **A live stream that cannot be continued after a break** (OpenCode,
  `protocol/src/groups/event.ts:77`). The client has to read the whole state again through other
  calls.
- **Other text on stdout** (Claude Code, `_internal/transport/subprocess_cli.py:543-559`). The
  client has to skip lines and can miss a real one.
- **Wire changes in patch releases** (Claude Code, TS changelog:245, 1791). A client cannot protect
  itself with a version range.

### Approvals

Copy:

- **The choices inside the request** (Codex, `v2/item.rs:1829-1833`; OpenCode,
  `schema/src/permission.ts:17-54`). The client shows only what the agent can keep.
- **Two separate refusals, "deny and go on" and "deny and stop"** (Codex, `v2/item.rs:91-94`). The
  wish of the person is plain, in one answer.
- **The text of a denial to the model** (Claude Code, `_internal/permissions.py:95-103`; OpenCode,
  `core/src/permission.ts:469-473`). We have this already. The model can try another way.
- **An open request that outlives its client**, sent again with the same id, and a message to the
  others when it is settled (Codex,
  `app-server/src/request_processors/thread_lifecycle.rs:1415-1424`,
  `app-server/src/outgoing_message.rs:299-308`). A lost connection does not lose the question. This
  helps only when the agent outlives its client.
- **Every bad answer is a denial** (Codex, `app-server/src/bespoke_event_handling.rs:2024-2041`;
  OpenCode, `cli/src/acp/permission.ts:77-80`). A bug in the client never allows an action.
- **A declared "nobody can answer"** that tells the model and lists the denials in the result
  (Claude Code, [headless][cc-headless]). The run finishes what it can, and the host sees what was
  left out.
- **`defer`** for an answer that takes longer than the process lives (Claude Code,
  [user input][cc-input]).
- **Saved approvals that a person can list and remove** (OpenCode,
  `protocol/src/groups/permission.ts:43-90`), if any are saved at all.

Avoid:

- **Accept as the default of a library** (Codex, `sdk/python/src/openai_codex/client.py:1600-1613`).
  A forgotten handler allows every command.
- **An SDK that cannot answer** (Codex, `sdk/typescript/src/appServer.ts:1546-1561`). The host can
  then only allow all or nothing.
- **One callback for approvals and questions**, with answers keyed by text (Claude Code,
  [user input][cc-input]). The host must look at the tool name first, and two equal questions cannot
  be told apart.
- **A callback that rules skip in silence** (Claude Code, `types.py:2493-2499`). The host believes
  that it sees every call.
- **A meaning that hangs on an optional field**, and a refusal that spreads to other requests
  (OpenCode, `core/src/permission.ts:469-489`). A missing text stops the whole run.
- **A request that disappears without an event** (OpenCode, `core/src/permission.ts:434-438`). The
  client keeps a dead question on the screen.
- **Code of an untrusted project in a run without a person** (Claude Code, [headless][cc-headless]),
  and **trust saved as a side effect** (Codex, `app-server/README.md:447-463`). A repository can
  then run its own code on the machine of anyone who starts the agent there.

### One-shot mode

Copy:

- **Only the answer on stdout, the rest on stderr** (Codex,
  `exec/src/event_processor_with_human_output.rs:489-530`; OpenCode,
  `cli/src/run/noninteractive.ts:436-441`). A script can pipe the answer on.
- **Argument plus stdin, with a short limit for a silent pipe** (OpenCode,
  `cli/src/run/run.ts:64-74`). A parent that leaves stdin open does not block the run.
- **JSON lines, a file for the last message and a schema for the answer** (Codex,
  `exec/src/cli.rs:100-132`). A script does not have to search in free text.
- **An exit code per signal, after the output is written** (OpenCode, `cli/src/index.ts:201-211`).
  The caller can tell a stop from a failure.
- **A limit on the wait for a slow reader at exit** (Claude Code, [headless][cc-headless]). The
  process always ends.
- **A flag that saves nothing** (Codex, `exec/src/cli.rs:88-90`; Claude Code,
  [CLI reference][cc-cli]). Runs in CI leave no conversations behind.
- **A text that tells the model that nobody can answer** (OpenCode,
  `cli/src/run/noninteractive.ts:58-62`). The run can still finish the parts that need no approval.

Avoid:

- **One exit code for every failure** (Codex, `exec/src/lib.rs:1867-1869`). A script cannot tell a
  failed task from a missing sign-in.
- **An error printed as the answer** (Claude Code, [headless][cc-headless]). A script takes it for
  the answer.
- **A wait without limit on stdin** (Codex, `exec/src/lib.rs:2979-2985`). The run hangs when a
  parent forgets to close the pipe.
- **JSON output that can stop without a last event** (Codex,
  `exec/src/event_processor_with_jsonl_output.rs:805-809`; OpenCode,
  `cli/src/run/noninteractive.ts:329-334`). The reader cannot tell a stop from a crash.
- **Defaults that change with saved trust** (Codex, `config/src/config_toml.rs:960-969`). The same
  command does different things in two folders.
- **Allow everything by default** (OpenCode, `schema/src/agent.ts:55-59`). The first run can already
  change files and run commands.

### SDK

Copy:

- **One contract, in process and over a wire** (OpenCode, `sdk/README.md:16`; Codex,
  `app-server-client/README.md:3-16`). Tests and hosts use the same types.
- **A program pinned to the version of the SDK** (Claude Code, [hosting][cc-hosting]; Codex,
  `sdk/python/README.md:8`). The types and the wire always match.
- **A small surface**: two classes (Codex, `sdk/typescript/src/index.ts:1-102`). There is less to
  learn and less to keep stable.
- **Typed errors and an `AbortSignal`** (Codex, `sdk/typescript/README.md:107-108`, 366-370). This
  is how JavaScript programs expect to fail and to stop.
- **A close in steps**: end stdin, wait for the save, then signals (Claude Code,
  `_internal/transport/subprocess_cli.py:1453-1480`), and **stdin as a lease** on the child
  (OpenCode, `cli/src/services/standalone.ts:19-72`). The Session file is complete, and no child
  stays behind.
- **Keys over stdin** and not in the environment (Codex, `sdk/typescript/README.md:1046-1048`).
  Commands that the agent starts cannot read the key there.

Avoid:

- **Fifty options and more** (Claude Code, `types.py:2605`), with 16 environment variables to
  isolate the program. Every option is a promise to keep.
- **An error result and then a throw**, and other rules per language (Claude Code,
  [agent loop][cc-loop], [streaming][cc-stream]). The caller has to handle one failure twice.
- **A default that saves nothing** and says so only in the README (OpenCode,
  `sdk/src/internal/host.ts:80`). The host notices when it wants to resume.

## Not confirmed

- Nothing was run. Every behaviour above comes from reading.
- **Codex.** The exit code of a usage error in `codex exec` (probably 2, the default of its argument
  parser). A time limit for a person's answer outside the files that I read. The documentation pages
  were read as answers of a reading tool, not as raw text.
- **Claude Code.** The program is closed source. The docs give no numbers for exit codes other than
  0 and 143. The TypeScript reference was read as answers of a reading tool, and its last 50,000
  characters not at all, nor the last 31,000 of the page on permission modes. The recordings are
  older than the pinned versions.
- **OpenCode.** "No time limit" and "no trust step" mean that I found none, in the permission
  service and in a search of `packages/core/src`. That another client can answer after a disconnect
  is read from the code, not from a test.

## What this means for the map

Options and consequences only. All of this section is inference, except where a source is given.

**Decide the shared Session composition and how many Sessions one process holds**

- *One Session per process* (Claude Code, Pi). The controller fits as it is, a crash loses one
  conversation, and messages need no Session id. Each conversation costs a process. An ACP client
  opens many sessions on one connection, so an ACP agent would have to start children.
- *Many Sessions per process* (Codex, OpenCode). One controller per Session, and a Session id in
  every message. What belongs to the process has to be checked first: credentials are taken out of
  `process.env` once (`packages/coding-agent/src/run-config.ts:243-262`), and a signal ends the
  process with 130 (`docs/adr/0009-multi-prompt-sessions-and-session-resume.md:1039-1040`).
- *One Session now, with a Session id in every message.* It costs one field and keeps the second way
  open without a break of the wire.
- In Codex and OpenCode the rule for "nobody can answer" sits in the client and not in the shared
  core (`exec/src/lib.rs:2733-2865`, `cli/src/run/noninteractive.ts:102-118`). The same split would
  let one composition serve RPC, ACP, the SDK and one-shot mode.

**Decide how a program answers Approvals, Extension Dialogs and Project Trust**

- *Choices.* With `allow` and `deny` only, ADR 0001 §4 stays as it is, and an ACP agent offers just
  these two. "For this Session" or "always" needs saved rules, a way to list and remove them, and a
  change of the ADR.
- *Stop.* `deny` and then `run.cancel`, or a third decision "deny and stop" as in Codex.
- *No answer.* Wait without a limit, as all three do. Or let the program state at the start that
  nobody can answer, so that an Approval is denied and the model is told. Or cancel the Agent Run,
  as `coding-agent run` does. The second way needs a third Approval Policy, or a client that denies
  by itself.
- *Disconnect.* On stdio the end of input is the end of the only client. The Agent Run is cancelled,
  or the Approval is saved and asked again after Resume. The second does not exist here: Resume
  closes unfinished Tool Calls (`docs/adr/0009-multi-prompt-sessions-and-session-resume.md:954`).
- *Channels.* `run.resolveApproval`, `dialog.resolve` and `trust.decide` are separate already, as in
  Codex and OpenCode. Claude Code shows what one channel for all costs.
- *Project Trust.* Never load Gated Resources for a program, as `coding-agent run`. Or take the
  decision as a start argument. Or ask the program. The traps are to load without a question (Claude
  Code) and to save trust that nobody gave (Codex).

**Decide the RPC protocol**

- *Envelope.* The shape of JSON-RPC (Codex, ACP) or lines with a `type` (Pi, Claude Code). The first
  has ids in both directions and can share code with the ACP agent. The second looks like Pi, but
  the commands differ anyway.
- *Version.* A number, capability strings, or both. With neither, clients guess.
- *Updates.* Send what `subscribe` gives: no new code, but the whole state at every change. Or add a
  read after a position. `sequence` starts again with each Agent Run, so a position needs the run id
  too, or a new number per Session.
- *End of work.* `run_settled` is not the end when a Follow-up waits, which is the trap of Claude
  Code. The protocol can define idle as "no `run` and nothing waiting" in the state, or send an
  event for it, as Pi does with `agent_settled`.
- *Checks.* The wire needs a check of the arguments of each Action. One schema per Action could be
  both the check and the published contract. TypeBox is a dependency already
  (`packages/coding-agent/package.json:24`).
- *Unknown fields.* Refuse them, and a new client fails on an old program. Ignore them, and a safety
  setting can get lost.
- *Client Actions.* A program cannot open a selector. The protocol can refuse those Slash Commands
  with a reason code, or pass the Client Action on and let the program ignore it.
- *Stable set.* All 25 Actions, or a few, with "experimental" in the names of the rest.

**Decide the command line, process lifecycle and one-shot mode**

- *Name.* `run` is taken. A flag as in `claude -p`, or a new word as in `codex exec`. A leading flag
  means interactive today (`packages/coding-agent/src/command-line.ts:39-45`).
- *Exit codes.* Keep 0, 1, 2, 70 and 130, or add 143 for SIGTERM, which `coding-agent run` reports
  as 130 (`docs/adr/0005-terminalbench-evaluation-protocol.md:538-548`).
- *Approval.* Cancel at the first one, as `run`. Deny and go on, as the other three. Or refuse to
  start without a stated policy.
- *Saving.* All three save by default and have a way out of it, so an answer can be continued.
  `coding-agent run` saves no Session.
- *Input.* Read stdin beside an argument or not, and how long to wait for a silent pipe.
- *End of input in RPC mode.* Finish the Agent Run or cancel it, with a limit in both cases. Codex
  has 45 s. The SDK of Claude Code gives 5 s before SIGTERM.
- *Output.* Text only, or JSON lines too. With JSON lines a last event has to come in every case, a
  cancelled run included.

**Decide the SDK surface and its name**

- *In process* (OpenCode). Direct calls and shared types, but also a shared `process.env`, shared
  signals and shared crashes. Only Bun loads our packages today, because they are TypeScript source
  without a build (`packages/coding-agent/package.json:6-10`).
- *Child process* (Codex, Claude Code). It works from Node and later from other languages, but the
  RPC protocol has to come first.
- *Both behind one interface.* Two transports to test, one contract to keep.
- *Errors.* Our replies are values with a reason code, all three SDKs throw. Keep values, or throw
  typed errors with the same codes. A mix, as in Claude Code, costs the most.
- *Approvals.* The SDK can demand a handler or a stated policy, so that a forgotten handler never
  allows.
- *Size.* Today the package exports `runHeadless`, `runInteractive`, one projection and some types
  (`packages/coding-agent/src/index.ts:1-10`). Codex shows that two classes are enough for most
  uses.
- *Name.* OpenCode has two names, `sdk` in process and `client` for a server, so the name says where
  the agent runs. Codex has one. Anthropic renamed its "Claude Code SDK" to "Claude Agent SDK"
  (`README.md:19-21` in the TypeScript repository).

## Sources

- Codex: `openai/codex` at `cfbdbdcc4a6308425c91e70d30fca332f1bdd530`: `codex-rs/app-server*`,
  `codex-rs/exec`, `codex-rs/core`, `codex-rs/config`, `codex-rs/cli`, `sdk/typescript`,
  `sdk/python`. Docs: [app server][codex-app], [non-interactive mode][codex-exec], [SDK][codex-sdk].
- Claude Code: `anthropics/claude-agent-sdk-python` at `6194733ee06e0a032d1c34afaafe0363d23aeb1e`,
  `anthropics/claude-agent-sdk-typescript` at `d4a2192f785bdfd1b2e7a0f561ce1ed2b4986b1f`. Docs:
  [headless][cc-headless], [CLI reference][cc-cli], [authentication][cc-auth], and of the Agent SDK
  [overview][cc-sdk], [hosting][cc-hosting], [user input][cc-input], [permissions][cc-perm],
  [agent loop][cc-loop], [streaming][cc-stream], [TypeScript][cc-ts].
- Recordings of Claude Code: in OpenCode at its pin,
  `packages/core/test/plugin/provider/claude-agent/fixtures/recordings/`. A number after the file
  name is a line.
- OpenCode: `anomalyco/opencode` at `71b3473cb3078abb020afa0f247e008ea9ad3034`: `packages/cli`,
  `packages/core`, `packages/protocol`, `packages/schema`, `packages/server`, `packages/client`,
  `packages/sdk`, `specs/v2`, `services/site`.
- Pi: `earendil-works/pi` at `295ba95efc37a1096fe9aea1f6ee518447968008`.
- This repository: `main` at `15402696`.

[codex-app]: https://learn.chatgpt.com/docs/app-server
[codex-exec]: https://learn.chatgpt.com/docs/non-interactive-mode
[codex-sdk]: https://learn.chatgpt.com/docs/codex-sdk
[cc-headless]: https://code.claude.com/docs/en/headless
[cc-cli]: https://code.claude.com/docs/en/cli-reference
[cc-auth]: https://code.claude.com/docs/en/authentication
[cc-sdk]: https://code.claude.com/docs/en/agent-sdk/overview
[cc-hosting]: https://code.claude.com/docs/en/agent-sdk/hosting
[cc-input]: https://code.claude.com/docs/en/agent-sdk/user-input
[cc-perm]: https://code.claude.com/docs/en/agent-sdk/permissions
[cc-loop]: https://code.claude.com/docs/en/agent-sdk/agent-loop
[cc-stream]: https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode
[cc-ts]: https://code.claude.com/docs/en/agent-sdk/typescript
