#!/usr/bin/env python3
"""Strict parity regression tests for Clack Gauss v2.1.3:
1. Exact ut-coordinator cleanup_input_clear (truecolor & 256-color) + gauss_history_file/state (meta.json + version:1)
2. Drag-and-drop image path extraction (macOS U+202F screenshot) + bracketed paste + multimodal AGY & Anthropic delivery
3. Live AGY MCP tool tree (◆ Running / • Explored / ✓ Ran / ! failed), live TODO box, paired ui_transcript toolCall+toolResult, and mid-turn steering injection inside MCP tool result
"""
import base64
import fcntl
import http.server
import json
import os
from pathlib import Path
import pty
import re
import select
import struct
import subprocess as sp
import sys
import tempfile
import termios
import threading
import time
import urllib.request
import uuid
os.environ["GAUSS_NO_UPDATE_CHECK"] = "1"  # the screens under test must not ask GitHub
os.environ["GAUSS_CONFIG_DIR"] = "/nonexistent"  # nor may the lists and bans of whoever runs them count

BIN = str(Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / ".clack-out/gauss").resolve())

# Exact regex from ~/.ultraterm/bin/ut-coordinator-pkg/ut_coordinator_impl.py:45851-45855
SGR = r"\x1b\[[0-9;]*m"
COORDINATOR_GAUSS_EMPTY_RE = re.compile(
    r"^(?:" + SGR + r")*╰─ (?:" + SGR + r")* {1,2}(?:" + SGR + r")*"
    r"(?:\x1b\[38;2;(?:108;114;123|107;114;124)m|\x1b\[38;5;60m)Message(?:" + SGR + r")*\s*$"
)
ANSI_RE = re.compile(r"\x1b\[[?;0-9]*[a-zA-Z]")

TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="
)


def strip_ansi(s):
    return ANSI_RE.sub("", s).replace("\r", "")


def read_until(fd, text, limit=60):
    """The screen output up to the moment the text is on it, however busy the machine is."""
    got, end = "", time.time() + limit
    while text not in strip_ansi(got) and time.time() < end:
        got += read_pty(fd, 0.1)
    return got


def read_pty(fd, secs):
    end = time.monotonic() + secs
    out = bytearray()
    while time.monotonic() < end:
        if select.select([fd], [], [], 0.03)[0]:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            out.extend(chunk)
    return out.decode("utf-8", errors="replace")


def test_coordinator_contracts_tmux():
    """Verify exact ut-coordinator cleanup_input_clear regex + cursor 3,y + meta.json + version:1 in real tmux."""
    with tempfile.TemporaryDirectory() as tmp:
        sid = str(uuid.uuid4())
        sdir = Path(tmp) / "sessions"
        for mode_name, colorterm in [("truecolor", "truecolor"), ("256color", "")]:
            sess = f"gauss-coord-{mode_name}-{os.getpid()}"
            env_prefix = f"TERM=tmux-256color COLORTERM={colorterm} GAUSS_SESSIONS_DIR={sdir}"
            cmd = f"env -u GAUSS_TRANSCRIPT -u NO_COLOR -u GAUSS_THEME {env_prefix} {BIN} --provider agy --model gemini-4-neon --effort high --session-id {sid} --cwd {tmp}"
            sp.run(["tmux", "new-session", "-d", "-s", sess, "-x", "100", "-y", "30", cmd], check=True)
            try:
                time.sleep(0.6)
                screen = sp.check_output(["tmux", "capture-pane", "-p", "-e", "-t", sess], text=True)
                cursor = sp.check_output(["tmux", "display-message", "-p", "-t", sess, "#{cursor_x},#{cursor_y}"], text=True).strip()
                lines = [(i, l) for i, l in enumerate(screen.splitlines()) if ANSI_RE.sub("", l).strip()]
                assert lines, f"empty tmux screen ({mode_name})"
                last_idx, last_line = lines[-1]
                assert cursor == f"3,{last_idx}", f"{mode_name}: cursor={cursor!r} expected 3,{last_idx}; line={last_line!r}"
                assert COORDINATOR_GAUSS_EMPTY_RE.fullmatch(last_line), (
                    f"{mode_name}: last_line failed coordinator regex!\n  line={last_line!r}"
                )
            finally:
                sp.run(["tmux", "kill-session", "-t", sess], stderr=sp.DEVNULL)

        # Verify transcript.json (version:1, 0600) and meta.json (sessionId, turnState=idle, 0600)
        tpath = sdir / sid / "transcript.json"
        mpath = sdir / sid / "meta.json"
        assert tpath.is_file() and mpath.is_file(), f"Missing session files: {list((sdir / sid).iterdir())}"
        assert (tpath.stat().st_mode & 0o077) == 0, f"transcript.json not 0600: {oct(tpath.stat().st_mode)}"
        assert (mpath.stat().st_mode & 0o077) == 0, f"meta.json not 0600: {oct(mpath.stat().st_mode)}"
        tdoc = json.loads(tpath.read_text())
        mdoc = json.loads(mpath.read_text())
        assert tdoc.get("version") == 1 and isinstance(tdoc.get("messages"), list), tdoc
        assert mdoc.get("sessionId") == sid and mdoc.get("turnState") == "idle", mdoc
    print("PASS 1/3: ut-coordinator empty composer (truecolor & 256-color, cursor col 3) + meta.json + version:1 (0600)")


