# CDA-545: ACP and what editors expect from an agent

## Snapshot and scope

This note describes what the Agent Client Protocol (ACP) v1 asks of an agent, and what editors send,
show and expect. It lists only facts that can change a decision of the map this ticket belongs to,
which plans an RPC mode, an SDK, an ACP agent and a one-shot shell mode. It decides nothing.

All sources were read, not run, on **2026-12-29** at these pins:

- **Spec**: `agentclientprotocol/agent-client-protocol` at `507bb6e5` (2026-12-26). A bare `*.mdx`
  name is a page of `docs/protocol/v1/`. The stable v1 schema is 1.39.1.
- **Library**: `agentclientprotocol/typescript-sdk` at `cacc0a65` (2026-12-26), package
  `@agentclientprotocol/sdk` 2.16.1.
- **Kit**: the Test Compatibility Kit, `agentclientprotocol/acp-tck` at `9ac481c8` (tag `v0.6.0`).
- **Zed**: `zed-industries/zed` at `653d9b9f` (2026-12-25). Short names used below:
  - `acp.rs`, `v1.rs`, `transport.rs` and `runtime.rs` are `crates/agent_servers/src/acp.rs` and the
    files of its `acp/` folder. `acp_thread.rs` is `crates/acp_thread/src/acp_thread.rs`.
  - `agent_connection_store.rs`, `agent_panel.rs`, `conversation_view.rs`, `message_editor.rs`,
    `config_options.rs`, `thread_import.rs` and `threads_archive_view.rs` are in
    `crates/agent_ui/src/`, and `thread_view.rs` is in its `conversation_view/` folder.
  - `external-agents.md` and `agent-panel.md` are in `docs/src/ai/`.
- **Agents**: pi-acp (`svkozak/pi-acp` at `47dacdf9`), claude-agent-acp
  (`agentclientprotocol/claude-agent-acp` at `79e1bc38`), codex-acp (`agentclientprotocol/codex-acp`
  at `d595b1da`), Gemini CLI (`google-gemini/gemini-cli` at `65067659`) and OpenCode
  (`anomalyco/opencode`, branch `dev`, at `71b3473c`).
- **VS Code clients with source**: ACP Patchbay (`solutionsunity/acp-patchbay` at `0b2994b6`), ACP
  Client (`formulahendry/vscode-acp` at `e7371659`) and Exo (`skavans/Exo` at `fa519bee`).
- **Closed source**, read only from public pages: ACP Pro, Multicoder, Poolside Assistant and the
  JetBrains AI Assistant.
- **Our side**: this repository at `15402696`.

**Inferred** marks a conclusion of this note that no source states. The section before the last one
lists what could not be confirmed.

## Question

What does ACP v1 require from an agent, and what do editors really send, show and expect, where it
changes this map's decisions?

## Short answer

- **The required part is small.** An agent needs `initialize`, `session/new`, `session/prompt`,
  `session/cancel`, `session/update` and support for stdio MCP servers. The rest is optional and
  announced in `initialize`.
- **One process holds many threads.** Zed starts one process for each agent and project, and all
  threads of that agent share it. Six or more open Sessions in one process are normal there.
- **Close and reopen are everyday traffic.** Zed closes idle threads and loads them again later, in
  the same process, when the agent supports `session/load`.
- **Zed never sends a second prompt during a turn.** It queues the message itself. Other clients may
  send one, and the existing agents answer it in three different ways.
- **An agent may read, write and run by itself.** The editor's file and terminal methods are
  optional. Zed's review bar follows only edits made through its own file methods.
- **Approvals fit `session/request_permission`.** The agent stores an "always allow" decision, the
  editor does not. We have only allow and deny today.
- **A diff needs text that we do not have at Approval time.** ACP v1 wants the old and the new text.
  Our `edit` gives rows after the write, and our `write` gives none.
- **Terminal sign-in must work without a restart.** After it, Zed asks the running process again. We
  read the Credentials File once, at startup.
- **Editor MCP servers arrive in every Session.** v1 says an agent must support stdio servers, and
  should connect to all that are named. Their `env` and `headers` are credentials.
- **The library fits our runtime, with gaps to fill.** It has no dependencies, and its only required
  peer is `zod`. Two adapters ship it inside Bun-compiled executables. It does not check the answer
  to a permission request, and it sends the text of an unmapped exception to the editor.
- **The kit can run in our CI.** It needs uv, Python 3.14 and a scripted model that can hold a turn
  open. An agent that ignores the editor's MCP servers still passes it.
- **VS Code has only community extensions.** ACP Patchbay covers the whole check by hand. JetBrains
  IDEs take a custom agent from `~/.jetbrains/acp.json`.
- **v2 is a preview that changes the turn.** The prompt response stops being the end of a turn. Zed
  uses v2 only behind a flag that is off outside its own staff.

## What an agent must implement

