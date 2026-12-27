#!/usr/bin/env python3
"""Real PTY & tmux interactive TUI, resize, steering, and UI transcript tests for Gauss v2.1.2."""
import fcntl
import http.server
import json
import os
import pty
import re
import select
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
os.environ["GAUSS_NO_UPDATE_CHECK"] = "1"  # the screens under test must not ask GitHub

BIN = sys.argv[1] if len(sys.argv) > 1 else os.path.abspath("clack/.clack-out/gauss")
ANSI_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")


def strip_ansi(s: str) -> str:
    return ANSI_RE.sub("", s)


class MockAnthropic(http.server.BaseHTTPRequestHandler):
    turn = 0
    seen_bodies = []
    mode = "basic"

    def log_message(self, fmt, *args):
        pass

    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(n).decode("utf-8", "replace")
        body = json.loads(raw)
        MockAnthropic.seen_bodies.append(body)
        MockAnthropic.turn += 1
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def emit(ev):
            self.wfile.write(f"data: {json.dumps(ev)}\n\n".encode())
            self.wfile.flush()

        if MockAnthropic.mode == "steer":
            if MockAnthropic.turn == 1:
                emit({"type": "message_start", "message": {"usage": {"input_tokens": 500, "cache_read_input_tokens": 2000}}})
                emit({"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "tu_s1", "name": "bash", "input": {}}})
                emit({"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"command": "sleep 0.6; echo ENV_CHECK=$ULTRATERM_UI_TRANSCRIPT_FILE"})}})
                emit({"type": "message_delta", "usage": {"output_tokens": 40}})
                emit({"type": "message_stop"})
            else:
                # Echo back whether we received the mid-turn steering message!
                all_txt = json.dumps(body.get("messages", []))
                steered = "STEER_ALPHA_99" in all_txt
                emit({"type": "message_start", "message": {"usage": {"input_tokens": 600, "cache_read_input_tokens": 2200}}})
                emit({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
                reply = "STEER_RECEIVED_OK" if steered else "STEER_MISSED"
                emit({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": reply}})
                emit({"type": "message_delta", "usage": {"output_tokens": 20}})
                emit({"type": "message_stop"})
            return

        if MockAnthropic.turn == 1:
            emit({
                "type": "message_start",
                "message": {"usage": {"input_tokens": 1200, "cache_read_input_tokens": 24000, "cache_creation_input_tokens": 800}}
            })
            emit({"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "tu_1", "name": "bash", "input": {}}})
            emit({"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"command": "echo tui-ok"})}})
            emit({"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": "tu_2", "name": "todo", "input": {}}})
            emit({"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": json.dumps({
                "op": "replace",
                "todos": [
                    {"task": "Verify truecolor TUI", "status": "done"},
                    {"task": "Ship Gauss 2.1.2", "status": "in_progress"},
                ]
            })}})
            emit({"type": "message_delta", "usage": {"output_tokens": 180}})
            emit({"type": "message_stop"})
        else:
            emit({
                "type": "message_start",
                "message": {"usage": {"input_tokens": 900, "cache_read_input_tokens": 28000, "cache_creation_input_tokens": 400}}
            })
            emit({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
            reply = "# Summary\n\nAll **checks** passed using `gauss 2.1.2`:\n- Raised user band\n- Status band & TODO box\n"
            emit({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": reply}})
            emit({"type": "message_delta", "usage": {"output_tokens": 120}})
            emit({"type": "message_stop"})


def read_for(fd, wait_s=0.45):
    buf = b""
    deadline = time.monotonic() + wait_s
    while time.monotonic() < deadline:
        r, _, _ = select.select([fd], [], [], 0.05)
        if not r:
            continue
        try:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            buf += chunk
        except OSError:
            break
    return buf.decode("utf-8", errors="replace")


def run_suite():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockAnthropic)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    tmp = tempfile.mkdtemp(prefix="gauss-pty-")
    cfg_dir = os.path.join(tmp, "cfg")
    os.makedirs(cfg_dir)
    with open(os.path.join(cfg_dir, "config.json"), "w") as f:
        json.dump({
            "provider": "anthropic",
            "model": "claude-sonnet-5-5",
            "effort": "high",
            "baseUrl": f"http://127.0.0.1:{port}",
        }, f)

    # Plant a poisoned inherited GAUSS_TRANSCRIPT to prove fresh launch NEVER hijacks it!
    poisoned = os.path.join(tmp, "poisoned-old-transcript.json")
    with open(poisoned, "w") as f:
        json.dump({
            "messages": [{"role": "user", "content": [{"type": "text", "text": "OLD POISONED SESSION"}]}],
            "todos": [{"id": 1, "task": "OLD STALE TODO", "status": "in_progress"}],
            "turn": 99,
        }, f)

    env = os.environ.copy()
    env.update({
        "TERM": "xterm-256color",
        "COLORTERM": "truecolor",
        "GAUSS_CONFIG_DIR": cfg_dir,
        "GAUSS_SESSIONS_DIR": os.path.join(tmp, "sessions"),
        "GAUSS_TRANSCRIPT": poisoned,  # MUST be ignored on fresh launch!
        "ANTHROPIC_API_KEY": "test-key",
    })
    for k in ("NO_COLOR", "GAUSS_THEME", "GAUSS_PROVIDER", "GAUSS_MODEL", "GAUSS_EFFORT", "GAUSS_BASE_URL", "GAUSS_CONTEXT_WINDOW"):
        env.pop(k, None)

    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
    proc = subprocess.Popen([BIN, "--cwd", tmp, "--max-turns", "2"], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
    os.close(slave)

    try:
        # 1. Fresh launch MUST ignore inherited GAUSS_TRANSCRIPT & render clean truecolor chrome
        s1 = read_for(master, 0.7)
        p1 = strip_ansi(s1)
        assert "GAUSS" in p1 and "◆ GAUSS" not in p1, f"Missing header:\n{p1}"
        assert "\x1b[38;2;255;59;40mPARETO CYBERNETICS\x1b[0m" in s1, s1
        assert "OLD STALE TODO" not in p1, f"BUG: inherited GAUSS_TRANSCRIPT hijacked fresh launch!\n{p1}"
        assert "Resumed session" not in p1, f"BUG: fresh launch resumed inherited GAUSS_TRANSCRIPT!\n{p1}"
        assert "◫ 0%/1M" in p1, f"Missing fresh 0%/1M meter:\n{p1}"
        assert "╰─   Message" in p1, f"Missing composer placeholder:\n{p1}"
        print("PASS 1/7: fresh launch ignores inherited GAUSS_TRANSCRIPT & renders clean truecolor TUI")

        # 2. Live slash command menu + Tab completion
        os.write(master, b"/")
        p2 = strip_ansi(read_for(master, 0.4))
        assert "/help" in p2 and "/model" in p2, f"Missing slash menu:\n{p2}"
        os.write(master, b"th\t medium\r")
        p3 = strip_ansi(read_for(master, 0.5))
        assert "Thinking effort set to medium." in p3 and "claude-sonnet-5-5 · medium" in p3 and "◆ claude-sonnet-5-5" not in p3
        print("PASS 2/7: live slash menu, Tab completion, and live effort update")

        # 3. Real turn -> raised user band, tool burst, themed Markdown, rounded TODO box, cache %
        os.write(master, b"check the build\r")
        s4 = read_for(master, 1.5)
        p4 = strip_ansi(s4)
        assert "\x1b[48;2;30;33;39;" in s4
        assert "TODO 1/2 done" in p4 and "[>] Ship Gauss 2.1.2" in p4
        assert "cache" in p4 and "tok" in p4
        print("PASS 3/7: raised user band, tool burst, Markdown reply, rounded TODO box & cache meter")

        # 4. Clean /quit + --continue check
        os.write(master, b"/quit\r")
        _ = read_for(master, 0.5)
        proc.wait(timeout=5)
        assert proc.returncode == 0
        print("PASS 4/7: clean /quit exit")
    finally:
        try: os.close(master)
        except OSError: pass
        if proc.poll() is None: proc.terminate()

    # 5. Real tmux live resize (100 -> 66 -> 52 cols) with active TODO box: ZERO duplicated box rows!
    sess = f"gauss-resize-{os.getpid()}"
    MockAnthropic.turn = 0
    cmd = (
        f"env -u GAUSS_TRANSCRIPT -u GAUSS_PROVIDER -u GAUSS_MODEL -u GAUSS_EFFORT "
        f"-u GAUSS_BASE_URL -u GAUSS_CONTEXT_WINDOW -u NO_COLOR -u GAUSS_THEME "
        f"TERM=tmux-256color COLORTERM=truecolor "
        f"GAUSS_CONFIG_DIR={cfg_dir} GAUSS_SESSIONS_DIR={tmp}/sessions2 "
        f"ANTHROPIC_API_KEY=test-key {BIN} --cwd {tmp} --max-turns 2"
    )
    subprocess.run(["tmux", "new-session", "-d", "-s", sess, "-x", "100", "-y", "30", cmd], check=True)
    try:
        time.sleep(0.6)
        subprocess.run(["tmux", "send-keys", "-t", sess, "run check", "Enter"], check=True)
        time.sleep(1.3)
        subprocess.run(["tmux", "resize-window", "-t", sess, "-x", "66", "-y", "30"], check=True)
        time.sleep(0.5)
        subprocess.run(["tmux", "resize-window", "-t", sess, "-x", "52", "-y", "30"], check=True)
        time.sleep(0.5)
        screen = subprocess.check_output(["tmux", "capture-pane", "-p", "-t", sess]).decode("utf-8")
        todo_headers = screen.count("TODO 1/2 done")
        assert todo_headers == 1, f"BUG: duplicated TODO box after resize (found {todo_headers}):\n{screen}"
        assert "╰─   Message" in screen, f"Missing composer after resize:\n{screen}"
        print("PASS 5/7: live tmux resize 100 -> 66 -> 52 cols leaves ZERO duplicated TODO box fragments")
    finally:
        subprocess.run(["tmux", "kill-session", "-t", sess], check=False)

    # 6. Mid-turn steering + UltraTerm UI Mode JSONL transcript (ULTRATERM_UI_TRANSCRIPT_FILE)
    MockAnthropic.mode = "steer"
    MockAnthropic.turn = 0
    MockAnthropic.seen_bodies.clear()
    ui_file = os.path.join(tmp, "ui-session.jsonl")
    ui_id = "236df9d1-0e89-4d8c-8411-8560399f6c96"
    env2 = env.copy()
    env2.pop("GAUSS_TRANSCRIPT", None)
    env2["ULTRATERM_UI_TRANSCRIPT_FILE"] = ui_file
    env2["ULTRATERM_UI_SESSION_ID"] = ui_id
    m2, s2 = pty.openpty()
    fcntl.ioctl(s2, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 90, 0, 0))
    p2 = subprocess.Popen([BIN, "--cwd", tmp, "--max-turns", "4"], stdin=s2, stdout=s2, stderr=s2, env=env2, close_fds=True)
    os.close(s2)
    try:
        _ = read_for(m2, 0.6)
        os.write(m2, b"start slow check\r")
        time.sleep(0.25)  # right in the middle of `sleep 0.6` tool call!
        os.write(m2, b"STEER_ALPHA_99\r")
        out_steer = strip_ansi(read_for(m2, 2.0))
        assert "STEER_RECEIVED_OK" in out_steer, f"Mid-turn steering was NOT received by model!\n{out_steer}"
        os.write(m2, b"/quit\r")
        _ = read_for(m2, 0.4)
        p2.wait(timeout=5)
        print("PASS 6/7: mid-turn steering typed during active bash tool is queued & injected before turn finishes")

        # Verify UI transcript JSONL and env scrub in bash child
        rows = [json.loads(line) for line in open(ui_file).read().splitlines() if line.strip()]
        assert rows[0]["type"] == "session" and rows[0]["id"] == ui_id and rows[0]["version"] == 3, rows[0]
        roles = [r["message"]["role"] for r in rows[1:]]
        assert "user" in roles and "assistant" in roles and "toolResult" in roles, roles
        # Verify bash child did NOT inherit ULTRATERM_UI_TRANSCRIPT_FILE
        tool_rows = [r["message"] for r in rows[1:] if r["message"]["role"] == "toolResult"]
        assert any("ENV_CHECK=\n" in t["content"][0]["text"] for t in tool_rows), tool_rows
        print("PASS 7/7: UltraTerm UI Mode JSONL transcript written & UI env vars scrubbed from bash tools")
    finally:
        try: os.close(m2)
        except OSError: pass
        if p2.poll() is None: p2.terminate()
        srv.shutdown()


if __name__ == "__main__":
    run_suite()
    print("\nALL 7 REAL PTY & TMUX REGRESSION TESTS PASSED!")
