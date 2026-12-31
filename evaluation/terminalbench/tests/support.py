"""Fixtures for the artifact manifest and for the files that Coding Agent writes.

`artifact-manifest.json` comes from `scripts/build-artifact.ts`. `run.json`, `events.jsonl` and
`result.json` come from `packages/coding-agent/src/run-files.ts`, and the events they carry from
`packages/agent-core/src/events.ts` (ADR 0005 §4). Every fixture here is written by hand: a change
to one of those writers changes the fixture in the same pull request.
"""

import hashlib
import json
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

COMMIT = "64128afd1c0f27db530cf167b015d206ef67c707"
IMPORT_PATH = "coding_agent_terminalbench.agent:CodingAgent"

# A made-up key. The tests put it in a patched os.environ, as if the host had exported it.
PROVIDER_KEY = "test-provider-key"

RUN_ID = "run-1"

OCCURRED_AT = "2026-11-12T00:00:00.000Z"

OBJECTIVE = "The parser drops the last argument of every call."

SYSTEM_PROMPT = "You are Coding Agent.\n"

MODEL = {"id": "gemini-3.5-flash-lite", "name": "Gemini 3.5 Flash Lite", "provider": "google"}

MODEL_TURN_1 = "model_turn-1"
MODEL_TURN_2 = "model_turn-2"
MODEL_TURN_3 = "model_turn-3"
MESSAGE_1 = "assistant_message-1"
MESSAGE_2 = "assistant_message-2"
CALL_1 = "tool_call-1"
CALL_2 = "tool_call-2"
PROVIDER_CALL_A = "provider_call_a"
PROVIDER_CALL_B = "provider_call_b"

FINAL_TEXT = "The last argument now reaches the parser."

FEEDBACK = "The parser test still fails: expected 3 arguments, found 2."

COMPACTION_SUMMARY = (
    "<compaction_summary>\n## Goal\nThe parser keeps the last argument.\n</compaction_summary>"
)

# The normalized finish reason and the raw one that `packages/ai` keeps beside it.
FINISH_REASONS = {
    "end_turn": "STOP",
    "tool_call": "STOP",
    "error": "MODEL_FAILURE",
}


def dataset_record_markdown(rows: Mapping[str, str]) -> str:
    """A committed dataset record in the two-column table shape of ADR 0008 §4.

    ADR 0008 §1 records each dataset's data in a Markdown file with the rows of §4's table, so the
    tests write one by hand. The tests build their own row values; this writes the table.
    """
    lines = ["# Example dataset record", "", "| Item | Value |", "| --- | --- |"]
    lines.extend(f"| {label} | {value} |" for label, value in rows.items())
    return "\n".join(lines) + "\n"


def manifest_data(**overrides: Any) -> dict[str, Any]:
    """A manifest with the shape that scripts/build-artifact.ts writes.

    The fixture is written by hand. test_built_manifest.py compares its shape with the manifest
    that the build wrote in CI, so a change to the build's schema fails there.
    """
    data: dict[str, Any] = {
        "schemaVersion": 1,
        "codingAgent": {"version": "0.0.1", "commit": COMMIT},
        "dirty": False,
        "bunVersion": "1.3.14",
        "executables": [
            {
                "file": "coding-agent-linux-x64",
                "target": "bun-linux-x64-baseline",
                "sha256": "a" * 64,
            },
            {
                "file": "coding-agent-linux-arm64",
                "target": "bun-linux-arm64",
                "sha256": "b" * 64,
            },
        ],
    }
    data.update(overrides)
    return data


def write_artifact(artifact_dir: Path) -> dict[str, Any]:
    """Writes both executables and a manifest whose SHA-256 values match them.

    The executables are short byte strings, not programs: the tests never run them. Returns the
    manifest data.
    """
    data = manifest_data()
    artifact_dir.mkdir(parents=True, exist_ok=True)
    for executable in data["executables"]:
        content = f"fake {executable['target']} executable\n".encode()
        (artifact_dir / executable["file"]).write_bytes(content)
        executable["sha256"] = hashlib.sha256(content).hexdigest()
    write_manifest(artifact_dir, data)
    return data