| Part of v1 | Status | What it asks of us | Source |
| --- | --- | --- | --- |
| stdio transport | required | One JSON message per line. Nothing else on stdout, logs on stderr. | `transports.mdx:18-24` |
| `initialize` | required | Answer version 1, our name and version, and our capabilities. | `overview.mdx:53-58`, `initialization.mdx:97-101` |
| `session/new` | required | Take an absolute `cwd` and `mcpServers`, return a unique id. | `overview.mdx:67-73`, `session-setup.mdx:73` |
| `session/prompt` | required | Take text and `resource_link` blocks, answer with a stop reason. | `overview.mdx:75-80`, `initialization.mdx:279` |
| `session/cancel` | required | Stop the turn, then answer the prompt with `cancelled`. | `overview.mdx:177-183` |
| `session/update` | required | Turn our Run Events into updates. | `prompt-turn.mdx:12-36` |
| MCP over stdio | required | Connect to the servers of the Session. | `session-setup.mdx:463`, `:471` |
| MCP over HTTP | should | Same, announced as `mcpCapabilities.http`. SSE is deprecated. | `session-setup.mdx:465`, `:567` |
| `authenticate` | if needed | A sign-in that the agent runs itself. | `overview.mdx:60-65`, `authentication.mdx:81-91` |
| `auth/status`, `logout` | optional | A fast answer on sign-in state. Forget the credentials. | `authentication.mdx:286`, `:331-335`, `:199-233` |
| `session/load` | optional | Reopen a Session and replay all of it. | `overview.mdx:84-90`, `session-setup.mdx:136` |
| `session/resume` | optional | Reopen a Session without replay. | `overview.mdx:100-107`, `session-setup.mdx:258` |
| `session/list` | optional | List Sessions by pages, filtered by `cwd` when given. | `session-list.mdx:84-89`, `:172-177` |
| `session/close` | optional | Cancel, then free the Session. A repeat succeeds. | `session-setup.mdx:314`, `:326-329` |
| `session/delete` | optional | Hide the Session from the list. | `session-delete.mdx:85-90` |
| `session/set_title` | optional | Rename, also during a turn. | `session-titles.mdx:51`, `:115` |
| config options | optional | Model, Thinking Level and others as selectors. | `session-config-options.mdx:8-13`, `:222-228` |
| `session/set_mode` | optional | Older form of a mode selector, to be removed. | `session-config-options.mdx:8-13` |
| `additionalDirectories` | optional | More roots beside `cwd`. | `session-setup.mdx:355-362` |
| `systemPrompt` | optional | Text that the client adds to the system prompt. | `session-setup.mdx:364-368` |
| slash commands | optional | Announce names, then parse `/name` in the prompt text. | `slash-commands.mdx:71-96` |
| images, audio, embedded files | optional | Accept them only when announced. | `initialization.mdx:283-293` |
| `session/request_permission` | client baseline | Every client has it, so each Approval can use it. | `overview.mdx:189-197` |
| `fs/*`, `terminal/*` | client optional | Call them only when the client announced them. | `file-system.mdx:29`, `terminals.mdx:26` |
| `elicitation/create` | client optional | A form or a link for a question. Never a secret in a form. | `elicitation.mdx:54-55`, `:105-111` |
| `notice`, `compaction_update` | client optional | Send only when announced, else a plain agent message. | `prompt-turn.mdx:306-313`, `:368-377` |
| `$/cancel_request` | optional | Cancel one request, in either direction. | `cancellation.mdx:12-24` |

- A capability that a side leaves out counts as unsupported (`initialization.mdx:109`).
- The agent answers with the version that was asked for, or else with its latest one
  (`initialization.mdx:99`).
- Error codes matter to editors. `-32000` means sign-in is needed, `-32002` means an unknown Session
  or file, and `-32602` means a bad value (`error.mdx:31-35`). An unknown or closed Session should
  get `-32002` with its id in `data.sessionId` (`error.mdx:53`).
- `cwd` must be used wherever the process was started, and it is the base for relative paths
  (`session-setup.mdx:444-447`). Our process therefore cannot use its own working directory as the
  Repository Root.
- ACP does not sandbox the agent. The agent itself has to respect the person's answer
  (`security.mdx:10-12`).

## A prompt turn

### Updates and their order

- A turn starts with `session/prompt` and ends with the response to that request, which carries the
  stop reason (`prompt-turn.mdx:545-557`). Everything between is a `session/update`.
- v1 defines 19 update variants (`prompt-turn.mdx:14-36`). For us the main ones are
  `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`,
  `available_commands_update`, `config_option_update`, `session_info_update` and `usage_update`.
- Updates may also arrive outside a turn, for example the command list (`prompt-turn.mdx:38`).
- Chunks that share a `messageId` form one message. The id is optional in v1
  (`prompt-turn.mdx:283`).
- `usage_update` needs the tokens in context and the size of the Context Window. The cost is
  optional and cumulative for the Session (`prompt-turn.mdx:539`). `PromptResponse` in the stable
  schema carries only the stop reason (`schema/v1/schema.json`).
- **Zed drops early updates.** An update for a Session that Zed does not know is logged and dropped
  (`v1.rs:10825-10840`). Zed holds the updates that follow the `session/new` response until the
  thread is registered (`v1.rs:1446-1487`), and registers a loaded thread before it asks for the
  replay (`v1.rs:1103-1106`). **Inferred**: an update sent before the `session/new` response is
  lost.
- The library has no hook that runs after a response is written. claude-agent-acp and Gemini CLI
  send the command list from a `setTimeout(0)` (claude-agent-acp `src/v1/acp-agent.ts:10284-10320`,
  Gemini CLI `packages/cli/src/acp/acpSessionManager.ts:200-204`). OpenCode watches its output
  stream to learn when the response has left (`packages/cli/src/acp/connection.ts:32-67`).

### Stop reasons

| Stop reason | Meaning (`prompt-turn.mdx:620-638`) | What Zed does |
| --- | --- | --- |
| `end_turn` | The model finished. | Ends quietly (`acp_thread.rs:8059-8081`). |
| `max_tokens` | A token limit was reached. | Shows an error (`acp_thread.rs:8029-8057`). |
| `max_turn_requests` | Too many model requests in one turn. | Ends quietly. No message was found. |
| `refusal` | The agent refuses to go on. | Shows a callout and removes the prompt and what follows it, unless a tool call already finished with output (`acp_thread.rs:8062-8064`, `:8273-8288`). |
| `cancelled` | The client cancelled. | Marks unfinished tool calls as canceled (`acp_thread.rs:8294-8310`). |

- The schema says that a refused prompt, and what follows it, is not part of the next prompt
  (`StopReason` in `schema/v1/schema.json`). An agent that keeps the refused prompt in its
  Transcript would then differ from what Zed shows (**Inferred**).

### Cancellation

- `session/cancel` is a notification. The client answers every open permission request with
  `cancelled`, and should mark unfinished tool calls as cancelled at once
  (`prompt-turn.mdx:642-656`).
- The agent stops its work, may still send updates, and then must answer the prompt with the stop
  reason `cancelled`, not with an error (`prompt-turn.mdx:658-671`).
- v1 has no cancelled state for a tool call. The library's example closes unfinished calls as
  `failed` before it answers (`src/examples/agent.ts:101-114`).

### Errors

- An error response ends the turn. Zed shows the message in a callout, cancels unfinished entries
  and keeps the thread (`acp_thread.rs:8083-8095`).
- For an internal error whose `data` is exactly `{details}`, Zed shows `details` instead of the
  message (`v1.rs:1844-1873`). v1 error text is rendered as Markdown
  (`conversation_view.rs:168-177`).
- `-32000` turns the thread into a sign-in screen (`conversation_view.rs:192-199`, `:1538-1546`).
- The error message and code are fields of a Zed telemetry event (`thread_view.rs:2848-2856`). A
  secret or a private path in our error text could leave the machine when telemetry is on
  (**Inferred**).

