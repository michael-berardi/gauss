#!/usr/bin/env python3
"""Gauss 2.3.3: signals end a turn in order, dead runs are closed, old sessions are cleaned up, and a rollback leaves open sessions working."""
import argparse
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BIN = Path(os.environ.get("GAUSS_BIN", Path(__file__).resolve().parents[1] / ".clack-out/gauss"))
DAY = 86400
DEAD = 999999


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # Ended, and only waiting to be collected.
    return not subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip().startswith("Z")


def until(what, seconds: float = 10):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        got = what()
        if got:
            return got
        time.sleep(0.03)
    return what()


def chunk(**delta: object) -> bytes:
    return b"data: " + json.dumps({"choices": [{"index": 0, "delta": delta}]}).encode() + b"\n\n"


def last(reason: str) -> bytes:
    return b"data: " + json.dumps({"choices": [{"index": 0, "delta": {}, "finish_reason": reason}]}).encode() + b"\n\ndata: [DONE]\n\n"


def say(text: str) -> bytes:
    return chunk(content=text) + last("stop")


def call(name: str, **arguments: object) -> bytes:
    return chunk(tool_calls=[{"index": 0, "id": f"c{time.monotonic_ns()}", "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}}]) + last("tool_calls")


class Case(unittest.TestCase):
    def setUp(self) -> None:
        held = tempfile.TemporaryDirectory()
        self.addCleanup(held.cleanup)
        self.tmp = Path(held.name).resolve()
        self.home, self.work, self.sessions = self.tmp / "home", self.tmp / "work", self.tmp / "sessions"
        for folder in (self.home, self.work, self.sessions):
            folder.mkdir()
        self.release = threading.Event()
        self.addCleanup(self.release.set)
        self.seen: list[dict] = []
        test = self

        class Model(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
                test.seen.append({"body": body, "type": self.headers.get("Content-Type"), "at": time.monotonic()})
                try:
                    test.answer(self, body, [m for m in body["messages"] if m["role"] != "system"])
                except OSError:
                    pass

            def begin(self, kind: str = "text/event-stream", status: int = 200) -> None:
                self.send_response(status)
                self.send_header("Content-Type", kind)
                self.end_headers()

            def log_message(self, *_: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Model)
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_port}/v1"

    def answer(self, http, body: dict, messages: list) -> None:
        """What the model says: the newest message decides."""
        text = json.dumps(messages[-1])
        if messages[-1]["role"] == "tool":
            http.begin()
            http.wfile.write(say("done"))
        elif "HOLD" in text:
            http.begin()
            http.wfile.write(chunk(content="so far"))
            http.wfile.flush()
            self.release.wait(60)
        elif "FAIL" in text:
            http.begin("application/json", 400)
        elif "COMMAND " in text:
            http.begin()
            http.wfile.write(call("bash", command=re.search(r"COMMAND (.*?) END", messages[-1]["content"] if isinstance(messages[-1]["content"], str) else messages[-1]["content"][0]["text"], re.S).group(1)))
        elif "HELPER" in text:
            http.begin()
            http.wfile.write(call("usap_subagents", tasks=[{"label": "one", "task": "HOLD"}, {"label": "two", "task": "say", "dependsOn": ["one"]}], background=False))
        else:
            http.begin()
            http.wfile.write(say("done"))

    def env(self, **more: str) -> dict:
        return {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": str(self.home), "TERM": "xterm-256color", "TMPDIR": str(self.tmp), "GAUSS_NO_UPDATE_CHECK": "1",
                "GAUSS_CONFIG_DIR": str(self.home / "cfg"), "GAUSS_CACHE_DIR": str(self.home / "cache"), "GAUSS_SESSIONS_DIR": str(self.sessions), "GAUSS_MAX_RETRIES": "0", **more}

    def args(self, *more: object, binary: Path = None) -> list:
        return [str(binary or BIN), "--provider", "openai-chat", "--base-url", self.url, "--model", "mock", "--api-key", "local", "--cwd", str(self.work), *map(str, more)]

    def start(self, *more: object, env: dict = None, binary: Path = None, **how: object) -> subprocess.Popen:
        proc = subprocess.Popen(self.args(*more, binary=binary), env=env or self.env(), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True, **how)

        def stop() -> None:
            if proc.poll() is None:
                proc.kill()
            proc.wait()
            for end in (proc.stdin, proc.stdout, proc.stderr):
                try:
                    end.close()
                except OSError:
                    pass
        self.addCleanup(stop)
        return proc

    def ask(self, proc: subprocess.Popen, method: str, **params: object) -> dict:
        proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}) + "\n")
        proc.stdin.flush()
        return json.loads(proc.stdout.readline())

    def meta(self, sid: str = "s1") -> dict:
        try:
            return json.loads((self.sessions / sid / "meta.json").read_text())
        except (OSError, ValueError):
            return {}

    def runs(self, sid: str = "s1") -> list:
        found = []
        for file in sorted((self.sessions / sid / "transcript.json.usap").glob("usap-*.json")):
            if not file.name.endswith(".jobs.json"):
                found.append(json.loads(file.read_text()))
        return found

    def assert_stopped(self, sid: str = "s1") -> None:
        self.assertEqual(self.meta(sid).get("turnState"), "aborted")
        self.assertFalse((self.sessions / sid / ".turn.lock").exists())