def write_manifest(artifact_dir: Path, data: Any) -> None:
    artifact_dir.mkdir(parents=True, exist_ok=True)
    (artifact_dir / "artifact-manifest.json").write_text(
        f"{json.dumps(data, indent=2)}\n", encoding="utf-8"
    )


# The files of a run (ADR 0005 §4)


def run_record_data(**overrides: Any) -> dict[str, Any]:
    """The `RunRecord` that `packages/coding-agent/src/run-files.ts` writes to run.json."""
    data: dict[str, Any] = {
        "schemaVersion": 2,
        "codingAgent": {"version": "0.0.1", "commit": COMMIT},
        "provider": "google",
        "model": MODEL["id"],
        "sampling": {"maxOutputTokens": None, "temperature": None},
        "transportRetryBound": 2,
        "repoRoot": "/app",
        "profile": "terminalbench",
        "limits": {
            "maxModelTurns": 250,
            "maxToolCalls": 1_000,
            "maxDurationMs": 3_600_000,
            "maxConsecutiveRecoverableFailures": 10,
            "cancellationGraceMs": 5_000,
        },
        "approvalPolicy": "auto-approve",
        "verification": {"command": None},
        "tools": ["read", "write", "edit", "bash"],
        "systemPrompt": SYSTEM_PROMPT,
        "compaction": {
            "enabled": True,
            "contextWindow": 1_000_000,
            "thresholdPercent": 75,
            "outputReserve": 16_384,
            "keptMessagesBudget": 20_000,
            "toolResultPruning": True,
        },
    }
    data.update(overrides)
    return data


def agent_result(*, drop: tuple[str, ...] = (), **overrides: Any) -> dict[str, Any]:
    """The `AgentResult` of a settled Agent Run, as `run_settled` and result.json carry it."""
    data: dict[str, Any] = {
        "outcome": "succeeded",
        "finalMessage": assistant_message([text_block(FINAL_TEXT)]),
        "usage": {"inputTokens": 2_700, "outputTokens": 80, "cachedInputTokens": 1_000},
        "verification": {
            "outcome": "succeeded",
            "evidence": [{"type": "no_command_configured", "workspaceChanged": True}],
        },
        "workspaceChanged": True,
        "partialChangesPossible": False,
        "lastSequence": 16,
    }
    for key in drop:
        data.pop(key, None)
    data.update(overrides)
    return data


def result_record_data(
    result: dict[str, Any], *, exit_code: int = 0, cost_usd: float | None = None
) -> dict[str, Any]:
    """The `ResultRecord` that `run-files.ts` writes to result.json."""
    data: dict[str, Any] = {
        "schemaVersion": 2,
        "exitCode": exit_code,
        "result": result,
        "finishedAt": "2026-11-12T00:00:16.000Z",
    }
    if cost_usd is not None:
        data["costUsd"] = cost_usd
    return data


def event(sequence: int, type: str, data: dict[str, Any]) -> dict[str, Any]:
    """One line of events.jsonl, in the envelope of ADR 0002 that `run-files.ts` writes."""
    return {
        "schemaVersion": 2,
        "runId": RUN_ID,
        "sequence": sequence,
        "occurredAt": OCCURRED_AT,
        "type": type,
        "data": data,
    }


def events(*entries: tuple[str, dict[str, Any]]) -> list[dict[str, Any]]:
    """A log of the given events, numbered from 1 as the writer numbers them."""
    return [event(index + 1, type, data) for index, (type, data) in enumerate(entries)]


def text_block(text: str) -> dict[str, str]:
    return {"type": "text", "text": text}


def tool_call_block(provider_call_id: str, name: str, arguments: str) -> dict[str, str]:
    return {
        "type": "tool_call",
        "toolCallId": provider_call_id,
        "name": name,
        "arguments": arguments,
    }


def assistant_message(
    content: list[dict[str, Any]], *, finish: str = "end_turn"
) -> dict[str, Any]:
    return {
        "role": "assistant",
        "content": content,
        "model": MODEL["id"],
        "finishReason": {"reason": finish, "rawReason": FINISH_REASONS[finish]},
    }