### A second prompt and steering

- v1 only says that the client may send the next prompt once the turn is complete
  (`prompt-turn.mdx:677`). I found no rule for a prompt that arrives earlier.
- **Zed does not send one.** A message typed during a turn goes into Zed's own queue
  (`thread_view.rs:2340-2344`) and is sent when the turn has ended (`thread_view.rs:3241-3269`).
  "Send now" cancels the turn first and then sends (`thread_view.rs:2683-2736`). A manual stop
  pauses the queue (`thread_view.rs:2859-2866`).
- Zed offers steering only for its own agent (`agent-panel.md:67`, `thread_view.rs:3213-3228`).
- The existing agents differ when a second prompt arrives:
  - Queue it: pi-acp (`src/acp/session.ts:504-548`), claude-agent-acp
    (`src/v1/acp-agent.ts:2965-3001`) and codex-acp (`src/CodexAcpServer.ts:5987-6016`). A cancel in
    pi-acp also ends the queued prompts as `cancelled` (`src/acp/session.ts:568-585`).
  - Abort the running turn: Gemini CLI (`packages/cli/src/acp/acpSession.ts:339-342`) and the
    library's example (`src/examples/agent.ts:83`).
  - Refuse with an error: OpenCode (`packages/cli/src/acp/turn.ts:578-588`).
- **`_session/steering`** is an extension that adapters ship, not part of the spec. The agent
  announces `_meta.steering = {supported: true}`. The request carries `sessionId` and `prompt`, and
  the outcome is `injected`, `startedNewTurn`, `promptRequired` or `failed` (codex-acp
  `docs/steering.md:3-7`, `:25-53`). pi-acp, claude-agent-acp, codex-acp and OpenCode have it.
