#!/usr/bin/env python3
"""End-to-end regression tests for Gauss v2.1.14 fixes:
1. Orphan USAP worker auto-exit when parent Gauss dies (no PPID=1 token burn).
2. Escape cancels AGY bridge `usap_hub wait` within <2s instead of freezing for timeoutSeconds.
3. USAP worker max-turns diagnostic (no opaque GAUSS_EXIT:0), multi-line error capture, and tasks:[null] tasksJson hint.
4. Split bare-ESC followed by SGR mouse click or FocusOut in a real PTY (no dropped events, no false interrupts).
"""
import http.server
import json
import os
import pty
import select
import signal
import socketserver
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
os.environ["GAUSS_NO_UPDATE_CHECK"] = "1"  # the screens under test must not ask GitHub
os.environ["GAUSS_CONFIG_DIR"] = "/nonexistent"  # nor may the lists and bans of whoever runs them count

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.environ.get("GAUSS_BIN", os.path.join(ROOT, ".clack-out", "gauss"))


class ReuseServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def test_orphan_worker_exits_when_parent_dies():
    """A GAUSS_WORKER=1 child pointing at a slow SSE stream exits quickly once GAUSS_PARENT_PID dies."""
    stream_started = threading.Event()

    class SlowSSEHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            stream_started.set()
            try:
                for i in range(60):
                    chunk = json.dumps({
                        "type": "content_block_delta",
                        "index": 0,
                        "delta": {"type": "text_delta", "text": f"tick{i} "},
                    })
                    self.wfile.write(f"data: {chunk}\n\n".encode())
                    self.wfile.flush()
                    time.sleep(0.15)
            except Exception:
                pass

    srv = ReuseServer(("127.0.0.1", 0), SlowSSEHandler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()

    try:
        # Spawn a dummy parent sleep process we will SIGKILL
        parent = subprocess.Popen(["/bin/sleep", "30"])
        env = os.environ.copy()
        env["GAUSS_WORKER"] = "1"
        env["GAUSS_PARENT_PID"] = str(parent.pid)
        env["ANTHROPIC_API_KEY"] = "test-key"
        worker = subprocess.Popen(
            [
                BIN,
                "--provider", "anthropic",
                "--model", "test-model",
                "--base-url", f"http://127.0.0.1:{port}",
                "--json", "--no-persist",
                "--prompt", "stream slowly",
            ],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        assert stream_started.wait(timeout=5.0), "worker never opened SSE stream"
        t0 = time.monotonic()
        parent.kill()
        parent.wait(timeout=2.0)
        rc = worker.wait(timeout=4.0)
        elapsed = time.monotonic() - t0
        assert elapsed < 3.0, f"orphan worker took too long to exit: {elapsed:.2f}s (rc={rc})"
        print(f"PASS test_orphan_worker_exits_when_parent_dies ({elapsed:.2f}s, rc={rc})")
    finally:
        srv.shutdown()
        srv.server_close()


def test_usap_max_turns_multiline_and_null_tasks():
    """Verify max_turns diagnostic, multi-line stderr preservation, and tasks:[null] hint."""
    with tempfile.TemporaryDirectory(prefix="gauss-v2114-usap-") as tmp:
        # Mock worker binary that behaves based on prompt content
        mock_bin = os.path.join(tmp, "mock-gauss")
        with open(mock_bin, "w") as f:
            f.write("""#!/usr/bin/env python3
import json, sys
args = " ".join(sys.argv[1:])
if "HIT_MAX_TURNS" in args:
    print(json.dumps({"text": "", "stopReason": "max_turns", "session": "", "usage": {}, "turns": 12}))
    sys.exit(0)
if "MULTILINE_ERR" in args:
    sys.stderr.write("Error line 1: auth expired\\nError line 2: token refresh failed\\nError line 3: re-login required\\n")
    sys.exit(1)
print(json.dumps({"text": "worker-ok", "stopReason": "end_turn", "session": "", "usage": {}, "turns": 1}))
""")
        os.chmod(mock_bin, 0o755)

        calls_seen = []

        class MockAnthropic(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode())
                msgs = body.get("messages", [])
                # Count tool_result messages to drive a 3-turn script
                tool_results = []
                for m in msgs:
                    for b in (m.get("content") or []):
                        if isinstance(b, dict) and b.get("type") == "tool_result":
                            tool_results.append(b.get("content", ""))
                calls_seen.append(tool_results)
                step = len(tool_results)
                if step == 0:
                    # Turn 1: send tasks: [null]
                    resp = {
                        "id": "m1", "type": "message", "role": "assistant",
                        "content": [{
                            "type": "tool_use", "id": "tu1", "name": "usap_subagents",
                            "input": {"goal": "null test", "tasks": [None]},
                        }],
                        "stop_reason": "tool_use",
                        "usage": {"input_tokens": 10, "output_tokens": 5},
                    }
                elif step == 1:
                    # Turn 2: run max_turns + multiline_err workers
                    resp = {
                        "id": "m2", "type": "message", "role": "assistant",
                        "content": [{
                            "type": "tool_use", "id": "tu2", "name": "usap_subagents",
                            "input": {
                                "goal": "diag test",
                                "tasks": [
                                    {"label": "w-max", "task": "HIT_MAX_TURNS", "maxTurns": 12},
                                    {"label": "w-err", "task": "MULTILINE_ERR"},
                                ],
                            },
                        }],
                        "stop_reason": "tool_use",
                        "usage": {"input_tokens": 10, "output_tokens": 5},
                    }
                else:
                    resp = {
                        "id": "m3", "type": "message", "role": "assistant",
                        "content": [{"type": "text", "text": "DONE"}],
                        "stop_reason": "end_turn",
                        "usage": {"input_tokens": 10, "output_tokens": 5},
                    }
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(resp).encode())

        srv = ReuseServer(("127.0.0.1", 0), MockAnthropic)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            env = os.environ.copy()
            env["ANTHROPIC_API_KEY"] = "test-key"
            env["GAUSS_SELF_BIN"] = mock_bin
            p = subprocess.run(
                [
                    BIN, "--provider", "anthropic", "--model", "test-model",
                    "--base-url", f"http://127.0.0.1:{port}",
                    "--json", "--no-persist", "--prompt", "test usap diagnostics",
                ],
                env=env, capture_output=True, text=True, timeout=20,
            )
            assert p.returncode == 0, f"failed: {p.stderr}"
            assert len(calls_seen) >= 3, f"expected 3 turns, saw {len(calls_seen)}"
            tr_final = calls_seen[-1]
            assert "tasksJson" in tr_final[0], f"expected tasksJson hint in null tasks error: {tr_final[0]}"
            run = json.loads(tr_final[1])
            by_label = {w["label"]: w for w in run["workers"]}
            assert by_label["w-max"]["status"] == "failed"
            assert "max-turns (12 turns)" in by_label["w-max"]["output"], f"bad max_turns output: {by_label['w-max']}"
            assert by_label["w-err"]["status"] == "failed"
            assert "Error line 1" in by_label["w-err"]["output"] and "Error line 3" in by_label["w-err"]["output"], (
                f"multi-line error truncated: {by_label['w-err']}"
            )
            print("PASS test_usap_max_turns_multiline_and_null_tasks")
        finally:
            srv.shutdown()
            srv.server_close()


def test_escape_cancels_agy_usap_wait_immediately():
    """Pressing Escape while AGY is blocked in `usap_hub wait(60s)` stops the turn in <2.5s."""
    with tempfile.TemporaryDirectory(prefix="gauss-v2114-agy-wait-") as tmp:
        mock_worker = os.path.join(tmp, "slow-worker")
        with open(mock_worker, "w") as f:
            f.write("#!/bin/sh\nsleep 30\necho '{\"text\":\"late\",\"stopReason\":\"end_turn\"}'\n")
        os.chmod(mock_worker, 0o755)

        mock_agy = os.path.join(tmp, "mock-agy")
        with open(mock_agy, "w") as f:
            f.write("""#!/usr/bin/env python3
import json, sys, urllib.request

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()

mcp_url = None
mcp_auth = None
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    msg = json.loads(line)
    mid = msg.get("id")
    m = msg.get("method")
    if m == "initialize":
        send({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1}})
    elif m == "session/new":
        for srv in msg.get("params", {}).get("mcpServers", []):
            if srv.get("name") == "gauss-tools":
                mcp_url = srv["url"]
                for h in srv.get("headers", []):
                    if h.get("name") == "Authorization":
                        mcp_auth = h.get("value")
        send({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": "11111111-1111-1111-1111-111111111111"}})
    elif m == "session/prompt":
        def mcp_call(name, args):
            req = urllib.request.Request(
                mcp_url,
                data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}).encode(),
                headers={"Content-Type": "application/json", "Authorization": mcp_auth},
            )
            with urllib.request.urlopen(req, timeout=65) as r:
                return json.loads(r.read().decode())
        # Launch slow background worker, then block in usap_hub wait(60)
        res = mcp_call("usap_subagents", {"goal": "slow", "background": True, "tasks": [{"label": "slow1", "task": "wait"}]})
        run_id = json.loads(res["result"]["content"][0]["text"])["runId"]
        send({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "agent_thought_chunk"}}})
        try:
            mcp_call("usap_hub", {"action": "wait", "runId": run_id, "timeoutSeconds": 60})
        except Exception:
            pass
        send({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
""")
        os.chmod(mock_agy, 0o755)

        master, slave = pty.openpty()
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["GAUSS_AGY_BIN"] = mock_agy
        env["GAUSS_SELF_BIN"] = mock_worker
        env["GAUSS_NO_UPDATE_CHECK"] = "1"
        proc = subprocess.Popen(
            [BIN, "--provider", "agy", "--model", "test-agy", "--no-persist"],
            stdin=slave, stdout=slave, stderr=slave, env=env, cwd=tmp, close_fds=True,
        )
        os.close(slave)
        buf = b""

        def pump(dur):
            nonlocal buf
            end = time.monotonic() + dur
            while time.monotonic() < end:
                r, _, _ = select.select([master], [], [], 0.05)
                if r:
                    try:
                        buf += os.read(master, 8192)
                    except OSError:
                        break

        try:
            pump(0.5)
            os.write(master, b"go\r")
            # Wait until usap_hub wait is running
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and b"usap_hub" not in buf:
                pump(0.1)
            assert b"usap_hub" in buf, f"never saw usap_hub running; tail={buf[-400:]!r}"
            # Press Escape
            t_esc = time.monotonic()
            os.write(master, b"\x1b")
            deadline = time.monotonic() + 4.0
            while time.monotonic() < deadline and b"stopped" not in buf:
                pump(0.1)
            elapsed = time.monotonic() - t_esc
            assert b"stopped" in buf, f"Escape did not cancel usap_hub wait; tail={buf[-500:]!r}"
            assert elapsed < 3.0, f"Escape took too long to cancel usap_hub wait: {elapsed:.2f}s"
            pump(0.15)
            os.write(master, b"/quit\r")
            end_q = time.monotonic() + 4.0
            while time.monotonic() < end_q and proc.poll() is None:
                pump(0.05)
            assert proc.poll() == 0, f"/quit did not exit cleanly: rc={proc.poll()}" 
            print(f"PASS test_escape_cancels_agy_usap_wait_immediately ({elapsed:.2f}s)")
        finally:
            try:
                proc.kill()
            except Exception:
                pass
            os.close(master)


def test_split_esc_focus_out_in_pty():
    """Sending bare ESC then '[O' 10ms later hides hardware cursor without leaking text."""
    with tempfile.TemporaryDirectory(prefix="gauss-v2114-split-") as tmp:
        master, slave = pty.openpty()
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["GAUSS_NO_UPDATE_CHECK"] = "1"
        env["ANTHROPIC_API_KEY"] = "test-key"
        proc = subprocess.Popen(
            [BIN, "--provider", "anthropic", "--model", "test-model", "--no-persist"],
            stdin=slave, stdout=slave, stderr=slave, env=env, cwd=tmp, close_fds=True,
        )
        os.close(slave)
        buf = b""

        def pump(dur):
            nonlocal buf
            end = time.monotonic() + dur
            while time.monotonic() < end:
                r, _, _ = select.select([master], [], [], 0.03)
                if r:
                    try:
                        buf += os.read(master, 8192)
                    except OSError:
                        break

        try:
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and b"Message" not in buf:
                pump(0.05)
            assert b"Message" in buf, f"TUI never painted Message: {buf!r}"
            buf = b""
            # Send FocusOut split right after ESC
            os.write(master, b"\x1b")
            time.sleep(0.04)
            os.write(master, b"[O")
            pump(0.25)
            assert b"\x1b[?25l" in buf, f"split FocusOut did not hide cursor: {buf!r}"
            assert b"[O" not in buf, f"split FocusOut leaked '[O': {buf!r}"
            # Send FocusIn split right after ESC
            buf = b""
            os.write(master, b"\x1b")
            time.sleep(0.04)
            os.write(master, b"[I")
            pump(0.25)
            assert b"\x1b[?25h" in buf, f"split FocusIn did not restore cursor: {buf!r}"
            assert b"[I" not in buf, f"split FocusIn leaked '[I': {buf!r}"
            pump(0.15)
            os.write(master, b"/quit\r")
            end_q = time.monotonic() + 4.0
            while time.monotonic() < end_q and proc.poll() is None:
                pump(0.05)
            assert proc.poll() == 0, f"/quit did not exit cleanly: rc={proc.poll()}" 
            print("PASS test_split_esc_focus_out_in_pty")
        finally:
            try:
                proc.kill()
            except Exception:
                pass
            os.close(master)


if __name__ == "__main__":
    test_orphan_worker_exits_when_parent_dies()
    test_usap_max_turns_multiline_and_null_tasks()
    test_escape_cancels_agy_usap_wait_immediately()
    test_split_esc_focus_out_in_pty()
    print("ALL v2.1.14 TESTS PASSED")