class Signals(Case):
    def command(self) -> str:
        return f"COMMAND echo $$ > {self.work}/pid; sleep 40; echo late > {self.work}/late END"

    def running(self) -> int:
        file = self.work / "pid"
        self.assertTrue(until(lambda: file.exists() and file.read_text().strip()))
        return int(file.read_text())

    def end(self, proc: subprocess.Popen, sig: int, most: float = 4) -> None:
        began = time.monotonic()
        proc.send_signal(sig)
        self.assertEqual(proc.wait(15), -sig, "whoever started Gauss must see the signal")
        self.assertLess(time.monotonic() - began, most)

    def test_a_running_command(self) -> None:
        for sig in (signal.SIGHUP, signal.SIGTERM):
            for mode in (("-p",), ("--json", "-p")):
                with self.subTest(sig=sig, mode=mode):
                    shutil.rmtree(self.sessions / "s1", ignore_errors=True)
                    (self.work / "pid").unlink(missing_ok=True)
                    proc = self.start("--session-id", "s1", *mode, self.command())
                    pid = self.running()
                    self.assertEqual(self.meta()["turnState"], "running")
                    self.end(proc, sig)
                    self.assert_stopped()
                    self.assertTrue(until(lambda: not alive(pid), 2), "the command outlived Gauss")
                    said = (self.sessions / "s1" / "transcript.json").read_text()
                    self.assertIn("sleep 40", said)

    def test_first_signal_wins_and_queued_commands_never_start(self) -> None:
        def answer(http, body: dict, messages: list) -> None:
            http.begin()
            commands = [f"echo $$ > {self.work}/pid; sleep 40", f"touch {self.work}/late"]
            http.wfile.write(chunk(tool_calls=[
                {"index": i, "id": f"c{i}", "type": "function", "function": {"name": "bash", "arguments": json.dumps({"command": cmd})}}
                for i, cmd in enumerate(commands)]) + last("tool_calls"))
        self.answer = answer
        proc = self.start("--session-id", "s1", "--max-parallel", "1", "-p", "batch")
        pid = self.running()
        proc.send_signal(signal.SIGHUP)
        time.sleep(0.08)  # before the first command-group scan
        proc.send_signal(signal.SIGTERM)
        self.assertEqual(proc.wait(7), -signal.SIGHUP)
        self.assertTrue(until(lambda: not alive(pid), 2))
        self.assertFalse((self.work / "late").exists())
        self.assert_stopped()

    def test_a_reply_that_never_ends(self) -> None:
        proc = self.start("--session-id", "s1", "-p", "HOLD")
        self.assertTrue(until(lambda: self.seen))
        self.assertTrue(until(lambda: self.meta().get("turnState") == "running"))
        self.end(proc, signal.SIGTERM)
        self.assert_stopped()

    def test_a_request_nothing_can_interrupt(self) -> None:
        def answer(http, body: dict, messages: list) -> None:
            http.begin("application/json")
            if not body.get("stream"):
                self.release.wait(60)
        self.answer = answer
        proc = self.start("--session-id", "s1", "-p", "x")
        self.assertTrue(until(lambda: len(self.seen) == 2))
        self.end(proc, signal.SIGTERM, 6.5)
        self.assert_stopped()

    def test_stalled_cleanup_cannot_extend_the_deadline(self) -> None:
        def answer(http, body: dict, messages: list) -> None:
            http.begin("application/json")
            if not body.get("stream"):
                self.release.wait(60)
        self.answer = answer
        proc = self.start("--session-id", "s1", "-p", "x")
        self.assertTrue(until(lambda: len(self.seen) == 2))
        # Reading this run in emergency cleanup blocks until a writer arrives. There is no writer.
        runs = self.sessions / "s1" / "transcript.json.usap"
        runs.mkdir(exist_ok=True)
        os.mkfifo(runs / "usap-stalled.json")
        self.end(proc, signal.SIGTERM, 6.5)
        self.assert_stopped()

    def test_rpc_between_and_in_turns(self) -> None:
        proc = self.start("--session-id", "s1", "--rpc")
        self.assertEqual(self.ask(proc, "prompt", prompt="hi")["result"]["text"], "done")
        self.end(proc, signal.SIGTERM, 2)
        self.assertEqual(self.meta()["turnState"], "idle")
        proc = self.start("--session-id", "s1", "--rpc")
        proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "prompt", "params": {"prompt": self.command()}}) + "\n")
        proc.stdin.flush()
        pid = self.running()
        self.end(proc, signal.SIGHUP)
        self.assert_stopped()
        self.assertTrue(until(lambda: not alive(pid), 2))

    def test_workers_end_too(self) -> None:
        proc = self.start("--session-id", "s1", "-p", "HELPER")
        run = until(lambda: next((r for r in self.runs() if r["workers"][0].get("pid")), None))
        self.assertTrue(run)
        self.end(proc, signal.SIGHUP, 6)
        self.assert_stopped()
        run = self.runs()[0]
        self.assertEqual((run["state"], [w["status"] for w in run["workers"]]), ("cancelled", ["cancelled"] * 2))
        for worker in run["workers"]:
            self.assertGreaterEqual(worker["endedAt"], worker["startedAt"])
        self.assertTrue(until(lambda: not alive(run["workers"][0]["pid"]), 3))
        self.assertEqual([p.name for p in (self.sessions / "s1" / "transcript.json.usap").iterdir() if not p.name.endswith(".json") or "jobs" in p.name], [])

    def test_a_signal_ignored_from_the_start_stays_ignored(self) -> None:
        proc = self.start("--session-id", "s1", "-p", f"COMMAND echo $$ > {self.work}/pid; sleep 1 END", preexec_fn=lambda: signal.signal(signal.SIGHUP, signal.SIG_IGN))
        self.running()
        proc.send_signal(signal.SIGHUP)
        self.assertEqual(proc.wait(15), 0, "nohup must keep it running")
        self.assertEqual(self.meta()["turnState"], "idle")

    def test_closing_the_terminal(self) -> None:
        for text in ("", self.command()):
            with self.subTest(turn=bool(text)):
                shutil.rmtree(self.sessions / "s1", ignore_errors=True)
                pid, master = pty.fork()
                if pid == 0:
                    os.execve(str(BIN), self.args("--session-id", "s1"), self.env())
                closed = False
                try:
                    shown = b""
                    end = time.monotonic() + 15
                    typed = False
                    while time.monotonic() < end:
                        if select.select([master], [], [], 0.05)[0]:
                            shown += os.read(master, 65536)
                        if not typed and b"mock" in shown and self.meta():
                            typed = True
                            time.sleep(0.3)
                            os.write(master, text.encode() + b"\r" if text else b"")
                            if not text:
                                break
                        if text and (self.work / "pid").exists():
                            break
                    self.assertTrue(typed, shown[-2000:])
                    child = self.running() if text else 0
                    os.close(master)  # the kernel sends SIGHUP
                    closed = True
                    done = until(lambda: self.collected(pid), 10)
                    self.assertTrue(done, "Gauss outlived its terminal")
                    if text:
                        self.assert_stopped()
                        self.assertTrue(until(lambda: not alive(child), 2))
                    else:
                        self.assertEqual(self.meta()["turnState"], "idle")
                finally:
                    if not closed:
                        os.close(master)
                    try:
                        os.kill(pid, signal.SIGKILL)
                        os.waitpid(pid, 0)
                    except (ProcessLookupError, ChildProcessError):
                        pass

    @staticmethod
    def collected(pid: int) -> bool:
        return os.waitpid(pid, os.WNOHANG)[0] == pid