- Of the clients read, ACP Pro uses it: any v1 agent that announces it gets a Steer button ([its
  readme](https://open-vsx.org/extension/duclvz/acp-pro)). I found no use of it in Zed.
- [Pull request 1261](https://github.com/agentclientprotocol/agent-client-protocol/pull/1261) is
  still open and no longer describes that method. It now proposes, for v2 only, a `delivery` field
  with `steer` or `queue` on `session/prompt`.

## Tool calls

### What an agent sends

- The agent runs its tools itself and reports them (`tool-calls.mdx:10`). A `tool_call` has an id
  and a title, and may have a name, kind, status, content, locations, raw input and raw output
  (`tool-calls.mdx:34-94`). An update names only what changed, but a new `content` array replaces
  the old one (`tool-calls.mdx:130`, `:370-371`).
- Kinds: `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `switch_mode`,
  `other` (`tool-calls.mdx:57-66`). States: `pending`, `in_progress`, `completed`, `failed`
  (`tool-calls.mdx:257-270`).
- A diff is a path with the old and the new text. The old text is null for a new file
  (`tool-calls.mdx:290-313`). A terminal is the id of one that the client created
  (`tool-calls.mdx:315-330`). A location is an absolute path with an optional line that counts from
  1 (`tool-calls.mdx:384-392`).

### What Zed shows

| Part | What Zed does | Source |
| --- | --- | --- |
| title | The label. Only its first line, except for `execute` and `edit`. | `acp_thread.rs:1649-1672` |
| kind | Picks the icon. `read` and `search` share one, `other` is a hammer. | `thread_view.rs:11940-11951` |
| card or line | A card for edits, `execute` and calls that wait for permission. | `thread_view.rs:10146-10260` |
| while waiting for permission | The content of the call, such as a diff. For other kinds, a link to the raw input. | `thread_view.rs:10223-10243`, `:10265-10332` |
| raw input and output | Shown when the person opens the call. | `thread_view.rs:10343-10391` |
| one location | The title opens that place. | `thread_view.rs:11990-12010` |
| last location that opens | The place that "follow the agent" shows. | `acp_thread.rs:7011-7075` |

### The editor's file and terminal methods

- They are optional for the agent. The spec gives unsaved editor text and change tracking as their
  purpose (`file-system.mdx:6`).
- Zed's `fs/read_text_file` returns unsaved text and refuses a path outside the project
  (`acp_thread.rs:8557-8633`). Its `fs/write_text_file` edits the buffer, formats it when the person
  configured that, and saves it (`acp_thread.rs:8635-8728`).
- Only those two methods feed Zed's log of changes (`acp_thread.rs:8594-8596`, `:8687-8722`), which
  drives the bar where the person keeps or rejects edits (`agent-panel.md:123-132`). **Inferred**:
  an agent that writes files itself shows diffs in its tool calls but adds nothing to that bar.
- Of the agents read, Gemini CLI uses the client's file methods when offered
  (`packages/cli/src/acp/acpSessionManager.ts:153-162`). pi-acp uses none (`README.md:231`).
- An agent can run a command itself and still show live output in Zed. It puts `_meta.terminal_info`
  on the `tool_call`, then `_meta.terminal_output` and `_meta.terminal_exit` on updates
  (`v1.rs:10919-11020`). This is a Zed extension that Zed announces in `initialize`
  (`v1.rs:523-558`). pi-acp uses it (`src/acp/translate/bash.ts:83-100`).

### Permission

- `session/request_permission` names the Session, the tool call and a list of options. Each option
  has an id, a label and a kind: `allow_once`, `allow_always`, `reject_once` or `reject_always`
  (`tool-calls.mdx:219-235`).
- The agent stores a remembered decision and decides its scope and how long it lasts. The label
  should name the scope (`tool-calls.mdx:237-241`, `:250`).
- An outcome that the agent does not know should not count as approval, and a changed command or
  target needs a new request (`tool-calls.mdx:248-249`). An agent should not move to a mode with
  less oversight without the person (`tool-calls.mdx:251`).
- A client may answer by itself from its settings (`tool-calls.mdx:193`). I found no such path in
  Zed for external agents: it shows every request, with one button per option in the agent's order
  (`thread_view.rs:11717-11834`). It refuses an option whose kind it does not know
  (`v1.rs:10600-10619`).
- The request has no field in which the person can give a reason for a denial
  (`RequestPermissionOutcome` in `schema/v1/schema.json`).
- claude-agent-acp sends the `tool_call` before the request that refers to it, because strict
  clients expect that order (`src/v1/acp-agent.ts:9609-9614`).

## Sessions

### Roots and history

- `cwd` and the additional directories form the root set, which should bound the file tools. Access
  outside it goes through a permission request (`session-setup.mdx:449-457`). A client sends
  additional directories only to an agent that announces them (`session-setup.mdx:362`).
- `session/load` must replay the whole conversation as updates and answer only when all of it was
  sent (`session-setup.mdx:136`, `:191`). Notices should not be replayed
  (`session-setup.mdx:143-147`).
- `session/resume` must not replay (`session-setup.mdx:258`). Both take `cwd` and `mcpServers`
  again, because the agent reconnects to the servers.
- After a delete, what a later load does and what happens to an open Session is left to the agent
  (`session-delete.mdx:89-90`).

### What Zed calls and when

| Moment | Call | Source |
| --- | --- | --- |
| A new thread opens, before any prompt | `session/new` | `conversation_view.rs:1512-1513` |
| An old thread opens | `session/load`, or else `session/resume` with a "history unavailable" mark | `conversation_view.rs:1518-1529` |
| The connection was lost | Only `session/load` is accepted | `conversation_view.rs:1521-1525` |
| A thread is left | Nothing. It stays open in the background. | `agent_panel.rs:4289-4317` |
| More than 5 idle threads are left | `session/close` for the oldest ones, only if the agent announces load and close | `agent_panel.rs:4366-4395`, `v1.rs:962-1009` |
| The same thread is opened again during its close | Waits for the close, then loads | `v1.rs:1047-1074` |
| A new thread is abandoned while it starts | `session/close` | `v1.rs:1463-1483` |
| The person renames a thread | `session/set_title` when announced | `v1.rs:1957-1976` |
| The person archives a thread | Nothing. Only Zed's own data changes. | `threads_archive_view.rs:417-420` |
| The person deletes a thread | `session/delete`, only if both list and delete are announced | `threads_archive_view.rs:810-854`, `v1.rs:722-737` |
| The person imports threads | `session/list` without `cwd`, page by page | `thread_import.rs:794-820` |

- The limit of 5 is the setting `max_idle_retained_threads`
  (`assets/settings/default.json:1201-1204`). Threads of an agent without `session/load` are never
  closed this way.
- `cwd` is the first folder of the project. The other folders are dropped when the agent does not
  announce `additionalDirectories` (`v1.rs:1336-1355`).
- `session/list` in Zed is only the import. An imported thread needs a `cwd`
  (`external-agents.md:194-202`).

### Config options, modes and commands

- Config options replace modes, which a later version removes. During the change an agent should
  send both and keep them equal (`session-config-options.mdx:8-13`, `:614-626`). Zed ignores `modes`
  when `configOptions` are present (`v1.rs:10486-10503`).
- The categories `model`, `thought_level`, `speed` and `mode` have their own controls in Zed's
  composer (`config_options.rs:38-79`). A value may change during a turn
  (`session-config-options.mdx:268`), and the answer must list every option again
  (`session-config-options.mdx:317`).
- Zed saves the person's defaults and applies them again to each new thread (`v1.rs:1210-1299`).
- Slash commands arrive as ordinary prompt text (`slash-commands.mdx:75-96`). **Zed refuses to send
  a message that starts with an unknown `/name`** (`message_editor.rs:858-925`), so a command works
  only after the agent has announced it.
- Zed handles a typed `/login` and `/logout` itself when the agent has sign-in methods, unless the
  agent announces its own `logout` command (`thread_view.rs:2348-2383`).
- Zed sends a mentioned file as an embedded resource when the agent announces `embeddedContext`,
  else as a `resource_link` (`message_editor.rs:2300-2343`).

### MCP servers from the editor

- Zed sends every stdio server the person has configured, and HTTP servers when the agent announces
  `mcpCapabilities.http`, with their `env` and header values (`acp.rs:54-76`, `v1.rs:10454-10484`).
- An agent must support stdio servers, should support HTTP, and should connect to every server that
  is named (`session-setup.mdx:463-471`, `:633`). So a failed server need not fail the Session
  (**Inferred**).
- `env` and `headers` are credentials. They should not reach updates, errors, `_meta`, the Session
  list, replayed history, model context or logs, and should not be saved
  (`session-setup.mdx:639-645`).
- Clients should ask the person before they send a stdio server that comes from workspace files
  (`session-setup.mdx:642`).

## Sign-in

- **Method types.** `agent` is the default: the client calls `authenticate` and the agent signs in
  by itself. `terminal` means that the client runs our configured program again in a terminal, with
  the `args` and `env` of the method added. The agent may offer it only when the client announces
  `auth.terminal`, and cannot name another command (`authentication.mdx:81-129`, `:170-189`).
- **Asking for it.** `session/new` may fail with `-32000` (`session-setup.mdx:10`). `auth/status` is
  the way to say it before that. It must not fail with `-32000` and may answer `unknown`
  (`authentication.mdx:331-350`).
- **Zed.** It offers both types (`v1.rs:1748-1789`), one button for each method, with our error text
  as the description (`conversation_view.rs:2946-3046`). It waits at most 200 ms for `auth/status`
  before `session/new` (`conversation_view.rs:1641-1718`).
- **Zed keeps our process after a terminal sign-in.** The spec says that the client reconnects and
  initializes again (`authentication.mdx:181`). Zed treats exit code 0 as success, asks
  `auth/status` again and sends `session/new` or `session/load` to the process that is already
  running (`conversation_view.rs:2683-2708`, `:2820-2873`). Only the Retry button after a load error
  starts a new process (`conversation_view.rs:1316-1336`). **Inferred**: our process has to read the
  saved sign-in again.
- **VS Code.** ACP Patchbay supports `auth/status` and terminal methods
  (`docs/acp-compliance.md:59-65`). ACP Client announces only files and terminals
  (`src/core/ConnectionManager.ts:76-89`), so it cannot be offered a terminal method.
- **JetBrains.** The help page tells people to sign in to a custom agent with the agent's own login
  in a terminal, or through `env` ([help
  page](https://www.jetbrains.com/help/ai-assistant/acp.html)).
- An agent in the ACP registry must support one of the two types (registry `AUTHENTICATION.md:7-14`,
  at `ec5223ec`).

## Processes

- **Zed: one process for each agent and project.** The store of a project keeps one entry for each
  agent and reuses it (`agent_connection_store.rs:87-93`, `:186-194`). It ends with the project or
  with Zed (`agent_connection_store.rs:100-125`). The process is killed when the connection is
  dropped (`transport.rs:18-24`).
- **Other clients differ.** ACP Patchbay runs all sessions of an agent in one process for each
  window (`docs/features.md:104-106`). Exo starts one process for each tab, each in its own git
  worktree (`README.md:60-65`). Two windows, or an editor beside our TUI, can put several of our
  processes on one Repository Root (**Inferred**).
- **Start.** Zed starts the command through the system shell, in the first folder of a local project
  (`transport.rs:57-63`, `:87-101`). The environment is that of the `zed` command line when Zed was
  opened from there, or else that of a shell started in the project folder, plus the `env` of the
  settings (`crates/project/src/agent_server_store.rs:1307-1331`,
  `crates/project/src/environment.rs:175-255`). ACP Client starts a login shell
  (`src/core/AgentManager.ts:78-108`).
- **Slow start.** Zed waits for `initialize` or for the process to exit. I found no timeout
  (`runtime.rs:132-162`).
- **Standard error.** Zed writes it to its own log as warnings and to the ACP log
  (`transport.rs:141-157`).
- **Crash.** Every open thread of that process shows an error (`v1.rs:1357-1373`). Zed adds the exit
  status and the last standard error, with a Retry button (`acp.rs:94-111`,
  `conversation_view.rs:3438-3483`).
- **End.** The client closes stdin and ends the process (`transports.mdx:37`). claude-agent-acp,
  codex-acp, pi-acp and OpenCode exit when stdin closes (claude-agent-acp `src/index.ts:98-104`,
  codex-acp `src/index.ts:81-84`, pi-acp `src/index.ts:56-80`, OpenCode
  `packages/cli/src/commands/handlers/acp.ts:36-57`).
- **Trust.** A folder that is new to Zed starts in Restricted Mode, whose list of stopped things
  does not name external agents (`docs/src/worktree-trust.md:28-37`). Zed's `initialize` request has
  no trust field (`v1.rs:675-683`). So an agent cannot learn whether the person trusts the folder in
  Zed (**Inferred**).
- A custom agent in Zed is an entry of `agent_servers` with `type: "custom"`, `command`, `args` and
  `env` (`external-agents.md:167-186`).

## The TypeScript library

- **What it gives.** Types for each method, dispatch, cancellation and one stream helper. An agent
  is `agent({name})` with a handler for each method, then `connect(stream)`
  (`src/examples/agent.ts:335-349`). A handler gets the parameters, the client, an abort signal and
  the request id (`src/v1/stable/bindings.ts:112-144`).
- **Dependencies.** None. Its peers are `zod` 3.25.76 or later, or 4, and an optional MCP server
  package (`package.json:116-124`). Our lockfile already has `zod` 4 through
  `@modelcontextprotocol/client` (`bun.lock:109-111`), but no package of ours lists it. The library
  is Apache-2.0 and an ES module (`package.json:16`, `:32`).
- **Size.** Its CI measured the client part with `zod` at 148,807 bytes minified and 40,641 bytes
  with gzip ([job
  log](https://github.com/agentclientprotocol/typescript-sdk/actions/runs/51952711384)). It does not
  measure the agent part.
- **Streams.** It works on a pair of web streams of parsed messages (`src/core/stream.ts:18-27`).
  `ndJsonStream(output, input)` makes that pair from byte streams (`src/core/stream.ts:80-84`). A
  message above 32 MiB closes the connection by default (`src/core/stream-limits.ts:1-10`). pi-acp
  raises that limit (`src/index.ts:50-52`).
- **Order.** It takes messages in the order they arrive and does not wait for a handler to finish,
  so a running prompt does not hold back `session/cancel` (`src/core/jsonrpc.ts:1186-1221`).
  `$/cancel_request` aborts the signal of the handler (`src/core/jsonrpc.ts:1418-1434`).
- **Runtime checks.** Requests and notifications that come in are checked with `zod`
  (`src/v1/bindings.ts:1044-1064`). The answer to our own `session/request_permission` is not
  (`src/v1/bindings.ts:1241-1248`, `src/v1/stable/bindings.ts:250-258`), so we have to check the
  outcome and the option id ourselves.
- **Exceptions.** An exception that is not a `RequestError` becomes `-32603` with its text in
  `data.details` (`src/core/jsonrpc.ts:585-612`), which Zed shows. We would have to map errors first
  to keep raw text away from the editor.
- **Bun.** The readme and the docs do not name it, and its CI runs only Node on Ubuntu
  (`.github/workflows/ci.yml:20-33`). I found no issue about compiled executables. In practice,
  claude-agent-acp and codex-acp ship executables made with `bun build --compile` (claude-agent-acp
  `scripts/build-binary.mjs:77-96`, codex-acp `package.json:21-24`), and OpenCode runs the library
  on Bun with `Bun.stdin.stream()` (`packages/cli/src/commands/handlers/acp.ts:35`).
- A compiled executable loads `.env` and `bunfig.toml` from its working directory, which here is the
  person's project. claude-agent-acp turns that off with two build flags
  (`scripts/build-binary.mjs:77-91`), and we build with the same flags already
  (`packages/coding-agent/README.md:1606-1607`).
- **Pace.** Versions 2.13.1 to 2.16.1 came out between 2026-12-08 and 2026-12-24
  (`CHANGELOG.md:5-60`), and 2.0.0 removed the older connection classes (`CHANGELOG.md:240-242`).
  Users pin it differently: exact in claude-agent-acp, by minor in codex-acp and pi-acp, and still
  1.6.0 in OpenCode.
- **Against our own code.** The wire format itself is small. What we would write again is the types
  for 19 updates and about 20 methods, the runtime checks, cancellation, and the v2 side with its
  version routing.

## The Test Compatibility Kit

- **What it is.** A Python program that plays the client against a real agent process. Its readme
  calls it experimental: options, report and verdicts may change (`README.md:3`, `:16-19`). It tests
  v1 by default and v2 on request (`README.md:11-12`).
- **What it needs.** uv, which fetches Python 3.14 (`README.md:23-32`). It starts a fresh agent
  process for each test (`README.md:41-42`), with the environment it was given itself
  (`src/tck/common/harness/process.py:114-126`). It sets no home folder, so a CI job has to point
  the agent at a folder of its own.
- **What it tests.** 166 requirements: 41 mandatory, 67 for announced capabilities, 53 advisory and
  5 for information (`src/tck/v1/requirements.py`). An agent is conformant when nothing mandatory
  fails or stays untested and no capability test fails (`README.md:218-269`).
- **MCP is tested softly.** `session/new` with a stdio server must succeed (SESSION-003, mandatory,
  `requirements.py:241`). That the agent really connects is advisory (SESSION-004, `:257`), and so
  is keeping the `env` value off stdout and stderr (SESSION-006, `:269`). An agent that takes the
  servers and ignores them is still conformant.
- **The model.** The tests send short prompts such as "hello". The cancel test cancels at the first
  update or after 0.5 s, and is skipped when the turn ends first
  (`src/tck/v1/conformance/test_cancel.py:6-20`, `:40-65`). The permission test asks for a file
  named `tck-permission-probe.txt` and is skipped when no permission is asked
  (`src/tck/v1/conformance/test_permissions.py:27-28`).
- **Sign-in.** An agent that answers `-32000` without a method given to the kit is not conformant
  (`README.md:158-170`), so the CI job needs a provider without a key, or a dummy key.
- **Failures.** Exit code 0 is conformant, 1 is not. A failed test in the JSON report carries the
  whole exchange and the last 20 kB of standard error (`README.md:204-216`, `:218-269`).
- **Not covered.** The use of the client's file and terminal methods (`README.md:332-333`). Its own
  CI runs only on Ubuntu, and I found no statement about Windows.
- **Stability.** Created 2026-09-18, six tags since, the last on 2026-12-16. Its copy of the spec is
  from 2026-12-15 (`src/tck/v1/schema/VENDORED.md`), older than the pin of this note.
- **In GitHub Actions with a scripted model.** Three agents do this:
  - `majorcontext/harness` at `ae124ac1` pins a commit, allows listed failures, and requires the job
    on each pull request with a limit of 15 minutes (`.github/workflows/acp-tck.yml:1-68`).
  - `ignatov/boat-acp` at `b801afc4` runs it with `uvx`, a mock model server and short time limits
    (`.github/workflows/ci.yml:23-52`).
  - `regadas/pi-acp` at `25828dc2` uses a local provider and a throwaway home folder, and only
    records the verdict (`.github/workflows/ci.yml:65-106`).
- Our CI already installs uv for the TerminalBench adapter (`.github/workflows/ci.yml:143`). A
  custom provider in the Models File can point at a local model server
  (`packages/coding-agent/src/models-file.ts:1018-1028`).

## VS Code and JetBrains

### VS Code extensions

Install counts are from the Marketplace on 2026-12-29.

| Extension | Version, last update | Installs | What matters for us |
| --- | --- | --- | --- |
| [ACP Patchbay](https://marketplace.visualstudio.com/items?itemName=solutionsunity.acp-patchbay) | 1.6.0, 2026-12-16 | 516 | v1 only. Open source. Load, resume, list, delete, options, commands, forms, native diffs, several sessions at once. |
| [ACP Pro](https://marketplace.visualstudio.com/items?itemName=duclvz.acp-pro) | 0.4.9, 2026-12-22 | 1,757 | Closed source. Tabs, queue, steer, inline diffs, forms, load or resume. |
| [ACP Client](https://marketplace.visualstudio.com/items?itemName=formulahendry.acp-client) | 0.2.0, 2026-05-16 | 48,772 | Old library 0.21. One active agent, one session for each agent, no MCP servers, no forms, no diff view found. |
| [Multicoder](https://marketplace.visualstudio.com/items?itemName=multicoder.multicoder) | 0.9.13, 2026-08-01 | 5,420 | Closed source. A local server lives longer than the window. |
| [Poolside Assistant](https://marketplace.visualstudio.com/items?itemName=poolside-ai.acp-assistant) | 1.6.0, 2026-10-02 | 2,161 | Closed source. The page does not say whether any agent can be added. |
| [Exo](https://marketplace.visualstudio.com/items?itemName=AntonSubbotin.exo) | 0.6.20, 2026-09-20 | 106 | Its readme says that only OpenCode works well. One process and one git worktree for each tab. |

- **Best fit for a check by hand: ACP Patchbay.** Its own table claims, with code references, each
  part we need: chat and stop (`docs/acp-compliance.md:106-122`), Approval with our options
  (`:188-193`), diffs in the native editor (`:178-181`), reopening through load or resume
  (`docs/features.md:93-98`) and two threads at once (`docs/features.md:104-106`). I read these
  claims and did not run the extension.
- Two of its defaults change the check:
  - It allows file edits inside the workspace without asking (`docs/features.md:448-453`). "Always
    ask" has to be on to see an Approval.
  - It adds its own MCP server to every session (`README.md:53-55`, `docs/features.md:353-355`), so
    our agent always gets one.
- ACP Pro fits as a second client, because it is the only one read that offers steering to any
  agent.
- ACP Client has the most installs but cannot show a diff, and it holds one session for each agent
  (`src/core/SessionManager.ts:74-76`).

### JetBrains IDEs

- AI Chat has "Add Custom Agent", which opens `~/.jetbrains/acp.json`. An entry under
  `agent_servers` has `command`, `args` and `env`, and the command needs its full path ([help
  page](https://www.jetbrains.com/help/ai-assistant/acp.html)).
- By default the person's MCP servers are passed to the agent and those of the IDE are not
  (`use_custom_mcp`, `use_idea_mcp`, same page).
- The page says that agents do not work in WSL, and that no AI subscription is needed.

## What v2 changes

`M` is `docs/protocol/v2/migration.mdx` and `P` is `docs/announcements/acp-v2-preview.mdx` of the
spec.

- **Status.** v2 is a preview since 2026-11-20 and not frozen. Clients should keep it optional, and
  adding it should not mean dropping v1 (`P:85-91`). Zed tries v2 first only when its `acp-beta`
  flag is on, and falls back to v1 by starting our program a second time (`acp.rs:137-181`,
  `v1.rs:593-600`). The flag is on by default only for Zed staff
  (`crates/feature_flags/src/feature_flags.rs:122-132`).
- **The turn.** The prompt response only says that the message was taken. The end of the work, a
  cancel and a failure come as an idle `state_update` (`M:363-373`). A client may send a prompt at
  any time, and being busy is no reason to refuse it (`M:373`).
- **Sessions.** `session/load` goes away. `session/resume` with `replayFrom` replaces it, and list,
  resume and close become required (`M:38-64`, `M:207`).
- **The editor's file and terminal methods go away**, because clients did them unevenly
  (`M:879-886`). Terminals that the agent owns become part of the protocol (`M:568-617`).
- **Tool calls.** One `tool_call_update` creates and changes a call, and `cancelled` becomes a state
  (`M:511-533`). A diff is a git patch, so a snippet of old and new text is not enough
  (`M:630-679`).
- **Ids.** Every message needs an id, and a person's message keeps its id on replay (`M:491-493`,
  `M:818`).
- **Modes** become a config option (`M:854-877`). Sign-in methods get new names (`M:38-64`).
- **What keeps a v1 mapping out of the way.** The guide suggests one thin adapter for each version
  over shared application logic, without converting whole structures (`M:1081-1147`). The library
  routes a connection to a v1 or a v2 agent (`M:1101-1108`). claude-agent-acp does this
  (`src/serve.ts:28-77`).

## How the existing agents map their own model

- **Processes.** pi-acp starts one `pi --mode rpc` child for each session (`README.md:21-25`), and
  claude-agent-acp one Claude Code process (`src/v1/acp-agent.ts:2453-2461`). codex-acp uses one app
  server for all (`src/index.ts:44-102`). Gemini CLI and OpenCode hold all sessions in one process.
- **Approvals.** claude-agent-acp, codex-acp, Gemini CLI and OpenCode offer `allow_once` and
  `reject_once`. "Always" names its scope in the label: this session in claude-agent-acp
  (`src/permissions/options/filesystem.ts:135-147`), codex-acp (`src/permissions/options.ts:32-42`)
  and Gemini CLI (`packages/cli/src/acp/acpUtils.ts:147-160`). OpenCode's label is only "Always
  allow" (`packages/cli/src/acp/permission.ts:39-43`).
- claude-agent-acp leaves "always" out when a rule of the person forced the question
  (`src/v1/acp-agent.ts:9996-10002`). codex-acp maps only an option that it offered to a decision
  (`src/permissions/CodexApprovalHandler.ts:135-141`).
- **Diffs before the write.** claude-agent-acp shows the old file against the new content in the
  request for a write, and keeps the content of the tool call for an edit (`src/diff.ts:110-124`,
  `:166-182`). Gemini CLI puts the diff into the pending `tool_call`
  (`packages/cli/src/acp/acpSession.ts:771-800`). pi-acp reads the file before the tool runs and
  again after it (`src/acp/session.ts:1157-1172`, `:1257-1275`).
- **Questions from extensions.** With form support in the client, pi-acp maps `select`, `confirm`,
  `input` and `editor` to forms (`src/acp/extension-ui-form.ts:34-113`). Without it, `select` and
  `confirm` become permission requests, and `input` and `editor` are cancelled with a message
  (`src/acp/session.ts:1468-1622`). Its readme still describes only the second way
  (`README.md:196`).
- claude-agent-acp turns its question tool off when the client has no forms
  (`src/v1/acp-agent.ts:11041-11052`). codex-acp falls back to a permission request where one fits,
  and else cancels (`src/CodexElicitationHandler.ts:315-377`).
- **Slash commands.** pi-acp runs its built-in commands itself, for example `/compact` and
  `/session` (`README.md:162-172`), and passes the others to Pi. claude-agent-acp hides commands
  that need a terminal (`src/slash-commands.ts:42-97`).
- **MCP servers from the editor.**
  - pi-acp accepts them and does not use them (`README.md:232`).
  - claude-agent-acp passes them on, and starts the session without a failed one
    (`src/mcp-servers.ts:90-103`).
  - codex-acp lets its own server win when names are equal, and shows a failed start as a failed
    `tool_call` (`docs/mcp-startup-await-timeout.md:38-39`, `:49-51`).
  - In Gemini CLI (`packages/cli/src/acp/acpSessionManager.ts:414-447`) and OpenCode
    (`services/site/src/docs/content/cli/acp.mdx:231-246`) the editor's server wins.
- **History.** A large replay costs time. An issue of claude-agent-acp reports 13 s and about 3,000
  updates for a file of 70 MB ([issue
  1721](https://github.com/agentclientprotocol/claude-agent-acp/issues/1721)). OpenCode removes a
  session that was opened and closed without a prompt (`packages/cli/src/acp/service.ts:122-133`).
- **Usage.** pi-acp sends `usage_update` after each turn and after new, load and resume, with the
  cost left out while it is zero (`README.md:36-40`).
- **Stop reasons.** claude-agent-acp maps a turn limit to `max_turn_requests`, and reports a failed
  result as an error (`src/result-end.ts:73-103`). OpenCode maps a content filter to `refusal` and a
  length stop to `max_tokens` (`packages/cli/src/acp/translate.ts:556-565`).
- **Trust.** claude-agent-acp starts without its trust dialog and applies the settings of the
  folder. It asks clients to send only trusted folders (`README.md:147-158`).

## Not confirmed

- What JetBrains sends: its client capabilities, `cwd`, process count, restore and terminal sign-in.
  Its client is closed source, and the help page does not say.
- How ACP Pro, Multicoder and Poolside Assistant behave beyond their public pages.
- Four points are inferred from code and were not run: Zed loses updates sent before the
  `session/new` response, an agent that writes files itself gets no entry in Zed's review bar, our
  process must read saved credentials again, and a failed MCP server need not fail a Session.
- In Zed I found no timeout for a slow start, no message for `max_turn_requests`, and no use of its
  own tool permission settings for external agents. That is a search without a hit, not a proof.
- Whether the kit runs on Windows, and how the library behaves in an executable that we compile.

## What this changes for the map

Options and consequences only.

### Decide the shared Session composition and how many Sessions one process holds

- Zed needs several Sessions in one process, with switching and closing while another one runs.
  Today an interactive process holds exactly one Session lock (ADR 0009 §5.1), `session.new` and
  `session.resume` are refused during a run
  (`packages/coding-agent/src/session-controller.ts:325-354`), and background Sessions are out of
  scope (ADR 0009 §11).
- **Option A: many Sessions in one process.** Each needs its own controller, lock, Settings,
  Extensions and MCP connections, built from its own `cwd` and not from the process. It amends ADR
  0009, and one crash ends every thread.
- **Option B: a thin ACP process with one child for each Session**, over the RPC mode, as pi-acp
  does. One Session stays in one process, at the price of memory, start time and a second protocol
  layer. The RPC mode then has to carry everything ACP needs, such as Approvals, dialogs and replay.
- **Option C: refuse a second `session/new`.** This is the least work, but a second thread in Zed
  fails, and so does the check by hand with two threads.
- In A and B, `session/close` has to release the lock, and a later `session/load` has to take it
  again.
- Zed opens a Session before any prompt. We write no Session file until the first Coding Task (ADR
  0009 §4.5), so a later process cannot load the id of an empty Session.
- Two editors, or an editor and our TUI, can still ask for the same Session. The lock refuses the
  second one (ADR 0009 §5.6), and ACP needs an error text for that.

### Prototype an ACP agent running in Zed

- Only a run can show these points:
  - the order of the `session/new` response and the first updates
  - a diff inside the permission card, and live `bash` output through `_meta.terminal_*`
  - terminal sign-in with a process that keeps running
  - close and load of the same thread, and two threads that run at once
  - stop while an Approval is open
  - the replay time of a long Session
  - the library inside our compiled executable, which Windows needs
- Zed speaks v1 to us unless its flag is on, so the prototype needs no v2. Zed's action
  `dev::OpenAcpLogs` shows the traffic (`external-agents.md:212`).

### Decide how ACP maps onto a Session

- **A second prompt during a run.** `session.submit` already takes a Follow-up or a Steer
  (`packages/coding-agent/src/session-controller.ts:355-388`). The choices are to queue it, which
  also fits v2, to steer, or to refuse. A queued prompt needs its own answer when a cancel arrives.
  `_session/steering` would add steering in clients that know it.
- **Failures.** An error keeps the thread and shows our text. `max_tokens` and `refusal` fit some
  failures, but after `refusal` Zed removes the prompt from view while our Transcript keeps it.
  `max_turn_requests` fits a Run Limit, but Zed says nothing then, so the person would need a
  message from us.
- **Tool Call outcomes.** We have denied, cancelled and skipped, and v1 has only `failed`. The
  difference can go into the content text.
- **Diffs.** `edit` applies its changes in memory before the Approval, but builds the diff rows
  after the write (`packages/tools/src/edit.ts:47-93`). `write` has only a summary
  (`packages/tools/src/write.ts:71-78`). Either the tools give out the old and new text in time, or
  the ACP side reads the file itself, or the Approval shows no diff. v2 wants a git patch instead.
- **`bash` output.** Progress events keep only the last 2,048 bytes
  (`packages/agent-core/src/tool-progress.ts:1-25`). That is enough for a preview, not for a full
  live terminal.
- **Model and Thinking Level** fit config options with the categories `model` and `thought_level`. A
  change is legal during a turn, so a running Agent Run needs a rule for it.
- **Slash Commands.** Zed blocks unknown names, so the list has to hold every command that should
  work, including Prompt Templates and Skills. Some built-ins open a view of the TUI (ADR 0014
  §1.2), which an editor does not have.
- **History.** Reasoning is not stored for display (ADR 0009 §4.9), so a loaded Session shows none.
  Offering `session/load` is what makes Zed close idle Sessions and load them again.
- **Lists and roots.** Zed's import lists without `cwd`, while `session.list` covers only the
  current Repository Root. We have one root (ADR 0001 §2), so Zed's other project folders are
  dropped unless that changes.
- **Delete** has no counterpart. Nothing deletes a Session file today (ADR 0009 §4.13).
- **Prompt content.** `session.submit` takes text only, but every agent must accept `resource_link`.
  The least is to write the path into the text.

### Decide MCP Servers sent by an editor and sign-in outside the TUI

- **MCP: connect them for the Session.** This follows the spec. It needs a source of servers beside
  the two configuration files, a rule for equal names (the existing agents do it both ways), and
  redaction of `env` and `headers`. Servers can connect in the background, as they do now (ADR 0021
  §5.1).
- **MCP: accept and ignore.** The kit still passes and pi-acp does it, but v1 calls stdio support a
  must, and the person sees servers in Zed that our agent does not have.
- **MCP: refuse.** The kit fails (SESSION-003), and so does every Session in ACP Patchbay, which
  always adds its own server.
- **Sign-in: a `terminal` method.** The editor runs our executable with extra arguments. It needs a
  command line sign-in, because only the TUI has `/login` today, and a running process that reads
  the Credentials File again (today it is read at startup,
  `packages/coding-agent/src/provider-directory.ts:821`).
- **Sign-in: an `agent` method.** The browser flow runs inside the ACP process. It needs no
  terminal, but it must not print to stdout, and it covers only providers with a browser sign-in.
- **Sign-in: none.** `session/new` fails with a text that names the environment variables or the
  TUI. This works in every client, but keeps us out of the ACP registry.
- `auth/status` can be added in each case, and lets Zed learn the sign-in state before
  `session/new`.

### Decide how a program answers Approvals, Extension Dialogs and Project Trust

- **Approvals.** Allow and deny map to `allow_once` and `reject_once`. "Always allow" needs a
  decision that we store, with a scope that its label names, and this changes the Approval Policy
  (ADR 0001 §4). An unknown or cancelled outcome has to count as deny. ACP has no field for the
  reason of a denial.
- **The Approval event** carries only ids, a summary and a policy
  (`packages/agent-core/src/events.ts:110-113`). A client that shows arguments or a diff has to join
  it with the earlier `tool_call_queued` event.
- **Extension Dialogs.** All four kinds fit a form. Where the client has no forms, `select` and
  `confirm` can become permission requests, and `input` and `editor` get their no-answer value (ADR
  0011 §5.2). A cancelled turn has to end the open dialog too.
- **Project Trust.** Zed does not tell us its own trust. The choices are the saved decision or a
  flag, with "untrusted" as the default, or a question. `session/request_permission` needs a Session
  and a tool call, so a question during `session/new` needs a form tied to that request
  (`elicitation.mdx:63-67`), and only where the client has forms.
- **`auto-approve`.** On Linux `coding-agent run` checks its parent processes for credentials before
  it starts under this policy (`packages/coding-agent/src/cli.ts:167-191`). An editor that was
  started from a shell with a key would make it stop, and a mode selector that switches to
  `auto-approve` later comes after that check.
