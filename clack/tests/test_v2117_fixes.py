#!/usr/bin/env python3
"""Regression tests for Gauss v2.1.17 fixes:
1. bash tool detaches stdin from parent TTY (isatty(0) == False even when Gauss runs on a PTY) while keeping heredocs working.
2. bash_result uses smart 60/40 head+tail truncation so tail errors/tracebacks remain visible and full output is saved.
3. bash timeout reports actionable ceiling + detach hint and schema exposes timeout_s.
4. TUI burst summary marks retried passing commands as recovered, strips dangling quotes on multiline -c, and shows latest failures.
"""
import http.server
import json
import os
import pty
import re
import select
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
os.environ["GAUSS_NO_UPDATE_CHECK"] = "1"  # the screens under test must not ask GitHub
os.environ["GAUSS_CONFIG_DIR"] = "/nonexistent"  # nor may the lists and bans of whoever runs them count

BIN = Path(os.environ.get("GAUSS_BIN") or Path(__file__).resolve().parent.parent / ".clack-out" / "gauss")
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]")


def strip_ansi(s: str) -> str:
    return ANSI_RE.sub("", s)


def make_anthropic_tool_sse(tool_id: str, name: str, args: dict) -> bytes:
    events = [
        ("message_start", {"type": "message_start", "message": {"usage": {"input_tokens": 20}}}),
        ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": tool_id, "name": name, "input": {}}}),
        ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": json.dumps(args)}}),
        ("content_block_stop", {"type": "content_block_stop", "index": 0}),
        ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 12}}),
        ("message_stop", {"type": "message_stop"}),
    ]
    return "".join(f"event: {ev}\ndata: {json.dumps(pl)}\n\n" for ev, pl in events).encode()


def make_anthropic_text_sse(text: str) -> bytes:
    events = [
        ("message_start", {"type": "message_start", "message": {"usage": {"input_tokens": 25}}}),
        ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
        ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}}),
        ("content_block_stop", {"type": "content_block_stop", "index": 0}),
        ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 8}}),
        ("message_stop", {"type": "message_stop"}),
    ]
    return "".join(f"event: {ev}\ndata: {json.dumps(pl)}\n\n" for ev, pl in events).encode()


class MockAnthropicServer:
    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []
        self.idx = 0
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode())
                parent.requests.append(body)
                i = parent.idx
                parent.idx += 1
                payload = parent.responses[i] if i < len(parent.responses) else make_anthropic_text_sse("done")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        class ReuseTCPServer(socketserver.TCPServer):
            allow_reuse_address = True

        self.srv = ReuseTCPServer(("127.0.0.1", 0), Handler)
        self.port = self.srv.server_address[1]
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.port}"

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


def extract_tool_results(req_body: dict) -> list[str]:
    out = []
    for msg in req_body.get("messages", []):
        if msg.get("role") == "user" and isinstance(msg.get("content"), list):
            for part in msg["content"]:
                if isinstance(part, dict) and part.get("type") == "tool_result":
                    out.append(str(part.get("content", "")))
    return out


