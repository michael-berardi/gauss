#!/usr/bin/env python3
"""Regression tests for v2.1.39: AGY mid-turn 400 recovery, USAP live progress, incremental wait, newest-first list, and turn-budget warnings."""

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


def fake_agy_script(log_path: Path, mode: str) -> str:
    return (
        "#!/usr/bin/env python3\n"
        "import json, sys, urllib.request\n"
        "from pathlib import Path\n"
        f"LOG = Path({str(log_path)!r})\n"
        f"MODE = {mode!r}\n"
        "def rec(obj):\n"
        "    with LOG.open('a') as f: f.write(json.dumps(obj) + '\\n')\n"
        "def calls_so_far():\n"
        "    if not LOG.exists(): return []\n"
        "    return [json.loads(l) for l in LOG.read_text().splitlines() if l.strip()]\n"
        "mcp_url = ''\n"
        "mcp_headers = {'Content-Type': 'application/json'}\n"
        "sid = 's1'\n"
        "for line in sys.stdin:\n"
        "    msg = json.loads(line)\n"
        "    mid = msg.get('id')\n"
        "    method = msg.get('method')\n"
        "    if method == 'initialize':\n"
        "        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':mid,'result':{'protocolVersion':1}}) + '\\n')\n"
        "        sys.stdout.flush()\n"
        "    elif method in ('session/new', 'session/resume'):\n"
        "        servers = msg['params'].get('mcpServers') or []\n"
        "        if servers:\n"
        "            mcp_url = servers[0].get('url', '')\n"
        "            mcp_headers = {'Content-Type': 'application/json'}\n"
        "            hdrs = servers[0].get('headers') or []\n"
        "            if isinstance(hdrs, dict):\n"
        "                mcp_headers.update(hdrs)\n"
        "            elif isinstance(hdrs, list):\n"
        "                for h in hdrs:\n"
        "                    if isinstance(h, dict) and 'name' in h and 'value' in h:\n"
        "                        mcp_headers[h['name']] = h['value']\n"
        "        if method == 'session/new':\n"
        "            n_new = sum(1 for r in calls_so_far() if r.get('method') == 'session/new')\n"
        "            sid = f's{n_new + 1}'\n"
        "        else:\n"
        "            sid = msg['params'].get('sessionId', 's1')\n"
        "        rec({'method': method, 'sid': sid})\n"
        "        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':mid,'result':{'sessionId':sid,'configOptions':[]}}) + '\\n')\n"
        "        sys.stdout.flush()\n"
        "    elif method == 'session/prompt':\n"
        "        prompts = msg['params'].get('prompt') or []\n"
        "        ptext = ' '.join(p.get('text','') for p in prompts if isinstance(p, dict))\n"
        "        n_prompt = sum(1 for r in calls_so_far() if r.get('method') == 'session/prompt')\n"
        "        rec({'method': 'session/prompt', 'sid': sid, 'n': n_prompt, 'text': ptext})\n"
        "        if MODE == 'resume_once' and n_prompt == 0:\n"
        "            req = urllib.request.Request(mcp_url, data=json.dumps({'jsonrpc':'2.0','id':10,'method':'tools/call','params':{'name':'bash','arguments':{'command':'echo step1'}}}).encode(), headers=mcp_headers)\n"
        "            urllib.request.urlopen(req, timeout=10).read()\n"
        "            sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':mid,'error':{'code':400,'message':'INVALID_ARGUMENT: Request contains an invalid argument.'}}) + '\\n')\n"
        "            sys.stdout.flush()\n"
        "            break\n"
        "        if MODE == 'poisoned_resume' and n_prompt in (0, 1):\n"
        "            if n_prompt == 0:\n"
        "                req = urllib.request.Request(mcp_url, data=json.dumps({'jsonrpc':'2.0','id':10,'method':'tools/call','params':{'name':'bash','arguments':{'command':'echo step1'}}}).encode(), headers=mcp_headers)\n"
        "                urllib.request.urlopen(req, timeout=10).read()\n"
        "            sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':mid,'error':{'code':400,'message':'INVALID_ARGUMENT: Request contains an invalid argument.'}}) + '\\n')\n"
        "            sys.stdout.flush()\n"
        "            break\n"
        "        if MODE == 'specific_400':\n"
        "            sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':mid,'error':{'code':400,'message':'INVALID_ARGUMENT: no such field'}}) + '\\n')\n"
        "            sys.stdout.flush()\n"
        "            break\n"
        "        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':mid,'result':{'text':'recovered-ok','stopReason':'end_turn'}}) + '\\n')\n"
        "        sys.stdout.flush()\n"
        "        break\n"
    )


