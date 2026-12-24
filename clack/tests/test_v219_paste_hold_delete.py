#!/usr/bin/env python3
"""Live PTY E2E tests for Gauss v2.1.9 condensed paste chips and 1.3s hold-delete clear."""
import fcntl
import json
import os
import pty
import re
import select
import shutil
import struct
import subprocess
import tempfile
import termios
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
os.environ["GAUSS_NO_UPDATE_CHECK"] = "1"  # the screens under test must not ask GitHub
os.environ["GAUSS_CONFIG_DIR"] = "/nonexistent"  # nor may the lists and bans of whoever runs them count

BIN = os.environ.get("GAUSS_BIN") or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".clack-out", "gauss")
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07")


def strip_ansi(s: str) -> str:
    return ANSI_RE.sub("", s)


def set_winsize(fd: int, rows: int, cols: int) -> None:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def read_pty(master: int, duration: float) -> str:
    end = time.monotonic() + duration
    chunks = []
    while time.monotonic() < end:
        rem = max(0.01, end - time.monotonic())
        r, _, _ = select.select([master], [], [], min(0.05, rem))
        if not r:
            continue
        try:
            data = os.read(master, 65536)
            if not data:
                break
            chunks.append(data.decode("utf-8", "replace"))
        except OSError:
            break
    return "".join(chunks)


def sse_reply(text: str) -> bytes:
    events = [
        {"type": "message_start", "message": {"usage": {"input_tokens": 10, "output_tokens": 0}}},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 5}},
        {"type": "message_stop"},
    ]
    return "".join(f"data: {json.dumps(e)}\n\n" for e in events).encode()


def start_mock_server():
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            ln = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(ln).decode())
            last = body["messages"][-1]["content"]
            if isinstance(last, list):
                txt = "".join(b.get("text", "") for b in last if isinstance(b, dict))
            else:
                txt = str(last)
            seen.append(txt)
            payload = sse_reply(f"ACK_{len(seen)}")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, seen


