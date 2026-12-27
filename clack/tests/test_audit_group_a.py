#!/usr/bin/env python3
"""Offline regressions for incomplete streams, quiet ACP sessions and metadata on open."""
import argparse
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

BIN = Path(os.environ.get("GAUSS_BIN", Path(__file__).resolve().parents[1] / ".clack-out/gauss"))


class Gemini(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for item in self.server.events:
            data = item if isinstance(item, str) else json.dumps({"candidates": [item]})
            self.wfile.write(f"data: {data}\n\n".encode())


class Audit(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.env = dict(HOME=str(self.home), PATH=os.environ["PATH"], GAUSS_NO_UPDATE_CHECK="1",
                        GAUSS_MAX_RETRIES="0", GAUSS_SESSIONS_DIR=str(self.home / "sessions"))

    def gauss(self, *args, stdin=""):
        return subprocess.run([BIN, *args], input=stdin, cwd=self.home, env=self.env,
                              text=True, capture_output=True, timeout=15)

    def test_gemini_requires_finish_reason_before_accepting_text_or_tools(self):
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Gemini)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        args = ("--json", "--no-persist", "-p", "test", "--max-turns", "1", "--provider", "gemini",
                "--model", "mock", "--api-key", "local", "--base-url", f"http://127.0.0.1:{server.server_port}")
        text = {"content": {"parts": [{"text": "half an answer"}]}}
        call = {"content": {"parts": [{"functionCall": {"name": "bash", "args": {"command": "touch executed"}}}]}}
        for events in ([text], [call], [call, "[DONE]"], [text, {"finishReason": None}]):
            with self.subTest(events=events):
                server.events = events
                result = self.gauss(*args)
                self.assertFalse((self.home / "executed").exists())
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("incomplete response", result.stderr)
                self.assertNotIn("half an answer", result.stdout)
        server.events = [text, {"finishReason": "STOP"}]
        result = self.gauss(*args)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["text"], "half an answer")

    def test_open_reconciles_dead_session_without_reordering(self):
        folder = self.home / "sessions/old"
        folder.mkdir(parents=True)
        (folder / "transcript.json").write_text('{"messages":[]}')
        meta = folder / "meta.json"
        meta.write_text(json.dumps(dict(sessionId="old", pid=99999999, turnState="running", updatedAtMs=42)))
        for _ in range(2):
            proc = self.gauss("--resume", "old", "--rpc", stdin='{"jsonrpc":"2.0","method":"ping","id":1}\n')
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(json.loads(proc.stdout)["result"], "pong")
            row = json.loads(meta.read_text())
            self.assertEqual((row["turnState"], row["updatedAtMs"]), ("aborted", 42))
            self.assertIn("unexpectedly", row["errorMessage"])

    def test_partial_jsonl_growth_keeps_agy_alive(self):
        agy = self.home / "mock-agy"
        agy.write_text(r'''#!/usr/bin/env python3
import json, sys, time
from pathlib import Path
sid = "12345678-1234-4abc-8abc-123456789abc"
log = Path.home() / ".gemini/antigravity-cli/brain" / sid / ".system_generated/logs/transcript.jsonl"
log.parent.mkdir(parents=True, exist_ok=True)
for line in sys.stdin:
    msg = json.loads(line)
    method = msg["method"]
    if method == "initialize": result = {"protocolVersion": 1}
    elif method == "session/new": result = {"sessionId": sid, "configOptions": []}
    elif method == "session/prompt":
        with log.open("w") as out:
            out.write('{"type":"PLANNER_RESPONSE","output_tokens":9,"note":"')
            for _ in range(9):
                out.write("x"); out.flush(); time.sleep(0.55)
            out.write('"}\n')
        result = {"stopReason": "end_turn", "text": "done"}
    else: sys.exit(1)
    print(json.dumps({"jsonrpc":"2.0", "id":msg["id"], "result":result}), flush=True)
''')
        agy.chmod(0o700)
        self.env.update(GAUSS_AGY_BIN=str(agy), GAUSS_AGY_QUIET_MS="2500", GAUSS_AGY_RETRY_MS="10")
        result = self.gauss("--provider", "agy", "--model", "mock", "--json", "--no-persist", "-p", "test")
        self.assertEqual(result.returncode, 0, result.stderr)
        answer = json.loads(result.stdout)
        self.assertEqual((answer["text"], answer["usage"]["output"]), ("done", 9))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin", type=Path)
    known, rest = parser.parse_known_args()
    if known.bin:
        BIN = known.bin.resolve()
    unittest.main(argv=[sys.argv[0], *rest])
