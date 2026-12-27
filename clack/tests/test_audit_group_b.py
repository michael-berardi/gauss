#!/usr/bin/env python3
"""End-to-end regression tests for Gauss audit Group B (session, reload, compaction, TUI, UI transcript).

Usage: python3 clack/tests/test_audit_group_b.py --bin path/to/gauss
"""
import argparse
import http.server
import json
import os
import re
import shlex
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path

ANSI_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")
BIN = ""
UI_UUID = "12345678-1234-1234-1234-123456789abc"


class MockHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _emit(self, event):
        self.wfile.write(f"data: {json.dumps(event)}\n\n".encode())
        self.wfile.flush()

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
        self.server.bodies.append(body)
        last = body["messages"][-1]["content"]
        blocks = last if isinstance(last, list) else [{"type": "text", "text": last}]
        results = any(b.get("type") == "tool_result" for b in blocks)
        said = " ".join(b.get("text", "") for b in blocks)

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        if "HOLD_TABLE" in said:
            self._emit({"type": "message_start", "message": {"usage": {"input_tokens": 10}}})
            self._emit({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
            self._emit({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "| Name | Count |\n| --- | --- |\n| alpha | 1 |\n"}})
            self._emit({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "| beta | 2 |"}})
            self.server.table_held.set()
            self.server.table_release.wait(timeout=10)
            self._emit({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "\n"}})
            self._emit({"type": "message_delta", "usage": {"output_tokens": 5}})
            self._emit({"type": "message_stop"})
            return

        if "SLOW_HOLD" in said:
            self._emit({"type": "message_start", "message": {"usage": {"input_tokens": 10}}})
            self._emit({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
            self.server.slow_entered.set()
            self.server.slow_release.wait(timeout=10)
            self._emit({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "SLOW_DONE"}})
            self._emit({"type": "message_delta", "usage": {"output_tokens": 5}})
            self._emit({"type": "message_stop"})
            return

        if self.server.command and "RUNQ" in said and not results:
            block = {"type": "tool_use", "id": "tu_1", "name": "bash", "input": {}}
            delta = {"type": "input_json_delta", "partial_json": json.dumps({"command": self.server.command})}
        else:
            reply = "TOOLDONE" if results else "FOLLOWANSWER" if "FOLLOWQ" in said else f"REPLY:{said.strip()[:40]}"
            block = {"type": "text", "text": ""}
            delta = {"type": "text_delta", "text": reply}

        for event in (
            {"type": "message_start", "message": {"usage": {"input_tokens": 10}}},
            {"type": "content_block_start", "index": 0, "content_block": block},
            {"type": "content_block_delta", "index": 0, "delta": delta},
            {"type": "message_delta", "usage": {"output_tokens": 5}},
            {"type": "message_stop"},
        ):
            self._emit(event)


def wait_for(check, what, seconds=12, dump=lambda: ""):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}\n{dump()}")


