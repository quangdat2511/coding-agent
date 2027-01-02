"""Converts the logs of real headless runs: summary compaction, Tool Result Pruning, and off.

Each run is `coding-agent run` on the recorded provider responses of the compaction fixture task
(see packages/coding-agent/tests/fixtures/compaction-task/README.md).
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from harbor.models.agent.context import AgentContext
from harbor.models.trajectories import Step, Trajectory

from coding_agent_terminalbench.run_log import load_run_log
from coding_agent_terminalbench.trajectory import AgentIdentity, build_trajectory, write_trajectory
from coding_agent_terminalbench.trial_context import populate_trial_context

REPO = Path(__file__).resolve().parents[3]
CODING_AGENT = REPO / "packages" / "coding-agent"
FIXTURE_TASK = CODING_AGENT / "tests" / "fixtures" / "compaction-task"
AGENT = AgentIdentity(name="coding-agent", version="0.0.1 abc1234")
ARTIFACT_SHA256 = {"coding-agent-linux-x64": "a" * 64}
READ_DESIGN, READ_TEST_PLAN, SUMMARY, ANSWER = (
    f"google/compaction-task/turn-{turn}.txt" for turn in range(1, 5)
)
# Reuses live recordings (same pattern as PRUNED_SESSION in compaction-end-to-end.test.ts): an
# extra read of docs/test-plan.md before turn 2 puts a long Tool Result before the Protected Start.
# The threshold compaction before turn 4 prunes only because the recorded promptTokenCount of
# compaction-task/turn-2 leaves out that read. With that read counted, it would summarize.
PRUNE_FIXTURES = ["google/compaction-manual/turn-1.txt", READ_DESIGN, READ_TEST_PLAN, ANSWER]
# Under "auto-approve" on Linux, `coding-agent run` refuses to start below a process that holds a
# provider key.
HOLDS_PROVIDER_KEY = sys.platform == "linux" and any(
    name.endswith("_API_KEY") for name in os.environ
)


# Resolve the executable path so Windows can run `bun.cmd` shims without a shell.
BUN = shutil.which("bun")
# Bun 1.3.14 on Windows accepts no empty device as --config, so there it reads an empty file.
EMPTY_BUNFIG = (
    str(CODING_AGENT / "tests" / "support" / "empty-bunfig.toml")
    if sys.platform == "win32"
    else os.devnull
)


@unittest.skipIf(BUN is None, "bun is not installed")
@unittest.skipIf(HOLDS_PROVIDER_KEY, "a provider key in the environment refuses the run on Linux")
class CompactionLogConversionTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.repo = self.root / "repo"
        self.home = self.root / "agent-home"
        shutil.copytree(FIXTURE_TASK / "repo", self.repo)
        self.home.mkdir()
        (self.home / "settings.json").write_text(
            json.dumps({"compaction": {"contextWindow": 32_000}}), encoding="utf-8"
        )

    def run_headless(self, name: str, fixtures: list[str], **env: str) -> Path:
        assert BUN is not None
        output_dir = self.root / name
        finished = subprocess.run(
            [
                BUN,
                "--no-env-file",
                f"--config={EMPTY_BUNFIG}",
                "--no-install",
                "--preload",
                str(CODING_AGENT / "tests" / "support" / "replay-provider.ts"),
                str(CODING_AGENT / "src" / "cli.ts"),
                "run",
                "--task-file",
                str(FIXTURE_TASK / "task.md"),
                "--provider",
                "google",
                "--model",
                "gemini-3.5-flash-lite",
                "--approval-policy",
                "auto-approve",
                "--output-dir",
                str(output_dir),
                "--repo-root",
                str(self.repo),
            ],
            cwd=self.repo,
            env={
                "PATH": os.environ["PATH"],
                **(
                    {"SYSTEMROOT": os.environ["SYSTEMROOT"]}
                    if "SYSTEMROOT" in os.environ
                    else {}
                ),
                "GOOGLE_API_KEY": "not-a-real-credential",
                "CODING_AGENT_HOME": str(self.home),
                "CODING_AGENT_OFFLINE": "1",
                "CODING_AGENT_TEST_REPLAY_FIXTURES": ",".join(fixtures),
                **env,
            },
            capture_output=True,
            encoding="utf-8",
            timeout=60,
        )
        self.assertEqual(finished.returncode, 0, finished.stderr)
        return output_dir

    def convert(self, output_dir: Path) -> Trajectory:
        path = output_dir / "trajectory.json"
        write_trajectory(path, build_trajectory(load_run_log(output_dir), agent=AGENT))
        return Trajectory.model_validate_json(path.read_text(encoding="utf-8"))

    def compaction_steps(self, trajectory: Trajectory) -> list[Step]:
        return [
            step
            for step in trajectory.steps
            if step.extra and "compaction" in step.extra
        ]

    def compaction_extras(self, trajectory: Trajectory) -> list[object]:
        return [step.extra["compaction"] for step in self.compaction_steps(trajectory)]

    def test_converts_the_log_of_a_run_that_compacts(self) -> None:
        output_dir = self.run_headless("on", [READ_DESIGN, READ_TEST_PLAN, SUMMARY, ANSWER])

        [compaction] = self.compaction_extras(self.convert(output_dir))

        self.assertEqual(compaction["reason"], "threshold")
        self.assertEqual(compaction["outcome"], "completed")
        self.assertEqual(load_run_log(output_dir).compactions, 1)

    def test_converts_the_log_of_a_run_that_prunes(self) -> None:
        output_dir = self.run_headless("pruned", PRUNE_FIXTURES)

        # Verify the real headless events.jsonl recorded a pruned compaction_completed event.
        raw_events = [
            json.loads(line)
            for line in (output_dir / "events.jsonl").read_text(encoding="utf-8").split("\n")
            if line.strip()
        ]
        pruned_events = [
            event
            for event in raw_events
            if event.get("type") == "compaction_completed"
            and event.get("data", {}).get("outcome") == "pruned"
        ]
        self.assertEqual(len(pruned_events), 1)

        # Convert through populate_trial_context so both the ATIF step and trial metadata are
        # checked against the real run files (ADR 0013 §18.11).
        context = AgentContext()
        trajectory_path = output_dir / "trajectory.json"
        populate_trial_context(
            context,
            output_dir,
            trajectory_path=trajectory_path,
            agent=AGENT,
            artifact_sha256=ARTIFACT_SHA256,
        )
        trajectory = Trajectory.model_validate_json(trajectory_path.read_text(encoding="utf-8"))

        [step] = self.compaction_steps(trajectory)
        self.assertEqual(step.source, "agent")
        self.assertEqual(step.message, "")
        self.assertIsNone(step.metrics)
        assert step.extra is not None
        compaction = step.extra["compaction"]
        self.assertEqual(
            set(compaction),
            {
                "reason",
                "outcome",
                "prunedFailed",
                "prunedLong",
                "contextTokensBefore",
                "contextTokensAfter",
            },
        )
        self.assertEqual(compaction["reason"], "threshold")
        self.assertEqual(compaction["outcome"], "pruned")
        self.assertEqual(compaction["prunedFailed"], 0)
        self.assertGreaterEqual(compaction["prunedLong"], 1)
        self.assertIs(type(compaction["contextTokensBefore"]), int)
        self.assertIs(type(compaction["contextTokensAfter"]), int)
        self.assertGreater(compaction["contextTokensAfter"], 0)
        self.assertLess(compaction["contextTokensAfter"], compaction["contextTokensBefore"])

        assert context.metadata is not None
        self.assertGreaterEqual(context.metadata["prunes"], 1)
        self.assertEqual(context.metadata["compactions"], 0)
        self.assertEqual(context.metadata["model_turns"], 4)
        self.assertTrue(context.metadata["compaction_enabled"])
        self.assertEqual(context.metadata["outcome"], "succeeded")

        log = load_run_log(output_dir)
        self.assertEqual(log.prunes, 1)
        self.assertEqual(log.compactions, 0)
        assert log.record.compaction is not None
        self.assertTrue(log.record.compaction.tool_result_pruning)

    def test_converts_the_log_of_the_same_task_with_the_switch_off(self) -> None:
        output_dir = self.run_headless(
            "off", [READ_DESIGN, READ_TEST_PLAN, ANSWER], CODING_AGENT_COMPACTION="0"
        )

        self.assertEqual(self.compaction_extras(self.convert(output_dir)), [])
        self.assertEqual(load_run_log(output_dir).compactions, 0)


if __name__ == "__main__":
    unittest.main()