def run_started() -> tuple[str, dict[str, Any]]:
    return ("run_started", {"task": {"objective": OBJECTIVE}})


def model_turn_started(model_turn_id: str, index: int) -> tuple[str, dict[str, Any]]:
    """A Model Turn begins: `model_turn_started` then `assistant_message_started`."""
    return ("model_turn_started", {"modelTurnId": model_turn_id, "index": index, "model": MODEL})


def assistant_message_started(
    model_turn_id: str, message_id: str
) -> tuple[str, dict[str, Any]]:
    return ("assistant_message_started", {"modelTurnId": model_turn_id, "messageId": message_id})


def assistant_message_completed(
    message_id: str,
    message: dict[str, Any],
    *,
    outcome: str = "completed",
    failure: dict[str, Any] | None = None,
) -> tuple[str, dict[str, Any]]:
    data: dict[str, Any] = {"messageId": message_id, "outcome": outcome, "message": message}
    if failure is not None:
        data["failure"] = failure
    return ("assistant_message_completed", data)


def tool_call_queued(
    model_turn_id: str, queue_index: int, core_id: str, provider_id: str, name: str, arguments: str
) -> tuple[str, dict[str, Any]]:
    return (
        "tool_call_queued",
        {
            "modelTurnId": model_turn_id,
            "queueIndex": queue_index,
            "toolCall": {
                "id": core_id,
                "providerId": provider_id,
                "name": name,
                "arguments": arguments,
            },
        },
    )


def tool_execution_started(
    core_id: str, *, mutation: str = "read_only"
) -> tuple[str, dict[str, Any]]:
    return ("tool_execution_started", {"toolCallId": core_id, "mutation": mutation})


def tool_result(
    core_id: str, name: str, content: str, *, is_error: bool = False
) -> dict[str, Any]:
    return {
        "toolCallId": core_id,
        "toolName": name,
        "content": content,
        "isError": is_error,
        "metadata": {"durationMs": 3},
    }


def tool_call_completed(
    core_id: str, outcome: str, *, result: dict[str, Any] | None = None, reason: str | None = None
) -> tuple[str, dict[str, Any]]:
    data: dict[str, Any] = {"toolCallId": core_id, "outcome": outcome}
    if result is not None:
        data["result"] = result
    if reason is not None:
        data["reason"] = reason
    return ("tool_call_completed", data)


def model_turn_completed(
    model_turn_id: str,
    usage: dict[str, int],
    *,
    outcome: str = "completed",
    failure: dict[str, Any] | None = None,
) -> tuple[str, dict[str, Any]]:
    data: dict[str, Any] = {"modelTurnId": model_turn_id, "outcome": outcome, "usage": usage}
    if failure is not None:
        data["failure"] = failure
    return ("model_turn_completed", data)


def candidate_completion_detected(
    model_turn_id: str, message_id: str
) -> tuple[str, dict[str, Any]]:
    return (
        "candidate_completion_detected",
        {"modelTurnId": model_turn_id, "messageId": message_id},
    )


def verification_started(
    index: int, model_turn_id: str, message_id: str
) -> tuple[str, dict[str, Any]]:
    return (
        "verification_started",
        {
            "verificationId": f"verification-{index}",
            "candidate": {"modelTurnId": model_turn_id, "messageId": message_id},
        },
    )


def verification_completed(
    index: int, outcome: str, *, feedback: Any = None
) -> tuple[str, dict[str, Any]]:
    data: dict[str, Any] = {
        "verificationId": f"verification-{index}",
        "outcome": outcome,
        "evidence": [{"type": "no_command_configured", "workspaceChanged": True}],
    }
    if feedback is not None:
        data["feedback"] = feedback
    return ("verification_completed", data)


def compaction_started(index: int, reason: str) -> tuple[str, dict[str, Any]]:
    return ("compaction_started", {"compactionId": f"compaction-{index}", "reason": reason})


