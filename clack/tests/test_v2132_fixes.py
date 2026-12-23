#!/usr/bin/env python3
"""Gauss 2.1.32: a task that waits for something outside draws no reminders; one the model could still do does."""
import argparse
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_v2131_fixes as v31

v20 = v31.v20


class Fixes(unittest.TestCase):
    setUp, client, env, launch, run_once, result = (getattr(v20.Bridge, n) for n in ("setUp", "client", "env", "launch", "run_once", "result"))
    runs = v31.Fixes.runs

    def blocked(self, reason: str) -> dict:
        self.client(v31.NOTE + 'n = len(Path("runs.jsonl").read_text().splitlines())\nif n == 1:\n    tool("todo", {"op": "add", "task": "judge"})\n    tool("todo", {"op": "block", "id": 1, "reason": ' + repr(reason) + '})\ntext(f"answer {n}")\n')
        return self.run_once()

    def test_a_limit_with_its_end_may_wait(self) -> None:
        got = self.blocked("External: the listening models are out of quota for about 71 h from 2026-12-23")
        self.assertEqual((got["text"], got["stopReason"], len(self.runs())), ("answer 1", "end_turn", 1), got)

    def test_any_other_reason_draws_reminders(self) -> None:
        got = self.blocked("the test still fails")
        self.assertEqual((got["text"], len(self.runs())), ("answer 4", 4), got)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin")
    args, rest = parser.parse_known_args()
    if args.bin: v20.BIN = Path(args.bin).resolve()
    unittest.main(argv=[sys.argv[0], *rest])