def main():
    srv, seen = start_mock_server()
    port = srv.server_address[1]
    tmp = tempfile.mkdtemp(prefix="gauss-v219-")
    master, slave = pty.openpty()
    set_winsize(master, 36, 110)
    env = dict(os.environ)
    env.update({
        "ANTHROPIC_API_KEY": "sk-test",
        "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{port}",
        "TERM": "xterm-256color",
        "COLORTERM": "truecolor",
        "XDG_DATA_HOME": tmp,
        "XDG_CONFIG_HOME": tmp,
        "HOME": tmp,
        "GAUSS_NO_UPDATE_CHECK": "1",
    })
    proc = subprocess.Popen(
        [BIN, "--provider", "anthropic", "--model", "claude-sonnet-4-5", "--base-url", f"http://127.0.0.1:{port}", "--cwd", tmp, "--no-persist"],
        stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True,
    )
    os.close(slave)
    try:
        _ = read_pty(master, 0.5)

        # 1. Condensed multi-line paste chip + atomic Backspace on chip #2 + expansion on submit
        os.write(master, b"check: \x1b[200~line one\nline two\nline three\nline four\x1b[201~")
        out1 = read_pty(master, 0.3)
        plain1 = strip_ansi(out1)
        assert "[paste #1 +4 lines]" in plain1, f"missing chip #1: {plain1!r}"
        assert "line two" not in plain1, f"raw multiline leaked into composer: {plain1!r}"

        os.write(master, b" \x1b[200~drop1\ndrop2\x1b[201~")
        out2 = read_pty(master, 0.25)
        assert "[paste #2 +2 lines]" in strip_ansi(out2), f"missing chip #2: {strip_ansi(out2)!r}"

        # Single Backspace deletes entire [paste #2 +2 lines] atomically
        os.write(master, b"\x7f")
        out3 = read_pty(master, 0.25)
        plain3 = strip_ansi(out3)
        assert "[paste #1 +4 lines]" in plain3 and "[paste #2 +2 lines]" not in plain3, f"chip #2 not atomically deleted: {plain3!r}"

        # Enter expands chip #1 to full 4-line text for provider AND user band
        os.write(master, b"\r")
        out4 = read_pty(master, 0.7)
        plain4 = strip_ansi(out4)
        assert "ACK_1" in plain4, f"missing ACK_1: {plain4!r}"
        assert len(seen) == 1, f"expected 1 request, got {len(seen)}"
        assert seen[0].strip() == "check: line one\nline two\nline three\nline four", f"wrong expanded text: {seen[0]!r}"
        for ln in ("line one", "line two", "line three", "line four"):
            assert ln in plain4, f"user band missing {ln}: {plain4!r}"
        print("PASS 1/6: condensed multi-line paste chip, atomic Backspace delete, full submit expansion")

        # 2. Large single-line paste (>400 chars) compresses to [paste #1 450 chars] and expands on submit
        big = "z" * 450
        os.write(master, f"\x1b[200~{big}\x1b[201~".encode())
        out5 = read_pty(master, 0.25)
        assert "[paste #1 450 chars]" in strip_ansi(out5), f"missing 450 chars chip: {strip_ansi(out5)!r}"
        os.write(master, b"\r")
        out6 = read_pty(master, 0.7)
        assert "ACK_2" in strip_ansi(out6)
        assert seen[1] == big, f"expected 450 z's, got len={len(seen[1])}"
        print("PASS 2/6: large single-line paste (>400 chars) condenses and expands cleanly")

        # 3. Hold Backspace >1.3s clears entire long buffer + paste chip
        os.write(master, ("prefix " + "x" * 60 + " \x1b[200~a\nb\nc\x1b[201~ tail").encode())
        out7 = read_pty(master, 0.25)
        assert "[paste #1 +3 lines]" in strip_ansi(out7)
        # Hold Backspace: 25 ticks * 60ms = 1.5s (> 1.3s threshold, gap 60ms <= 200ms)
        cleared_seen = False
        out8_parts = []
        for _ in range(28):
            os.write(master, b"\x7f")
            out8_parts.append(read_pty(master, 0.06))
        out8_parts.append(read_pty(master, 0.2))
        out8 = "".join(out8_parts)
        plain8 = strip_ansi(out8)
        assert "Message" in plain8, f"expected empty composer placeholder after 1.3s hold-delete: {plain8!r}"
        os.write(master, b"after clear\r")
        out9 = read_pty(master, 0.7)
        assert "ACK_3" in strip_ansi(out9)
        assert seen[2] == "after clear", f"hold-delete left stale input: {seen[2]!r}"
        print("PASS 3/6: holding Backspace >1.3s clears entire buffer + paste chips")

        # 4. Separated Backspace taps (>200ms apart) delete single chars without wiping
        os.write(master, b"abcdef")
        _ = read_pty(master, 0.15)
        for _ in range(3):
            time.sleep(0.34)
            os.write(master, b"\x7f")
        _ = read_pty(master, 0.15)
        os.write(master, b"\r")
        out10 = read_pty(master, 0.7)
        assert "ACK_4" in strip_ansi(out10)
        assert seen[3] == "abc", f"separated taps corrupted input: {seen[3]!r}"
        print("PASS 4/6: separated Backspace taps delete single chars cleanly")

        # 5. Unbracketed paste bursts (without ESC[200~) ALSO condense cleanly
        os.write(master, b"unb1\runb2\runb3")
        out_u1 = read_pty(master, 0.3)
        assert "[paste #1 +3 lines]" in strip_ansi(out_u1), f"unbracketed multiline failed: {strip_ansi(out_u1)!r}"
        os.write(master, b"\r")
        out_u2 = read_pty(master, 0.7)
        assert "ACK_5" in strip_ansi(out_u2)
        assert seen[4] == "unb1\nunb2\nunb3", f"unbracketed multiline expand wrong: {seen[4]!r}"

        big_unb = "q" * 460
        os.write(master, big_unb.encode())
        out_u3 = read_pty(master, 0.3)
        assert "[paste #1 460 chars]" in strip_ansi(out_u3), f"unbracketed 460 chars failed: {strip_ansi(out_u3)!r}"
        os.write(master, b"\r")
        out_u4 = read_pty(master, 0.7)
        assert "ACK_6" in strip_ansi(out_u4)
        assert seen[5] == big_unb
        print("PASS 5/6: unbracketed multi-line & >400-char paste bursts condense and expand cleanly")

        # 6. Medium inline single-line prompt (240 chars) wraps cleanly across multiple composer rows (no left cutoff)
        med = "START_MARKER " + ("word " * 42) + "END_MARKER"
        os.write(master, f"\x1b[200~{med}\x1b[201~".encode())
        out_m = read_pty(master, 0.3)
        plain_m = strip_ansi(out_m)
        assert "START_MARKER" in plain_m and "END_MARKER" in plain_m, f"wrapped composer clipped start or end: {plain_m!r}"
        os.write(master, b"\r")
        out_m2 = read_pty(master, 0.7)
        assert "ACK_7" in strip_ansi(out_m2)
        assert seen[6] == med
        print("PASS 6/6: multi-line wrapped composer keeps full inline prompt visible without horizontal clipping")

        os.write(master, b"/quit\r")
        _ = read_pty(master, 0.3)
        proc.wait(timeout=5)
        print("ALL V2.1.9 PASTE & HOLD-DELETE TESTS PASSED!")
    finally:
        try:
            proc.kill()
        except Exception:
            pass
        os.close(master)
        srv.shutdown()
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
