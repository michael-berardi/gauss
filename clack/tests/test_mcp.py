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
        self.server.requests.append(body)
        said = json.dumps(body["messages"])
        ran = any(m.get("role") == "tool" for m in body["messages"])
        if "BATCH" in said and not ran:
            delta = {"tool_calls": [{"index": i, "id": f"c{i}", "type": "function", "function": {
                "name": name, "arguments": json.dumps(args)}}
                for i, (name, args) in enumerate([("todo", {"op": "list"}), ("bash", {"command": "echo two"})])]}
            finish = "tool_calls"
        elif "HANG" in said and not ran:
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
        if "HOLD_OPEN" in said:
            self.wfile.write(b'data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n')
            self.wfile.flush()
            self.server.blocked.set()
            self.server.release.wait(20)
            return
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
        self.server = server
        server.requests = []
        server.blocked, server.release = threading.Event(), threading.Event()
        self.addCleanup(server.release.set)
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

    def test_strict_envelopes(self):
        client = Client(self)
        ping = {"jsonrpc": "2.0", "id": 2, "method": "ping"}
        for bad in ({"id": 2, "method": "ping"}, {**ping, "jsonrpc": "1.0"},
                    {"jsonrpc": "2.0", "id": 2}, {**ping, "method": 3},
                    {**ping, "id": False}, {**ping, "id": []}, {**ping, "id": {}}):
            client.write(bad)
            response = json.loads(client.lines.get(timeout=3))
            self.assertEqual(response["error"]["code"], -32600, bad)
            self.assertEqual(response["id"], 2 if bad["id"] == 2 else None)
        for params in ("oops", [], False, None):
            client.write({**ping, "params": params})
            self.assertEqual(client.reply(2, 3)["error"]["code"], -32602)
        for ident in ("ok", 4.5, None):
            client.write({**ping, "id": ident})
            self.assertEqual(client.reply(ident, 3)["result"], {})
        bogus = "2024-11-05|2025-03-26"
        self.assertEqual(client.call("initialize", {"protocolVersion": bogus})["result"]["protocolVersion"], "2025-11-25")

    def test_worker_never_opens_coordinator_ui_log(self):
        log = self.tmp / "ui.jsonl"
        log.write_text('{"original":true}\n')
        self.env.update(ULTRATERM_UI_TRANSCRIPT_FILE=str(log), ULTRATERM_UI_SESSION_ID="12345678-1234-4abc-8abc-123456789abc")
        run = Client(self).run(task="say")
        self.assertEqual(run["state"], "completed", run)
        self.assertEqual(log.read_text(), '{"original":true}\n')

    def test_single_cwd_applies_once(self):
        sub = self.work / "sub"
        sub.mkdir()
        client = Client(self)
        for args in ({"task": "say", "ownedPaths": ["a"]}, {"tasks": [{"task": "say", "ownedPaths": ["a"]}]}):
            run = client.run(cwd="sub", **args)
            self.assertEqual(run["state"], "completed", run)
            self.assertEqual(run["workers"][0]["ownedPaths"], [str(sub / "a")])

    def test_large_task_reaches_worker_intact(self):
        task = "x" * (1024 * 1024) + "\nend ☃\n"
        run = Client(self).run(task=task)
        self.assertEqual(run["state"], "completed", run)
        content = self.server.requests[-1]["messages"][-1]["content"]
        self.assertTrue(content.endswith(task), content[-100:])

    def test_direct_worker_last_tool(self):
        run = Client(self).run(task="BATCH")
        self.assertEqual(run["state"], "completed", run)
        row = run["workers"][0]
        self.assertEqual((row["turns"], row["toolCalls"]), (2, 2))
        self.assertIn("echo two", row["lastTool"])

    def test_initial_heartbeat_and_termination_during_blocked_http(self):
        client = Client(self)
        run = client.run(task="HOLD_OPEN", background=True)
        self.assertTrue(self.server.blocked.wait(3))
        deadline = time.monotonic() + 1
        while not run["workers"][0].get("pid") and time.monotonic() < deadline:
            time.sleep(0.05)
            run = client.run(action="status", runId=run["runId"])
        row = run["workers"][0]
        self.assertEqual(row.get("lastTool"), "starting", row)
        worker = row["pid"]
        group = os.getpgid(worker)
        self.assertNotEqual(group, os.getpgrp())
        client.proc.terminate()
        client.proc.wait(3)
        deadline = time.monotonic() + 3
        while (alive(worker) or alive(-group)) and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertFalse(alive(worker) or alive(-group), "worker or shell still waiting for provider EOF")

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

    def test_events_deduplicate_status_alias_and_drain_on_eof(self):
        events = self.tmp / "events.jsonl"
        client = Client(self, "--session", "events", "--events", str(events))
        run = client.run(task="SLOW", background=True)
        ident = run["runId"]
        self.assertEqual(client.run(action="status", runId=ident)["state"], "running")
        path = self.data / "events" / f"{ident}.json"
        deadline = time.monotonic() + 10
        while json.loads(path.read_text())["state"] == "running" and time.monotonic() < deadline:
            time.sleep(0.02)
        client.proc.stdin.close()
        self.assertEqual(client.proc.wait(5), 0)
        self.assertEqual([json.loads(line)["runId"] for line in events.read_text().splitlines()], [ident])

    def test_eof_and_stale_cancel_marker(self):
        client = Client(self, "--session", "stale")
        client.call("ping")
        folder = self.data / "stale"
        stale = folder / f".cancel-{client.proc.pid}-1"
        stale.write_text("shutdown")
        ident = client.send("tools/call", {"name": "usap_hub", "arguments": {"action": "list"}})
        self.assertFalse(client.reply(ident, 3)["result"]["isError"])
        stale.unlink(missing_ok=True)
        self.assertEqual(client.tool("usap_hub", action="list"), ("[]", False))
        client.proc.stdin.close()
        self.assertEqual(client.proc.wait(5), 0)
        self.assertFalse(list(folder.glob(".cancel-*")))

    def test_cancelling_wait_alias_does_not_cancel_existing_run(self):
        client = Client(self)
        run = client.run(task="HANG", background=True)
        pid = self.hung()
        waiting = client.send("tools/call", {"name": "usap_subagents", "arguments": {"action": "wait", "runId": run["runId"]}})
        time.sleep(0.15)
        client.write({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": waiting}})
        time.sleep(0.2)
        self.assertEqual(client.run(action="status", runId=run["runId"])["state"], "running")
        self.assertTrue(alive(pid))
        client.tool("usap_hub", action="cancel", runId=run["runId"])
        self.gone(pid)
        self.assertNotIn(waiting, client.held)

    def test_dispatch_wait_does_not_block_publication(self):
        client = Client(self)
        first = client.send("tools/call", {"name": "usap_subagents", "arguments": {"task": "HANG", "ownedPaths": ["one"]}})
        pid = self.hung()
        for path, conflict in (("two", False), ("one", True)):
            ident = client.send("tools/call", {"name": "usap_subagents", "arguments": {
                "task": "say", "background": True, "ownedPaths": [path]}})
            result = client.reply(ident, 3)["result"]
            self.assertEqual(result["isError"], conflict, result)
            if conflict:
                self.assertIn("overlaps", result["content"][0]["text"])
        self.assertTrue(alive(pid))
        client.write({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": first}})
        self.gone(pid)

    def test_cancel_requires_unambiguous_run_and_reserves_until_reaped(self):
        wrapper = self.tmp / 'drain'
        wrapper.write_text('''#!/bin/sh
while ! test -e "$GAUSS_WORKER_HALT"; do sleep .03; done
touch draining
while ! test -e release; do sleep .03; done
''')
        wrapper.chmod(0o700)
        self.env['GAUSS_SELF_BIN'] = str(wrapper)
        client = Client(self)
        a, b = [client.run(task='hold', background=True, ownedPaths=[path])['runId'] for path in ('a', 'b')]
        text, error = client.tool('usap_hub', action='cancel')
        self.assertTrue(error, text)
        self.assertIn(a, text)
        self.assertIn(b, text)
        text, error = client.tool('usap_hub', action='cancel', runId=a, worker='no-such-worker')
        self.assertTrue(error, text)
        self.assertIn('unknown worker', text)
        ident = client.send('tools/call', {'name': 'usap_hub', 'arguments': {'action': 'cancel', 'runId': a}})
        deadline = time.monotonic() + 2
        while not (self.work / 'draining').exists() and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertTrue((self.work / 'draining').exists())
        text, error = client.tool('usap_subagents', task='hold', background=True, ownedPaths=['a'])
        self.assertTrue(error, text)
        self.assertIn('overlaps', text)
        (self.work / 'release').touch()
        self.assertEqual(json.loads(client.reply(ident)['result']['content'][0]['text'])['state'], 'cancelled')
        only = client.run(action='cancel')
        self.assertEqual((only['runId'], only['state']), (b, 'cancelled'))

    def test_worker_verdict_and_remaining_attempt_budget(self):
        wrapper = self.tmp / 'attempt'
        wrapper.write_text('''#!/bin/sh
while [ "$1" != --max-turns ]; do shift; done
echo "$2" >> turns
if [ "$2" = 5 ]; then
    echo '{"workerProgress":true,"turns":2,"toolCalls":7}'
    echo '{"workerFailed":true,"verdict":"out"}'
    exit 1
fi
echo '{"text":"**REQUEST_CHANGES**: check the diff","turns":1,"toolCalls":4}'
''')
        wrapper.chmod(0o700)
        self.env['GAUSS_SELF_BIN'] = str(wrapper)
        cfg = self.tmp / 'config' / 'config.json'
        data = json.loads(cfg.read_text())
        data['workers']['default'].append('openai-chat/second')
        cfg.write_text(json.dumps(data))
        client = Client(self)
        run = client.run(task='review', label='r', maxTurns=5)
        self.assertEqual((self.work / 'turns').read_text().splitlines(), ['5', '3'])
        for snap in (run, client.run(action='wait'), client.run(action='status', worker='r'), client.run(action='list')[0]):
            w = snap['worker'] if 'worker' in snap else snap['workers'][0]
            self.assertEqual((w['status'], w['verdict'], w['turns'], w['toolCalls']),
                             ('completed', 'REQUEST_CHANGES', 3, 11), w)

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
                ({"tasks": [{"task": "x", "constraints": "hold"}]}, "constraints belong at the batch root"),
                ({"tasks": ["x"], "ownedPaths": ["a"]}, "on each task"),
                ({"tasksJson": '[{"task":"x"}]', "readPaths": ["a"]}, "on each task"),
                ({"task": "x", "readPaths": "a"}, "readPaths must be an array"),
                ({"tasks": [{"task": "x", "readPaths": [" "]}]}, "readPaths entries"),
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

    def test_large_prompt_wrapper_never_reading_stdin_does_not_hang(self):
        # A worker wrapper that never reads stdin must not deadlock pipe_write or MCP shutdown.
        wrapper = self.tmp / "silent-wrapper"
        wrapper.write_text("#!/bin/sh\necho $$ > silent.pid\nsleep 30\n")
        wrapper.chmod(0o700)
        prev = self.env.get("GAUSS_SELF_BIN")
        self.env["GAUSS_SELF_BIN"] = str(wrapper)
        try:
            client = Client(self, "--session", "large-hang")
            big_task = "Z" * 80000
            ident = client.send("tools/call", {"name": "usap_subagents", "arguments": {"task": big_task}})
            deadline = time.monotonic() + 10
            pid_file = self.work / "silent.pid"
            while not pid_file.exists() and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertTrue(pid_file.exists(), "wrapper never started (worker thread deadlocked before exec)")
            # Ping must stay responsive and cancel must tear down promptly without hanging.
            self.assertEqual(client.call("ping")["result"], {})
            client.write({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": ident}})
            self.gone(int(pid_file.read_text().strip()))
            client.end()
            leftover = list((self.data / "large-hang").glob("*.prompt-*"))
            self.assertEqual(leftover, [], f"prompt files leaked: {leftover}")
        finally:
            if prev is None:
                self.env.pop("GAUSS_SELF_BIN", None)
            else:
                self.env["GAUSS_SELF_BIN"] = prev

    def test_large_prompt_delivered_via_private_file_and_cleaned(self):
        wrapper = self.tmp / "echo-wrapper"
        wrapper.write_text(
            "#!/usr/bin/env python3\n"
            "import json, os, stat, sys\n"
            "st = os.fstat(0)\n"
            "mode = stat.S_IMODE(st.st_mode)\n"
            "data = sys.stdin.read()\n"
            "print(json.dumps({'text': f'len={len(data)} mode={oct(mode)} has_head={\"HEADMARK\" in data} tail={data[-8:]}', 'stopReason': 'end_turn'}), flush=True)\n"
        )
        wrapper.chmod(0o700)
        prev = self.env.get("GAUSS_SELF_BIN")
        self.env["GAUSS_SELF_BIN"] = str(wrapper)
        try:
            client = Client(self, "--session", "large-ok")
            big_task = "HEADMARK" + ("A" * 70000) + "TAILMARK"
            run = client.run(task=big_task)
            self.assertEqual(run["state"], "completed", run)
            out = run["workers"][0]["output"]
            self.assertIn("mode=0o600", out, out)
            self.assertIn("has_head=True", out, out)
            self.assertIn("tail=TAILMARK", out, out)
            got_len = int(out.split("len=")[1].split()[0])
            self.assertGreaterEqual(got_len, len(big_task), out)
            leftover = list((self.data / "large-ok").glob("*.prompt-*"))
            self.assertEqual(leftover, [], f"prompt files leaked after completion: {leftover}")
        finally:
            if prev is None:
                self.env.pop("GAUSS_SELF_BIN", None)
            else:
                self.env["GAUSS_SELF_BIN"] = prev


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin", type=Path)
    known, rest = parser.parse_known_args()
    if known.bin:
        BIN = known.bin.resolve()
    unittest.main(argv=[sys.argv[0], *rest])