class Harness:
    def __init__(self, command=""):
        self.tmp = Path(tempfile.mkdtemp(prefix="gauss-audit-b-")).resolve()
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockHandler)
        self.server.bodies = []
        self.server.command = command
        self.server.table_held = threading.Event()
        self.server.table_release = threading.Event()
        self.server.slow_entered = threading.Event()
        self.server.slow_release = threading.Event()
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.cfg_dir = self.tmp / "cfg"
        self.sessions = self.tmp / "sessions"
        self.cfg_dir.mkdir()
        self.sessions.mkdir()
        (self.cfg_dir / "config.json").write_text(json.dumps({
            "provider": "anthropic",
            "model": "mock-model",
            "baseUrl": f"http://127.0.0.1:{self.server.server_address[1]}",
        }))
        self.socket = self.tmp / "tmux.sock"
        self.log = self.tmp / "pane.log"

    def env(self, **extra):
        e = {
            "PATH": os.environ["PATH"],
            "HOME": str(self.tmp),
            "TERM": "xterm-256color",
            "GAUSS_CONFIG_DIR": str(self.cfg_dir),
            "GAUSS_SESSIONS_DIR": str(self.sessions),
            "GAUSS_NO_UPDATE_CHECK": "1",
            "GAUSS_ULTRACOMPRESS_BIN": "/nonexistent",
            "ANTHROPIC_API_KEY": "test-key",
        }
        e.update(extra)
        return e

    def tmux(self, *args):
        return subprocess.check_output(
            ["tmux", "-S", str(self.socket), "-f", "/dev/null", *args],
            text=True,
        )

    def start_tui(self, *args, env_override=None, start_dir=None):
        env = self.env(**(env_override or {}))
        cmd = ["env", "-i", *(f"{k}={v}" for k, v in env.items()), BIN, "--cwd", str(self.tmp), "--max-turns", "4", *args]
        gate = self.tmp / f"go-{time.monotonic_ns()}"
        chdir = f"cd {shlex.quote(str(start_dir or self.tmp))} && "
        shell = f"{chdir}while [ ! -e {shlex.quote(str(gate))} ]; do sleep 0.05; done; exec {shlex.join(cmd)}"
        self.tmux("new-session", "-d", "-s", "t", "-x", "100", "-y", "30", shell)
        self.tmux("pipe-pane", "-t", "t", f"cat >> {shlex.quote(str(self.log))}")
        gate.write_text("")
        wait_for(lambda: "mock-model" in self.screen(), "TUI startup", dump=self.screen)

    def screen(self):
        return self.tmux("capture-pane", "-p", "-t", "t")

    def output(self, since=0):
        with open(self.log, "rb") as f:
            f.seek(since)
            return ANSI_RE.sub("", f.read().decode("utf-8", "replace"))

    def mark(self):
        time.sleep(0.5)
        return self.log.stat().st_size

    def submit(self, text):
        self.tmux("send-keys", "-t", "t", "-l", text)
        time.sleep(0.15)
        self.tmux("send-keys", "-t", "t", "Enter")

    def expect(self, *texts, timeout=12):
        wait_for(lambda: all(t in self.screen() for t in texts), f"{texts} on screen", seconds=timeout, dump=self.screen)

    def redrawn(self, since, *texts, timeout=12):
        wait_for(lambda: all(t in self.output(since) for t in texts), f"{texts} repainted", seconds=timeout, dump=self.screen)
        time.sleep(0.4)
        self.expect(*texts)

    def close(self):
        self.server.table_release.set()
        self.server.slow_release.set()
        subprocess.run(["tmux", "-S", str(self.socket), "kill-server"], check=False, capture_output=True)
        self.server.shutdown()
        self.server.server_close()
        shutil.rmtree(self.tmp, ignore_errors=True)