def compaction_completed(
    index: int,
    outcome: str,
    *,
    usage: dict[str, int] | None = None,
    failure: dict[str, Any] | None = None,
    details: dict[str, Any] | None = None,
    pruned: list[dict[str, Any]] | None = None,
) -> tuple[str, dict[str, Any]]:
    data: dict[str, Any] = {"compactionId": f"compaction-{index}", "outcome": outcome}
    if outcome == "completed":
        data["summary"] = {"role": "user", "content": COMPACTION_SUMMARY}
        data["cutPoint"] = 3
    if pruned is not None:
        data["prunedToolResults"] = pruned
    if failure is not None:
        data["failure"] = failure
    if usage is not None:
        data["usage"] = usage
    if details is not None:
        data["details"] = details
    return ("compaction_completed", data)


def run_settled(result: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    return ("run_settled", {"result": result})


def complete_events() -> list[dict[str, Any]]:
    """A settled Agent Run: two Model Turns, one read Tool Call, and Verification succeeding."""
    return events(
        run_started(),
        model_turn_started(MODEL_TURN_1, 0),
        assistant_message_started(MODEL_TURN_1, MESSAGE_1),
        assistant_message_completed(
            MESSAGE_1,
            assistant_message(
                [
                    text_block("Reading the parser."),
                    tool_call_block(PROVIDER_CALL_A, "read", '{"path": "src/parser.py"}'),
                ],
                finish="tool_call",
            ),
        ),
        tool_call_queued(
            MODEL_TURN_1, 0, CALL_1, PROVIDER_CALL_A, "read", '{"path": "src/parser.py"}'
        ),
        tool_execution_started(CALL_1),
        tool_call_completed(
            CALL_1, "succeeded", result=tool_result(CALL_1, "read", "def parse(arguments):\n")
        ),
        model_turn_completed(
            MODEL_TURN_1,
            {"inputTokens": 1_200, "outputTokens": 48, "cachedInputTokens": 1_000},
        ),
        model_turn_started(MODEL_TURN_2, 1),
        assistant_message_started(MODEL_TURN_2, MESSAGE_2),
        assistant_message_completed(MESSAGE_2, assistant_message([text_block(FINAL_TEXT)])),
        candidate_completion_detected(MODEL_TURN_2, MESSAGE_2),
        model_turn_completed(MODEL_TURN_2, {"inputTokens": 1_500, "outputTokens": 32}),
        verification_started(1, MODEL_TURN_2, MESSAGE_2),
        verification_completed(1, "succeeded"),
        run_settled(agent_result()),
    )


def truncated_events() -> list[dict[str, Any]]:
    """The complete Agent Run, killed while its second Model Turn runs a write Tool Call.

    The writer appends each event as it arrives (ADR 0005 §4), so a killed process loses the tail:
    no Tool Result, no `model_turn_completed` for that turn, and no `run_settled`.
    """
    return events(
        run_started(),
        model_turn_started(MODEL_TURN_1, 0),
        assistant_message_started(MODEL_TURN_1, MESSAGE_1),
        assistant_message_completed(
            MESSAGE_1,
            assistant_message(
                [
                    text_block("Reading the parser."),
                    tool_call_block(PROVIDER_CALL_A, "read", '{"path": "src/parser.py"}'),
                ],
                finish="tool_call",
            ),
        ),
        tool_call_queued(
            MODEL_TURN_1, 0, CALL_1, PROVIDER_CALL_A, "read", '{"path": "src/parser.py"}'
        ),
        tool_execution_started(CALL_1),
        tool_call_completed(
            CALL_1, "succeeded", result=tool_result(CALL_1, "read", "def parse(arguments):\n")
        ),
        model_turn_completed(
            MODEL_TURN_1,
            {"inputTokens": 1_200, "outputTokens": 48, "cachedInputTokens": 1_000},
        ),
        model_turn_started(MODEL_TURN_2, 1),
        assistant_message_started(MODEL_TURN_2, MESSAGE_2),
        assistant_message_completed(
            MESSAGE_2,
            assistant_message(
                [
                    text_block("Writing the fix."),
                    tool_call_block(
                        PROVIDER_CALL_B,
                        "write",
                        '{"path": "src/parser.py", "content": "def parse(arguments):\\n"}',
                    ),
                ],
                finish="tool_call",
            ),
        ),
        tool_call_queued(
            MODEL_TURN_2,
            0,
            CALL_2,
            PROVIDER_CALL_B,
            "write",
            '{"path": "src/parser.py", "content": "def parse(arguments):\\n"}',
        ),
        # A mutating Tool Call asks for an Approval even under auto-approve, and the policy answers.
        (
            "approval_requested",
            {"approvalId": "approval-1", "toolCallId": CALL_2, "policy": "auto-approve"},
        ),
        (
            "approval_resolved",
            {
                "approvalId": "approval-1",
                "toolCallId": CALL_2,
                "status": "auto_approved",
                "decidedBy": "policy",
            },
        ),
        tool_execution_started(CALL_2, mutation="mutating"),
    )


def feedback_events() -> list[dict[str, Any]]:
    """An Agent Run that Verification sends back once, with feedback, before it succeeds."""
    return events(
        run_started(),
        model_turn_started(MODEL_TURN_1, 0),
        assistant_message_started(MODEL_TURN_1, MESSAGE_1),
        assistant_message_completed(MESSAGE_1, assistant_message([text_block("Fixed it.")])),
        candidate_completion_detected(MODEL_TURN_1, MESSAGE_1),
        model_turn_completed(
            MODEL_TURN_1,
            {"inputTokens": 1_200, "outputTokens": 48, "cachedInputTokens": 1_000},
        ),
        verification_started(1, MODEL_TURN_1, MESSAGE_1),
        verification_completed(
            1, "continue", feedback={"role": "user", "content": [text_block(FEEDBACK)]}
        ),
        model_turn_started(MODEL_TURN_2, 1),
        assistant_message_started(MODEL_TURN_2, MESSAGE_2),
        assistant_message_completed(MESSAGE_2, assistant_message([text_block(FINAL_TEXT)])),
        candidate_completion_detected(MODEL_TURN_2, MESSAGE_2),
        model_turn_completed(MODEL_TURN_2, {"inputTokens": 1_500, "outputTokens": 32}),
        verification_started(2, MODEL_TURN_2, MESSAGE_2),
        verification_completed(2, "succeeded"),
        run_settled(agent_result()),
    )


def cancelled_events() -> list[dict[str, Any]]:
    """An Agent Run cancelled while a Tool Call runs: the call ends with no Tool Result."""
    result = agent_result(
        drop=("verification",),
        outcome="cancelled",
        cancellation={"reason": "SIGINT"},
        usage={"inputTokens": 1_200, "outputTokens": 48, "cachedInputTokens": 1_000},
        finalMessage=None,
        lastSequence=10,
    )
    return events(
        run_started(),
        model_turn_started(MODEL_TURN_1, 0),
        assistant_message_started(MODEL_TURN_1, MESSAGE_1),
        assistant_message_completed(
            MESSAGE_1,
            assistant_message(
                [
                    text_block("Running the tests."),
                    tool_call_block(PROVIDER_CALL_A, "bash", '{"command": "pytest -q"}'),
                ],
                finish="tool_call",
            ),
        ),
        tool_call_queued(
            MODEL_TURN_1, 0, CALL_1, PROVIDER_CALL_A, "bash", '{"command": "pytest -q"}'
        ),
        tool_execution_started(CALL_1),
        # `closeModelTurn` records the outcome of a call whose Tool Result never arrived.
        (
            "cancellation_requested",
            {"reason": "SIGINT", "requestedFrom": "executing_tool"},
        ),
        tool_call_completed(CALL_1, "cancelled"),
        model_turn_completed(
            MODEL_TURN_1,
            {"inputTokens": 1_200, "outputTokens": 48, "cachedInputTokens": 1_000},
            outcome="cancelled",
        ),
        run_settled(result),
    )


def failed_events() -> list[dict[str, Any]]:
    """An Agent Run whose first Model Turn fails: the Assistant Message records the failure."""
    failure = {"code": "MODEL_FAILURE", "message": "the provider returned 503"}
    result = agent_result(
        drop=("verification",),
        outcome="failed",
        failure=failure,
        usage={"inputTokens": 0, "outputTokens": 0},
        finalMessage=None,
        lastSequence=6,
    )
    return events(
        run_started(),
        model_turn_started(MODEL_TURN_1, 0),
        assistant_message_started(MODEL_TURN_1, MESSAGE_1),
        assistant_message_completed(
            MESSAGE_1,
            assistant_message([text_block("Writing the fi")], finish="error"),
            outcome="failed",
            failure=failure,
        ),
        model_turn_completed(
            MODEL_TURN_1,
            {"inputTokens": 0, "outputTokens": 0},
            outcome="failed",
            failure=failure,
        ),
        run_settled(result),
    )


COMPACTION_1_USAGE = {"inputTokens": 900, "outputTokens": 60, "cachedInputTokens": 200}
COMPACTION_2_USAGE = {"inputTokens": 400, "outputTokens": 0}
COMPACTION_3_USAGE = {"inputTokens": 300, "outputTokens": 5}


def compacting_events(*, settled: bool = True) -> list[dict[str, Any]]:
    """An Agent Run that compacts three times, and is cancelled during the third compaction.

    A `threshold` compaction completes before the second Model Turn, another fails before the third,
    and the third Model Turn overflows the Context Window, so Overflow Recovery compacts, and the
    person cancels it. Each compaction's summary request reports its usage.
    """
    overflow = {
        "code": "MODEL_FAILURE",
        "message": "the prompt is too long for the model's Context Window",
        "details": {"phase": "request", "reason": "context_overflow"},
    }
    result = agent_result(
        drop=("verification",),
        outcome="cancelled",
        cancellation={"reason": "SIGINT"},
        usage={"inputTokens": 4_100, "outputTokens": 145, "cachedInputTokens": 1_200},
        finalMessage=None,
        lastSequence=25,
    )
    entries = [
        run_started(),
        model_turn_started(MODEL_TURN_1, 0),
        assistant_message_started(MODEL_TURN_1, MESSAGE_1),
        assistant_message_completed(
            MESSAGE_1,
            assistant_message(
                [tool_call_block(PROVIDER_CALL_A, "read", '{"path": "src/parser.py"}')],
                finish="tool_call",
            ),
        ),
        tool_call_queued(
            MODEL_TURN_1, 0, CALL_1, PROVIDER_CALL_A, "read", '{"path": "src/parser.py"}'
        ),
        tool_execution_started(CALL_1),
        tool_call_completed(
            CALL_1, "succeeded", result=tool_result(CALL_1, "read", "def parse(arguments):\n")
        ),
        model_turn_completed(
            MODEL_TURN_1,
            {"inputTokens": 1_200, "outputTokens": 40, "cachedInputTokens": 1_000},
        ),
        compaction_started(1, "threshold"),
        compaction_completed(
            1,
            "completed",
            usage=COMPACTION_1_USAGE,
            details={
                "notes": "## Goal\nThe parser keeps the last argument.",
                "readFiles": ["src/parser.py"],
                "modifiedFiles": [],
                "contextTokensBefore": 30_000,
                "contextTokensAfter": 2_000,
            },
        ),
        model_turn_started(MODEL_TURN_2, 1),
        assistant_message_started(MODEL_TURN_2, MESSAGE_2),
        assistant_message_completed(
            MESSAGE_2,
            assistant_message(
                [tool_call_block(PROVIDER_CALL_B, "read", '{"path": "tests/test_parser.py"}')],
                finish="tool_call",
            ),
        ),
        tool_call_queued(
            MODEL_TURN_2, 0, CALL_2, PROVIDER_CALL_B, "read", '{"path": "tests/test_parser.py"}'
        ),
        tool_execution_started(CALL_2),
        tool_call_completed(
            CALL_2, "succeeded", result=tool_result(CALL_2, "read", "def test_parse():\n")
        ),
        model_turn_completed(MODEL_TURN_2, {"inputTokens": 1_300, "outputTokens": 40}),
        compaction_started(2, "threshold"),
        compaction_completed(
            2,
            "failed",
            usage=COMPACTION_2_USAGE,
            failure={"message": "the summary request returned no text"},
        ),
        model_turn_started(MODEL_TURN_3, 2),
        model_turn_completed(
            MODEL_TURN_3, {"inputTokens": 0, "outputTokens": 0}, outcome="failed", failure=overflow
        ),
        compaction_started(3, "overflow"),
        ("cancellation_requested", {"reason": "SIGINT", "requestedFrom": "compacting"}),
        compaction_completed(3, "cancelled", usage=COMPACTION_3_USAGE),
    ]
    if settled:
        entries.append(run_settled(result))
    return events(*entries)


# The Tool Results that the prune of `pruning_events` replaces. The error is over the 1,000
# characters of a failed Tool Result and the read is over the 4,000 characters of a long one
# (ADR 0013 §18.4).
FAILED_OUTPUT = (
    "Error: no such file: src/cli.py\n"
    + "".join(f"  at load_module (src/loader.py:{line})\n" for line in range(40))
    + "exit code 1"
)
LONG_OUTPUT = "".join(
    f"def parse_argument_{index}(value):\n    return value.strip()\n\n" for index in range(120)
)


def failed_replacement(content: str) -> str:
    """`failedReplacement` of packages/coding-agent/src/compaction/tool-result-pruning.ts."""
    lines = [line for line in content.splitlines() if line.strip()]
    header = (
        f"[This tool error was pruned to save context. It held {len(content)} characters."
        " Its first and last lines follow.]"
    )
    shown = lines if len(lines) == 1 else [lines[0], lines[-1]]
    return "\n".join([header, *(line[:200] for line in shown)])


def long_replacement(content: str) -> str:
    """`longReplacement` of packages/coding-agent/src/compaction/tool-result-pruning.ts."""
    left = len(content) - 1_500 - 500
    return (
        f"{content[:1_500]}\n[... {left} characters of this tool output were pruned to save"
        f" context. ...]\n{content[-500:]}"
    )


def pruning_events(*, settled: bool = True) -> list[dict[str, Any]]:
    """An Agent Run that prunes Tool Results once, then summarizes once, as Coding Agent logs it.

    The first Model Turn calls `bash`, which fails with a long error, and `read`, which returns a
    long file. Two more Model Turns with a Tool Call follow, so the Tool Results of the first turn
    fall before the Protected Start (ADR 0013 §18.3). The `threshold` compaction before the fourth
    Model Turn prunes both of them and sends no request, so its completion has no usage. The
    `threshold` compaction before the fifth Model Turn summarizes as in `compacting_events`, and
    the fifth Model Turn answers. With `settled` false the log ends before `run_settled`, as the
    log of a killed process does.
    """
    turns = [f"model_turn-{index}" for index in range(1, 6)]
    messages = [f"assistant_message-{index}" for index in range(1, 6)]

    def tool_turn(
        index: int, calls: list[tuple[str, str, str, str]], usage: dict[str, int]
    ) -> list[tuple[str, dict[str, Any]]]:
        """One Model Turn whose Tool Calls each have (provider id, name, arguments, outcome)."""
        turn, message = turns[index], messages[index]
        entries: list[tuple[str, dict[str, Any]]] = [
            model_turn_started(turn, index),
            assistant_message_started(turn, message),
            assistant_message_completed(
                message,
                assistant_message(
                    [tool_call_block(*call[:3]) for call in calls],
                    finish="tool_call",
                ),
            ),
        ]
        for queue_index, (provider, name, arguments, _) in enumerate(calls):
            core = f"tool_call-{provider}"
            entries.append(tool_call_queued(turn, queue_index, core, provider, name, arguments))
        for provider, name, _, content in calls:
            core = f"tool_call-{provider}"
            failed = name == "bash"
            mutation = "mutating" if failed else "read_only"
            entries.append(tool_execution_started(core, mutation=mutation))
            entries.append(
                tool_call_completed(
                    core,
                    "failed" if failed else "succeeded",
                    result=tool_result(core, name, content, is_error=failed),
                )
            )
        entries.append(model_turn_completed(turn, usage))
        return entries

    entries = [
        run_started(),
        *tool_turn(
            0,
            [
                ("provider_call_a", "bash", '{"command": "python src/cli.py"}', FAILED_OUTPUT),
                ("provider_call_b", "read", '{"path": "src/parser.py"}', LONG_OUTPUT),
            ],
            {"inputTokens": 1_200, "outputTokens": 40, "cachedInputTokens": 1_000},
        ),
        *tool_turn(
            1,
            [("provider_call_c", "read", '{"path": "tests/test_parser.py"}', "def test():\n")],
            {"inputTokens": 1_300, "outputTokens": 40},
        ),
        *tool_turn(
            2,
            [("provider_call_d", "read", '{"path": "src/loader.py"}', "def load_module():\n")],
            {"inputTokens": 1_400, "outputTokens": 40},
        ),
        compaction_started(1, "threshold"),
        # The Transcript is the prompt, then an Assistant Message and its Tool Results for each
        # Model Turn, so the Tool Results of the first turn are message 2. Failed ones go first.
        compaction_completed(
            1,
            "pruned",
            pruned=[
                {
                    "index": 2,
                    "providerToolCallId": "provider_call_a",
                    "content": failed_replacement(FAILED_OUTPUT),
                },
                {
                    "index": 2,
                    "providerToolCallId": "provider_call_b",
                    "content": long_replacement(LONG_OUTPUT),
                },
            ],
            details={
                "prunedFailed": 1,
                "prunedLong": 1,
                "contextTokensBefore": 30_000,
                "contextTokensAfter": 21_000,
            },
        ),
        *tool_turn(
            3,
            [("provider_call_e", "read", '{"path": "src/main.py"}', "def main():\n")],
            {"inputTokens": 1_500, "outputTokens": 40},
        ),
        compaction_started(2, "threshold"),
        compaction_completed(
            2,
            "completed",
            usage=COMPACTION_1_USAGE,
            details={"contextTokensBefore": 31_000, "contextTokensAfter": 2_000},
        ),
        model_turn_started(turns[4], 4),
        assistant_message_started(turns[4], messages[4]),
        assistant_message_completed(messages[4], assistant_message([text_block(FINAL_TEXT)])),
        model_turn_completed(turns[4], {"inputTokens": 1_600, "outputTokens": 40}),
    ]
    if settled:
        result = agent_result(
            drop=("verification",),
            usage=PRUNING_RUN_USAGE,
            lastSequence=len(entries) + 1,
        )
        entries.append(run_settled(result))
    return events(*entries)


# The usage of the five Model Turns and the one summary request of `pruning_events`.
PRUNING_RUN_USAGE = {
    "inputTokens": 1_200 + 1_300 + 1_400 + 1_500 + 1_600 + 900,
    "outputTokens": 5 * 40 + 60,
    "cachedInputTokens": 1_000 + 200,
}


# A file that a caller does not name keeps the fixture of a complete run; `None` leaves it out.
DEFAULT = object()


def write_run_files(
    directory: Path,
    *,
    record: Any = DEFAULT,
    log: Any = DEFAULT,
    result: Any = DEFAULT,
) -> None:
    """Writes the files of a run into `directory`.

    A complete run is the default, so a test names only the file it changes. `None` leaves a file
    out, as a run killed before it settled leaves result.json out.
    """
    directory.mkdir(parents=True, exist_ok=True)
    # `ensure_ascii=False` mirrors `JSON.stringify`, which leaves non-ASCII characters raw.
    if record is not None:
        if record is DEFAULT:
            record = run_record_data()
        (directory / "run.json").write_text(
            f"{json.dumps(record, indent=2, ensure_ascii=False)}\n", encoding="utf-8"
        )
    if log is not None:
        if log is DEFAULT:
            log = complete_events()
        lines = "".join(f"{json.dumps(item, ensure_ascii=False)}\n" for item in log)
        (directory / "events.jsonl").write_text(lines, encoding="utf-8")
    if result is not None:
        if result is DEFAULT:
            result = result_record_data(agent_result())
        (directory / "result.json").write_text(
            f"{json.dumps(result, indent=2, ensure_ascii=False)}\n", encoding="utf-8"
        )


# A stand-in for Harbor's ExecResult, for the tests that script a task container without importing
# Harbor. It has the three fields that the code under test reads.


@dataclass
class ExecOutcome:
    stdout: str | None = ""
    stderr: str | None = ""
    return_code: int = 0