class DeadSessions(Case):
    def left(self, sid: str, pid: int) -> Path:
        folder = self.sessions / sid
        (folder / "transcript.json.usap").mkdir(parents=True)
        (folder / ".turn.lock").mkdir()
        (folder / ".turn.lock" / "pid").write_text(str(pid))
        (folder / ".turn.lock" / "at").write_text("5")
        (folder / "transcript.json").write_text('{"version":1,"messages":[{"role":"user","content":"x"}],"todos":[]}')
        (folder / "meta.json").write_text(json.dumps({"pid": pid, "turnState": "running", "updatedAtMs": 5}))
        run = {"runId": "usap-1", "state": "running", "pid": pid, "startedAt": 5, "workers": [
            {"label": "a", "status": "completed", "output": "kept", "startedAt": 5, "endedAt": 6}, {"label": "b", "status": "running", "startedAt": 5}]}
        (folder / "transcript.json.usap" / "usap-1.json").write_text(json.dumps(run))
        (folder / "transcript.json.usap" / "usap-1.json.jobs.json").write_text("{}")
        return folder

    def sessions_list(self, *more: str) -> str:
        return subprocess.run([str(BIN), "sessions", *more], env=self.env(), capture_output=True, text=True, timeout=20).stdout

    def test_a_list_closes_what_the_dead_left(self) -> None:
        folder = self.left("s1", DEAD)
        self.assertIn("s1", self.sessions_list("--no-persist"))
        self.assertTrue((folder / ".turn.lock").exists(), "--no-persist changes nothing")
        self.assertIn("s1", self.sessions_list())
        self.assert_stopped()
        run = self.runs()[0]
        self.assertEqual(run["state"], "cancelled")
        self.assertEqual([w["status"] for w in run["workers"]], ["completed", "cancelled"])
        self.assertEqual(run["workers"][0]["endedAt"], 6)
        self.assertGreater(run["workers"][1]["endedAt"], 6)
        self.assertIn("stopped while this ran", run["note"])
        self.assertFalse((folder / "transcript.json.usap" / "usap-1.json.jobs.json").exists())

    def test_a_reused_pid_does_not_keep_an_old_turn_alive(self) -> None:
        self.left("s1", os.getpid())  # all three timestamps predate this process
        self.assertIn("s1", self.sessions_list())
        self.assert_stopped()
        self.assertEqual(self.runs()[0]["state"], "cancelled")

    def test_a_list_leaves_a_renamed_executable_alone(self) -> None:
        renamed = self.tmp / "runner"
        shutil.copy2(BIN, renamed)
        proc = self.start("--session-id", "s1", "-p", "HELPER", binary=renamed)
        self.assertTrue(until(lambda: any(r["workers"][0].get("pid") for r in self.runs())))
        self.assertIn("s1", self.sessions_list())
        self.assertEqual(self.meta()["turnState"], "running")
        self.assertEqual(int((self.sessions / "s1" / ".turn.lock" / "pid").read_text()), proc.pid)
        self.assertEqual(self.runs()[0]["state"], "running")

    def test_a_list_leaves_the_living_alone(self) -> None:
        proc = self.start("--session-id", "s1", "-p", "HELPER")
        self.assertTrue(until(lambda: any(r["workers"][0].get("pid") for r in self.runs())))
        self.assertIn("s1", self.sessions_list())
        self.assertEqual(self.meta()["turnState"], "running")
        self.assertEqual(int((self.sessions / "s1" / ".turn.lock" / "pid").read_text()), proc.pid)
        self.assertEqual(self.runs()[0]["state"], "running")


