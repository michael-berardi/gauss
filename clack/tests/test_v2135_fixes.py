#!/usr/bin/env python3
"""Gauss 2.1.35: killed worker EOF, limit report/cost, background immediate failure, finish guard, --continue, feeder EOF."""
import argparse
import json
import os
import pty
import select
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_v2120_bridge as v20
import test_v2131_fixes as v31
import test_v2134_workers as w34


KILL_CHAIN = '''    if name == "die":
        import signal as _sig, subprocess as _sp
        pp = lambda p: int(_sp.run(["ps", "-o", "ppid=", "-p", str(p)], capture_output=True, text=True).stdout.strip())
        chain = []
        p = os.getppid()
        for _ in range(3):
            chain.append(p)
            p = pp(p)
        for q in reversed(chain):
            try: os.kill(q, _sig.SIGKILL)
            except OSError: pass
        sys.exit(1)
    if name == "slow-report":
        print(json.dumps({"type": "assistant", "message": {"id": "m1", "usage": {"input_tokens": 11, "output_tokens": 22}, "content": [{"type": "text", "text": "halfway progress note"}]}}), flush=True)
        time.sleep(30)
        sys.exit(0)
    if name == "sibling-ok":
        time.sleep(2)
        print(json.dumps({"type": "assistant", "message": {"id": "m1", "usage": {"input_tokens": 3, "output_tokens": 4}, "content": [{"type": "text", "text": "sibling finished"}]}}), flush=True)
        print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": "sibling finished", "usage": {"input_tokens": 3, "output_tokens": 4}}), flush=True)
        sys.exit(0)
'''


