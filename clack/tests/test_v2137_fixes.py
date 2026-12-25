#!/usr/bin/env python3
"""Gauss 2.1.37: what is blank stays as it was, and a reader that has gone does not end the turn."""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BIN = Path(os.environ.get("GAUSS_BIN", Path(__file__).resolve().parents[1] / ".clack-out/gauss"))


def step(text: str = "", arguments: str = "") -> bytes:
    """One answer of a model, as chat completions stream it."""
    delta: dict = {"content": text}
    if arguments:
        delta["tool_calls"] = [{"index": 0, "id": "c0", "type": "function", "function": {"name": "bash", "arguments": arguments}}]
    ends = {"index": 0, "delta": {}, "finish_reason": "tool_calls" if arguments else "stop"}
    rows = [{"choices": [{"index": 0, "delta": delta}]}, {"choices": [ends]}]
    return b"".join(b"data: " + json.dumps(row).encode() + b"\n\n" for row in rows) + b"data: [DONE]\n\n"


class Fixes(unittest.TestCase):
    def setUp(self) -> None:
        held = tempfile.TemporaryDirectory()
        self.addCleanup(held.cleanup)
        self.home, self.work = Path(held.name, "home"), Path(held.name, "work")
        self.home.mkdir()
        self.work.mkdir()
        self.answers: list[bytes] = []
        self.asked = 0
        test = self

        class Model(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                self.rfile.read(int(self.headers.get("Content-Length", 0)))
                answer = test.answers[min(test.asked, len(test.answers) - 1)]
                test.asked += 1
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(answer)))
                self.end_headers()
                self.wfile.write(answer)

            def log_message(self, *_: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Model)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_port}/v1"

    def gauss(self, **streams: object) -> subprocess.CompletedProcess:
        env = {"PATH": "/usr/bin:/bin", "HOME": str(self.home), "GAUSS_NO_UPDATE_CHECK": "1", "GAUSS_CONFIG_DIR": str(self.home / "cfg")}
        args = [str(BIN), "--provider", "openai-chat", "--base-url", self.url, "--model", "mock", "--api-key", "local", "-p", "go"]
        return subprocess.run(args, cwd=self.work, env=env, stdin=subprocess.DEVNULL, timeout=60, **streams)

    def test_a_closed_output_does_not_end_the_turn(self) -> None:
        for closed in ("stdout", "stderr"):
            with self.subTest(closed=closed):
                self.asked = 0
                self.answers = [step(f"step {n}", json.dumps({"command": f"touch {closed}{n}"})) for n in (1, 2)] + [step("done")]
                read, write = os.pipe()
                os.close(read)
                streams = {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL, closed: write}
                try:
                    self.gauss(**streams)
                finally:
                    os.close(write)
                self.assertEqual(self.asked, 3)
                self.assertTrue((self.work / f"{closed}1").exists() and (self.work / f"{closed}2").exists())

    def test_arguments_that_are_no_json_run_nothing(self) -> None:
        # U+00A0 and U+3000 are blank in Unicode, not in JSON.
        for blank in ("\u00a0", "\u3000"):
            with self.subTest(blank=hex(ord(blank))):
                self.asked = 0
                self.answers = [step("", blank + json.dumps({"command": "touch ran"}) + blank), step("done")]
                self.gauss(capture_output=True)
                self.assertGreaterEqual(self.asked, 1)
                self.assertFalse((self.work / "ran").exists())

    def test_a_reply_keeps_its_own_blanks(self) -> None:
        self.answers = [step("\u3000Indented\u00a0")]
        self.assertIn("\u3000Indented\u00a0", self.gauss(capture_output=True).stdout.decode())


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin")
    args, rest = parser.parse_known_args()
    if args.bin:
        BIN = Path(args.bin).resolve()
    unittest.main(argv=[sys.argv[0], *rest])
