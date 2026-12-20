#!/usr/bin/env python3
"""Real PTY interactive TUI & CLI parity test for native Clack Gauss v2.1.0."""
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

BIN = sys.argv[1] if len(sys.argv) > 1 else os.path.abspath("clack/.clack-out/gauss")
ANSI_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")


def strip_ansi(s: str) -> str:
    return ANSI_RE.sub("", s)


class MockAnthropic(http.server.BaseHTTPRequestHandler):
    turn = 0

    def log_message(self, fmt, *args):
        pass

    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        _ = self.rfile.read(n)
        MockAnthropic.turn += 1
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def emit(ev):
            self.wfile.write(f"data: {json.dumps(ev)}\n\n".encode())
            self.wfile.flush()

        if MockAnthropic.turn == 1:
            emit({
                "type": "message_start",
                "message": {"usage": {"input_tokens": 1200, "cache_read_input_tokens": 24000, "cache_creation_input_tokens": 800}}
            })
            emit({
                "type": "content_block_start",
                "index": 0,
                "content_block": {"type": "tool_use", "id": "tu_1", "name": "bash", "input": {}}
            })
            emit({
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "input_json_delta", "partial_json": json.dumps({"command": "echo tui-ok"})}
            })
            emit({
                "type": "content_block_start",
                "index": 1,
                "content_block": {"type": "tool_use", "id": "tu_2", "name": "todo", "input": {}}
            })
            emit({
                "type": "content_block_delta",
                "index": 1,
                "delta": {
                    "type": "input_json_delta",
                    "partial_json": json.dumps({
                        "op": "replace",
                        "todos": [
                            {"task": "Verify truecolor TUI", "status": "done"},
                            {"task": "Ship Gauss 2.1.0", "status": "in_progress"},
                        ]
                    })
                }
            })
            emit({"type": "message_delta", "usage": {"output_tokens": 180}})
            emit({"type": "message_stop"})
        else:
            emit({
                "type": "message_start",
                "message": {"usage": {"input_tokens": 900, "cache_read_input_tokens": 28000, "cache_creation_input_tokens": 400}}
            })
            emit({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
            reply = "# Summary\n\nAll **checks** passed using `gauss 2.1.0`:\n- Raised user band\n- Status band & TODO box\n"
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


def test_pty_tui():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockAnthropic)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()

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

    env = os.environ.copy()
    env.update({
        "TERM": "xterm-256color",
        "COLORTERM": "truecolor",
        "GAUSS_CONFIG_DIR": cfg_dir,
        "GAUSS_SESSIONS_DIR": os.path.join(tmp, "sessions"),
        "ANTHROPIC_API_KEY": "test-key",
    })
    for k in ("NO_COLOR", "GAUSS_THEME", "GAUSS_PROVIDER", "GAUSS_MODEL", "GAUSS_EFFORT", "GAUSS_BASE_URL", "GAUSS_TRANSCRIPT", "GAUSS_CONTEXT_WINDOW"):
        env.pop(k, None)

    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
    proc = subprocess.Popen(
        [BIN, "--cwd", tmp, "--max-turns", "2"],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        close_fds=True,
    )
    os.close(slave)

    try:
        # 1. Initial paint: config.json loaded automatically -> header + band + composer!
        s1 = read_for(master, 0.7)
        p1 = strip_ansi(s1)
        assert "◆ GAUSS" in p1, f"Missing header:\n{p1}"
        assert "/ commands · /model · /context" in p1, f"Missing header hints:\n{p1}"
        assert "◆ claude-sonnet-5-5 · high" in p1, f"Missing status band:\n{p1}"
        assert "◫ 0%/1M" in p1, f"Missing context meter:\n{p1}"
        assert "╰─  Message" in p1, f"Missing composer placeholder:\n{p1}"
        assert "\x1b[38;2;167;179;195m" in s1, "Missing truecolor accent (#a7b3c3)"
        assert "\x1b[?2026h" in s1, "Missing synchronized output framing"
        print("PASS 1/5: initial truecolor header, status band, meter bar, and ╰─ Message composer (from config.json)")

        # 2. Live slash-command suggestions on typing "/" + Tab completion
        os.write(master, b"/")
        s2 = read_for(master, 0.4)
        p2 = strip_ansi(s2)
        assert "/help" in p2 and "/model" in p2 and "show commands and keys" in p2, f"Missing slash menu:\n{p2}"
        os.write(master, b"th\t medium\r")
        s3 = read_for(master, 0.5)
        p3 = strip_ansi(s3)
        assert "Thinking effort set to medium." in p3, f"Tab-completed /thinking failed:\n{p3}"
        assert "◆ claude-sonnet-5-5 · medium" in p3, f"Status band did not update to medium:\n{p3}"
        print("PASS 2/5: live slash command menu, Tab completion (/th -> /thinking), and live effort update")

        # 3. /context slash command
        os.write(master, b"/context\r")
        s4 = read_for(master, 0.45)
        p4 = strip_ansi(s4)
        assert "◇ Route: anthropic / claude-sonnet-5-5" in p4, f"Missing /context note:\n{p4}"
        print("PASS 3/5: /context renders muted ◇ session summary")

        # 4. Real prompt -> raised user band, tool burst, Markdown reply, rounded TODO box, cache % on band!
        os.write(master, b"check the build\r")
        s5 = read_for(master, 1.5)
        p5 = strip_ansi(s5)
        assert "\x1b[48;2;30;33;39;" in s5, "Missing dark raised user band (#1e2127)"
        assert "check the build" in p5, f"Missing user prompt:\n{p5}"
        assert "✓" in p5 and "echo tui-ok" in p5, f"Missing tool burst row:\n{p5}"
        assert "Summary" in p5 and "gauss 2.1.0" in p5, f"Missing Markdown reply:\n{p5}"
        assert "╭─ TODO (1/2)" in p5 and "✓ Verify truecolor TUI" in p5 and "▶ Ship Gauss 2.1.0" in p5, f"Missing rounded TODO box:\n{p5}"
        assert "cache" in p5 and "tok" in p5, f"Missing token/cache metrics on status band:\n{p5}"
        print("PASS 4/5: raised user band, tool burst, themed Markdown, rounded TODO box, and cache/tok band")

        # 5. Clean /quit exit
        os.write(master, b"/quit\r")
        _ = read_for(master, 0.5)
        proc.wait(timeout=5)
        assert proc.returncode == 0, f"Non-zero exit: {proc.returncode}"

        # 6. Verify --continue and -m provider/model shorthand
        p_cont = subprocess.run(
            [BIN, "--continue", "-m", "anthropic/claude-sonnet-5-5", "-p", "hi", "--json"],
            env=env, capture_output=True, text=True, timeout=10
        )
        assert p_cont.returncode == 0, p_cont.stderr
        res = json.loads(p_cont.stdout)
        assert "Summary" in res["text"], res
        print("PASS 5/5: clean /quit exit, --continue session resume, and -m provider/model shorthand")
    finally:
        try:
            os.close(master)
        except OSError:
            pass
        if proc.poll() is None:
            proc.terminate()
        srv.shutdown()


if __name__ == "__main__":
    test_pty_tui()
    print("\nALL PTY TUI & CLI PARITY CHECKS PASSED!")