def test_agy_live_tools_steering_images_and_ui_transcript():
    """Exercise AGY ACP with dragged PNG image (U+202F), live tool_start/tool_end, TODO, failed cmd, steering, and paired UI transcript."""
    mock_agy = r'''#!/usr/bin/env python3
import json, os, sys, time, urllib.request

def send(**obj):
    print(json.dumps(obj), flush=True)

def call_mcp(url, token, name, arguments):
    body = json.dumps({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":arguments}}).encode()
    req = urllib.request.Request(url, data=body, headers={"Content-Type":"application/json","Authorization":token})
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.loads(r.read().decode())

sid = "12345678-1234-1234-abcd-123456789abc"
mcp_url = None
mcp_auth = None
capture_file = os.environ["MOCK_CAPTURE_FILE"]

for line in sys.stdin:
    req = json.loads(line)
    method = req.get("method")
    if method == "initialize":
        send(id=req["id"], result={"protocolVersion": 1})
    elif method == "session/new":
        srv = req["params"]["mcpServers"][0]
        mcp_url = srv["url"]
        mcp_auth = srv["headers"][0]["value"]
        send(id=req["id"], result={"sessionId": sid})
    elif method == "session/prompt":
        prompt_blocks = req["params"]["prompt"]
        # 1. Run todo add -> live TODO box should appear mid-turn!
        r_todo = call_mcp(mcp_url, mcp_auth, "todo", {"op": "add", "task": "Verify live AGY tools"})
        # 2. A command that ends only after the user has typed
        r_exp = call_mcp(mcp_url, mcp_auth, "bash", {"command": "while [ ! -f typed ]; do sleep 0.05; done; echo ok"})
        # 3. Run failing bash command
        r_fail = call_mcp(mcp_url, mcp_auth, "bash", {"command": "echo boom_err >&2; exit 2"})
        # 4. Complete todo
        r_done = call_mcp(mcp_url, mcp_auth, "todo", {"op": "done", "id": 1})
        # Emit live usage + streaming chunks
        send(method="session/update", params={"sessionId": sid, "update": {
            "sessionUpdate": "usage_update", "size": 1048576, "used": 120000,
            "usage": {"inputTokens": 20000, "cachedTokens": 98000, "outputTokens": 2000}
        }})
        send(method="session/update", params={"sessionId": sid, "update": {
            "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Saw your image and completed all steps:\n\n1. **First item** (`exit 0`): very long wrapped line with `inline_code_token_one` and `inline_code_token_two` across columns.\n2. **Second item** (`ok`): short line.\n"}
        }})
        time.sleep(0.08)
        send(method="session/update", params={"sessionId": sid, "update": {
            "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "   - Nested bullet with `nested_code` verified."}
        }})
        with open(capture_file, "w") as f:
            json.dump({
                "prompt_blocks": prompt_blocks,
                "r_exp": r_exp,
                "r_fail": r_fail,
            }, f)
        send(id=req["id"], result={"text": "Saw your image and completed all steps:\n\n1. **First item** (`exit 0`): very long wrapped line with `inline_code_token_one` and `inline_code_token_two` across columns.\n2. **Second item** (`ok`): short line.\n   - Nested bullet with `nested_code` verified."})
'''
    with tempfile.TemporaryDirectory() as tmp:
        mock_path = Path(tmp) / "mock_agy.py"
        mock_path.write_text(mock_agy)
        os.chmod(mock_path, 0o755)

        img_path = Path(tmp) / "Screenshot 2026-12-20 at 10.36.43\u202fAM.png"
        img_path.write_bytes(TINY_PNG)
        capture_file = Path(tmp) / "capture.json"
        ui_id = str(uuid.uuid4())
        ui_file = Path(tmp) / f"{ui_id}.jsonl"
        sdir = Path(tmp) / "sessions"

        env = os.environ.copy()
        for k in ("GAUSS_TRANSCRIPT", "GAUSS_PROVIDER", "GAUSS_MODEL", "GAUSS_BASE_URL", "NO_COLOR", "GAUSS_THEME"):
            env.pop(k, None)
        env.update({
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
            "GAUSS_AGY_BIN": str(mock_path),
            "GAUSS_SESSIONS_DIR": str(sdir),
            "MOCK_CAPTURE_FILE": str(capture_file),
            "ULTRATERM_UI_TRANSCRIPT_FILE": str(ui_file),
            "ULTRATERM_UI_SESSION_ID": ui_id,
        })

        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 110, 0, 0))
        proc = sp.Popen(
            [BIN, "--provider", "agy", "--model", "gemini-4-neon", "--effort", "high", "--cwd", tmp],
            stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True,
        )
        os.close(slave)
        try:
            _ = read_pty(master, 0.5)
            # Bracketed paste of dragged screenshot + caption, then Enter
            paste = f"\x1b[200~'{img_path}'  check ultrabot\x1b[201~\r".encode("utf-8")
            os.write(master, paste)
            # Wait until live todo add / Running bash appears on screen, THEN type mid-turn steering!
            pre = read_until(master, "Running while")
            os.write(master, b"also check logs\r")
            pre += read_until(master, "also check logs") + read_pty(master, 0.5)
            (Path(tmp) / "typed").touch()
            out = pre + read_until(master, "nested_code verified") + read_pty(master, 1.0)
            plain = strip_ansi(out)
            os.write(master, b"\x0f")
            ctrl_o_out = read_pty(master, 0.6)
            plain_ctrl_o = strip_ansi(ctrl_o_out)
            raw_all = out + ctrl_o_out
            os.write(master, b"/quit\r")
            _ = read_pty(master, 0.4)
            proc.wait(timeout=5)
        finally:
            try: os.close(master)
            except OSError: pass
            if proc.poll() is None: proc.terminate()

        assert capture_file.is_file(), f"Mock AGY never captured prompt!\n{plain}"
        cap = json.loads(capture_file.read_text())

        # 1. Verify multimodal image reached AGY ACP prompt[]!
        img_parts = [b for b in cap["prompt_blocks"] if b.get("type") == "image"]
        assert len(img_parts) == 1, f"Expected 1 multimodal image block in AGY prompt, got: {cap['prompt_blocks']}"
        assert img_parts[0]["mimeType"] == "image/png"
        assert base64.b64decode(img_parts[0]["data"]) == TINY_PNG

        # 2. Verify mid-turn steering arrived inside AGY MCP tool result!
        exp_text = cap["r_exp"]["result"]["content"][0]["text"]
        fail_text = cap["r_fail"]["result"]["content"][0]["text"]
        assert "also check logs" in exp_text or "also check logs" in fail_text, (
            f"Mid-turn steering not delivered to AGY MCP tool result!\nexp={exp_text!r}\nfail={fail_text!r}"
        )

        # 3. Verify TUI rendered image badge, live & collapsed tool bursts, Ctrl+O expand, unified truecolor Markdown (ZERO 36m cyan), and reply!
        assert "[image: Screenshot 2026-12-20 at 10.36.43" in plain, f"Missing image badge:\n{plain}"
        assert "Running todo add" in plain, f"Missing live AGY todo add indicator:\n{plain}"
        # The message sent meanwhile is on screen at once, so the steps after it form their own group.
        assert "3 steps · 1 failed · 2 commands" in plain and "Steering" not in plain, f"Missing collapsed burst summary:\n{plain}"
        assert "boom_err" in plain, f"Missing failed command error snippet:\n{plain}"
        assert "Saw your image and completed all steps:" in plain, f"Missing final reply:\n{plain}"
        assert "Nested bullet with nested_code verified." in plain, f"Missing streamed nested bullet:\n{plain}"
        assert "\x1b[36m" not in raw_all, f"BUG: garish ANSI 36m cyan leaked into truecolor Markdown!\n{raw_all!r}"
        assert plain_ctrl_o.count("Saw your image and completed all steps:") == 1, (
            f"BUG: Duplicate AGY reply in Ctrl+O replay! count={plain_ctrl_o.count('Saw your image and completed all steps:')}\n{plain_ctrl_o}"
        )
        assert "▾" in plain_ctrl_o and "Ctrl+O to collapse" in plain_ctrl_o and "todo done" in plain_ctrl_o, (
            f"Ctrl+O did not expand collapsed burst!\n{plain_ctrl_o}"
        )

        # 4. Verify UltraTerm UI Mode JSONL has PAIRED assistant toolCall + toolResult rows for EVERY AGY MCP tool!
        rows = [json.loads(line) for line in ui_file.read_text().splitlines() if line.strip()]
        tool_calls = []
        tool_results = []
        for r in rows:
            if r.get("type") != "message":
                continue
            m = r["message"]
            if m.get("role") == "assistant" and isinstance(m.get("content"), list):
                for b in m["content"]:
                    if b.get("type") == "toolCall":
                        tool_calls.append((b["id"], b["name"]))
            elif m.get("role") == "toolResult":
                tool_results.append((m["toolCallId"], m["toolName"], m.get("isError")))
        assert len(tool_calls) == 4, f"Expected 4 paired toolCalls in UI transcript, got {tool_calls}"
        assert len(tool_results) == 4, f"Expected 4 paired toolResults in UI transcript, got {tool_results}"
        assert [x[0] for x in tool_calls] == [x[0] for x in tool_results], "toolCall IDs mismatch toolResult IDs!"
        assert any(x[2] is True for x in tool_results), f"Expected isError=True toolResult, got {tool_results}"

    print("PASS 2/3: AGY drag-and-drop PNG (U+202F), live tool tree + TODO + error snippet, mid-turn steering delivery, and 4/4 paired UI transcript toolCall+toolResult")


