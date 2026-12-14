"""Converts the logs of real headless runs, one that compacts and one with the switch off.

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

from harbor.models.trajectories import Trajectory

from coding_agent_terminalbench.run_log import load_run_log
from coding_agent_terminalbench.trajectory import AgentIdentity, build_trajectory, write_trajectory

REPO = Path(__file__).resolve().parents[3]
CODING_AGENT = REPO / "packages" / "coding-agent"
FIXTURE_TASK = CODING_AGENT / "tests" / "fixtures" / "compaction-task"
AGENT = AgentIdentity(name="coding-agent", version="0.0.1 abc1234")
READ_DESIGN, READ_TEST_PLAN, SUMMARY, ANSWER = (
    f"google/compaction-task/turn-{turn}.txt" for turn in range(1, 5)
)
# Under "auto-approve" on Linux, `coding-agent run` refuses to start below a process that holds a
# provider key.
HOLDS_PROVIDER_KEY = sys.platform == "linux" and any(
    name.endswith("_API_KEY") for name in os.environ
)


# Bun 1.3.14 on Windows accepts no empty device as --config, so there it reads an empty file.
EMPTY_BUNFIG = (
    str(CODING_AGENT / "tests" / "support" / "empty-bunfig.toml")
    if sys.platform == "win32"
    else os.devnull
)


@unittest.skipIf(shutil.which("bun") is None, "bun is not installed")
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
        output_dir = self.root / name
        finished = subprocess.run(
            [
                "bun",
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

    def compaction_extras(self, trajectory: Trajectory) -> list[object]:
        return [
            step.extra["compaction"]
            for step in trajectory.steps
            if step.extra and "compaction" in step.extra
        ]

    def test_converts_the_log_of_a_run_that_compacts(self) -> None:
        output_dir = self.run_headless("on", [READ_DESIGN, READ_TEST_PLAN, SUMMARY, ANSWER])

        [compaction] = self.compaction_extras(self.convert(output_dir))

        self.assertEqual(compaction["reason"], "threshold")
        self.assertEqual(compaction["outcome"], "completed")
        self.assertEqual(load_run_log(output_dir).compactions, 1)

    def test_converts_the_log_of_the_same_task_with_the_switch_off(self) -> None:
        output_dir = self.run_headless(
            "off", [READ_DESIGN, READ_TEST_PLAN, ANSWER], CODING_AGENT_COMPACTION="0"
        )

        self.assertEqual(self.compaction_extras(self.convert(output_dir)), [])
        self.assertEqual(load_run_log(output_dir).compactions, 0)


if __name__ == "__main__":
    unittest.main()
