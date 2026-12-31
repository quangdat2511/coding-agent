"""Fills the Harbor Agent Context from the files of a run (ADR 0005 §6)."""

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any

from harbor.models.agent.context import AgentContext
from harbor.models.trajectories import Trajectory

from coding_agent_terminalbench.run_log import RunLogError
from coding_agent_terminalbench.trajectory import AgentIdentity
from coding_agent_terminalbench.trial_context import populate_trial_context
from tests.support import (
    COMMIT,
    DEFAULT,
    OCCURRED_AT,
    RUN_ID,
    agent_result,
    compacting_events,
    complete_events,
    failed_events,
    pruning_events,
    result_record_data,
    run_record_data,
    truncated_events,
    write_run_files,
)

AGENT = AgentIdentity(name="coding-agent", version=f"0.0.1 {COMMIT}")

ARTIFACT_SHA256 = {"coding-agent-linux-x64": "a" * 64}


class PopulateTrialContextTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.logs_dir = self.root / "logs"
        self.run_dir = self.logs_dir / "coding-agent"
        self.trajectory_path = self.logs_dir / "trajectory.json"
        self.context = AgentContext()

    def populate(
        self, *, record: Any = DEFAULT, log: Any = DEFAULT, result: Any = DEFAULT
    ) -> AgentContext:
        """Writes a run, naming only the file a test changes, and fills the context from it."""
        write_run_files(self.run_dir, record=record, log=log, result=result)
        populate_trial_context(
            self.context,
            self.run_dir,
            trajectory_path=self.trajectory_path,
            agent=AGENT,
            artifact_sha256=ARTIFACT_SHA256,
        )
        return self.context

    def trajectory(self) -> Trajectory:
        return Trajectory.model_validate_json(self.trajectory_path.read_text(encoding="utf-8"))

    def test_fills_the_token_counts_from_the_agent_result(self) -> None:
        context = self.populate()

        # n_input_tokens includes cached tokens (2,700 input + 1,000 cached = 3,700)
        self.assertEqual(context.n_input_tokens, 3_700)
        self.assertEqual(context.n_output_tokens, 80)
        self.assertEqual(context.n_cache_tokens, 1_000)
        # cost_usd is unset when costUsd is absent in result.json.
        self.assertIsNone(context.cost_usd)

    def test_fills_cost_usd_when_present_in_result_record(self) -> None:
        context = self.populate(
            result=result_record_data(agent_result(), cost_usd=0.0421)
        )

        self.assertEqual(context.cost_usd, 0.0421)

    def test_fills_the_metadata_that_names_the_run(self) -> None:
        context = self.populate()

        self.assertEqual(
            context.metadata,
            {
                "outcome": "succeeded",
                "model_turns": 2,
                "tool_calls": 1,
                "profile": "terminalbench",
                "artifact_sha256": ARTIFACT_SHA256,
                "truncated": False,
                "compaction_enabled": True,
                "compactions": 0,
                "prunes": 0,
            },
        )

    def test_counts_only_the_completed_compactions_beside_the_model_turns(self) -> None:
        context = self.populate(log=compacting_events(), result=None)

        assert context.metadata is not None
        # One compaction completed, one failed and one was cancelled. None is a Model Turn.
        self.assertEqual(context.metadata["compactions"], 1)
        self.assertEqual(context.metadata["model_turns"], 3)
        self.assertEqual(context.metadata["compaction_enabled"], True)
        self.assertEqual(context.n_input_tokens, 4_100 + 1_200)

    def test_counts_the_prunes_apart_from_the_compactions_and_the_model_turns(self) -> None:
        context = self.populate(log=pruning_events(), result=None)

        assert context.metadata is not None
        # One prune and one summary compaction. Neither is a Model Turn.
        self.assertEqual(context.metadata["prunes"], 1)
        self.assertEqual(context.metadata["compactions"], 1)
        self.assertEqual(context.metadata["model_turns"], 2)

    def test_names_compaction_off_from_run_json(self) -> None:
        compaction = {**run_record_data()["compaction"], "enabled": False}
        context = self.populate(record=run_record_data(compaction=compaction))

        assert context.metadata is not None
        self.assertEqual(context.metadata["compaction_enabled"], False)

    def test_a_run_json_without_compaction_leaves_compaction_enabled_out(self) -> None:
        record = run_record_data()
        del record["compaction"]
        context = self.populate(record=record)

        assert context.metadata is not None
        self.assertNotIn("compaction_enabled", context.metadata)
        self.assertEqual(context.metadata["compactions"], 0)

    def test_a_truncated_log_takes_its_tokens_from_the_model_turns(self) -> None:
        context = self.populate(log=truncated_events(), result=None)

        # 1,200 input + 1,000 cached = 2,200
        self.assertEqual(context.n_input_tokens, 2_200)
        self.assertEqual(context.n_output_tokens, 48)
        self.assertEqual(context.n_cache_tokens, 1_000)
        self.assertIsNone(context.cost_usd)
        assert context.metadata is not None
        self.assertTrue(context.metadata["truncated"])
        self.assertNotIn("outcome", context.metadata)
        self.assertNotIn("failure_code", context.metadata)

    def test_a_truncated_log_with_result_file_sets_cost_usd(self) -> None:
        context = self.populate(
            log=truncated_events(),
            result=result_record_data(agent_result(), cost_usd=0.015),
        )

        self.assertEqual(context.cost_usd, 0.015)

    def test_run_sets_n_input_tokens_to_input_plus_cached_across_providers(self) -> None:
        test_cases = (
            (
                "anthropic",
                "claude-3-5-sonnet-20241022",
                {"inputTokens": 1_500, "outputTokens": 60, "cachedInputTokens": 500},
                0.035,
                2_000,
                500,
                60,
            ),
            (
                "openai",
                "gpt-4o",
                {"inputTokens": 2_000, "outputTokens": 90, "cachedInputTokens": 800},
                0.025,
                2_800,
                800,
                90,
            ),
        )
        for (
            provider,
            model,
            usage,
            cost_usd,
            expected_input,
            expected_cache,
            expected_output,
        ) in test_cases:
            with self.subTest(provider=provider):
                record = run_record_data(provider=provider, model=model)
                result = result_record_data(agent_result(usage=usage), cost_usd=cost_usd)
                context = self.populate(record=record, result=result)

                self.assertEqual(context.n_input_tokens, expected_input)
                self.assertEqual(context.n_cache_tokens, expected_cache)
                self.assertEqual(context.n_output_tokens, expected_output)
                self.assertEqual(context.cost_usd, cost_usd)

    def test_truncated_log_sets_n_input_tokens_to_input_plus_cached_across_providers(
        self,
    ) -> None:
        for provider, model in (
            ("anthropic", "claude-3-5-sonnet-20241022"),
            ("openai", "gpt-4o"),
        ):
            with self.subTest(provider=provider):
                record = run_record_data(provider=provider, model=model)
                context = self.populate(record=record, log=truncated_events(), result=None)

                self.assertEqual(context.n_input_tokens, 2_200)
                self.assertEqual(context.n_cache_tokens, 1_000)
                self.assertIsNone(context.cost_usd)

    def test_a_failed_run_names_its_failure_code(self) -> None:
        context = self.populate(log=failed_events(), result=None)

        assert context.metadata is not None
        self.assertEqual(context.metadata["outcome"], "failed")
        self.assertEqual(context.metadata["failure_code"], "MODEL_FAILURE")

    def test_a_runtime_limit_that_ended_the_agent_run_is_named(self) -> None:
        log = complete_events()
        log.insert(
            len(log) - 1,
            {
                "schemaVersion": 2,
                "runId": RUN_ID,
                "sequence": 16,
                "occurredAt": OCCURRED_AT,
                "type": "runtime_limit_reached",
                "data": {"kind": "maxModelTurns", "limit": 250, "observed": 251},
            },
        )
        context = self.populate(log=log)

        assert context.metadata is not None
        self.assertEqual(
            context.metadata["limit_reached"],
            {"kind": "maxModelTurns", "limit": 250, "observed": 251},
        )

    def test_writes_a_trajectory_that_harbor_accepts(self) -> None:
        self.populate()

        trajectory = self.trajectory()
        self.assertEqual(trajectory.agent.name, "coding-agent")
        self.assertEqual(trajectory.agent.version, AGENT.version)
        self.assertEqual(trajectory.session_id, RUN_ID)
        written = json.loads(self.trajectory_path.read_text(encoding="utf-8"))
        self.assertEqual(written["steps"][0]["source"], "system")

    def test_writes_the_trajectory_beside_the_directory_of_the_run(self) -> None:
        self.populate()

        self.assertEqual(
            sorted(path.name for path in self.logs_dir.iterdir()),
            ["coding-agent", "trajectory.json"],
        )

    def test_a_missing_run_log_is_raised_for_the_agent_to_report(self) -> None:
        with self.assertRaisesRegex(RunLogError, r"run\.json does not exist"):
            populate_trial_context(
                self.context,
                self.run_dir,
                trajectory_path=self.trajectory_path,
                agent=AGENT,
                artifact_sha256=ARTIFACT_SHA256,
            )
        self.assertEqual(self.context, AgentContext())
        self.assertFalse(self.trajectory_path.exists())


if __name__ == "__main__":
    unittest.main()
