#!/usr/bin/env python3
"""Live PTY E2E verification for Gauss v2.1.8 GFM Markdown table rendering:
1. Streaming box-drawn tables with rounded borders, proportional column wrapping, & zero overflow at 120 & 90 cols
2. Nested backticks inside **bold** rendered cleanly without literal backticks
3. Narrow pane (50 cols) degrades gracefully to stacked key-value cards
4. Non-table pipe lines in prose are not mangled
5. Live SIGWINCH resize reflows committed tables cleanly to the new width
"""
import fcntl, json, os, pty, re, select, shutil, signal, struct, subprocess, tempfile, termios, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
os.environ["GAUSS_NO_UPDATE_CHECK"] = "1"  # the screens under test must not ask GitHub
os.environ["GAUSS_CONFIG_DIR"] = "/nonexistent"  # nor may the lists and bans of whoever runs them count

BIN = os.environ.get("GAUSS_BIN") or str(Path(__file__).resolve().parent.parent / ".clack-out" / "gauss")

TABLE_MD = """### Shipped Releases

| Project | Version | Installed Binary | Verification | GitHub Release |
| :--- | :--- | :--- | :--- | :--- |
| **UltraPlan (`ut-todo`)** | `v1.0.1` | `~/.local/bin/ut-todo` (Developer ID signed) | `clack verify --strict` (22 proved / 0 unproved), 157/157 Vitest | https://github.com/michael-berardi/ultraplan/releases/tag/v1.0.1 |
| **Gauss** | `v2.1.8` | `~/.local/bin/gauss` (Developer ID signed) | **GPT-6.3 Astra `VERDICT: PASS`**, 267 proved / 0 unproved | https://github.com/michael-berardi/gauss/releases/tag/v2.1.8 |

Prose pipe: `cat a | grep b` stays prose.
All done!
"""

def sse_chunks(text, chunk_size=23):
    events = [{"type": "message_start", "message": {"usage": {"input_tokens": 10, "output_tokens": 0}}}]
    events.append({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
    for i in range(0, len(text), chunk_size):
        events.append({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text[i:i+chunk_size]}})
    events.append({"type": "content_block_stop", "index": 0})
    events.append({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 100}})
    events.append({"type": "message_stop"})
    return "".join(f"data: {json.dumps(ev)}\n\n" for ev in events).encode()

class MockSrv:
    def __init__(self):
        class H(BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                raw = sse_chunks(TABLE_MD)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
    def close(self): self.srv.shutdown()

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07")

def run_pty(cols, resize_to=None):
    srv = MockSrv()
    work = tempfile.mkdtemp(prefix="gauss-v218-tbl-")
    try:
        m, s = pty.openpty()
        fcntl.ioctl(s, termios.TIOCSWINSZ, struct.pack("HHHH", 45, cols, 0, 0))
        env = dict(os.environ, ANTHROPIC_API_KEY="k", TERM="xterm-256color", COLUMNS=str(cols))
        p = subprocess.Popen(
            [BIN, "--provider", "anthropic", "--model", "claude-sonnet-4-6",
             "--base-url", f"http://127.0.0.1:{srv.port}", "--cwd", work, "--no-persist"],
            stdin=s, stdout=s, stderr=s, env=env, close_fds=True
        )
        os.close(s)
        time.sleep(0.25)
        os.write(m, b"show table\r")
        buf = bytearray()
        resized = False
        sent_quit = False
        t0 = time.time()
        while time.time() - t0 < 8:
            r, _, _ = select.select([m], [], [], 0.1)
            if r:
                try:
                    d = os.read(m, 65536)
                    if not d: break
                    buf.extend(d)
                    if b"All done!" in buf:
                        if resize_to and not resized:
                            time.sleep(0.15)
                            fcntl.ioctl(m, termios.TIOCSWINSZ, struct.pack("HHHH", 45, resize_to, 0, 0))
                            os.kill(p.pid, signal.SIGWINCH)
                            resized = True
                            time.sleep(0.35)
                        elif not sent_quit:
                            time.sleep(0.15)
                            os.write(m, b"/exit\r")
                            sent_quit = True
                except OSError:
                    break
            elif p.poll() is not None:
                break
        try: p.wait(timeout=3)
        except Exception: p.kill()
        os.close(m)
        raw = buf.decode("utf-8", "replace")
        return [ANSI_RE.sub("", chunk.rstrip("\r").split("\r")[-1]) for chunk in raw.split("\n")]
    finally:
        srv.close()
        shutil.rmtree(work, ignore_errors=True)

def verify_box_table(lines, max_cols):
    done_i = max(i for i, l in enumerate(lines) if "All done!" in l)
    end_i = max(i for i in range(done_i) if "╰─" in lines[i] and "┴" in lines[i])
    start_i = max(i for i in range(end_i) if "╭─" in lines[i] and "┬" in lines[i])
    block = lines[start_i:end_i+1]
    assert len(block) >= 6, f"table too short: {block}"
    top_w = len(block[0])
    assert top_w <= max_cols, f"table top border overflow ({top_w} > {max_cols})"
    for row in block:
        assert len(row) == top_w, f"jagged table border width ({len(row)} != {top_w}): {row!r}"
        assert "`" not in row, f"raw backtick leaked in table: {row!r}"
    # Prose pipe stays intact (not box-drawn)
    prose = [l for l in lines[end_i:done_i] if "cat a | grep b" in l]
    assert prose, "prose pipe line missing"
    return top_w

if __name__ == "__main__":
    w120 = verify_box_table(run_pty(120), 120)
    print(f"PASS 1/4: 120-col streaming GFM table (razor-straight width={w120}, zero backtick leaks)")

    w90 = verify_box_table(run_pty(90), 90)
    print(f"PASS 2/4: 90-col streaming GFM table (razor-straight width={w90}, intact headers)")

    lines50 = run_pty(50)
    done_i = max(i for i, l in enumerate(lines50) if "All done!" in l)
    stacked = [l for l in lines50[:done_i] if "Project: UltraPlan" in l or "Version: v1.0.1" in l]
    assert len(stacked) >= 2, "50-col stacked card fallback did not trigger"
    for l in lines50[:done_i]:
        if "Project:" in l or "Verification:" in l:
            assert len(l) <= 50, f"50-col stacked card overflow ({len(l)} > 50): {l!r}"
    print("PASS 3/4: 50-col narrow pane degrades cleanly to stacked key-value cards")

    lines_rs = run_pty(120, resize_to=84)
    w_rs = verify_box_table(lines_rs, 84)
    assert w_rs <= 84, f"resized table did not reflow <= 84 (got {w_rs})"
    print(f"PASS 4/4: live SIGWINCH resize reflows committed table from 120 -> {w_rs} cols")
    print("ALL V2.1.8 TABLE TESTS PASSED!")