class Endings(Case):
    def test_skipped_and_cancelled_workers_have_an_end(self) -> None:
        proc = subprocess.Popen([str(BIN), "mcp", "--data", str(self.tmp / "mcp")], env=self.env(GAUSS_PROVIDER="openai-chat", GAUSS_MODEL="mock", GAUSS_BASE_URL=self.url, OPENAI_API_KEY="local"),
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.addCleanup(proc.stdout.close)
        self.addCleanup(proc.wait)
        self.addCleanup(proc.stdin.close)

        def tool(name: str, **arguments: object) -> dict:
            return json.loads(self.ask(proc, "tools/call", name=name, arguments=arguments)["result"]["content"][0]["text"])
        run = tool("usap_subagents", tasks=[{"label": "a", "task": "FAIL"}, {"label": "b", "task": "say", "dependsOn": ["a"]}])
        self.assertEqual([w["status"] for w in run["workers"]], ["failed", "cancelled"], run)
        self.assertIn("skipped", run["workers"][1]["output"])
        self.assertGreaterEqual(run["workers"][1]["endedAt"], run["workers"][0]["startedAt"])
        run = tool("usap_subagents", tasks=[{"label": "a", "task": "HOLD"}, {"label": "b", "task": "say", "dependsOn": ["a"]}], background=True)
        run = tool("usap_hub", action="cancel", runId=run["runId"])
        self.assertEqual([w["status"] for w in run["workers"]], ["cancelled"] * 2, run)
        for worker in run["workers"]:
            self.assertGreaterEqual(worker["endedAt"], worker["startedAt"])


class Rollback(Case):
    def setUp(self) -> None:
        super().setUp()
        self.bin = self.tmp / "bin" / "gauss"
        self.bin.parent.mkdir()
        shutil.copy2(BIN, self.bin)

    def swap(self, text: str) -> None:
        """Another version takes the place of the running one, as an update and a rollback do it."""
        fresh = self.bin.with_name(".gauss.new")
        fresh.write_text(text)
        fresh.chmod(0o755)
        os.replace(fresh, self.bin)

    OLD = '#!/bin/sh\necho "gauss: unknown option $1" >&2\nexit 1\n'

    def run_command(self, proc: subprocess.Popen, word: str) -> None:
        self.assertEqual(self.ask(proc, "prompt", prompt=f"COMMAND echo {word}-$((40 + 2)) END")["result"]["text"], "done")
        result = json.dumps(self.seen[-1]["body"]["messages"][-1])
        self.assertIn(f"{word}-42", result)
        self.assertIn("[exit 0]", result)

    def test_commands_go_on_after_a_rollback(self) -> None:
        proc = self.start("--session-id", "s1", "--rpc", binary=self.bin)
        self.run_command(proc, "before")
        self.swap(self.OLD)
        self.run_command(proc, "without")
        # The version that was left is kept beside it, and still isolates.
        used = self.tmp / "used"
        previous = self.bin.with_name("gauss.previous")
        previous.write_text(f'#!/bin/sh\necho "$1" >> {used}\nexec {BIN} "$@"\n')
        previous.chmod(0o755)
        self.run_command(proc, "previous")
        if sys.platform == "darwin":  # Linux still has the running program itself
            self.assertIn("--batch-shell", used.read_text())
        previous.write_text(self.OLD)
        self.run_command(proc, "replaced")
        previous.unlink()
        self.run_command(proc, "removed")
        self.bin.unlink()
        self.run_command(proc, "gone")

    def test_a_worker_of_an_open_session_after_a_rollback(self) -> None:
        proc = self.start("--session-id", "s1", "--rpc", env=self.env(GAUSS_SELF_BIN=str(BIN)), binary=self.bin)
        self.run_command(proc, "before")
        self.swap(self.OLD)
        self.release.set()

        def answer(http, body: dict, messages: list) -> None:
            http.begin()
            if messages[-1]["role"] != "tool" and "HELPER" in json.dumps(messages[-1]):
                http.wfile.write(call("usap_subagents", tasks=[{"label": "one", "task": "say"}]))
            else:
                http.wfile.write(say("done"))
        self.answer = answer
        self.assertEqual(self.ask(proc, "prompt", prompt="HELPER")["result"]["text"], "done")
        self.assertEqual(self.runs()[0]["state"], "completed", self.runs())


class Cleanup(Case):
    def session(self, sid: str, days: float, kb: int = 0, pid: int = DEAD) -> Path:
        folder = self.sessions / sid
        (folder / "out").mkdir(parents=True)
        (folder / "out" / "t1_c0.txt").write_bytes(b"x" * 300_000)
        (folder / "transcript.json").write_text(json.dumps({"version": 1, "messages": [{"role": "user", "content": "x" * kb * 1024}], "todos": []}))
        (folder / "meta.json").write_text(json.dumps({"pid": pid, "turnState": "idle", "updatedAtMs": 5}))
        then = time.time() - days * DAY
        for path in (folder / "out" / "t1_c0.txt", folder / "out", folder / "transcript.json", folder / "meta.json", folder):
            os.utime(path, (then, then))
        return folder

    def sweep(self, **env: str) -> subprocess.Popen:
        proc = self.start("--rpc", "--session-id", "current", env=self.env(**env))
        self.assertEqual(self.ask(proc, "ping")["result"], "pong")
        return proc

    def finish(self, proc: subprocess.Popen) -> None:
        proc.stdin.close()
        self.assertEqual(proc.wait(10), 0)

    def test_unmarked_folders_are_not_trash(self) -> None:
        hidden = self.session(".gone-conversation", 40)
        stray = self.sessions / ".gone-notes"
        stray.mkdir()
        (stray / "mine").write_text("kept")
        recovery = self.session(".gc-trash/recovered", 40)
        old = self.session("old", 40, 1200)
        proc = self.sweep(GAUSS_SESSION_MAX_MB="1")
        self.assertTrue(until(lambda: not (old / "out").exists()))
        self.finish(proc)
        self.assertEqual((stray / "mine").read_text(), "kept")
        for folder in (hidden, recovery):
            self.assertTrue((folder / "transcript.json").exists())
        for flag, path in (("--session-id", ".gc-trash"), ("--session", recovery / "transcript.json")):
            denied = self.start(flag, path, "--rpc")
            denied.stdin.close()
            self.assertNotEqual(denied.wait(5), 0)

    def test_interrupted_gc_only_removes_the_marked_session(self) -> None:
        trash = self.sessions / ".gc-trash"
        gone = self.session(".gc-trash/old", 40)
        stray = self.session(".gc-trash/other", 40)
        (trash / ".gauss-gc-trash").write_text("old")
        proc = self.sweep()
        self.assertTrue(until(lambda: not gone.exists()))
        self.finish(proc)
        self.assertTrue((stray / "transcript.json").exists())

    def test_exclusive_session_lock_cannot_be_bypassed_or_rewritten(self) -> None:
        folder = self.session("locked", 40)
        mark = folder / ".open"
        mark.write_text("held")
        with mark.open() as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            before = mark.stat()
            denied = self.start("--rpc", "--resume", "locked")
            denied.stdin.close()
            self.assertNotEqual(denied.wait(5), 0)
            self.assertEqual(mark.read_text(), "held")
            self.assertEqual((mark.stat().st_ino, mark.stat().st_mtime_ns), (before.st_ino, before.st_mtime_ns))
        resumed = self.start("--rpc", "--resume", "locked", env=self.env(GAUSS_SESSION_TTL_DAYS="0"))
        self.assertEqual(self.ask(resumed, "ping")["result"], "pong")
        with mark.open() as lock, self.assertRaises(BlockingIOError):
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.finish(resumed)

    def test_only_what_is_old_goes(self) -> None:
        old, recent = self.session("old", 20), self.session("recent", 13)
        stray = self.sessions / "notes"
        stray.mkdir()
        (stray / "mine.txt").write_text("not a session")
        os.utime(stray / "mine.txt", (5, 5))
        away = self.tmp / "away"
        shutil.copytree(old, away)
        os.symlink(away, self.sessions / "linked")
        proc = self.sweep(GAUSS_SESSION_MAX_MB="1")
        self.assertTrue(until(lambda: not (old / "out").exists()))
        time.sleep(0.3)
        self.assertTrue((old / "transcript.json").exists(), "under the limit a conversation stays")
        self.assertTrue((recent / "out" / "t1_c0.txt").exists())
        self.assertTrue((stray / "mine.txt").exists())
        self.assertTrue((away / "out" / "t1_c0.txt").exists(), "a link is not followed")
        note = json.loads((self.home / "cache" / "session-gc.json").read_text())
        self.assertLess(abs(time.time() * 1000 - note["at"]), 60_000)
        self.finish(proc)
        # Once a day only.
        (old / "out").mkdir()
        os.utime(old / "transcript.json", (5, 5))
        os.utime(old / "out", (5, 5))
        proc = self.sweep()
        time.sleep(0.5)
        self.assertTrue((old / "out").exists())
        self.finish(proc)
        note["at"] -= 25 * 3600 * 1000
        (self.home / "cache" / "session-gc.json").write_text(json.dumps(note))
        proc = self.sweep()
        self.assertTrue(until(lambda: not (old / "out").exists()))
        self.finish(proc)

    def test_over_the_limit_the_oldest_go_first(self) -> None:
        oldest, older, old, recent = self.session("a", 40, 700), self.session("b", 30, 700), self.session("c", 20, 100), self.session("d", 2, 700)
        proc = self.sweep(GAUSS_SESSION_MAX_MB="2")
        self.assertTrue(until(lambda: not oldest.exists()))
        time.sleep(0.4)
        self.assertEqual([p.exists() for p in (older, old, recent)], [True, True, True])
        self.assertTrue((recent / "out").exists())
        self.assertEqual([p.name for p in self.sessions.iterdir() if p.name.startswith(".")], [])
        self.finish(proc)

    def test_nothing_in_use_goes(self) -> None:
        held = self.session("held", 40, 100)
        opened = self.start("--rpc", "--resume", "held", env=self.env(GAUSS_SESSION_TTL_DAYS="0"))
        self.assertEqual(self.ask(opened, "ping")["result"], "pong")
        self.assertFalse((self.home / "cache" / "session-gc.json").exists(), "0 turns it off")
        # A second one with the same session that has ended takes nothing from the first.
        second = self.start("--rpc", "--resume", "held", env=self.env(GAUSS_SESSION_TTL_DAYS="0"))
        self.assertEqual(self.ask(second, "ping")["result"], "pong")
        self.finish(second)
        self.assertEqual((held / ".open").stat().st_mode & 0o777, 0o600)
        # Only the lock says that it is open: the last one to write in it is gone.
        for path in held.iterdir():
            os.utime(path, (5, 5))
        written = self.session("written", 40, 100, pid=opened.pid)
        meta = json.loads((written / "meta.json").read_text())
        meta["updatedAtMs"] = int(time.time() * 1000)
        (written / "meta.json").write_text(json.dumps(meta))
        os.utime(written / "meta.json", (5, 5))
        free = self.session("free", 40, 1500)
        recent = self.session("recent", 1, 100)
        proc = self.sweep(GAUSS_SESSION_MAX_MB="2")
        self.assertTrue(until(lambda: not free.exists()))
        time.sleep(0.4)
        for folder in (held, written, recent):
            self.assertTrue((folder / "out" / "t1_c0.txt").exists(), folder.name)
        self.assertTrue((self.sessions / "current" / "transcript.json").exists())
        self.finish(proc)
        self.finish(opened)

    def test_old_conversations_stay_when_removing_them_would_not_help(self) -> None:
        old, recent = self.session("old", 40), self.session("recent", 1, 1500)
        proc = self.sweep(GAUSS_SESSION_MAX_MB="1")
        self.assertTrue(until(lambda: not (old / "out").exists()))
        time.sleep(0.4)
        self.assertTrue((old / "transcript.json").exists())
        self.assertTrue((recent / "out").exists())
        self.finish(proc)

    def test_a_single_prompt_does_not_clean(self) -> None:
        self.session("old", 20)
        proc = self.start("--session-id", "s1", "-p", "hi")
        self.assertEqual(proc.wait(15), 0)
        self.assertFalse((self.home / "cache" / "session-gc.json").exists())


class Timeouts(Case):
    def test_a_plain_answer_uses_the_limit_and_its_content_type(self) -> None:
        def answer(http, body: dict, messages: list) -> None:
            http.begin("application/json")
            if not body.get("stream"):
                if "SLOW" in json.dumps(messages):
                    self.release.wait(8)
                http.wfile.write(json.dumps({"choices": [{"message": {"content": "plain"}, "finish_reason": "stop"}]}).encode())
        self.answer = answer
        env = self.env(GAUSS_SSE_TIMEOUT_MS="1200")
        done = subprocess.run(self.args("--no-persist", "-p", "x"), env=env, capture_output=True, text=True, timeout=20)
        self.assertEqual((done.returncode, done.stdout.strip()), (0, "plain"), done.stderr)
        self.assertEqual(self.seen[-1]["type"], "application/json")
        began = time.monotonic()
        done = subprocess.run(self.args("--no-persist", "-p", "SLOW"), env=env, capture_output=True, text=True, timeout=20)
        self.assertNotEqual(done.returncode, 0)
        self.assertLess(time.monotonic() - began, 5, "the request ignored its limit")

    def test_a_stream_may_last_longer_than_its_limit_for_silence(self) -> None:
        """The timeout is for silence, not total stream duration."""
        def answer(http, body: dict, messages: list) -> None:
            http.begin()
            for n in range(8):
                http.wfile.write(chunk(content=f"{n} "))
                http.wfile.flush()
                time.sleep(0.4)
            http.wfile.write(last("stop"))
        self.answer = answer
        done = subprocess.run(self.args("--no-persist", "-p", "x"), env=self.env(GAUSS_SSE_TIMEOUT_MS="1500"), capture_output=True, text=True, timeout=30)
        self.assertEqual((done.returncode, done.stdout.strip()), (0, "0 1 2 3 4 5 6 7"), done.stderr)

    def test_a_silent_stream_ends(self) -> None:
        began = time.monotonic()
        done = subprocess.run(self.args("--no-persist", "-p", "HOLD"), env=self.env(GAUSS_SSE_TIMEOUT_MS="1200"), capture_output=True, text=True, timeout=30)
        self.assertNotEqual(done.returncode, 0)
        self.assertLess(time.monotonic() - began, 6)


class AdaptiveLogin(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="gauss-login-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def _base_env(self, extra_env: dict) -> dict:
        env = {k: v for k, v in os.environ.items() if k not in ("CLAUDE_CONFIG_DIR", "CODEX_HOME", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GAUSS_CLAUDE_ACCOUNT_ROUTER", "ULTRATERM_ACCOUNT_ROUTER")}
        env["GAUSS_SESSIONS_DIR"] = str(self.tmp / "sessions")
        env["GAUSS_CONFIG"] = str(self.tmp / "config.json")
        env["GAUSS_CLAUDE_ACCOUNT_ROUTER"] = "off"
        env["GAUSS_NO_UPDATE_CHECK"] = "1"
        env.update(extra_env)
        return env

    def _run_repl(self, provider: str, model: str, stdin_text: str, extra_env: dict, extra_args=()):
        return subprocess.run(
            [BIN, "--provider", provider, "--model", model, "--no-persist", *extra_args],
            input=stdin_text, text=True, capture_output=True, env=self._base_env(extra_env), timeout=20,
        )

    def test_slash_login_adapts_claude_codex_agy_and_apikey(self) -> None:
        log = self.tmp / "calls.jsonl"
        fake = self.tmp / "fake-cli"
        fake.write_text(f"""#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
with open({str(log)!r}, "a") as f:
    f.write(json.dumps({{"argv": sys.argv[1:], "claude_dir": os.environ.get("CLAUDE_CONFIG_DIR", ""), "codex_home": os.environ.get("CODEX_HOME", ""), "tty": sys.stdin.isatty()}}) + "\\n")
if sys.argv[1:2] == ["login"] and os.environ.get("WRITE_CODEX_AUTH"):
    p = Path(os.environ["WRITE_CODEX_AUTH"])
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps({{"tokens": {{"access_token": "tok-fresh", "account_id": "acct-fresh"}}}}))
print("login-ok")
""")
        fake.chmod(0o755)

        # 1. claude-code uses `claude auth login` with CLAUDE_CONFIG_DIR
        cdir = str(self.tmp / "claude-acct")
        p1 = self._run_repl("claude-code", "mock-claude", "/login\n/quit\n", {"GAUSS_CLAUDE_BIN": str(fake)}, ("--config-dir", cdir))
        self.assertEqual(p1.returncode, 0, p1.stderr)
        self.assertIn("Signed in for claude-code", p1.stderr)

        # 2. agy uses `agy login` and passes flags through
        p2 = self._run_repl("agy", "mock-agy", "/login --no-browser\n/quit\n", {"GAUSS_AGY_BIN": str(fake)})
        self.assertEqual(p2.returncode, 0, p2.stderr)
        self.assertIn("Signed in for agy", p2.stderr)

        # 3. API-key provider gives actionable env-var guidance instead of Unknown command
        p3 = self._run_repl("anthropic", "mock-anth", "/login\n/quit\n", {"ANTHROPIC_API_KEY": "test-key"})
        self.assertEqual(p3.returncode, 0, p3.stderr)
        self.assertIn("ANTHROPIC_API_KEY", p3.stderr)
        self.assertNotIn("Unknown command", p3.stderr)

        # 4. Real PTY interactive TUI: openai-codex starts unauthenticated, /login inherits the real TTY and writes auth.json
        codex_home = self.tmp / "codex-home"
        auth_file = codex_home / "auth.json"
        master, slave = pty.openpty()
        proc = subprocess.Popen(
            [BIN, "--provider", "openai-codex", "--model", "mock-codex", "--no-persist"],
            stdin=slave, stdout=slave, stderr=slave,
            env=self._base_env({
                "TERM": "xterm-256color",
                "GAUSS_CODEX_BIN": str(fake),
                "CODEX_HOME": str(codex_home),
                "GAUSS_CODEX_AUTH_PATH": str(auth_file),
                "WRITE_CODEX_AUTH": str(auth_file),
            }),
            close_fds=True,
        )
        os.close(slave)
        try:
            time.sleep(0.4)
            os.write(master, b"/login --device-auth\r")
            end = time.time() + 10
            while not auth_file.exists() and time.time() < end:
                try:
                    select.select([master], [], [], 0.05)
                    os.read(master, 4096)
                except OSError:
                    break
            time.sleep(0.3)
            os.write(master, b"/quit\r")
            out = bytearray()
            end = time.time() + 8
            while proc.poll() is None and time.time() < end:
                r, _, _ = select.select([master], [], [], 0.05)
                if r:
                    try:
                        chunk = os.read(master, 4096)
                        if not chunk: break
                        out.extend(chunk)
                    except OSError:
                        break
            if proc.poll() is None:
                proc.terminate()
            proc.wait(timeout=5)
        finally:
            os.close(master)
        self.assertTrue(auth_file.exists(), "PTY /login did not execute codex login")

        calls = [json.loads(line) for line in log.read_text().splitlines()]
        self.assertEqual(calls[0]["argv"], ["auth", "login"])
        self.assertEqual(calls[0]["claude_dir"], cdir)
        self.assertEqual(calls[1]["argv"], ["login", "--no-browser"])
        self.assertEqual(calls[2]["argv"], ["login", "--device-auth"])
        self.assertTrue(calls[2]["tty"], "interactive PTY /login must hand a real TTY to the login CLI")


    def test_cross_provider_isolation_codex_config_dir_and_ctrl_c(self) -> None:
        # 1. Cross-provider /login codex inside an anthropic session must NOT overwrite anthropic's api-key
        seen_key = []
        import http.server
        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args): pass
            def do_POST(self):
                seen_key.append(self.headers.get("x-api-key", ""))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(b'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n')
                self.wfile.write(b'event: message_stop\ndata: {"type":"message_stop"}\n\n')
                self.wfile.flush()
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown)
        self.addCleanup(srv.server_close)

        codex_auth = self.tmp / "codex-cross" / "auth.json"
        fake_codex = self.tmp / "fake-codex"
        fake_codex.write_text(f"""#!/usr/bin/env python3
import json, pathlib
p = pathlib.Path({str(codex_auth)!r})
p.parent.mkdir(parents=True, exist_ok=True)
p.write_text(json.dumps({{"tokens": {{"access_token": "CHATGPT-LEAK-TOKEN", "account_id": "acct-1"}}}}))
""")
        fake_codex.chmod(0o755)
        p = self._run_repl("anthropic", "mock-anth", "/login codex\nhello\n/quit\n", {
            "ANTHROPIC_API_KEY": "REAL-ANTH-KEY",
            "GAUSS_CODEX_BIN": str(fake_codex),
            "GAUSS_CODEX_AUTH_PATH": str(codex_auth),
        }, ("--base-url", f"http://127.0.0.1:{srv.server_address[1]}"))
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(seen_key, ["REAL-ANTH-KEY"], f"credential leak: {seen_key}")

        # 2. Ctrl-C during interactive PTY /login cancels child only; Gauss stays alive and exits 0 on /quit
        started = self.tmp / "login-started"
        slow_cli = self.tmp / "slow-login"
        slow_cli.write_text(f"""#!/usr/bin/env python3
import pathlib, time
pathlib.Path({str(started)!r}).write_text("up")
time.sleep(30)
""")
        slow_cli.chmod(0o755)
        import fcntl, termios
        master, slave = pty.openpty()
        def _ctty():
            os.setsid()
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
        proc = subprocess.Popen(
            [BIN, "--provider", "agy", "--model", "mock-agy", "--no-persist"],
            stdin=slave, stdout=slave, stderr=slave,
            env=self._base_env({"TERM": "xterm-256color", "GAUSS_AGY_BIN": str(slow_cli)}),
            close_fds=True, preexec_fn=_ctty,
        )
        os.close(slave)
        try:
            time.sleep(0.4)
            os.write(master, b"/login\r")
            end = time.time() + 8
            while not started.exists() and time.time() < end:
                r, _, _ = select.select([master], [], [], 0.05)
                if r:
                    try: os.read(master, 4096)
                    except OSError: break
            self.assertTrue(started.exists(), "slow login CLI never started")
            time.sleep(0.15)
            os.write(master, b"\x03")
            time.sleep(0.5)
            while select.select([master], [], [], 0.05)[0]:
                try: os.read(master, 4096)
                except OSError: break
            self.assertIsNone(proc.poll(), f"Ctrl-C during /login killed Gauss with {proc.poll()}")
            os.write(master, b"/quit\r")
            end = time.time() + 8
            while proc.poll() is None and time.time() < end:
                r, _, _ = select.select([master], [], [], 0.05)
                if r:
                    try: os.read(master, 4096)
                    except OSError: break
            rc = proc.wait(timeout=5)
            self.assertEqual(rc, 0, f"expected clean exit 0 after Ctrl-C + /quit, got {rc}")
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5)
            os.close(master)


    def test_claude_config_dir_never_breaks_or_redirects_codex_login(self) -> None:
        log = self.tmp / "codex-env.jsonl"
        fake = self.tmp / "fake-codex"
        fake.write_text(f"""#!/usr/bin/env python3
import json, os, sys
with open({str(log)!r}, "a") as f:
    f.write(json.dumps({{"argv": sys.argv[1:], "codex_home": os.environ.get("CODEX_HOME", "")}}) + "\\n")
print("ok")
""")
        fake.chmod(0o755)
        codex_home = self.tmp / "real-codex-home"
        codex_home.mkdir()
        (codex_home / "auth.json").write_text(json.dumps({"tokens": {"access_token": "real-tok", "account_id": "acct"}}))
        claude_dir = str(self.tmp / "some-claude-dir")

        # 1. Starting openai-codex with CLAUDE_CONFIG_DIR set in env must still read real CODEX_HOME/auth.json and NOT redirect /login
        p1 = self._run_repl("openai-codex", "mock-codex", "/login\n/quit\n", {
            "CLAUDE_CONFIG_DIR": claude_dir,
            "CODEX_HOME": str(codex_home),
            "GAUSS_CODEX_BIN": str(fake),
        })
        self.assertEqual(p1.returncode, 0, p1.stderr)
        self.assertIn("Signed in for openai-codex", p1.stderr)

        # 2. Starting claude-code with --config-dir, switching via /model openai-codex/mock-codex, then /login in PTY
        import fcntl, termios
        master, slave = pty.openpty()
        def _ctty():
            os.setsid()
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
        proc = subprocess.Popen(
            [BIN, "--provider", "claude-code", "--model", "mock-claude", "--config-dir", claude_dir, "--no-persist"],
            stdin=slave, stdout=slave, stderr=slave,
            env=self._base_env({"TERM": "xterm-256color", "CODEX_HOME": str(codex_home), "GAUSS_CODEX_BIN": str(fake)}),
            close_fds=True, preexec_fn=_ctty,
        )
        os.close(slave)
        try:
            time.sleep(0.4)
            os.write(master, b"/model openai-codex/mock-codex\r")
            time.sleep(0.4)
            os.write(master, b"/login\r")
            end = time.time() + 8
            while time.time() < end:
                if log.exists() and len(log.read_text().splitlines()) >= 2: break
                if select.select([master], [], [], 0.05)[0]:
                    try: os.read(master, 4096)
                    except OSError: break
            time.sleep(0.2)
            os.write(master, b"/quit\r")
            end = time.time() + 5
            while proc.poll() is None and time.time() < end:
                if select.select([master], [], [], 0.05)[0]:
                    try: os.read(master, 4096)
                    except OSError: break
            proc.wait(timeout=5)
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5)
            os.close(master)

        calls = [json.loads(line) for line in log.read_text().splitlines()]
        self.assertEqual(len(calls), 2, calls)
        self.assertEqual(calls[0]["codex_home"], str(codex_home))
        self.assertEqual(calls[1]["codex_home"], str(codex_home))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin")
    known, rest = parser.parse_known_args()
    if known.bin:
        BIN = Path(known.bin).resolve()
    unittest.main(argv=[sys.argv[0], *rest])
