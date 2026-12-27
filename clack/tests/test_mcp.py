#!/usr/bin/env python3
"""`gauss mcp`: a client that speaks the protocol to the real binary, with a mock provider behind its workers."""

import argparse
import http.server
import json
import os
import queue
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BIN = Path(os.environ.get("GAUSS_BIN", str(ROOT / "clack" / ".clack-out" / "gauss")))


class Mock(http.server.BaseHTTPRequestHandler):
    """openai-chat: a task with HANG runs `sleep` in bash; any other answers at once."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        said = json.dumps(body["messages"])
        ran = any(m.get("role") == "tool" for m in body["messages"])
        if "HANG" in said and not ran:
            delta = {"tool_calls": [{"index": 0, "id": "c1", "type": "function", "function": {
                "name": "bash", "arguments": json.dumps({"command": "echo $$ > hang.pid; exec sleep 60"})}}]}
            finish = "tool_calls"
        else:
            if "SLOW" in said:
                time.sleep(2)
            delta, finish = {"content": "mock report"}, "stop"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for item in (json.dumps({"choices": [{"index": 0, "delta": delta}]}),
                     json.dumps({"choices": [{"index": 0, "delta": {}, "finish_reason": finish}]}), "[DONE]"):
            self.wfile.write(f"data: {item}\n\n".encode())


class Client:
    def __init__(self, test, *args):
        self.proc = subprocess.Popen([str(BIN), "mcp", "--data", str(test.data), *args], cwd=test.work, env=test.env,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.lines = queue.Queue()
        threading.Thread(target=lambda: [self.lines.put(line) for line in self.proc.stdout], daemon=True).start()
        self.ids = 0
        self.held = {}
        test.addCleanup(self.end)

    def write(self, value):
        self.proc.stdin.write((value if isinstance(value, str) else json.dumps(value)) + "\n")
        self.proc.stdin.flush()

    def send(self, method, params=None):
        self.ids += 1
        self.write({"jsonrpc": "2.0", "id": self.ids, "method": method, "params": params or {}})
        return self.ids

    def reply(self, ident, timeout=30):
        while ident not in self.held:
            message = json.loads(self.lines.get(timeout=timeout))  # stdout carries the protocol only
            self.held[message["id"]] = message
        return self.held.pop(ident)

    def call(self, method, params=None):
        return self.reply(self.send(method, params))

    def tool(self, name, **args):
        result = self.call("tools/call", {"name": name, "arguments": args})["result"]
        return result["content"][0]["text"], result["isError"]

    def run(self, **args):
        text, error = self.tool("usap_subagents", **args)
        assert not error, text
        return json.loads(text)

    def end(self):
        if self.proc.poll() is None:
            self.proc.stdin.close()
            try:
                self.proc.wait(15)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
        for pipe in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            if not pipe.closed:
                pipe.close()


def alive(pid):
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


class Mcp(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="gauss-mcp-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.work, self.data, config = self.tmp / "work", self.tmp / "data", self.tmp / "config"
        for folder in (self.work, config):
            folder.mkdir()
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Mock)
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}/v1"
        (config / "config.json").write_text(json.dumps({
            "provider": "openai-chat", "model": "mock", "baseUrl": url,
            "workers": {"default": ["openai-chat/mock"]},
            "blockedModels": [{"match": "openai-chat/old-*", "reason": "retired"}]}))
        self.env = {"PATH": os.environ["PATH"], "HOME": str(self.tmp), "GAUSS_CONFIG_DIR": str(config),
                    "OPENAI_API_KEY": "local", "GAUSS_NO_UPDATE_CHECK": "1"}

    def hung(self):
        path = self.work / "hang.pid"
        deadline = time.time() + 15
        while time.time() < deadline:
            if path.exists() and path.read_text().strip():
                return int(path.read_text())
            time.sleep(0.05)
        self.fail("the worker did not start its command")

    def gone(self, pid):
        deadline = time.time() + 10
        while alive(pid) and time.time() < deadline:
            time.sleep(0.05)
        self.assertFalse(alive(pid), "a worker's command was left running")

    def test_initialize_and_list(self):
        client = Client(self)
        for asked, got in (("2024-11-05", "2024-11-05"), ("2025-06-18", "2025-06-18"), ("1999-01-01", "2025-11-25")):
            self.assertEqual(client.call("initialize", {"protocolVersion": asked})["result"]["protocolVersion"], got)
        client.write({"jsonrpc": "2.0", "method": "notifications/initialized"})
        self.assertEqual(client.call("ping")["result"], {})
        tools = client.call("tools/list")["result"]["tools"]
        self.assertEqual([t["name"] for t in tools], ["usap_subagents", "usap_hub"])
        self.assertEqual(tools[0]["inputSchema"]["properties"]["tasks"]["items"]["properties"]["kind"]["enum"], ["default"])

    def test_foreground(self):
        client = Client(self)
        run = client.run(goal="g", tasks=[{"label": "a", "task": "say"}, {"label": "b", "task": "say", "dependsOn": ["a"]}])
        self.assertEqual(run["state"], "completed", run)
        self.assertEqual([w["output"] for w in run["workers"]], ["mock report", "mock report"])

    def test_background_wait_and_event(self):
        events = self.tmp / "events.jsonl"
        client = Client(self, "--events", str(events))
        run = client.run(goal="g", task="SLOW", label="a", background=True)
        self.assertEqual(run["state"], "running")
        text, error = client.tool("usap_hub", action="wait", runId=run["runId"], timeout_s=20)
        self.assertFalse(error, text)
        self.assertEqual(json.loads(text)["state"], "completed")
        time.sleep(1.8)
        self.assertFalse(events.exists(), "a result that was waited for is not told again")
        other = client.run(goal="g", task="SLOW", label="b", background=True)
        deadline = time.time() + 20
        while not events.exists() and time.time() < deadline:
            time.sleep(0.1)
        event = json.loads(events.read_text())
        self.assertEqual(event["runIds"], [other["runId"]])
        self.assertIn("mock report", event["text"])

    def test_cancel(self):
        client = Client(self)
        run = client.run(goal="g", task="HANG", background=True)
        pid = self.hung()
        # A wait does not keep the server from answering, and a cancelled request gets no reply.
        waiting = client.send("tools/call", {"name": "usap_hub", "arguments": {"action": "wait", "timeout_s": 60}})
        self.assertEqual(client.call("ping")["result"], {})
        client.write({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": waiting}})
        text, error = client.tool("usap_hub", action="cancel", runId=run["runId"])
        self.assertEqual(json.loads(text)["state"], "cancelled", text)
        self.gone(pid)
        self.assertNotIn(waiting, client.held)

    def test_cancelled_foreground_dispatch(self):
        client = Client(self)
        ident = client.send("tools/call", {"name": "usap_subagents", "arguments": {"task": "HANG"}})
        pid = self.hung()
        client.write({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": ident}})
        self.gone(pid)
        runs = json.loads(client.tool("usap_hub", action="list")[0])
        self.assertEqual([r["state"] for r in runs], ["cancelled"])

    def test_closing_stdin_interrupts_and_restart_keeps_the_run(self):
        client = Client(self, "--session", "one")
        run = client.run(goal="g", task="HANG", background=True)
        pid = self.hung()
        client.proc.stdin.close()
        self.assertEqual(client.proc.wait(15), 0)
        self.assertFalse(alive(pid), "the server ended before its worker did")
        again = Client(self, "--session", "one")
        state = json.loads(again.tool("usap_hub", action="status", runId=run["runId"])[0])
        self.assertEqual(state["state"], "interrupted", state)
        self.assertEqual(state["workers"][0]["status"], "interrupted")
        other = Client(self, "--session", "two")
        self.assertIn("no runs yet", other.tool("usap_hub", action="status")[0])

    def test_killed_server_leaves_no_worker(self):
        client = Client(self, "--session", "killed")
        run = client.run(goal="g", task="HANG", background=True)
        pid = self.hung()
        client.proc.send_signal(signal.SIGTERM)
        client.proc.wait(15)
        self.gone(pid)
        again = Client(self, "--session", "killed")
        state = json.loads(again.tool("usap_hub", action="status", runId=run["runId"])[0])
        self.assertEqual(state["state"], "interrupted", state)

    def test_bad_input(self):
        client = Client(self)
        client.write("{nope")
        self.assertEqual(json.loads(client.lines.get(timeout=10))["error"]["code"], -32700)
        client.write("[]")
        self.assertEqual(json.loads(client.lines.get(timeout=10))["error"]["code"], -32600)
        self.assertEqual(client.call("resources/list")["error"]["code"], -32601)
        self.assertEqual(client.call("tools/call", {"name": "bash", "arguments": {}})["error"]["code"], -32602)
        self.assertEqual(client.call("tools/call", {"name": "usap_hub", "arguments": "x"})["error"]["code"], -32602)
        for args, expected in (
                ({"tasks": []}, "no tasks given"),
                ({"task": "x", "model": "old-1", "provider": "openai-chat"}, "blockedModels"),
                ({"task": "x", "kind": "none"}, "none"),
                ({"tasks": [{"task": "x", "ownedPaths": "a"}]}, "ownedPaths must be an array")):
            text, error = client.tool("usap_subagents", **args)
            self.assertTrue(error, text)
            self.assertIn(expected, text)
        run = client.run(task="say", colour="red")
        self.assertEqual(run["ignoredFields"], ["colour"])
        # A missing login is reported as the same named failure a session's worker gives.
        run = client.run(task="say", provider="anthropic", model="m")
        self.assertEqual(run["state"], "failed", run)
        self.assertIn("ANTHROPIC_API_KEY", run["workers"][0]["output"])
        refused = subprocess.run([str(BIN), "mcp", "--session", "../x"], env=self.env, capture_output=True, text=True, timeout=10)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("invalid session id", refused.stderr)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin", type=Path)
    known, rest = parser.parse_known_args()
    if known.bin:
        BIN = known.bin.resolve()
    unittest.main(argv=[sys.argv[0], *rest])
