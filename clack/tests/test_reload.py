#!/usr/bin/env python3
"""Offline PTY (isolated tmux) regressions for visual restore on resume and /reload.

Usage: python3 tests/test_reload.py --bin path/to/gauss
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

ANSI_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")
BIN = ""


class Mock(http.server.BaseHTTPRequestHandler):
    """Replies depend only on the request, so repeated work shows up as extra requests."""

    def log_message(self, *args):
        pass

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
        if self.server.command and "RUNQ" in said and not results:
            block = {"type": "tool_use", "id": "tu_1", "name": "bash", "input": {}}
            delta = {"type": "input_json_delta", "partial_json": json.dumps({"command": self.server.command})}
        else:
            reply = "TOOLDONE" if results else "FOLLOWANSWER" if "FOLLOWQ" in said else "FIRSTANSWER"
            block = {"type": "text", "text": ""}
            delta = {"type": "text_delta", "text": reply}
        for event in (
            {"type": "message_start", "message": {"usage": {"input_tokens": 10}}},
            {"type": "content_block_start", "index": 0, "content_block": block},
            {"type": "content_block_delta", "index": 0, "delta": delta},
            {"type": "message_delta", "usage": {"output_tokens": 5}},
            {"type": "message_stop"},
        ):
            self.wfile.write(f"data: {json.dumps(event)}\n\n".encode())
        self.wfile.flush()


def wait_for(check, what, seconds=10, dump=lambda: ""):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}\n{dump()}")


class Pane:
    def __init__(self, command=""):
        self.tmp = tempfile.mkdtemp(prefix="gauss-reload-")
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Mock)
        self.server.bodies = []
        self.server.command = command
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.sessions = os.path.join(self.tmp, "sessions")
        self.log = os.path.join(self.tmp, "pane.log")
        os.makedirs(os.path.join(self.tmp, "cfg"))
        os.makedirs(self.sessions)
        with open(os.path.join(self.tmp, "cfg", "config.json"), "w") as f:
            json.dump({"provider": "anthropic", "model": "mock-model",
                       "baseUrl": f"http://127.0.0.1:{self.server.server_address[1]}"}, f)
        self.socket = os.path.join(self.tmp, "tmux.sock")

    def tmux(self, *args):
        return subprocess.check_output(["tmux", "-S", self.socket, "-f", "/dev/null", *args], text=True)

    def start(self, *args):
        env = {
            "PATH": os.environ["PATH"], "HOME": self.tmp, "TERM": "xterm-256color",
            "GAUSS_CONFIG_DIR": os.path.join(self.tmp, "cfg"), "GAUSS_SESSIONS_DIR": self.sessions,
            "GAUSS_NO_UPDATE_CHECK": "1", "ANTHROPIC_API_KEY": "test-key",
        }
        command = ["env", "-i", *(f"{k}={v}" for k, v in env.items()), BIN, "--cwd", self.tmp,
                   "--max-turns", "4", *args]
        # Wait for the output pipe to be attached so the first paint is logged.
        gate = os.path.join(self.tmp, "go")
        shell = f"while [ ! -e {shlex.quote(gate)} ]; do sleep 0.05; done; exec {shlex.join(command)}"
        self.tmux("new-session", "-d", "-s", "t", "-x", "100", "-y", "30", shell)
        self.tmux("pipe-pane", "-t", "t", f"cat >> {shlex.quote(self.log)}")
        open(gate, "w").close()
        wait_for(lambda: "mock-model" in self.screen(), "startup", dump=self.screen)

    def screen(self):
        return self.tmux("capture-pane", "-p", "-t", "t")

    def output(self, since=0):
        with open(self.log, "rb") as f:
            f.seek(since)
            return ANSI_RE.sub("", f.read().decode("utf-8", "replace"))

    def mark(self):
        time.sleep(0.6)  # let the current repaint finish
        return os.path.getsize(self.log)

    def submit(self, text):
        self.tmux("send-keys", "-t", "t", "-l", text)
        time.sleep(0.15)
        self.tmux("send-keys", "-t", "t", "Enter")

    def expect(self, *texts):
        wait_for(lambda: all(t in self.screen() for t in texts), f"{texts} on screen", dump=self.screen)

    def redrawn(self, since, *texts):
        """The conversation was painted again after `since` and is visible now."""
        wait_for(lambda: all(t in self.output(since) for t in texts), f"{texts} repainted",
                 dump=lambda: self.screen())
        time.sleep(0.6)
        self.expect(*texts)

    def requests(self):
        return self.server.bodies

    def close(self):
        subprocess.run(["tmux", "-S", self.socket, "kill-server"], check=False, capture_output=True)
        self.server.shutdown()
        self.server.server_close()
        shutil.rmtree(self.tmp, ignore_errors=True)


def follow_up(pane, *history):
    """Input still works after a restore, and history reaches the model exactly once."""
    count = len(pane.requests())
    pane.submit("FOLLOWQ")
    pane.expect("FOLLOWANSWER")
    assert len(pane.requests()) == count + 1, pane.requests()
    sent = json.dumps(pane.requests()[-1]["messages"])
    for text in history:
        assert sent.count(text) == 1, f"{text} sent {sent.count(text)} times: {sent}"
    assert "/reload" not in sent, f"/reload reached the model: {sent}"


def test_resume(in_pane):
    pane = Pane()
    try:
        os.makedirs(os.path.join(pane.sessions, "oldsession"))
        path = os.path.join(pane.sessions, "oldsession", "transcript.json")
        with open(path, "w") as f:
            json.dump({"version": 1, "turn": 1, "todos": [], "messages": [
                {"role": "user", "content": [{"type": "text", "text": "OLDQUESTION"}]},
                {"role": "assistant", "content": [{"type": "text", "text": "OLDANSWER"}]},
            ]}, f)
        if in_pane:
            pane.start()
            pane.submit("/resume oldsession")
        else:
            pane.start("--resume", "oldsession")
        pane.expect("OLDQUESTION", "OLDANSWER")
        assert not pane.requests(), "resume called the model"
        follow_up(pane, "OLDQUESTION", "OLDANSWER")
    finally:
        pane.close()


def test_reload_idle():
    pane = Pane()
    try:
        pane.start()
        pane.submit("FIRSTQ")
        pane.expect("FIRSTQ", "FIRSTANSWER")
        for _ in range(2):  # a reloaded process must be reloadable
            since = pane.mark()
            pane.submit("/reload")
            pane.redrawn(since, "FIRSTQ", "FIRSTANSWER")
        assert len(pane.requests()) == 1, "reload called the model"
        follow_up(pane, "FIRSTQ", "FIRSTANSWER")
    finally:
        pane.close()


def test_reload_worker_news():
    pane = Pane()
    try:
        pane.start()
        pane.submit('FIRSTQ')
        pane.expect('FIRSTANSWER')
        pid = int(pane.tmux('display-message', '-p', '-t', 't', '#{pane_pid}'))
        # A worker finished after the answer, just before the queued reload.
        folder = os.path.join(pane.sessions, os.listdir(pane.sessions)[0], 'transcript.json.usap')
        os.makedirs(folder, exist_ok=True)
        run = dict(runId='usap-123', state='completed', goal='review', pid=pid,
                   startedAt=int(time.time() * 1000), workers=[dict(label='one', status='completed', output='ok')])
        with open(os.path.join(folder, 'usap-123.json'), 'w') as f:
            json.dump(run, f)
        for _ in range(2):  # first reload preserves unread, next preserves the receipt
            since = pane.mark()
            pane.submit('/reload')
            pane.redrawn(since, 'FIRSTQ', 'FIRSTANSWER')
            count = len(pane.requests())
            pane.submit('NEXTQ')
            wait_for(lambda: len(pane.requests()) > count, 'next prompt', dump=pane.screen)
            sent = json.dumps(pane.requests()[-1]['messages'])
            assert sent.count('has finished, not read yet: one') == 1, sent
    finally:
        pane.close()


def test_ctrl_r_preserves_draft_and_pid():
    pane = Pane()
    try:
        pane.start()
        pane.submit('FIRSTQ')
        pane.expect('FIRSTANSWER')
        pid = pane.tmux('display-message', '-p', '-t', 't', '#{pane_pid}')
        pane.tmux('send-keys', '-t', 't', '-l', 'DRAFT')
        pane.expect('DRAFT')
        since = pane.mark()
        pane.tmux('send-keys', '-t', 't', 'C-r')
        pane.redrawn(since, 'FIRSTANSWER', 'DRAFT')
        assert pid == pane.tmux('display-message', '-p', '-t', 't', '#{pane_pid}')
        assert len(pane.requests()) == 1
    finally:
        pane.close()


def test_reload_waits_for_command():
    # The command runs until released, so /reload is certainly submitted while it is busy.
    pane = Pane("echo start >> work.log; while [ ! -e release ]; do sleep 0.05; done; echo end >> work.log")
    try:
        work = os.path.join(pane.tmp, "work.log")

        def done():
            if not os.path.exists(work):
                return ""
            with open(work) as f:
                return f.read()

        pane.start()
        pane.submit("RUNQ")
        wait_for(lambda: done() == "start\n", "command start", dump=pane.screen)
        since = pane.mark()
        pane.submit("/reload")
        time.sleep(1.0)
        assert done() == "start\n" and len(pane.requests()) == 1, (done(), pane.requests())
        open(os.path.join(pane.tmp, "release"), "w").close()
        pane.expect("TOOLDONE")
        # RUNQ was painted before `since`; seeing it again means history was restored.
        pane.redrawn(since, "RUNQ", "TOOLDONE")
        assert done() == "start\nend\n", f"command cancelled or repeated: {done()!r}"
        assert len(pane.requests()) == 2, pane.requests()
        result = [b for b in pane.requests()[1]["messages"][-1]["content"] if b.get("type") == "tool_result"]
        assert len(result) == 1 and not result[0].get("is_error"), result
        follow_up(pane, "RUNQ", "TOOLDONE")
        assert done() == "start\nend\n", f"command repeated: {done()!r}"
    finally:
        pane.close()


def main():
    global BIN
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--bin", required=True, help="Gauss binary under test")
    BIN = os.path.abspath(parser.parse_args().bin)
    failed = 0
    for name, test in (
        ("--resume shows the saved conversation", lambda: test_resume(False)),
        ("/resume shows the saved conversation", lambda: test_resume(True)),
        ("/reload after a completed turn restores the conversation", test_reload_idle),
        ("/reload during a command waits for it", test_reload_waits_for_command),
        ("/reload carries worker news and read receipts", test_reload_worker_news),
        ("Ctrl-R keeps the draft and PID", test_ctrl_r_preserves_draft_and_pid),
    ):
        try:
            test()
            print(f"PASS: {name}")
        except (AssertionError, subprocess.CalledProcessError) as error:
            failed += 1
            print(f"FAIL: {name}: {error}")
    raise SystemExit(1 if failed else 0)


if __name__ == "__main__":
    main()