def test_anthropic_multimodal_image_payload():
    """Verify Anthropic provider sends base64 source image block when user drags/drops a PNG."""
    captured = {}

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            captured["body"] = json.loads(self.rfile.read(int(self.headers["Content-Length"])).decode())
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for ev in [
                {"type": "message_start", "message": {"usage": {"input_tokens": 100}}},
                {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": "PNG received."}},
                {"type": "message_delta", "usage": {"output_tokens": 10}},
                {"type": "message_stop"},
            ]:
                self.wfile.write(f"data: {json.dumps(ev)}\n\n".encode())
                self.wfile.flush()

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        with tempfile.TemporaryDirectory() as tmp:
            img = Path(tmp) / "shot.png"
            img.write_bytes(TINY_PNG)
            tpath = Path(tmp) / "sess" / "transcript.json"
            env = os.environ.copy()
            env["ANTHROPIC_API_KEY"] = "test-key"
            res = sp.run(
                [BIN, "--provider", "anthropic", "--model", "claude-sonnet-5-6",
                 "--base-url", f"http://127.0.0.1:{srv.server_port}",
                 "--session", str(tpath), "-p", f"'{img}' describe this"],
                capture_output=True, text=True, env=env, check=True,
            )
            assert "PNG received." in res.stdout
            user_blocks = captured["body"]["messages"][0]["content"]
            img_b = [b for b in user_blocks if b.get("type") == "image"]
            assert len(img_b) == 1, f"Missing Anthropic image block: {user_blocks}"
            assert img_b[0]["source"]["type"] == "base64"
            assert img_b[0]["source"]["media_type"] == "image/png"
            assert base64.b64decode(img_b[0]["source"]["data"]) == TINY_PNG
            # Transcript on disk must stay compact (path only, no base64!) and version:1
            saved = json.loads(tpath.read_text())
            assert saved["version"] == 1
            saved_img = [b for b in saved["messages"][0]["content"] if b.get("type") == "image"]
            assert len(saved_img) == 1 and saved_img[0]["path"] == str(img) and "data" not in saved_img[0]
    finally:
        srv.shutdown()
    print("PASS 3/3: Anthropic multimodal base64 delivery + compact version:1 transcript on disk")



def test_astra_audit_regressions():
    """Verify every single bug caught in GPT-6.3 Astra's adversarial audit is fixed."""
    # 1. --session meta.json must not clobber itself; HTTP 400 marks turnState=error + errorMessage; non-TUI usage persists on resume
    state = {"mode": "ok"}

    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])).decode())
            if state["mode"] == "400":
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"error":{"message":"bad req"}}')
                return
            if state["mode"] == "slow_tool":
                time.sleep(0.8)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                for ev in [
                    {"type": "message_start", "message": {"usage": {"input_tokens": 50}}},
                    {"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "t1", "name": "todo", "input": {"op": "add", "task": "SHOULD NOT RUN"}}},
                    {"type": "message_delta", "usage": {"output_tokens": 10}},
                    {"type": "message_stop"},
                ]:
                    self.wfile.write(f"data: {json.dumps(ev)}\n\n".encode())
                    self.wfile.flush()
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for ev in [
                {"type": "message_start", "message": {"usage": {"input_tokens": 123}}},
                {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": "OK_REPLY"}},
                {"type": "message_delta", "usage": {"output_tokens": 45}},
                {"type": "message_stop"},
            ]:
                self.wfile.write(f"data: {json.dumps(ev)}\n\n".encode())
                self.wfile.flush()

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    try:
        with tempfile.TemporaryDirectory() as tmp:
            env = os.environ.copy()
            env["ANTHROPIC_API_KEY"] = "test-key"
            base = f"http://127.0.0.1:{srv.server_port}"

            # A. --session /tmp/.../meta.json keeps valid transcript (never overwritten with meta object)
            mfile = Path(tmp) / "meta.json"
            r = sp.run([BIN, "--provider", "anthropic", "--model", "claude-sonnet-5-6", "--base-url", base,
                        "--session", str(mfile), "-p", "hi"], capture_output=True, text=True, env=env, check=True)
            mdoc = json.loads(mfile.read_text())
            assert mdoc.get("version") == 1 and isinstance(mdoc.get("messages"), list) and "turnState" not in mdoc

            # B. Dedicated session: non-TUI writes real usage to meta.json, and HTTP 400 sets turnState=error
            sdir = Path(tmp) / "sessions"
            sid = str(uuid.uuid4())
            env["GAUSS_SESSIONS_DIR"] = str(sdir)
            r = sp.run([BIN, "--provider", "anthropic", "--model", "claude-sonnet-5-6", "--base-url", base,
                        "--session-id", sid, "-p", "hi"], capture_output=True, text=True, env=env, check=True)
            meta = json.loads((sdir / sid / "meta.json").read_text())
            assert meta["turnState"] == "idle" and meta["usage"]["input"] == 123 and meta["usage"]["output"] == 45, meta

            state["mode"] = "400"
            r400 = sp.run([BIN, "--provider", "anthropic", "--model", "claude-sonnet-5-6", "--base-url", base,
                           "--session-id", sid, "-p", "trigger 400"], capture_output=True, text=True, env=env)
            assert r400.returncode != 0
            meta400 = json.loads((sdir / sid / "meta.json").read_text())
            assert meta400["turnState"] == "error" and meta400.get("errorMessage"), meta400
            # Resumed usage was preserved (not zeroed!)
            assert meta400["usage"]["input"] == 123 and meta400["usage"]["output"] == 45, meta400

            # C. Bare /abs/image.png + bracketed alpha\tbeta + Ctrl-C before returned tool executes!
            state["mode"] = "ok"
            img = Path(tmp) / "bare.png"
            img.write_bytes(TINY_PNG)
            sid2 = str(uuid.uuid4())
            penv = env.copy()
            penv.update({"TERM": "xterm-256color", "COLORTERM": "truecolor"})
            master, slave = pty.openpty()
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 28, 100, 0, 0))
            proc = sp.Popen([BIN, "--provider", "anthropic", "--model", "claude-sonnet-5-6", "--base-url", base,
                             "--session-id", sid2, "--cwd", tmp],
                            stdin=slave, stdout=slave, stderr=slave, env=penv, close_fds=True)
            os.close(slave)
            try:
                _ = read_pty(master, 0.5)
                # Bare /abs/bare.png describe -> must NOT say Unknown command
                os.write(master, f"{img} describe\r".encode())
                p_bare = strip_ansi(read_pty(master, 0.9))
                assert "Unknown command" not in p_bare and "OK_REPLY" in p_bare, p_bare
                # Bracketed paste alpha\tbeta -> must become "alpha beta", not "alphabeta"
                os.write(master, b"\x1b[200~alpha\tbeta\x1b[201~\r")
                p_tab = strip_ansi(read_pty(master, 0.9))
                assert "alpha beta" in p_tab and "alphabeta" not in p_tab, p_tab
                # Ctrl-C during slow HTTP completion -> returned todo tool MUST NOT execute!
                state["mode"] = "slow_tool"
                os.write(master, b"cancel me\r")
                time.sleep(0.25)
                os.write(master, b"\x03")
                _ = read_pty(master, 1.2)
                os.write(master, b"/quit\r")
                _ = read_pty(master, 0.4)
                proc.wait(timeout=5)
            finally:
                try: os.close(master)
                except OSError: pass
                if proc.poll() is None: proc.terminate()

            t2 = json.loads((sdir / sid2 / "transcript.json").read_text())
            assert t2["todos"] == [], f"Tool mutated TODO after Ctrl-C cancel! todos={t2['todos']}"
            m2 = json.loads((sdir / sid2 / "meta.json").read_text())
            assert m2["turnState"] == "aborted", f"Expected aborted meta.json, got {m2}"
    finally:
        srv.shutdown()
    print("PASS 4/4: Astra audit regressions (meta collision guard, non-TUI usage+error, bare /image.png, bracketed tab, Ctrl-C pre-tool cancel)")

if __name__ == "__main__":
    test_coordinator_contracts_tmux()
    test_agy_live_tools_steering_images_and_ui_transcript()
    test_anthropic_multimodal_image_payload()
    test_astra_audit_regressions()
    print("\nALL 4 V2.1.3 PARITY SUITES PASSED!")
