"""Reads run.json, events.jsonl and result.json (ADR 0005 §4)."""

import tempfile
import unittest
from pathlib import Path
from typing import Any

from coding_agent_terminalbench.run_log import (
    CompactionRecord,
    RunLog,
    RunLogError,
    load_run_log,
)
from tests.support import (
    DEFAULT,
    OBJECTIVE,
    RUN_ID,
    SYSTEM_PROMPT,
    compacting_events,
    complete_events,
    pruning_events,
    result_record_data,
    run_record_data,
    truncated_events,
    write_run_files,
)


class RunLogTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        # `coding-agent run --output-dir` writes here (ADR 0005 §6), and Harbor downloads this
        # directory with the logs of the trial.
        self.output_dir = Path(temp.name) / "logs" / "coding-agent"

    def read(
        self, *, record: Any = DEFAULT, log: Any = DEFAULT, result: Any = DEFAULT
    ) -> RunLog:
        """Writes a run, naming only the file a test changes, and reads it back."""
        write_run_files(self.output_dir, record=record, log=log, result=result)
        return load_run_log(self.output_dir)

    def test_reads_the_three_files_of_a_complete_run(self) -> None:
        log = self.read()

        self.assertEqual(log.record.system_prompt, SYSTEM_PROMPT)
        self.assertEqual(log.record.provider, "google")
        self.assertEqual(log.record.model, "gemini-3.5-flash-lite")
        self.assertEqual(log.record.profile, "terminalbench")
        self.assertEqual(log.run_id, RUN_ID)
        self.assertFalse(log.truncated)
        self.assertEqual(log.model_turns, 2)
        self.assertEqual(log.tool_calls, 1)
        assert log.agent_result is not None
        self.assertEqual(log.agent_result["outcome"], "succeeded")
        self.assertEqual(len(log.events), 16)
        self.assertEqual(log.events[0].sequence, 1)
        self.assertEqual(log.events[0].type, "run_started")
        self.assertEqual(log.events[0].data["task"]["objective"], OBJECTIVE)
        self.assertEqual(log.events[0].occurred_at, "2026-11-12T00:00:00.000Z")
        self.assertEqual(log.events[-1].type, "run_settled")

    def test_a_log_that_does_not_end_with_run_settled_is_truncated(self) -> None:
        log = self.read(log=truncated_events(), result=None)

        self.assertTrue(log.truncated)
        self.assertIsNone(log.agent_result)
        self.assertEqual(len(log.events), 15)
        self.assertEqual(log.events[-1].type, "tool_execution_started")

    def test_a_partly_written_last_line_is_dropped(self) -> None:
        self.read(log=truncated_events())
        with (self.output_dir / "events.jsonl").open("a", encoding="utf-8") as file:
            file.write('{"schemaVersion": 2, "runId": "run-1", "sequence": 16, "oc')

        log = load_run_log(self.output_dir)

        self.assertEqual(len(log.events), 15)
        self.assertTrue(log.truncated)

    def test_characters_that_are_not_line_breaks_stay_inside_their_event(self) -> None:
        log = complete_events()
        # JSON.stringify writes these raw inside a string; none of them ends a line of JSON Lines.
        log[6]["data"]["result"]["content"] = "before\u2028middle\u0085after"
        self.read(log=log)

        text = (self.output_dir / "events.jsonl").read_text(encoding="utf-8")
        self.assertIn("\u2028", text)
        read = load_run_log(self.output_dir)
        self.assertEqual(len(read.events), 16)
        self.assertFalse(read.truncated)
        self.assertEqual(
            read.events[6].data["result"]["content"], "before\u2028middle\u0085after"
        )

    def test_a_last_line_cut_inside_a_character_is_dropped(self) -> None:
        self.read(log=truncated_events(), result=None)
        with (self.output_dir / "events.jsonl").open("ab") as file:
            # The process died while appending a Tool Result with Vietnamese output, so the last
            # byte of a multi byte character never reached the file.
            file.write(
                '{"schemaVersion": 2, "runId": "run-1", "data": "Tiế'.encode("utf-8")[:-1]
            )

        log = load_run_log(self.output_dir)

        self.assertEqual(len(log.events), 15)
        self.assertTrue(log.truncated)

    def test_a_damaged_line_before_the_last_event_is_refused(self) -> None:
        log = complete_events()
        log[4] = {"schemaVersion": 2, "type": "tool_call_queued"}
        with self.assertRaisesRegex(
            RunLogError, r"events\.jsonl line 5 does not have the Run Event envelope"
        ):
            self.read(log=log)

    def test_a_line_that_is_not_json_before_the_last_event_is_refused(self) -> None:
        self.read()
        path = self.output_dir / "events.jsonl"
        lines = path.read_text(encoding="utf-8").split("\n")
        lines.insert(1, "{oops")
        path.write_text("\n".join(lines), encoding="utf-8")

        with self.assertRaisesRegex(
            RunLogError, r"events\.jsonl line 2 is not a whole Run Event"
        ):
            load_run_log(self.output_dir)

    def test_invalid_utf8_in_run_json_is_refused(self) -> None:
        write_run_files(self.output_dir, record=None)
        (self.output_dir / "run.json").write_bytes(
            b'{"schemaVersion": 2, "systemPrompt": "Ti\xff"}'
        )

        with self.assertRaisesRegex(RunLogError, r"run\.json is not valid UTF-8"):
            load_run_log(self.output_dir)

    def test_a_missing_result_json_leaves_the_settled_result(self) -> None:
        log = self.read(result=None)

        self.assertFalse(log.truncated)
        assert log.agent_result is not None
        self.assertEqual(log.agent_result["outcome"], "succeeded")
        self.assertEqual(log.agent_result["usage"]["inputTokens"], 2_700)

    def test_a_missing_events_file_is_an_empty_truncated_log(self) -> None:
        log = self.read(log=None)

        self.assertEqual(log.events, ())
        self.assertTrue(log.truncated)
        assert log.agent_result is not None
        self.assertEqual(log.agent_result["outcome"], "succeeded")

    def test_a_missing_run_json_names_the_output_dir(self) -> None:
        with self.assertRaisesRegex(RunLogError, r"run\.json does not exist.*--output-dir"):
            self.read(record=None)

    def test_invalid_json_in_run_json_is_refused(self) -> None:
        write_run_files(self.output_dir, record=None)
        (self.output_dir / "run.json").write_text("{", encoding="utf-8")
        with self.assertRaisesRegex(RunLogError, r"run\.json is not valid JSON"):
            load_run_log(self.output_dir)

    def test_another_schema_version_is_refused(self) -> None:
        with self.subTest(file="run.json"):
            with self.assertRaisesRegex(
                RunLogError, r"run\.json: schemaVersion must be 2, found 1"
            ):
                self.read(record=run_record_data(schemaVersion=1))

        with self.subTest(file="result.json"):
            result = {**result_record_data({"outcome": "succeeded"}), "schemaVersion": 1}
            with self.assertRaisesRegex(
                RunLogError, r"result\.json: schemaVersion must be 2, found 1"
            ):
                self.read(result=result)

        with self.subTest(file="events.jsonl"):
            log = complete_events()
            log[0] = {**log[0], "schemaVersion": 1}
            with self.assertRaisesRegex(
                RunLogError, r"events\.jsonl line 1: schemaVersion must be 2, found 1"
            ):
                self.read(log=log)

    def test_a_one_line_log_from_before_the_rename_is_refused(self) -> None:
        # A run killed right after it started, logged in the envelope that CDA-147 renamed.
        before_the_rename = {
            "schemaVersion": 1,
            "sessionId": "session-1",
            "sequence": 1,
            "occurredAt": "2026-11-12T00:00:00.000Z",
            "type": "session_started",
            "data": {"task": {"objective": OBJECTIVE}},
        }
        with self.assertRaisesRegex(
            RunLogError, r"events\.jsonl line 1: schemaVersion must be 2, found 1"
        ):
            self.read(log=[before_the_rename], result=None)

    def test_a_record_without_a_system_prompt_is_refused(self) -> None:
        with self.assertRaisesRegex(RunLogError, "systemPrompt must be a string"):
            self.read(record=run_record_data(systemPrompt=None))

    def test_an_events_file_that_is_not_a_log_of_objects_is_read_as_a_truncated_tail(self) -> None:
        write_run_files(self.output_dir)
        (self.output_dir / "events.jsonl").write_text("[1, 2, 3]\n", encoding="utf-8")

        log = load_run_log(self.output_dir)

        self.assertEqual(log.events, ())
        self.assertTrue(log.truncated)

    def test_the_usage_comes_from_the_agent_result(self) -> None:
        log = self.read()

        self.assertEqual(log.usage.input, 2_700)
        self.assertEqual(log.usage.output, 80)
        self.assertEqual(log.usage.cached, 1_000)

    def test_a_truncated_log_sums_the_usage_of_its_model_turns(self) -> None:
        log = self.read(log=truncated_events(), result=None)

        self.assertEqual(log.usage.input, 1_200)
        self.assertEqual(log.usage.output, 48)
        self.assertEqual(log.usage.cached, 1_000)

    def test_a_truncated_log_also_sums_the_usage_of_every_compaction(self) -> None:
        log = self.read(log=compacting_events(settled=False), result=None)

        # Three Model Turns and three compactions: completed, failed and cancelled.
        self.assertEqual(log.usage.input, 4_100)
        self.assertEqual(log.usage.output, 145)
        self.assertEqual(log.usage.cached, 1_200)

    def test_a_prune_adds_no_usage_to_a_log_without_result_json(self) -> None:
        log = self.read(log=pruning_events(settled=False), result=None)

        # Five Model Turns and one summary compaction. The prune sends no request.
        self.assertEqual(log.usage.input, 1_200 + 1_300 + 1_400 + 1_500 + 1_600 + 900)
        self.assertEqual(log.usage.output, 5 * 40 + 60)
        self.assertEqual(log.usage.cached, 1_000 + 200)
        self.assertEqual((log.prunes, log.compactions, log.model_turns), (1, 1, 5))

    def test_reads_the_compaction_settings_that_run_json_records(self) -> None:
        log = self.read()

        self.assertEqual(
            log.record.compaction,
            CompactionRecord(
                enabled=True,
                context_window=1_000_000,
                threshold_percent=75,
                output_reserve=16_384,
                kept_messages_budget=20_000,
                tool_result_pruning=True,
            ),
        )

    def test_a_run_json_written_before_tool_result_pruning_has_no_pruning_value(self) -> None:
        record = run_record_data()
        del record["compaction"]["toolResultPruning"]

        compaction = self.read(record=record).record.compaction
        self.assertIsNotNone(compaction)
        assert compaction is not None
        self.assertIsNone(compaction.tool_result_pruning)
        self.assertEqual(compaction.kept_messages_budget, 20_000)

    def test_a_run_json_written_before_compaction_has_no_compaction_record(self) -> None:
        record = run_record_data()
        del record["compaction"]

        self.assertIsNone(self.read(record=record).record.compaction)

    def test_a_run_json_written_before_threshold_percent_has_no_threshold_percent(self) -> None:
        record = run_record_data()
        del record["compaction"]["thresholdPercent"]

        compaction = self.read(record=record).record.compaction
        self.assertIsNotNone(compaction)
        assert compaction is not None
        self.assertIsNone(compaction.threshold_percent)
        self.assertEqual(compaction.context_window, 1_000_000)

    def test_a_count_that_no_provider_recorded_stays_absent(self) -> None:
        log = complete_events()
        for index, event in enumerate(log):
            if event["type"] == "model_turn_completed":
                log[index] = {**event, "data": {**event["data"], "usage": {"inputTokens": 7}}}
        # The Agent Run never settled, so the log has no Agent Result to take the counts from.
        truncation = self.read(log=log[:-1], result=None)

        self.assertEqual(truncation.usage.input, 14)
        self.assertIsNone(truncation.usage.output)
        self.assertIsNone(truncation.usage.cached)


if __name__ == "__main__":
    unittest.main()