def seed_session(root_dir: Path, sid: str, messages: list, session_usage=None, meta=None):
    sdir = root_dir / sid
    sdir.mkdir(parents=True, exist_ok=True)
    doc = {"version": 1, "turn": max(1, len(messages) // 2), "todos": [], "messages": messages}
    if session_usage is not None:
        doc["sessionUsage"] = session_usage
    tpath = sdir / "transcript.json"
    tpath.write_text(json.dumps(doc))
    if meta is not None:
        (sdir / "meta.json").write_text(json.dumps(meta))
    return tpath


class AuditGroupBTests(unittest.TestCase):
    def test_bug1_no_persist_never_clobbers_saved_session(self):
        h = Harness()
        try:
            tpath = seed_session(
                h.sessions,
                "old",
                [
                    {"role": "user", "content": [{"type": "text", "text": "SAVED_OLD_Q"}]},
                    {"role": "assistant", "content": [{"type": "text", "text": "SAVED_OLD_A"}]},
                ],
                meta={"sessionId": "old", "pid": 999999, "turnState": "idle", "updatedAtMs": 12345},
            )
            orig_transcript = tpath.read_text()
            mpath = tpath.parent / "meta.json"
            orig_meta = mpath.read_text()

            h.start_tui("--no-persist")
            h.submit("/resume old")
            h.expect("SAVED_OLD_Q", "SAVED_OLD_A")
            h.submit("FOLLOWQ")
            h.expect("FOLLOWANSWER")
            h.submit("/new")
            h.expect("Started a new session.")
            h.submit("/clear")
            h.expect("Conversation cleared.")

            self.assertEqual(tpath.read_text(), orig_transcript, "--no-persist modified saved transcript")
            self.assertEqual(mpath.read_text(), orig_meta, "--no-persist modified saved meta.json")
            self.assertEqual(sorted(p.name for p in h.sessions.iterdir()), ["old"], "--no-persist created extra sessions")
        finally:
            h.close()

    def test_bug2_tui_compact_catches_up_compacts_and_persists_meter_for_reload(self):
        h = Harness()
        try:
            tpath = seed_session(
                h.sessions,
                "s1",
                [
                    {"role": "user", "content": [{"type": "text", "text": "TURN1_Q"}]},
                    {"role": "assistant", "content": [{"type": "text", "text": "TURN1_A"}]},
                ],
                session_usage={"contextTokens": 120000, "contextWindow": 200000},
            )
            h.start_tui("--resume", "s1")
            h.expect("TURN1_Q", "60%")

            # Process B appends 4 more turns (bringing transcript to 10 messages total).
            for idx in range(2, 6):
                prompt = "FROM_PROC_B" if idx == 5 else f"PROC_B_TURN_{idx}"
                r = subprocess.run(
                    [BIN, "--cwd", str(h.tmp), "--resume", "s1", "-p", prompt],
                    env=h.env(),
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                self.assertEqual(r.returncode, 0, r.stderr)

            self.assertEqual(len(json.loads(tpath.read_text())["messages"]), 10)

            h.submit("/compact")
            h.expect("Compacted context:")

            saved = json.loads(tpath.read_text())
            self.assertLess(len(saved["messages"]), 10, f"/compact did not run real compaction: {len(saved['messages'])} msgs")
            self.assertIn("FROM_PROC_B", json.dumps(saved["messages"]), "/compact overwrote newer turns from process B")
            self.assertLess(saved.get("sessionUsage", {}).get("contextTokens", 999999), 5000, saved.get("sessionUsage"))

            since = h.mark()
            h.submit("/reload")
            h.redrawn(since, "mock-model", "FROM_PROC_B", "REPLY:FROM_PROC_B")
            screen = h.screen()
            self.assertIn("0%/200k", screen, f"stale meter restored after /reload:\n{screen}")
            self.assertNotIn("60%/200k", screen, f"stale 60% meter still shown:\n{screen}")
            self.assertIn("FROM_PROC_B", screen, f"caught-up user turn hidden after /reload:\n{screen}")
            self.assertIn("REPLY:FROM_PROC_B", screen, f"caught-up assistant turn hidden after /reload:\n{screen}")
        finally:
            h.close()

    def test_bug2_rpc_compact_catches_up_and_honors_turn_lock(self):
        h = Harness()
        try:
            tpath = seed_session(
                h.sessions,
                "rpc1",
                [
                    {"role": "user", "content": [{"type": "text", "text": "U1"}]},
                    {"role": "assistant", "content": [{"type": "text", "text": "A1"}]},
                ],
                session_usage={"contextTokens": 120000, "contextWindow": 200000},
            )
            proc = subprocess.Popen(
                [BIN, "--cwd", str(h.tmp), "--resume", "rpc1", "--rpc"],
                env=h.env(),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}) + "\n")
                proc.stdin.flush()
                self.assertEqual(json.loads(proc.stdout.readline())["result"], "pong")

                # Process B appends 4 turns -> 10 messages total.
                for idx in range(2, 6):
                    text = "RPC_FROM_B" if idx == 5 else f"RPC_B_{idx}"
                    r = subprocess.run(
                        [BIN, "--cwd", str(h.tmp), "--resume", "rpc1", "-p", text],
                        env=h.env(),
                        capture_output=True,
                        text=True,
                        timeout=15,
                    )
                    self.assertEqual(r.returncode, 0, r.stderr)

                proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "compact"}) + "\n")
                proc.stdin.flush()
                reply = json.loads(proc.stdout.readline())
                self.assertIn("result", reply, reply)
                self.assertLess(reply["result"]["messages"], 10, reply)
                saved = json.loads(tpath.read_text())
                self.assertIn("RPC_FROM_B", json.dumps(saved["messages"]))
                self.assertLess(saved["sessionUsage"]["contextTokens"], 5000)

                # While process B holds the turn lock during a slow turn, RPC compact must fail instead of clobbering.
                holder = subprocess.Popen(
                    [BIN, "--cwd", str(h.tmp), "--resume", "rpc1", "-p", "SLOW_HOLD"],
                    env=h.env(),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                try:
                    self.assertTrue(h.server.slow_entered.wait(timeout=10), "slow holder did not start")
                    proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 3, "method": "compact"}) + "\n")
                    proc.stdin.flush()
                    busy_reply = json.loads(proc.stdout.readline())
                    self.assertIn("error", busy_reply, f"expected lock error, got {busy_reply}")
                    self.assertIn("already running", busy_reply["error"]["message"])
                finally:
                    h.server.slow_release.set()
                    holder.wait(timeout=10)
                    for f in (holder.stdout, holder.stderr):
                        if f:
                            f.close()

                proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 4, "method": "shutdown"}) + "\n")
                proc.stdin.flush()
                proc.wait(timeout=5)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
                for f in (proc.stdin, proc.stdout, proc.stderr):
                    if f:
                        f.close()
        finally:
            h.close()

    def test_bug6_relative_sessions_dir_new_and_reload(self):
        h = Harness()
        try:
            h.start_tui(env_override={"GAUSS_SESSIONS_DIR": "sessions"}, start_dir=h.tmp)
            h.submit("/new")
            h.expect("Started a new session.")
            h.submit("FIRSTQ")
            h.expect("FIRSTQ", "REPLY:FIRSTQ")
            since = h.mark()
            h.submit("/reload")
            h.redrawn(since, "FIRSTQ", "REPLY:FIRSTQ")
            h.submit("FOLLOWQ")
            h.expect("FOLLOWANSWER")
        finally:
            h.close()

    def test_bug7_ui_transcript_same_basename_different_roots(self):
        h = Harness()
        try:
            ui_file = h.tmp / "ui.jsonl"
            fixture_root = h.tmp / "fixture"
            seed_session(
                h.sessions,
                "old",
                [
                    {"role": "user", "content": [{"type": "text", "text": "SESSIONS_OLD_INIT"}]},
                    {"role": "assistant", "content": [{"type": "text", "text": "SESSIONS_OLD_REPLY"}]},
                ],
            )
            fixture_tpath = seed_session(
                fixture_root,
                "old",
                [
                    {"role": "user", "content": [{"type": "text", "text": "FIXTURE_OLD_INIT"}]},
                    {"role": "assistant", "content": [{"type": "text", "text": "FIXTURE_OLD_REPLY"}]},
                ],
            )
            ui_env = {
                "ULTRATERM_UI_TRANSCRIPT_FILE": str(ui_file),
                "ULTRATERM_UI_SESSION_ID": UI_UUID,
            }
            r1 = subprocess.run(
                [BIN, "--cwd", str(h.tmp), "--resume", "old", "-p", "TURN_SESSIONS"],
                env=h.env(**ui_env),
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(r1.returncode, 0, r1.stderr)
            rows1 = [json.loads(line) for line in ui_file.read_text().splitlines() if line.strip()]
            self.assertEqual(rows1[0]["conversationId"], "old")
            self.assertIn("SESSIONS_OLD_INIT", ui_file.read_text())

            # Now open fixture/old/transcript.json using the SAME UI file & UUID: must NOT collide!
            r2 = subprocess.run(
                [BIN, "--cwd", str(h.tmp), "--resume", str(fixture_tpath), "-p", "TURN_FIXTURE"],
                env=h.env(**ui_env),
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(r2.returncode, 0, r2.stderr)
            body2 = ui_file.read_text()
            rows2 = [json.loads(line) for line in body2.splitlines() if line.strip()]
            self.assertNotEqual(rows2[0]["conversationId"], "old")
            self.assertIn("FIXTURE_OLD_INIT", body2)
            self.assertIn("TURN_FIXTURE", body2)
            self.assertNotIn("SESSIONS_OLD_INIT", body2)
            self.assertNotIn("TURN_SESSIONS", body2)

            # Reopening the same fixture/old/transcript.json appends cleanly without resetting.
            inode2 = ui_file.stat().st_ino
            r3 = subprocess.run(
                [BIN, "--cwd", str(h.tmp), "--resume", str(fixture_tpath), "-p", "TURN_FIXTURE_2"],
                env=h.env(**ui_env),
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(r3.returncode, 0, r3.stderr)
            self.assertEqual(ui_file.stat().st_ino, inode2)
            body3 = ui_file.read_text()
            self.assertIn("FIXTURE_OLD_INIT", body3)
            self.assertIn("TURN_FIXTURE", body3)
            self.assertIn("TURN_FIXTURE_2", body3)
        finally:
            h.close()

    def test_bug17_between_steps_reload_preserves_editor_history(self):
        h = Harness("echo start >> work.log; while [ ! -e release ]; do sleep 0.05; done; echo end >> work.log")
        try:
            work = h.tmp / "work.log"
            h.start_tui()
            h.submit("RUNQ")
            wait_for(lambda: work.exists() and work.read_text() == "start\n", "command start", dump=h.screen)
            since = h.mark()
            h.submit("/reload")
            time.sleep(0.5)
            (h.tmp / "release").write_text("")
            h.redrawn(since, "RUNQ", "TOOLDONE")
            # Press Up arrow in composer -> must restore RUNQ from preserved editor history!
            h.tmux("send-keys", "-t", "t", "Up")
            wait_for(
                lambda: any("╰─ RUNQ" in line or "› RUNQ" in line or "> RUNQ" in line for line in h.screen().splitlines()),
                "Up arrow restoring RUNQ into composer",
                dump=h.screen,
            )
        finally:
            h.close()

    def test_inconsistency_a_dead_meta_preserved_on_open(self):
        h = Harness()
        try:
            tpath = seed_session(
                h.sessions,
                "dead1",
                [
                    {"role": "user", "content": [{"type": "text", "text": "CRASHED_Q"}]},
                ],
                meta={"sessionId": "dead1", "pid": 999999, "turnState": "running", "updatedAtMs": 42, "usage": {"output": 7}, "todos": []},
            )
            mpath = tpath.parent / "meta.json"
            proc = subprocess.run(
                [BIN, "--cwd", str(h.tmp), "--resume", "dead1", "--rpc"],
                input=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}) + "\n"
                      + json.dumps({"jsonrpc": "2.0", "id": 2, "method": "shutdown"}) + "\n",
                env=h.env(),
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            meta = json.loads(mpath.read_text())
            self.assertEqual(meta["turnState"], "aborted", meta)
            self.assertEqual(meta["updatedAtMs"], 42, meta)
            self.assertEqual(meta["errorMessage"], "process exited unexpectedly", meta)
            self.assertEqual(meta["usage"]["output"], 7, meta)

            # Running a real turn transitions meta.json to idle with a fresh timestamp.
            r2 = subprocess.run(
                [BIN, "--cwd", str(h.tmp), "--resume", "dead1", "-p", "REVIVE"],
                env=h.env(),
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(r2.returncode, 0, r2.stderr)
            meta2 = json.loads(mpath.read_text())
            self.assertEqual(meta2["turnState"], "idle", meta2)
            self.assertGreater(meta2["updatedAtMs"], 42, meta2)
        finally:
            h.close()

    def test_inconsistency_b_streaming_table_partial_row(self):
        h = Harness()
        try:
            h.start_tui()
            h.submit("HOLD_TABLE")
            self.assertTrue(h.server.table_held.wait(timeout=10), "mock table stream did not reach hold point")
            # Before newline arrives, BOTH alpha and beta must appear on screen!
            h.expect("alpha", "beta", timeout=6)
            h.server.table_release.set()
            h.expect("✓ complete", timeout=10)
            screen = h.screen()
            self.assertIn("alpha", screen)
            self.assertIn("beta", screen)
        finally:
            h.close()

    def test_inconsistency_c_reject_dot_session_id(self):
        h = Harness()
        try:
            for bad in (".", ".."):
                r = subprocess.run(
                    [BIN, "--cwd", str(h.tmp), "--session-id", bad, "-p", "hi"],
                    env=h.env(),
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertNotEqual(r.returncode, 0, f"--session-id {bad} unexpectedly succeeded")
                self.assertIn("invalid session id", r.stderr)
            self.assertFalse((h.sessions / "transcript.json").exists())
        finally:
            h.close()


    def test_no_persist_continue_and_bare_resume_readonly_and_excludes_current(self):
        h = Harness()
        try:
            t1 = seed_session(
                h.sessions,
                "s1",
                [
                    {"role": "user", "content": [{"type": "text", "text": "OLDER_S1_Q"}]},
                    {"role": "assistant", "content": [{"type": "text", "text": "OLDER_S1_A"}]},
                ],
                meta={"sessionId": "s1", "pid": 99999999, "turnState": "running", "updatedAtMs": 1000},
            )
            t2 = seed_session(
                h.sessions,
                "s2",
                [
                    {"role": "user", "content": [{"type": "text", "text": "NEWER_S2_Q"}]},
                    {"role": "assistant", "content": [{"type": "text", "text": "NEWER_S2_A"}]},
                ],
                meta={"sessionId": "s2", "pid": 99999999, "turnState": "running", "updatedAtMs": 2000},
            )
            m1, m2 = t1.parent / "meta.json", t2.parent / "meta.json"
            orig_t1, orig_t2 = t1.read_text(), t2.read_text()
            orig_m1, orig_m2 = m1.read_text(), m2.read_text()

            h.start_tui("--no-persist")
            h.submit("/resume")
            h.expect("Recent sessions", "s1", "s2")
            self.assertEqual(m1.read_text(), orig_m1, "bare /resume mutated s1 meta.json under --no-persist")
            self.assertEqual(m2.read_text(), orig_m2, "bare /resume mutated s2 meta.json under --no-persist")

            h.submit("/resume s2")
            h.expect("NEWER_S2_Q", "NEWER_S2_A")
            h.submit("/continue")
            h.expect("OLDER_S1_Q", "OLDER_S1_A")
            h.submit("/continue")
            h.expect("NEWER_S2_Q", "NEWER_S2_A")

            self.assertEqual(t1.read_text(), orig_t1)
            self.assertEqual(t2.read_text(), orig_t2)
            self.assertEqual(m1.read_text(), orig_m1, "/continue mutated s1 meta.json under --no-persist")
            self.assertEqual(m2.read_text(), orig_m2, "/continue mutated s2 meta.json under --no-persist")
        finally:
            h.close()

    def test_clear_and_ctx_honor_turn_lock(self):
        h = Harness()
        try:
            tpath = seed_session(
                h.sessions,
                "locked1",
                [
                    {"role": "user", "content": [{"type": "text", "text": "KEEP_ME_Q"}]},
                    {"role": "assistant", "content": [{"type": "text", "text": "KEEP_ME_A"}]},
                ],
            )
            h.start_tui("--resume", "locked1")
            h.expect("KEEP_ME_Q", "KEEP_ME_A")

            holder = subprocess.Popen(
                [BIN, "--cwd", str(h.tmp), "--resume", "locked1", "-p", "SLOW_HOLD"],
                env=h.env(),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                self.assertTrue(h.server.slow_entered.wait(timeout=10), "slow holder did not start")
                # Persistent /clear must fail closed without clearing transcript on disk.
                h.submit("/clear")
                h.expect("already running")
                saved_during = json.loads(tpath.read_text())
                self.assertIn("KEEP_ME_Q", json.dumps(saved_during["messages"]))

                # ctx compact and ctx prune must fail closed while turn lock is held.
                for op in ("compact", "prune"):
                    r = subprocess.run(
                        [BIN, "ctx", op, str(tpath)],
                        env=h.env(),
                        capture_output=True,
                        text=True,
                        timeout=10,
                    )
                    self.assertNotEqual(r.returncode, 0, f"ctx {op} unexpectedly succeeded under turn lock")
                    self.assertIn("already running", r.stderr)
            finally:
                h.server.slow_release.set()
                holder.wait(timeout=10)
                for f in (holder.stdout, holder.stderr):
                    if f:
                        f.close()

            # After holder releases the turn lock, ctx compact and /clear succeed.
            r_ok = subprocess.run([BIN, "ctx", "compact", str(tpath)], env=h.env(), capture_output=True, text=True, timeout=10)
            self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
            h.submit("/clear")
            h.expect("Conversation cleared.")
            self.assertEqual(json.loads(tpath.read_text())["messages"], [])
        finally:
            h.close()

    def test_compact_recovers_steps_and_catches_up_atomically(self):
        h = Harness()
        try:
            tpath = seed_session(
                h.sessions,
                "steprec",
                [
                    {"role": "user", "content": [{"type": "text", "text": "S0_Q"}]},
                    {"role": "assistant", "content": [{"type": "text", "text": "S0_A"}]},
                ],
                session_usage={"contextTokens": 90000, "contextWindow": 200000},
            )
            h.start_tui("--resume", "steprec")
            h.expect("S0_Q", "S0_A")

            # Seed a step journal matching the transcript head (after=2, turn=1).
            steps = tpath.parent / "steps.jsonl"
            steps.write_text(
                json.dumps({"after": 2, "turn": 1}) + "\n"
                + json.dumps({"user": "RECOVERED_STEP_USER"}) + "\n"
                + json.dumps({"said": "RECOVERED_STEP_SAID"}) + "\n"
            )
            h.submit("/compact")
            h.expect("Compacted context:")
            self.assertFalse(steps.exists(), "steps.jsonl was not cleaned up by /compact recovery")
            saved = json.loads(tpath.read_text())
            self.assertIn("RECOVERED_STEP_USER", json.dumps(saved["messages"]))
            since = h.mark()
            h.submit("/reload")
            h.redrawn(since, "RECOVERED_STEP_USER")
        finally:
            h.close()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", required=True)
    opts, rest = ap.parse_known_args()
    BIN = os.path.abspath(opts.bin)
    unittest.main(argv=[os.sys.argv[0], *rest])
