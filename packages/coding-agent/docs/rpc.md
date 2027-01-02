# Driving Coding Agent over RPC

`coding-agent rpc` lets a program in any language drive one Session. The program starts it as a
child process, writes requests to its standard input, and reads replies and updates from its
standard output. Both directions are JSON-RPC 2.0, one message per line.

This page explains protocol version 1. The JSON Schema has every message and field, and CI keeps it
equal to the source:

- [`program-messages.schema.json`](../src/rpc/program-messages.schema.json): what your program
  sends.
- [`agent-messages.schema.json`](../src/rpc/agent-messages.schema.json): what Coding Agent sends.

[ADR 0025](../../../docs/adr/0025-rpc-mode.md) has the reasons behind it.

## Before you start

Coding Agent runs commands on your machine with your rights. In the Full-screen TUI, a person reads
each one before it runs. Over RPC, your program answers in that person's place.

- **Allowing everything means that nobody reads each command.** Commands do not run in a sandbox,
  and an allowed `bash` command can read the provider key. Allow by a rule only what you would run
  unseen, or run Coding Agent where nothing can be lost.
- **Give the provider key to the child, not to your program's own environment.** Coding Agent keeps
  the key out of the environment of the commands it starts, but a command can still read the
  environment that your program was started with. Read the key from a file or a secret store, and
  add [its variable](../README.md#provider-credential) only to the environment that you pass to the
  child.
- **Other people's text can hold Slash Commands.** A prompt that starts with `/`, also after spaces
  or empty lines, can run one as in the TUI: `/quit` ends the Session, and `/export` writes a file.
  Put words of your own before text from an issue, a chat or an email.
- **A stuck child that you kill can leave its commands and MCP Servers running on macOS and Linux.**
  Close its standard input first, and [kill it only when that does not help](#ending-the-session).

## Try the example

[`examples/rpc.py`](../examples/rpc.py) is a whole program that uses only Python's standard library.
It sends one prompt, prints the answer as it streams, asks `y/n` in the terminal for each Approval,
and closes. From the root of a checkout, build the executable and sign in, which keeps the key out
of the environment of the example:

```bash
bun run build:executable
```

```bash
dist/coding-agent auth login
```

```bash
python3 packages/coding-agent/examples/rpc.py "say what this repository does" dist/coding-agent rpc --model google/gemini-3.5-flash-lite
```

## Starting it

- `bun run build:executable` writes `dist/coding-agent` for the machine it runs on, and
  `dist\coding-agent.exe` on Windows. Start it by its full path.
- The command line says what to open: the Repository Root, the Session, the Worktree, the model and
  Project Trust. It takes [the flags of the TUI](../README.md#running-interactively) except
  `--resume`. [`coding-agent sessions --json`](../README.md#listing-sessions) lists the Sessions
  that `--session` can reopen.
- One process holds one Session. For several Sessions, start several processes.
- **Every Session starts its own MCP Servers**, and a run waits until each has connected or failed.
  `--no-mcp` leaves them out. `initialize` also accepts optional `mcpServers` with literal values
  (no `${VAR}` expansion): on an equal name the program's entry replaces the whole entry from the
  MCP Configuration Files, starts without Project Trust, lasts across `/reload`, is never saved, and
  cannot be toggled by `/mcp enable` or `/mcp disable`. With `--no-mcp` or a replaced `builtin:mcp`,
  those servers are ignored with one notice. Values of `env` and `headers` are never saved, logged,
  or put on a command line, and secret-looking `env` values and non-harmless header values of 8
  characters or more are redacted.
- From Node.js or Bun on Windows, start it with `detached: true`. Otherwise it ends together with
  your program and saves nothing.

## Lines

- A message is one line of UTF-8 that ends with a line feed. A line that you send can have up to 10
  MiB. A line that you read has no limit.
- **Skip empty lines and lines that are not JSON.** On Windows, each message also starts with a line
  end, and text that an Extension prints can reach standard output.
- **Python's asyncio stops at lines of 64 KiB by default**, and `readline()` then raises a
  `ValueError`. Pass a larger `limit` to `asyncio.create_subprocess_exec`, such as `limit=2**30`.
  The `subprocess` module has no such limit.
- **Always read standard error.** It carries the messages for a person, and a full pipe can block
  Coding Agent. Let the child inherit yours, or read it on a thread of its own.
- Keep reading standard output as well. A run goes on while you do not read, but once more than 64
  MiB wait for you, the Session closes as if standard input had ended.

## Requests and replies

Each request needs an `id`, a string or a number, and gets one reply with the same `id`. Replies can
come in another order than the requests, except that each `session.submit` starts after the reply to
the one before it. Batches are refused, and so is a request without an `id`.

A reply has a `result` or an `error`:

| `error.code` | Meaning |
| --- | --- |
| `1` | Coding Agent refused. `message` is a sentence for a person, and `data.code` is the reason for your program, such as `no_model` |
| `-32700` | the line cannot be read: it is not JSON, not UTF-8 or too long. `id` is `null` |
| `-32600` | the request has no valid `id`, or it is a batch. `id` is `null` |
| `-32601` | there is no such method |
| `-32602` | a field is missing, wrong or unknown. `data.field` names it |

## Methods

| Method | What it does |
| --- | --- |
| `initialize` | opens the Session. It comes first, and only once |
| `session.submit` | sends a prompt or a Slash Command. During a run, `kind` makes it a Steer for that run or a Follow-up for after it |
| `run.cancel` | cancels the run with that `runId` and every Extension Command, only the Extension Command with that `commandId`, or without an id whatever runs or is about to start |
| `run.resolveApproval` | answers an [Approval](#questions) |
| `dialog.resolve` | answers an [Extension Dialog](#questions) |
| `trust.decide` | answers the [Project Trust](#questions) question |
| `session.compact` | starts a Manual Compaction, which shortens what the model is sent |
| `compaction.cancel` | cancels a Manual Compaction |
| `session.export` | writes the Session as an HTML page |
| `model.list` | lists the models, and which Model Providers have a credential |
| `model.select` | selects the Session's model |
| `thinking.set` | sets the Session's Thinking Level. `null` is the Model Provider's default |
| `queue.sendNow` | starts a waiting Follow-up now, or during a run turns it into a Steer |
| `queue.delete` | deletes one waiting Steer or Follow-up |
| `queue.dequeue` | empties the Prompt Queue and returns the texts |
| `extensions.reload` | loads the settings, Extensions, Skills and Prompt Templates again |
| `extensions.cancelReload` | stops the Package installs of a running reload, which then goes on |
| `packages.list` | lists the configured Packages and whether the repository is trusted |

## A prompt from start to end

Long fields are left out here:

```text
program  {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"client":{"name":"my-tool","version":"1.0.0"},"dialogs":false}}
agent    {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agent":{"version":"0.0.1"},"state":{...},"commands":[...]}}
program  {"jsonrpc":"2.0","id":2,"method":"session.submit","params":{"text":"fix the failing test","kind":"followUp"}}
agent    {"jsonrpc":"2.0","id":2,"result":{"runId":"run-1"}}
agent    {"jsonrpc":"2.0","method":"session.update","params":{"type":"appended","entry":{"type":"assistant_content_delta","runId":"run-1","data":{"kind":"text","delta":"I will",...},...}}}
agent    {"jsonrpc":"2.0","method":"session.update","params":{"type":"appended","entry":{"type":"run_settled","runId":"run-1","data":{"result":{"outcome":"succeeded",...}},...}}}
```

1. **Open.** The reply to `initialize` comes once the Session is open. `dialogs` says whether your
   program can answer Extension Dialogs. With `history: true`, the saved entries of a reopened
   Session arrive as updates before that reply.
2. **Send.** The reply to `session.submit` has one of three results:
   - `runId`: a run started. Its updates come after this reply.
   - `itemId`: the prompt waits in the Prompt Queue. When a run starts with a Follow-up, the state
     lists its id in `run.itemIds`. When a run takes a Steer, the entry `steer_taken` has its id.
   - `handled`: a Slash Command or an Extension took the text. A `clientAction` beside it asks for
     something that a screen does, such as `new_session` after `/new`, for which you start another
     process. A `commandId` names the Extension Command that started. The state lists it in
     `extensionCommands` until it ends, with the `startedIds` of the runs, Manual Compactions, Steers
     and Follow-ups that it started, and `cancelled` once it is. If it fails, a `session_notice` with
     the same `commandId` says why.

   When the run of a waiting Follow-up cannot start, a `session_notice` with `refusedStart` has the
   `itemIds` of the Follow-ups and the `message`. They go back to the Prompt Queue.

   To send a prompt that only makes sense after the current run succeeds, add the id of that run as
   `afterRunId`. If the run has ended otherwise by then, the prompt is refused with
   `run_before_unsuccessful`.
3. **Follow.** `session.update` has a `type`:
   - `appended`: a new entry of the Session log. An answer arrives in pieces as
     `assistant_content_delta`, cut anywhere, and then whole in `assistant_message_completed`. The
     `kind` tells the answer, `text`, from the model's `reasoning`.
   - `state`: the whole state, at each change. Its `idle` is true only when nothing runs or is about
     to start.
   - `commands`: the Slash Commands, when they change.
4. **Done.** A prompt is done when `run_settled` arrives for its run.

## Questions

An open question waits without a time limit, so your program has to answer it. When nobody can
decide, answer no: `deny` for an Approval, `null` for an Extension Dialog.

- **Approval.** A tool call waits for `allow` or `deny`. The entry `approval_requested` has a
  summary for a person. The state has the rest in `run.approval`: the tool, its arguments and paths,
  and the text before and after a change of a file. Send `decidedBy: "policy"` when a rule decided
  and not a person, so that the record and the model are told. To deny and stop, send `run.cancel`
  after the denial.
- **Extension Dialog.** The state lists the open ones in `pendingDialogs`. With `dialogs: false`,
  each closes at once without an answer.
- **Project Trust.** `projectTrust.ask` in the state is true while nothing has decided whether to
  trust the repository, and it has Extensions, settings or other resources that load only in a
  trusted one. Prompts do not wait for the answer, and the resources stay out until you send
  `trust.decide`.

## Ending the Session

- **Keep standard input open until the run is done.** Closing it cancels the run and ends the
  Session.
- To end, close standard input and read standard output to its end. Coding Agent cancels what runs,
  sends the last updates, saves the Session and stops its MCP Servers. It gives up after 8 seconds,
  so a child that still runs after 10 is stuck: kill it.

| Exit code | Meaning |
| --- | --- |
| 0 | standard input ended, `/quit`, or your program closed its end of standard output, which Coding Agent notices at its next message |
| 2 | invalid invocation or configuration, a refused `initialize`, or standard output that cannot be written, for example on a full disk |
| 130 | ended by a signal, or the shutdown took 8 seconds, whatever started it |
| 70 | internal Coding Agent error, with a Crash Log |

Each of these endings cancels a run that is still going, saves the Session and releases its lock,
except a crash, a second signal and the 8 second limit. The next open of such a Session marks the
run as interrupted. With `--worktree`, exit code 0 cleans the Worktree up as a Quit does and says so
on standard error, and a signal keeps it. On Windows, no signal handler runs: `SIGTERM` ends the
process at once.

## Versions

Within a protocol version we only add: methods, optional fields, kinds of update and entry, and
reasons for a refusal. So ignore what you do not know. Anything that could break your program gets a
new version. Coding Agent refuses a version that it does not speak with `unsupported_version` and
lists the ones it does.

Version 1 is not frozen yet. Until the SDK and the ACP agent run on it, it can still change.