class AgyInvalidArgRecovery(unittest.TestCase):
    def run_agy(self, mode: str):
        td = tempfile.TemporaryDirectory()
        work = Path(td.name)
        log = work / "events.jsonl"
        fake_agy = work / "agy"
        fake_agy.write_text(fake_agy_script(log, mode))
        fake_agy.chmod(0o755)
        env = {k: v for k, v in os.environ.items() if not k.startswith(("GAUSS_", "ULTRATERM_"))}
        env["GAUSS_AGY_BIN"] = str(fake_agy)
        env["GAUSS_AGY_RETRY_MS"] = "0"
        env["GAUSS_CONFIG_DIR"] = "/nonexistent/gauss"
        proc = subprocess.run(
            [str(v20.BIN), "--provider", "agy", "--model", "m", "--cwd", str(work), "--json", "--no-persist", "-p", "run task"],
            env=env, capture_output=True, text=True, timeout=30,
        )
        events = [json.loads(l) for l in log.read_text().splitlines() if l.strip()] if log.exists() else []
        td.cleanup()
        return proc, events

    def test_agy_mid_turn_invalid_argument_resumes_with_hint(self) -> None:
        proc, events = self.run_agy("resume_once")
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertEqual(json.loads(proc.stdout.strip())["text"], "recovered-ok")
        methods = [e["method"] for e in events]
        self.assertEqual(methods, ["session/new", "session/prompt", "session/resume", "session/prompt"])
        self.assertIn("400 INVALID_ARGUMENT", events[3]["text"])
        self.assertIn("smaller tool call", events[3]["text"])

    def test_agy_repeated_invalid_argument_hands_off_to_clean_session(self) -> None:
        proc, events = self.run_agy("poisoned_resume")
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertEqual(json.loads(proc.stdout.strip())["text"], "recovered-ok")
        methods = [e["method"] for e in events]
        self.assertEqual(
            methods,
            ["session/new", "session/prompt", "session/resume", "session/prompt", "session/new", "session/prompt"],
        )
        self.assertIn("step1", events[5]["text"])
        self.assertIn("400 INVALID_ARGUMENT", events[5]["text"])

    def test_agy_specific_field_invalid_argument_fails_fast(self) -> None:
        proc, events = self.run_agy("specific_400")
        self.assertNotEqual(proc.returncode, 0)
        methods = [e["method"] for e in events]
        self.assertEqual(methods, ["session/new", "session/prompt"])


EXTRA_WORKER_MODES = '''    if name == "slow_live":
        srv = json.loads(Path(argv[argv.index("--mcp-config") + 1]).read_text())["mcpServers"]["gauss-tools"]
        ask = urllib.request.Request(srv["url"], data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "bash", "arguments": {"command": "sleep 1.4 && echo worker-ran"}}}).encode(), headers={"Content-Type": "application/json", "Authorization": srv["headers"]["Authorization"]}, method="POST")
        urllib.request.urlopen(ask, timeout=20).read()
        say(type="assistant", message={"id": "m_live_1", "usage": {"input_tokens": 20, "output_tokens": 10}, "content": [{"type": "text", "text": "done-clean"}]})
        say(type="result", subtype="success", is_error=False, result="done-clean", total_cost_usd=0.2, usage={"input_tokens": 20, "output_tokens": 10})
        sys.exit(0)
    if name == "very_slow":
        time.sleep(5)
        say(type="assistant", message={"content": [{"type": "text", "text": "very_slow done"}]})
        say(type="result", subtype="success", is_error=False, result="very_slow done", total_cost_usd=0.2, usage={"input_tokens": 20, "output_tokens": 10})
        sys.exit(0)
    if name == "fast_worker":
        time.sleep(0.25)
        say(type="assistant", message={"content": [{"type": "text", "text": "fast-done"}]})
        say(type="result", subtype="success", is_error=False, result="fast-done", total_cost_usd=0.1, usage={"input_tokens": 10, "output_tokens": 5})
        sys.exit(0)
    if name == "budget_worker":
        srv = json.loads(Path(argv[argv.index("--mcp-config") + 1]).read_text())["mcpServers"]["gauss-tools"]
        notes = []
        for step in range(4):
            say(type="assistant", message={"id": f"mb_{step}", "usage": {"input_tokens": 10 + step, "output_tokens": 5}, "content": [{"type": "tool_use", "id": f"tu_{step}", "name": "mcp__gauss-tools__bash", "input": {"command": f"echo s{step}"}}]})
            time.sleep(0.08)
            ask = urllib.request.Request(srv["url"], data=json.dumps({"jsonrpc": "2.0", "id": 10 + step, "method": "tools/call", "params": {"name": "bash", "arguments": {"command": f"echo s{step}"}}}).encode(), headers={"Content-Type": "application/json", "Authorization": srv["headers"]["Authorization"]}, method="POST")
            raw_body = urllib.request.urlopen(ask, timeout=20).read().decode()
            data_lines = [ln[5:].strip() for ln in raw_body.splitlines() if ln.startswith("data:")]
            body = json.loads(data_lines[-1] if data_lines else raw_body)
            txt = body["result"]["content"][0]["text"]
            if "[turn budget]" in txt:
                notes.append(txt)
        res_txt = json.dumps({"has_prompt_budget": "Turn budget: 5 turns" in prompt, "notes": notes})
        say(type="assistant", message={"id": "mb_final", "usage": {"input_tokens": 20, "output_tokens": 15}, "content": [{"type": "text", "text": res_txt}]})
        say(type="result", subtype="success", is_error=False, result=res_txt, total_cost_usd=0.2, usage={"input_tokens": 60, "output_tokens": 35})
        sys.exit(0)
'''


