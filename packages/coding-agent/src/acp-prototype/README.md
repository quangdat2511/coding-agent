# PROTOTYPE: an ACP agent over the Session Controller

Throwaway code for one question: what does Coding Agent look and feel like inside an editor, and
where does the Session Controller not fit ACP? It has no tests and must not be merged. The answer
is on the ticket "Prototype an ACP agent running in Zed" (CDA-552).

## Run it

```bash
bun packages/coding-agent/src/acp-prototype/demo.ts --reset
```

This writes a demo project, two empty homes and Zed settings under `~/.cda-552-acp`, then serves a
scripted model on port 45552. Nothing calls a real Model Provider, and `~/.coding-agent` is not
used. Leave it running and open the demo in Zed with its own data folder:

```bash
zed --foreground --user-data-dir ~/.cda-552-acp/zed ~/.cda-552-acp/demo ~/.cda-552-acp/demo/TOUR.md
```

On macOS, Zed ignores `--user-data-dir` without `--foreground` and starts with your normal settings.

Start a thread with `+` and "Coding Agent". `TOUR.md` lists what to try. The option "Look" (behind
the sliders icon) switches between two ways to show the same Session:

- Look A uses everything the editor offers: whole-file diffs, live terminals, forms, notices,
  error responses.
- Look B stays with plain text, snippet diffs and permission cards.

The verdict is Look A. The first commit of this branch is what was looked at in Zed and VS Code.
The second adds two things decided afterwards, which nobody has looked at in an editor yet: a line
in the thread after a stop, a failure or a crash, and a new child process for the next message after
a crash.

For the compiled executable ("Coding Agent (compiled)"), build it first:

```bash
cd packages/coding-agent && bun build src/cli.ts --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --compile-autoload-package-json --outfile ~/.cda-552-acp/bin/coding-agent-executable
```

For VS Code, install ACP Patchbay into a folder of its own and open the same demo. The start
command has already added the agent to that profile and turned "Always ask" on:

```bash
code --extensions-dir ~/.cda-552-acp/vscode-ext --install-extension solutionsunity.acp-patchbay@1.6.0
```

```bash
code --user-data-dir ~/.cda-552-acp/vscode --extensions-dir ~/.cda-552-acp/vscode-ext -n ~/.cda-552-acp/demo ~/.cda-552-acp/demo/VSCODE.md
```

To remove everything, close both editors and delete `~/.cda-552-acp`.

## Without an editor

`drive.ts` plays the editor and checks each scenario. It resets the demo files, so give it a folder
of its own while an editor is open:

```bash
CDA552_BASE=/tmp/cda-552 CDA552_PORT=45560 bun packages/coding-agent/src/acp-prototype/drive.ts coding-agent
```

## Files

| File | Role |
| --- | --- |
| `acp-agent.ts` | `coding-agent acp`: the ACP side, one child process for each thread |
| `acp-session.ts` | One thread: turns the child's updates into ACP updates, both looks |
| `tool-view.ts` | Titles, diffs and output of tool calls |
| `rpc-client.ts`, `rpc-child.ts` | A small version of `coding-agent rpc` and its client |
| `scripted-model.ts`, `demo.ts`, `drive.ts` | The model, the demo folder and the headless client |

Every ACP and RPC message is logged with its time under `~/.cda-552-acp/logs`.
