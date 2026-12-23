#!/usr/bin/env python3
"""Gauss 2.1.31: a run tells what it did, and a turn limit holds on a Claude login and keeps what was said."""
import argparse
import json
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_v2120_bridge as v20

NOTE = 'with open("runs.jsonl", "a") as f: f.write(json.dumps({"argv": argv, "prompt": prompt}) + "\\n")\n'
# Two model requests, one of them with two calls, then the answer; the way Claude Code reports them.
WORK = NOTE + '''
def step(ident, *parts): emit({"type": "assistant", "message": {"id": ident, "usage": {"input_tokens": 2, "output_tokens": 3}, "content": list(parts)}})
def call(n): return {"type": "tool_use", "id": f"t{n}", "name": "mcp__gauss-tools__bash", "input": {"command": f"echo {n}"}}
def run(n): return tool("bash", {"command": f"echo {n}"}, ident=n)[0]["result"]["content"]
step("m1", {"type": "text", "text": "I look first."}, call(1), call(2))
for n in (1, 2): emit({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": f"t{n}", "content": run(n)}]}})
'''
USAGE = '"total_cost_usd": 0.5, "usage": {"input_tokens": 4, "output_tokens": 6, "cache_creation_input_tokens": 100, "cache_creation": {"ephemeral_1h_input_tokens": 90, "ephemeral_5m_input_tokens": 10}}'
ANSWER = WORK + '''
step("m2", {"type": "text", "text": "Done."})
emit({"type": "result", "subtype": "success", "is_error": False, "result": "Done.", ''' + USAGE + '''})
'''
LIMIT = WORK + '''
emit({"type": "result", "subtype": "error_max_turns", "is_error": True, "num_turns": 2, ''' + USAGE + '''})
sys.exit(1)
'''


class Fixes(unittest.TestCase):
    setUp, client, env, launch, run_once, result = (getattr(v20.Bridge, n) for n in ("setUp", "client", "env", "launch", "run_once", "result"))

    def runs(self) -> list:
        return [json.loads(row) for row in (self.work / "runs.jsonl").read_text().splitlines()]

    def test_a_run_tells_its_requests_calls_and_hour_writes(self) -> None:
        self.client(ANSWER)
        got = self.run_once()
        self.assertEqual((got["text"], got["stopReason"]), ("Done.", "end_turn"))
        self.assertEqual((got["requests"], got["toolCalls"]), (2, 2), got)
        self.assertEqual((got["usage"]["cacheWrite"], got["usage"]["cacheWrite1h"]), (100, 90), got)

    def test_claude_gets_a_limit_only_when_one_was_given(self) -> None:
        self.client(ANSWER)
        self.run_once()
        self.run_once("--max-turns", "7")
        first, second = (r["argv"] for r in self.runs())
        self.assertNotIn("--max-turns", first)
        self.assertEqual(second[second.index("--max-turns") + 1], "7")

    def test_a_reached_limit_is_an_end_that_keeps_the_words(self) -> None:
        self.client(LIMIT)
        got = self.run_once("--max-turns", "1")
        self.assertEqual((got["stopReason"], got["text"]), ("max_turns", "I look first."), got)
        self.assertEqual(got["usage"]["cacheWrite1h"], 90)
        self.assertEqual(len(self.runs()), 1, "a limit is no failure to try again")

    def test_reminders_of_open_tasks_end(self) -> None:
        self.client(NOTE + 'n = len(Path("runs.jsonl").read_text().splitlines())\nif n in (1, 3): tool("todo", {"op": "add", "task": f"job {n}"})\ntext(f"answer {n}")\n')
        got = self.run_once()
        self.assertEqual((got["text"], got["stopReason"]), ("answer 6", "end_turn"), got)  # the list changed in run 3, so three more reminders followed

    def test_a_worker_at_its_limit_failed_and_says_what_it_had(self) -> None:
        body = "if 'bounded parallel worker' in prompt: prompt = 'worker'\n"
        start = v20.CLIENT.index('if "bounded parallel worker"')
        end = v20.CLIENT.index("srv = ")
        self.client("")
        self.claude.write_text(v20.CLIENT[:start] + body + v20.CLIENT[end:] + "if prompt == 'worker':\n"
                               + "".join("    " + row + "\n" for row in LIMIT.strip().splitlines())
                               + 'OUT.write_text(json.dumps(tool("usap_subagents", {"goal": "g", "tasks": [{"label": "w", "task": "t", "maxTurns": 5}]})[0]["result"]["content"][0]["text"]))\ntext("ok")\n')
        self.run_once()
        worker = json.loads(self.result())["workers"][0]
        self.assertEqual(worker["status"], "failed", worker)
        self.assertIn("reached max-turns", json.dumps(worker))
        self.assertIn("I look first.", json.dumps(worker))
        argv = self.runs()[0]["argv"]
        self.assertEqual(argv[argv.index("--max-turns") + 1], "5")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin")
    args, rest = parser.parse_known_args()
    if args.bin: v20.BIN = Path(args.bin).resolve()
    unittest.main(argv=[sys.argv[0], *rest])