def test_pty_tty_detach_head_tail_timeout_and_recovery():
    big_cmd = (
        "python3 -c '\n"
        "import sys\n"
        "print(\"HEAD_MARKER_2117\")\n"
        "for i in range(500):\n"
        "    print(f\"cargo:rerun-if-changed=../resources/item_{i:04d}/errors.js\")\n"
        "print(\"TAIL_ERROR_2117: fatal build failure\")\n"
        "sys.exit(101)\n"
        "'"
    )
    responses = [
        # 1. TTY check + heredoc check (runs inside a real PTY!)
        make_anthropic_tool_sse("t1", "bash", {"command": """python3 -c 'import sys; print("ISATTY:", sys.stdin.isatty())'
python3 - <<'PY'
import os
print('HEREDOC_OK')
try: fd = os.open('/dev/tty', os.O_WRONLY)
except OSError: print('NO_CTTY')
else: os.write(fd, b'OUT_OF_BAND')
print('EXTRA_TTY:', any(os.isatty(i) for i in range(3, 128)))
PY"""}),
        # 2. >20KB output failing command with error at tail
        make_anthropic_tool_sse("t2", "bash", {"command": big_cmd}),
        # 3. Timeout command
        make_anthropic_tool_sse("t3", "bash", {"command": "sleep 2", "timeout_ms": 150}),
        # 4. Failing multiline python3 -c followed by passing multiline python3 -c (tests recovery + dangling quote strip)
        make_anthropic_tool_sse("t4", "bash", {"command": "python3 -c '\nprint(1\n'"}),
        make_anthropic_tool_sse("t5", "bash", {"command": "python3 -c '\nprint(1)\n'"}),
        # 5. Final reply
        make_anthropic_text_sse("ALL_V2117_DONE"),
    ]
    srv = MockAnthropicServer(responses)
    try:
        with tempfile.TemporaryDirectory(prefix="gauss-v2117-") as td:
            session_path = os.path.join(td, "20261221034500-abcd1234", "transcript.json")
            env = os.environ.copy()
            env.update({
                "ANTHROPIC_API_KEY": "test-key",
                "GAUSS_BASE_URL": srv.url,
                "GAUSS_NO_UPDATE_CHECK": "1",
                "TERM": "xterm-256color",
            })
            # Run interactive Gauss in a REAL PTY to prove stdin is a TTY for Gauss,
            # yet bash tool calls see isatty(0) == False!
            master_fd, slave_fd = pty.openpty()
            proc = subprocess.Popen(
                # openpty alone does not assign a controlling terminal. Give Gauss
                # one, plus a second inheritable descriptor to the same device.
                [sys.executable, "-c", "import fcntl,os,sys,termios; fcntl.ioctl(0,termios.TIOCSCTTY,0); os.dup2(0,37); os.execv(sys.argv[1],sys.argv[1:])",
                 str(BIN), "--provider", "anthropic", "--model", "test-model", "--cwd", td, "--session", session_path],
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=slave_fd,
                env=env,
                close_fds=True, start_new_session=True,
            )
            os.close(slave_fd)
            buf = b""
            sent_prompt = False
            sent_quit = False
            deadline = time.monotonic() + 30.0
            try:
                while time.monotonic() < deadline:
                    r, _, _ = select.select([master_fd], [], [], 0.1)
                    if r:
                        try:
                            chunk = os.read(master_fd, 8192)
                            if not chunk:
                                break
                            buf += chunk
                        except OSError:
                            break
                    plain = strip_ansi(buf.decode("utf-8", errors="replace"))
                    if not sent_prompt and "Message" in plain:
                        os.write(master_fd, b"run v2117 checks\r")
                        sent_prompt = True
                    if sent_prompt and not sent_quit and "ALL_V2117_DONE" in plain:
                        time.sleep(0.25)
                        os.write(master_fd, b"/quit\r")
                        sent_quit = True
                    if proc.poll() is not None:
                        break
            finally:
                os.close(master_fd)
                if proc.poll() is None:
                    proc.terminate()
                proc.wait(timeout=5)

            assert len(srv.requests) >= 6, f"Expected >=6 API calls, got {len(srv.requests)}"

            # Verify bash schema exposes timeout_s
            tools_by_name = {t["name"]: t for t in srv.requests[0].get("tools", [])}
            bash_props = tools_by_name["bash"]["input_schema"]["properties"]
            assert "timeout_s" in bash_props and "timeout_ms" in bash_props, f"Missing timeout_s in schema: {bash_props}"

            results = extract_tool_results(srv.requests[-1])
            assert len(results) >= 5, f"Expected >=5 tool results, got {len(results)}"

            # 1. TTY detached + heredoc preserved
            assert "ISATTY: False" in results[0], f"Bash leaked parent PTY stdin! Got: {results[0]!r}"
            assert "NO_CTTY" in results[0] and "EXTRA_TTY: False" in results[0], results[0]
            assert b"OUT_OF_BAND" not in buf
            assert "HEREDOC_OK" in results[0], f"Heredoc broke! Got: {results[0]!r}"

            # 2. Smart head+tail truncation preserved both ends + saved file
            assert "HEAD_MARKER_2117" in results[1], f"Missing head in truncated output: {results[1][:300]!r}"
            assert "bytes omitted; full output saved to " in results[1], f"Missing omission marker: {results[1][9400:9900]!r}"
            assert "TAIL_ERROR_2117: fatal build failure" in results[1], f"Missing tail error in truncated output! Tail: {results[1][-400:]!r}"

            # 3. Actionable timeout diagnostics
            assert "process timeout exceeded" in results[2], f"Missing timeout message: {results[2]!r}"
            assert "[timeout 1s · killed; raise timeout_s (max 600s)" in results[2], f"Missing timeout hint: {results[2]!r}"

            # 4. TUI burst display: recovered python3 -c is NOT shown as failed, no dangling quote
            plain = strip_ansi(buf.decode("utf-8", errors="replace"))
            assert "ALL_V2117_DONE" in plain, f"Missing final reply in PTY output:\n{plain[-1200:]}"
            assert "python3 -c ' (" not in plain, f"Dangling quote remained in TUI output:\n{plain[-1200:]}"
            # t2 (big_cmd) + t3 (sleep 2) failed, while t4 (python3 -c) was recovered by t5 (python3 -c)!
            # Wait: t2 ALSO starts with python3 -c! So t2 and t4 BOTH share commandKey "bash:python3 -c" and were recovered by t5,
            # leaving ONLY t3 ("sleep 2") unrecovered (1 failed)!
            assert "5 steps · 1 failed" in plain, f"Expected recovered python3 -c leaving 1 failed in PTY output:\n{plain[-1500:]}"
            assert "sleep 2" in plain and "process timeout exceeded" in plain, f"Expected timeout snippet for sleep 2:\n{plain[-1500:]}"

            print("PASS test_pty_tty_detach_head_tail_timeout_and_recovery")
    finally:
        srv.close()


if __name__ == "__main__":
    test_pty_tty_detach_head_tail_timeout_and_recovery()
    print("ALL v2.1.17 TESTS PASSED")
