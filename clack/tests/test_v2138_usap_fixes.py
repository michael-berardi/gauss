#!/usr/bin/env python3
"""USAP dispatch/hub parity & AGY MCP schema guide tests (v2.1.38)."""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_v2120_bridge as v20
import test_v2134_workers as v34


def rows_from(res):
    return {w["label"]: w for w in json.loads(res["content"][0]["text"])["workers"]}


class UsapFixes(v34.Workers):
    def record_worker_env(self) -> Path:
        log = self.tmp / "worker_env.jsonl"
        code = self.claude.read_text()
        needle = '    name = argv[argv.index("--model") + 1]\n'
        assert needle in code
        inject = (
            needle
            + f'    with open({str(log)!r}, "a") as _ef: '
            + '_ef.write(json.dumps({"model": name, "effort": argv[argv.index("--effort") + 1] if "--effort" in argv else "", '
            + '"cwd": os.getcwd(), "configDir": os.environ.get("CLAUDE_CONFIG_DIR", "")}) + "\\n")\n'
        )
        self.claude.write_text(code.replace(needle, inject, 1))
        return log

    def test_run_level_kind_and_config_dir_tilde_inherit(self) -> None:
        kl_dir = self.tmp / ".claude-kl"
        kl_dir.mkdir(parents=True, exist_ok=True)
        self.mock(
            'put(rows(raw("usap_subagents", {'
            '"goal": "g", "kind": "hard", "configDir": "~/.claude-kl", '
            '"tasks": [{"label": "a", "task": "t1"}, {"label": "b", "task": "t2", "kind": "default"}]'
            '})))\n'
            'text("ok")\n',
            workers={
                "default": ["claude-code/sonnet@medium"],
                "hard": ["claude-code/opus@high", "agy/neon"],
            },
        )
        log = self.record_worker_env()
        self.run_once()
        got = self.result()
        self.assertEqual(got["a"]["model"], "opus")
        self.assertEqual(got["a"]["status"], "completed")
        self.assertEqual(got["b"]["model"], "sonnet")
        entries = [json.loads(line) for line in log.read_text().splitlines()]
        by_model = {e["model"]: e for e in entries}
        self.assertEqual(by_model["opus"]["configDir"], str(kl_dir))
        self.assertNotEqual(by_model["sonnet"]["configDir"], str(kl_dir))

    def test_run_level_provider_model_effort_cwd_inherit(self) -> None:
        sub = self.work / "sub"
        sub.mkdir()
        self.mock(
            'put(rows(raw("usap_subagents", {'
            '"goal": "g", "provider": "claude-code", "model": "opus", "effort": "high", "cwd": "sub", '
            '"tasks": [{"label": "a", "task": "t"}]'
            '})))\n'
            'text("ok")\n'
        )
        log = self.record_worker_env()
        self.run_once()
        got = self.result()
        self.assertEqual(got["a"]["model"], "opus")
        self.assertEqual(got["a"]["effort"], "high")
        entries = [json.loads(line) for line in log.read_text().splitlines()]
        self.assertEqual(len(entries), 1)
        self.assertEqual(Path(entries[0]["cwd"]).resolve(), sub.resolve())

    def test_single_worker_shorthand_and_workers_alias(self) -> None:
        self.mock(
            'r1 = rows(raw("usap_subagents", {"goal": "one", "label": "solo", "task": "do solo"}))\n'
            'r2 = rows(raw("usap_subagents", {"goal": "two", "workers": [{"label": "w1", "task": "do w1"}]}))\n'
            'put({"r1": r1, "r2": r2})\n'
            'text("ok")\n'
        )
        self.run_once()
        got = self.result()
        self.assertEqual(got["r1"]["solo"]["status"], "completed")
        self.assertEqual(got["r2"]["w1"]["status"], "completed")

    def test_hub_help_and_unknown_action_before_any_run(self) -> None:
        self.mock(
            'h1 = raw("usap_hub", {"action": "help"})\n'
            'h2 = raw("usap_subagents", {"action": "help"})\n'
            'h3 = raw("usap_hub", {"action": "routes"})\n'
            'bad = raw("usap_hub", {"action": "bogus"})\n'
            'empty = raw("usap_subagents", {})\n'
            'put({"h1": h1, "h2": h2, "h3": h3, "bad": bad, "empty": empty})\n'
            'text("ok")\n',
            workers={"default": ["claude-code/sonnet@medium"], "hard": ["claude-code/opus@high"]},
        )
        self.run_once()
        got = self.result()
        for key in ("h1", "h2", "h3"):
            self.assertFalse(got[key].get("isError"), f"{key}: {got[key]}")
            txt = got[key]["content"][0]["text"]
            self.assertIn("usap_subagents", txt)
            self.assertIn("usap_hub", txt)
            self.assertIn("hard claude-code/opus", txt)
        self.assertTrue(got["bad"].get("isError"))
        self.assertIn("unknown action", got["bad"]["content"][0]["text"])
        self.assertNotIn("no runs yet", got["bad"]["content"][0]["text"])
        self.assertTrue(got["empty"].get("isError"))
        self.assertIn("no tasks given", got["empty"]["content"][0]["text"])
        self.assertIn("help", got["empty"]["content"][0]["text"])

    def test_hub_action_aliases(self) -> None:
        self.mock(
            'rid = json.loads(start([{"label": "a", "task": "t", "model": "slow"}], background=True)["content"][0]["text"])["runId"]\n'
            'ls = raw("usap_hub", {"action": "ls"})\n'
            'poll = raw("usap_hub", {"action": "poll", "runId": rid})\n'
            'done = raw("usap_hub", {"action": "await", "runId": rid})\n'
            'put({"ls": ls, "poll": poll, "done": done})\n'
            'text("ok")\n'
        )
        self.run_once()
        got = self.result()
        self.assertFalse(got["ls"].get("isError"))
        self.assertFalse(got["poll"].get("isError"))
        self.assertFalse(got["done"].get("isError"))
        self.assertEqual(rows_from(got["done"])["a"]["status"], "completed")