class Fixes(unittest.TestCase):
    mock = w34.Workers.mock
    client, env, launch, run_once, result, tui, opened, pump = (getattr(v20.Bridge, n) for n in ("client", "env", "launch", "run_once", "result", "tui", "opened", "pump"))

    def setUp(self) -> None:
        v20.Bridge.setUp(self)
        self.cfg = self.tmp / "cfg"
        self.cfg.mkdir()
        self.extra["GAUSS_CONFIG_DIR"] = str(self.cfg)
    def patch_mock_models(self, body: str, workers: dict) -> None:
        self.mock(body, workers)
        code = self.claude.read_text()
        anchor = '    name = argv[argv.index("--model") + 1]\n'
        self.assertIn(anchor, code)
        self.claude.write_text(code.replace(anchor, anchor + KILL_CHAIN, 1))

    def test_killed_worker_fails_at_once_even_with_sibling(self) -> None:
        self.patch_mock_models(
            't = time.time()\n'
            'r = rows(start([{"label": "dead", "task": "t", "model": "claude-code/die"}, {"label": "ok", "task": "t", "model": "claude-code/sibling-ok"}]))\n'
            'put({"r": r, "elapsed": time.time() - t})\n'
            'text("done")\n',
            {"default": ["claude-code/die"]},
        )
        self.extra["GAUSS_WORKER_LIMIT_MS"] = "15000"
        self.launch(timeout=30)
        got = self.result()
        self.assertLess(got["elapsed"], 8.0, got)
        self.assertEqual(got["r"]["dead"]["status"], "failed", got)
        self.assertIn("ended without a result", got["r"]["dead"]["output"], got)
        self.assertEqual(got["r"]["ok"]["status"], "completed", got)
        self.assertEqual(got["r"]["ok"]["output"], "sibling finished", got)

    def test_worker_halted_at_limit_keeps_last_words_and_usage(self) -> None:
        self.patch_mock_models(
            'r = rows(start([{"label": "w", "task": "t"}]))\n'
            'put(r)\n'
            'text("done")\n',
            {"default": ["claude-code/slow-report"]},
        )
        self.extra["GAUSS_WORKER_LIMIT_MS"] = "1500"
        self.launch(timeout=30)
        w = self.result()["w"]
        self.assertEqual(w["status"], "failed", w)
        self.assertIn("stopped at the limit", w["output"], w)
        self.assertIn("halfway progress note", w["output"], w)
        self.assertGreater(w.get("usage", {}).get("output", 0), 0, w)

    def test_background_worker_reports_immediate_setup_failure(self) -> None:
        self.extra["ANTHROPIC_API_KEY"] = ""
        self.mock(
            'r = start([{"label": "a", "task": "t", "provider": "anthropic", "model": "claude-opus-5-6"}], background=True)\n'
            'put(json.loads(r["content"][0]["text"]))\n'
            'text("done")\n',
        )
        self.launch(timeout=30)
        run = self.result()
        w = run["workers"][0]
        self.assertEqual(w["status"], "failed", run)
        self.assertIn("ANTHROPIC_API_KEY", w["output"], run)

    def test_routes_skip_blocked_fallback(self) -> None:
        self.mock(
            'put(rows(start([{"label": "a", "task": "t", "model": "claude-code/spent"}])))\n'
            'text("done")\n',
            {"default": ["claude-code/spent", "claude-code/m-blocked", "claude-code/fine"]},
            blockedModels=[{"match": "claude-code/m-blocked", "reason": "retired"}],
        )
        self.run_once()
        w = self.result()["a"]
        self.assertEqual(w["status"], "completed", w)
        self.assertEqual(w["model"], "fine", w)
        self.assertFalse(any("m-blocked" in x for x in w.get("tried", [])), w)

    def test_finish_guard_omits_done_accepts_confirm_and_persists_cap_across_turns(self) -> None:
        # 1. Confirm & limit-reset reasons pass without reminders
        for reason in (
            "Start only after he confirms the post is up",
            "Waiting until after its limit resets on 2026-12-26",
        ):
            self.client(
                v31.NOTE
                + 'n = len(Path("runs.jsonl").read_text().splitlines())\n'
                + 'if n == 1:\n'
                + '    tool("todo", {"op": "add", "task": "hold"})\n'
                + f'    tool("todo", {{"op": "block", "id": 1, "reason": {reason!r}}})\n'
                + 'text(f"ok {n}")\n'
            )
            got = self.run_once()
            runs = [json.loads(l) for l in (self.work / "runs.jsonl").read_text().splitlines()]
            self.assertEqual((got["text"], len(runs)), ("ok 1", 1), (reason, got))
            (self.work / "runs.jsonl").unlink()

        # 2. Done todos omitted from reminder, and unchanged open list does not re-nag on turn 2 in RPC session
        self.client(
            v31.NOTE
            + 'n = len(Path("runs.jsonl").read_text().splitlines())\n'
            + 'if n == 1:\n'
            + '    tool("todo", {"op": "add", "task": "already-finished-secret"})\n'
            + '    tool("todo", {"op": "done", "id": 1})\n'
            + '    tool("todo", {"op": "add", "task": "still-open-item"})\n'
            + 'text(f"reply {n}")\n'
        )
        proc = subprocess.Popen(
            [str(v20.BIN), "--rpc", "--no-persist", "--provider", "claude-code", "--model", "claude-opus-5-6", "--cwd", str(self.work)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=self.env(),
        )
        try:
            proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "prompt", "params": {"prompt": "turn 1"}}) + "\n")
            proc.stdin.flush()
            r1 = json.loads(proc.stdout.readline())
            proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "prompt", "params": {"prompt": "turn 2"}}) + "\n")
            proc.stdin.flush()
            r2 = json.loads(proc.stdout.readline())
            proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 3, "method": "shutdown"}) + "\n")
            proc.stdin.flush()
            proc.wait(timeout=15)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            for f in (proc.stdin, proc.stdout, proc.stderr):
                if f: f.close()
        runs = [json.loads(l) for l in (self.work / "runs.jsonl").read_text().splitlines()]
        # Turn 1: 1 initial + 3 finish-guard reminders = 4 runs. Turn 2: unchanged open list -> 1 run (total 5, not 8).
        self.assertEqual(len(runs), 5, (r1, r2, len(runs)))
        fg_prompts = [r["prompt"] for r in runs if "[finish guard]" in r["prompt"]]
        self.assertTrue(fg_prompts, "expected finish guard prompts")
        for p in fg_prompts:
            fg_tail = p[p.rindex("[finish guard]"):]
            self.assertIn("still-open-item", fg_tail)
            self.assertNotIn("already-finished-secret", fg_tail)

    def test_continue_and_sessions_sort_by_timestamp_and_skip_empty(self) -> None:
        sroot = self.tmp / "custom-sessions"
        def mk(sid: str, updated_ms: int, msgs: list) -> None:
            d = sroot / sid
            d.mkdir(parents=True, exist_ok=True)
            (d / "transcript.json").write_text(json.dumps({"version": 1, "messages": msgs, "todos": []}))
            (d / "meta.json").write_text(json.dumps({"sessionId": sid, "updatedAtMs": updated_ms, "provider": "claude-code", "model": "claude-opus-5-6", "cwd": str(self.work)}))
        mk("f9999999-old-uuid", 1798000000000, [{"role": "user", "content": [{"type": "text", "text": "old"}]}])
        mk("1798150000000-real-recent", 1798150000000, [{"role": "user", "content": [{"type": "text", "text": "MARKER_RECENT"}]}])
        mk("1798150099999-empty-newest", 1798150099999, [])
        env = self.env()
        env["GAUSS_SESSIONS_DIR"] = str(sroot)
        listed = subprocess.run([str(v20.BIN), "sessions"], capture_output=True, text=True, env=env, timeout=15)
        self.assertEqual(listed.returncode, 0, listed.stderr)
        lines = [l.strip() for l in listed.stdout.splitlines() if l.strip()]
        self.assertEqual(lines[0], "1798150099999-empty-newest", lines)
        self.assertEqual(lines[1], "1798150000000-real-recent", lines)
        self.assertEqual(lines[2], "f9999999-old-uuid", lines)

        self.client('OUT.write_text(json.dumps({"prompt": prompt}))\ntext("continued")\n')
        res = subprocess.run(
            [str(v20.BIN), "--continue", "--json", "--provider", "claude-code", "--model", "claude-opus-5-6", "--cwd", str(self.work), "-p", "hi"],
            capture_output=True, text=True, env=env, timeout=30,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("MARKER_RECENT", self.result()["prompt"])

    def test_live_feeder_exits_cleanly_on_parent_death(self) -> None:
        pid_file = self.work / "mock.pid"
        self.client(
            'assert LIVE, "expected live feeder mode (--replay-user-messages)"\n'
            f'Path({str(pid_file)!r}).write_text(str(os.getpid()))\n'
            'while sys.stdin.readline(): pass\n'
        )
        master, proc = self.tui()
        try:
            self.opened(master)
            os.write(master, b"wait\r")
            self.pump(master, 8, lambda: pid_file.exists())
            self.assertTrue(pid_file.exists(), "mock-claude never started in live feeder mode")
            mock_pid = int(pid_file.read_text().strip())
            # Kill only the gauss binary and leave it unreaped (zombie) so kill -0 on $PPID still succeeds.
            os.kill(proc.pid, signal.SIGKILL)
            # Feeder must detect instant EOF (<3s elapsed) and exit so mock-claude exits too.
            dead = False
            for _ in range(40):
                try:
                    os.kill(mock_pid, 0)
                    time.sleep(0.1)
                except ProcessLookupError:
                    dead = True
                    break
            if not dead:
                try: os.kill(mock_pid, signal.SIGKILL)
                except OSError: pass
            proc.wait(timeout=5)
            self.assertTrue(dead, f"mock-claude pid {mock_pid} stayed alive while gauss was an unreaped zombie")
        finally:
            try: os.close(master)
            except OSError: pass
            if proc.poll() is None:
                proc.kill()
                proc.wait()

    def test_live_feeder_delivers_message_after_idle_timeout(self) -> None:
        # Must survive >5s idle (macOS bash 3.2 read -t 5 returns 1 on both timeout and EOF) and deliver mid-turn input in the same run.
        ready_file = self.work / "ready"
        runs_log = self.work / "idle_runs.jsonl"
        got_file = self.work / "idle_got.txt"
        self.client(
            'assert LIVE, "expected live feeder mode (--replay-user-messages)"\n'
            f'with open({str(runs_log)!r}, "a") as f: f.write("run" + chr(10))\n'
            f'Path({str(ready_file)!r}).write_text("1")\n'
            'msg = next_input()\n'
            'if msg:\n'
            '    emit({**msg, "isReplay": True})\n'
            f'    Path({str(got_file)!r}).write_text(json.dumps(msg))\n'
            'text("all done")\n'
            'emit({"type": "result", "subtype": "success", "is_error": False, "result": "all done"})\n'
            'sys.stdin.read()\n'
        )
        master, proc = self.tui()
        try:
            self.opened(master)
            os.write(master, b"start\r")
            self.pump(master, 8, lambda: ready_file.exists())
            self.assertTrue(ready_file.exists(), "mock-claude never reached ready in live mode")
            # Wait 6.5s (> 5s feeder read -t 5 timeout) before typing a live steering message
            self.pump(master, 6.5)
            os.write(master, b"after idle timeout\r")
            self.pump(master, 10, lambda: got_file.exists() and got_file.stat().st_size > 0)
            self.assertTrue(got_file.exists(), "live message after >5s idle was not delivered to feeder")
            self.assertIn("after idle timeout", got_file.read_text())
            self.assertEqual(len(runs_log.read_text().splitlines()), 1, "message must arrive in the same claude run")
        finally:
            try: os.close(master)
            except OSError: pass
            if proc.poll() is None:
                proc.kill()
                proc.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin")
    args, rest = parser.parse_known_args()
    if args.bin:
        v20.BIN = Path(args.bin).resolve()
    unittest.main(argv=[sys.argv[0], *rest])
