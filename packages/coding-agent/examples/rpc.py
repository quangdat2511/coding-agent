"""Sends one prompt to Coding Agent over RPC and prints the answer as it streams.

usage: python3 rpc.py <prompt> <command>...

<command> starts Coding Agent in RPC mode, for example:

    python3 rpc.py "fix the failing test" dist/coding-agent rpc --model google/gemini-3.5-flash-lite

Each Approval waits for y or n in the terminal. It needs Python 3.9 or newer and no packages.
"""

import json
import subprocess
import sys


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    prompt, command = sys.argv[1], sys.argv[2:]
    # Redirected output on Windows cannot hold every character otherwise.
    sys.stdout.reconfigure(encoding="utf-8")

    # Standard error stays the terminal's, so it is always read.
    agent = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    run_id = None
    succeeded = False

    def request(request_id, method, params):
        message = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
        agent.stdin.write(json.dumps(message).encode() + b"\n")
        agent.stdin.flush()

    client = {"name": "rpc-example", "version": "1.0.0"}
    request("open", "initialize", {"protocolVersion": 1, "client": client, "dialogs": False})

    for line in agent.stdout:
        message = parse(line)
        if "error" in message:
            print(message["error"]["message"], file=sys.stderr)
            agent.stdin.close()
        elif message.get("id") == "open":
            request("prompt", "session.submit", {"text": prompt, "kind": "followUp"})
        elif message.get("id") == "prompt":
            run_id = message["result"].get("runId")
            if run_id is None:
                print("That was a Slash Command, which this example does not run.", file=sys.stderr)
                agent.stdin.close()
        elif message.get("method") == "session.update" and "entry" in message["params"]:
            entry = message["params"]["entry"]
            if run_id is None or entry.get("runId") != run_id:
                continue
            data = entry["data"]
            if entry["type"] == "assistant_content_delta" and data["kind"] == "text":
                print(data["delta"], end="", flush=True)
            elif entry["type"] == "assistant_message_completed":
                if any(block["type"] == "text" for block in data["message"]["content"]):
                    print()
            elif entry["type"] == "approval_requested":
                answer = {
                    "runId": run_id,
                    "approvalId": data["approvalId"],
                    "decision": "allow" if ask(data["summary"]) else "deny",
                }
                request(data["approvalId"], "run.resolveApproval", answer)
            elif entry["type"] == "run_settled":
                result = data["result"]
                succeeded = result["outcome"] == "succeeded"
                if result["outcome"] == "failed":
                    print(result["failure"]["message"], file=sys.stderr)
                # Only now: closing standard input earlier cancels the run.
                agent.stdin.close()

    return agent.wait() or (0 if succeeded else 1)


def parse(line):
    """Returns the message of a line, or an empty one for a line that is not a message."""
    try:
        message = json.loads(line)
    except ValueError:
        return {}
    return message if isinstance(message, dict) else {}


def ask(summary):
    try:
        return input(f"Allow: {summary}? [y/n] ").strip().lower() == "y"
    except EOFError:
        return False


if __name__ == "__main__":
    sys.exit(main())