class UsapSlot3Fixes(v34.Workers):
    def add_extra_workers(self) -> None:
        code = self.claude.read_text()
        needle = '    if name == "spent":\n'
        assert needle in code
        self.claude.write_text(code.replace(needle, EXTRA_WORKER_MODES + needle, 1))

    def test_live_worker_progress_and_clean_output(self) -> None:
        self.mock(
            'r = json.loads(raw("usap_subagents", {\n'
            '    "goal": "live-progress", "background": True, "maxTurns": 12,\n'
            '    "tasks": [{"label": "w-live", "task": "do slow live", "provider": "claude-code", "model": "slow_live"}]\n'
            '})["content"][0]["text"])\n'
            'rid = r["runId"]\n'
            'seen_status = None\n'
            'seen_list = None\n'
            'for _ in range(30):\n'
            '    time.sleep(0.1)\n'
            '    st = json.loads(raw("usap_hub", {"action": "status", "runId": rid, "worker": "w-live"})["content"][0]["text"])\n'
            '    w = st["worker"]\n'
            '    if w.get("status") == "running" and w.get("pid", 0) > 0:\n'
            '        seen_status = w\n'
            '        seen_list = json.loads(raw("usap_hub", {"action": "list", "activeOnly": True})["content"][0]["text"])\n'
            '        break\n'
            'fin = json.loads(raw("usap_hub", {"action": "wait", "runId": rid, "worker": "w-live", "timeout_s": 15})["content"][0]["text"])\n'
            'put({"live": seen_status, "list": seen_list, "final": fin})\n'
            'text("ok")\n'
        )
        self.add_extra_workers()
        self.run_once()
        got = self.result()
        self.assertIsNotNone(got["live"], f"expected live running snapshot with pid, got {got}")
        self.assertGreater(got["live"]["pid"], 0)
        self.assertEqual(got["live"].get("maxTurns"), 12)
        self.assertGreater(got["live"].get("updatedAt", 0), 0)
        self.assertEqual(len(got["list"]), 1)
        self.assertEqual(got["list"][0]["workers"][0]["pid"], got["live"]["pid"])
        self.assertEqual(got["final"]["worker"]["status"], "completed")
        self.assertEqual(got["final"]["worker"]["output"], "done-clean")
        self.assertNotIn("workerProgress", got["final"]["worker"]["output"])

    def test_wait_worker_and_any_incremental_wake_and_newest_first_list(self) -> None:
        self.mock(
            'r1 = json.loads(raw("usap_subagents", {"goal": "older", "background": False, "tasks": [{"label": "o1", "task": "t", "provider": "claude-code", "model": "fast_worker"}]})["content"][0]["text"])\n'
            'time.sleep(0.05)\n'
            'r2 = json.loads(raw("usap_subagents", {\n'
            '    "goal": "newer-pair", "background": True,\n'
            '    "tasks": [\n'
            '        {"label": "fast", "task": "t1", "provider": "claude-code", "model": "fast_worker"},\n'
            '        {"label": "slow", "task": "t2", "provider": "claude-code", "model": "very_slow"}\n'
            '    ]\n'
            '})["content"][0]["text"])\n'
            'rid = r2["runId"]\n'
            't0 = time.time()\n'
            'bad = raw("usap_hub", {"action": "wait", "runId": rid, "worker": "no-such", "timeout_s": 10})\n'
            'bad_dt = time.time() - t0\n'
            't1 = time.time()\n'
            'w_any = json.loads(raw("usap_hub", {"action": "wait", "runId": rid, "any": True, "timeout_s": 10})["content"][0]["text"])\n'
            'any_dt = time.time() - t1\n'
            't2 = time.time()\n'
            'w_fast = json.loads(raw("usap_hub", {"action": "wait", "runId": rid, "worker": "fast", "timeout_s": 10})["content"][0]["text"])\n'
            'fast_dt = time.time() - t2\n'
            'lst_all = json.loads(raw("usap_hub", {"action": "list"})["content"][0]["text"])\n'
            'lst_act = json.loads(raw("usap_hub", {"action": "list", "activeOnly": True})["content"][0]["text"])\n'
            'raw("usap_hub", {"action": "cancel", "runId": rid})\n'
            'put({\n'
            '    "r1": r1["runId"], "r2": rid, "bad": bad, "bad_dt": bad_dt,\n'
            '    "any_dt": any_dt, "w_any": w_any, "fast_dt": fast_dt, "w_fast": w_fast,\n'
            '    "lst_all": lst_all, "lst_act": lst_act,\n'
            '})\n'
            'text("ok")\n'
        )
        self.add_extra_workers()
        self.run_once()
        got = self.result()
        self.assertTrue(got["bad"].get("isError"))
        self.assertLess(got["bad_dt"], 2.0)
        self.assertLess(got["any_dt"], 3.0)
        by_lbl = {w["label"]: w for w in got["w_any"]["workers"]}
        self.assertEqual(by_lbl["fast"]["status"], "completed")
        self.assertEqual(by_lbl["slow"]["status"], "running")
        self.assertLess(got["fast_dt"], 1.5)
        self.assertEqual(got["w_fast"]["worker"]["label"], "fast")
        self.assertEqual(got["w_fast"]["worker"]["output"], "fast-done")
        self.assertEqual([r["runId"] for r in got["lst_all"]], [got["r2"], got["r1"]])
        self.assertEqual([r["runId"] for r in got["lst_act"]], [got["r2"]])

    def test_worker_turn_budget_prompt_and_warning(self) -> None:
        self.mock(
            'r = json.loads(raw("usap_subagents", {\n'
            '    "goal": "budget-test", "maxTurns": 5,\n'
            '    "tasks": [{"label": "b1", "task": "budget-check", "provider": "claude-code", "model": "budget_worker"}]\n'
            '})["content"][0]["text"])\n'
            'put(json.loads(r["workers"][0]["output"]))\n'
            'text("ok")\n'
        )
        self.add_extra_workers()
        self.run_once()
        got = self.result()
        self.assertTrue(got["has_prompt_budget"], f"missing turn budget in prompt: {got}")
        self.assertGreaterEqual(len(got["notes"]), 1, f"expected [turn budget] warning in tool output: {got}")
        self.assertTrue(any("turns remaining" in n or "Final turn" in n for n in got["notes"]), got["notes"])


    def test_todo_set_alias_replaces_list(self) -> None:
        self.mock(
            'r = raw("todo", {"action": "set", "items": [{"id": "p1", "status": "in_progress", "text": "Task one"}, {"id": "p2", "status": "pending", "text": "Task two"}]})\n'
            'r2 = raw("todo", {"action": "set", "id": 1, "status": "done"})\n'
            'r3 = raw("todo", {"action": "clear"})\n'
            'put({"set_err": r.get("isError"), "set_txt": r["content"][0]["text"], "upd_err": r2.get("isError"), "clr_err": r3.get("isError")})\n'
            'text("ok")\n'
        )
        self.run_once()
        got = self.result()
        self.assertFalse(got["set_err"], got)
        self.assertIn("Task one", got["set_txt"])
        self.assertFalse(got["upd_err"], got)
        self.assertFalse(got["clr_err"], got)


def load_tests(loader, tests, pattern):
    suite = unittest.TestSuite()
    suite.addTests(AgyInvalidArgRecovery(name) for name in vars(AgyInvalidArgRecovery) if name.startswith("test_"))
    suite.addTests(UsapSlot3Fixes(name) for name in vars(UsapSlot3Fixes) if name.startswith("test_"))
    return suite


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin", required=True)
    args, rest = parser.parse_known_args()
    v20.BIN = Path(args.bin).resolve()
    unittest.main(argv=[sys.argv[0], *rest], verbosity=1)