class AgyMcpGuide(unittest.TestCase):
    def test_agy_system_prompt_includes_gauss_tools_guide(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            work = Path(td)
            cfg_dir = work / "cfg"
            cfg_dir.mkdir()
            (cfg_dir / "config.json").write_text(json.dumps({
                "workers": {"default": ["claude-code/sonnet@medium"], "hard": ["claude-code/opus@high"]},
            }))
            seen = work / "seen.json"
            fake_agy = work / "agy"
            fake_agy.write_text(
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                "from pathlib import Path\n"
                "for line in sys.stdin:\n"
                "    msg = json.loads(line)\n"
                "    mid = msg.get('id')\n"
                "    method = msg.get('method')\n"
                "    if method == 'initialize':\n"
                "        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':mid,'result':{'protocolVersion':1}}) + '\\n')\n"
                "        sys.stdout.flush()\n"
                "    elif method == 'session/new':\n"
                f"        Path({str(seen)!r}).write_text(json.dumps(msg['params']))\n"
                "        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':mid,'result':{'sessionId':'s1','configOptions':[]}}) + '\\n')\n"
                "        sys.stdout.flush()\n"
                "    elif method == 'session/prompt':\n"
                "        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':mid,'result':{'text':'done','stopReason':'end_turn'}}) + '\\n')\n"
                "        sys.stdout.flush()\n"
                "        break\n"
            )
            fake_agy.chmod(0o755)
            env = {k: v for k, v in os.environ.items() if not k.startswith(("GAUSS_", "ULTRATERM_"))}
            env["GAUSS_AGY_BIN"] = str(fake_agy)
            env["GAUSS_CONFIG_DIR"] = str(cfg_dir)
            proc = subprocess.run(
                [str(v20.BIN), "--provider", "agy", "--model", "m", "--cwd", str(work), "--json", "--no-persist", "-p", "hi"],
                env=env, capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            params = json.loads(seen.read_text())
            append = params["_meta"]["antigravity"]["systemPrompt"]["append"]
            self.assertIn("gauss-tools MCP arguments", append)
            self.assertIn("usap_subagents", append)
            self.assertIn("usap_hub", append)
            self.assertIn("hard claude-code/opus", append)
            # Worker mode must not mention usap_
            env["GAUSS_WORKER"] = "1"
            proc2 = subprocess.run(
                [str(v20.BIN), "--provider", "agy", "--model", "m", "--cwd", str(work), "--json", "--no-persist", "-p", "hi"],
                env=env, capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(proc2.returncode, 0, proc2.stderr + proc2.stdout)
            append2 = json.loads(seen.read_text())["_meta"]["antigravity"]["systemPrompt"]["append"]
            self.assertIn("gauss-tools MCP arguments", append2)
            self.assertNotIn("usap_", append2)


    def test_agy_reapplies_effort_after_model_switch(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            work = Path(td)
            changes = work / "changes.jsonl"
            fake_agy = work / "agy"
            fake_agy.write_text(
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                "from pathlib import Path\n"
                "for line in sys.stdin:\n"
                "    msg = json.loads(line)\n"
                "    mid = msg.get('id')\n"
                "    method = msg.get('method')\n"
                "    if method == 'initialize':\n"
                "        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':mid,'result':{'protocolVersion':1}}) + '\\n')\n"
                "        sys.stdout.flush()\n"
                "    elif method == 'session/new':\n"
                "        opts = [{'id':'thought_level','currentValue':'high'},{'id':'model','currentValue':'m-old'}]\n"
                "        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':mid,'result':{'sessionId':'s1','configOptions':opts}}) + '\\n')\n"
                "        sys.stdout.flush()\n"
                "    elif method == 'session/set_config_option':\n"
                f"        with open({str(changes)!r}, 'a') as f: f.write(json.dumps(msg['params']) + '\\n')\n"
                "        opts = [{'id':'model','currentValue':'m-new'},{'id':'thought_level','currentValue':'medium'}]\n"
                "        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':mid,'result':{'configOptions':opts}}) + '\\n')\n"
                "        sys.stdout.flush()\n"
                "    elif method == 'session/prompt':\n"
                "        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':mid,'result':{'text':'ok','stopReason':'end_turn'}}) + '\\n')\n"
                "        sys.stdout.flush()\n"
                "        break\n"
            )
            fake_agy.chmod(0o755)
            env = {k: v for k, v in os.environ.items() if not k.startswith(("GAUSS_", "ULTRATERM_"))}
            env["GAUSS_AGY_BIN"] = str(fake_agy)
            env["GAUSS_CONFIG_DIR"] = "/nonexistent/gauss"
            proc = subprocess.run(
                [str(v20.BIN), "--provider", "agy", "--model", "m-new", "--effort", "high", "--cwd", str(work), "--json", "--no-persist", "-p", "hi"],
                env=env, capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            sent = [json.loads(ln) for ln in changes.read_text().splitlines()]
            self.assertEqual([(c["configId"], c["value"]) for c in sent], [("model", "m-new"), ("thought_level", "high")])

def load_tests(loader, tests, pattern):
    suite = unittest.TestSuite()
    suite.addTests(UsapFixes(name) for name in vars(UsapFixes) if name.startswith("test_"))
    suite.addTests(AgyMcpGuide(name) for name in vars(AgyMcpGuide) if name.startswith("test_"))
    return suite


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin", required=True)
    args, rest = parser.parse_known_args()
    v20.BIN = Path(args.bin).resolve()
    unittest.main(argv=[sys.argv[0], *rest], verbosity=1)
