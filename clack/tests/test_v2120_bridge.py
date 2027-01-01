#!/usr/bin/env python3
"""Gauss 2.1.20: MCP bridge streaming and concurrency, usage of long and stopped turns, narrow panes."""

import argparse
import base64
import fcntl
import http.server
import json
import os
import pty
import re
import select
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import unittest
import uuid
from pathlib import Path
os.environ["GAUSS_NO_UPDATE_CHECK"] = "1"  # the screens under test must not ask GitHub
os.environ["GAUSS_CONFIG_DIR"] = "/nonexistent"  # nor may the lists and bans of whoever runs them count

ROOT = Path(__file__).resolve().parents[2]
BIN = Path(os.environ.get("GAUSS_BIN", str(ROOT / "clack" / ".clack-out" / "gauss")))

CLIENT = '''#!/usr/bin/env python3
import json, os, signal, socket, sys, threading, time, urllib.request
from pathlib import Path
if hasattr(signal, "alarm"): signal.alarm(120)
argv = sys.argv[1:]
LIVE = "--replay-user-messages" in argv  # at a terminal the input stays open: one JSON line per message
def next_input(): return json.loads(sys.stdin.readline() or "null")
first = next_input()["message"]["content"]
prompt = "".join(part.get("text", "") for part in first)
if "bounded parallel worker" in prompt:
    time.sleep(3)
    print(json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": os.environ.get("WORKER_SAYS", "worker done")}]}}), flush=True)
    sys.exit(0)
srv = json.loads(Path(argv[argv.index("--mcp-config") + 1]).read_text())["mcpServers"]["gauss-tools"]
STREAM = "application/json, text/event-stream"
def open_call(method, params, accept=STREAM, ident=1):
    headers = {"Content-Type": "application/json", "Authorization": srv["headers"]["Authorization"]}
    if accept: headers["Accept"] = accept
    body = json.dumps({"jsonrpc": "2.0", "id": ident, "method": method, "params": params}).encode()
    return urllib.request.urlopen(urllib.request.Request(srv["url"], data=body, headers=headers, method="POST"), timeout=60)
def tool(name, args, accept=STREAM, ident=1):
    with open_call("tools/call", {"name": name, "arguments": args}, accept, ident) as resp:
        raw = resp.read().decode()
    if resp.headers["Content-Type"] != "text/event-stream": return json.loads(raw), raw
    data = [line[6:] for line in raw.split("\\n") if line.startswith("data: ")]
    assert len(data) == 1, raw
    return json.loads(data[0]), raw
def raw_call(name, args, ident):
    """The request on a bare socket, so the test can stop reading or hang up."""
    host, port = srv["url"].split("/")[2].split(":")
    body = json.dumps({"jsonrpc": "2.0", "id": ident, "method": "tools/call", "params": {"name": name, "arguments": args}}).encode()
    s = socket.create_connection((host, int(port)))
    s.sendall((f"POST /mcp HTTP/1.1\\r\\nHost: x\\r\\nAuthorization: {srv['headers']['Authorization']}\\r\\nAccept: {STREAM}\\r\\n"
               f"Content-Length: {len(body)}\\r\\n\\r\\n").encode() + body)
    return s
def notify(method, params):
    body = json.dumps({"jsonrpc": "2.0", "method": method, "params": params}).encode()
    headers = {"Content-Type": "application/json", "Authorization": srv["headers"]["Authorization"]}
    return urllib.request.urlopen(urllib.request.Request(srv["url"], data=body, headers=headers, method="POST"), timeout=10).status
def emit(ev): print(json.dumps(ev), flush=True)
def text(value, **msg): emit({"type": "assistant", "message": {"content": [{"type": "text", "text": value}], **msg}})
def use(name, args, ident=1):
    """A tool call as the CLI makes it: announced in the stream, then sent to the bridge."""
    emit({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": f"t{ident}", "name": f"mcp__gauss-tools__{name}", "input": args}]}})
    res = tool(name, args, ident=ident)[0]
    emit({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": f"t{ident}", "content": res["result"]["content"]}]}})
OUT = Path("out.json")
'''

# The same helpers for a mock `agy acp`: the body runs when the prompt arrives.
AGY_CLIENT = CLIENT[:CLIENT.index("argv = sys.argv")] + '''
def send(**msg): print(json.dumps({"jsonrpc": "2.0", **msg}), flush=True)
def request(method):
    while True:
        msg = json.loads(sys.stdin.readline())
        if msg.get("method") == method: return msg
        if "id" in msg: send(id=msg["id"], result={})
send(id=request("initialize")["id"], result={"protocolVersion": 1, "agentCapabilities": {}})
new = request("session/new"); os.chdir(new["params"]["cwd"]); server = new["params"]["mcpServers"][0]
srv = {"url": server["url"], "headers": {"Authorization": server["headers"][0]["value"]}}
send(id=new["id"], result={"sessionId": "s", "configOptions": []})
asked = request("session/prompt")
''' + CLIENT[CLIENT.index("STREAM ="):CLIENT.index("def emit(")] + '''
def text(value):
    send(method="session/update", params={"sessionId": "s", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": value}}})
    send(id=asked["id"], result={"stopReason": "end_turn"})
OUT = Path("out.json")
'''


class Bridge(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="gauss-bridge-")).resolve()
        self.work = self.tmp / "work"
        self.work.mkdir()
        self.claude = self.tmp / "mock-claude"
        self.provider = "claude-code"
        self.extra = {}
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def client(self, body: str, agy: bool = False) -> None:
        self.provider = "agy" if agy else "claude-code"
        self.claude.write_text((AGY_CLIENT if agy else CLIENT) + body)
        self.claude.chmod(self.claude.stat().st_mode | stat.S_IEXEC)

    def env(self) -> dict:
        env = {k: v for k, v in os.environ.items() if k not in ("CLAUDE_CONFIG_DIR", "GAUSS_CLAUDE_CODE_CONFIG_DIR", "ULTRATERM_ACCOUNT_ROUTER", "GAUSS_WORKER", "GAUSS_WORKER_HALT", "GAUSS_PARENT_PID")}
        env.update(HOME=str(self.tmp), GAUSS_SESSIONS_DIR=str(self.tmp / "sessions"), GAUSS_CLAUDE_BIN=str(self.claude), GAUSS_AGY_BIN=str(self.claude),
                   GAUSS_CLAUDE_ACCOUNT_ROUTER="off", TERM="xterm-256color", **self.extra)
        return env

    def launch(self, *flags: str, timeout: int = 40) -> subprocess.CompletedProcess:
        return subprocess.run(
            [str(BIN), "--provider", "claude-code", "--model", "m", "--cwd", str(self.work), *flags, "--json", "-p", "go"],
            env=self.env(), capture_output=True, text=True, timeout=timeout)

    def run_once(self, *flags: str) -> dict:
        proc = self.launch(*flags)
        self.assertEqual(proc.returncode, 0, f"stderr={proc.stderr!r} stdout={proc.stdout!r}")
        return json.loads(proc.stdout)

    def meta(self) -> dict:
        return json.loads(next((self.tmp / "sessions").glob("*/meta.json")).read_text())

    def result(self) -> dict:
        return json.loads((self.work / "out.json").read_text())

    def test_headers_arrive_before_the_command_ends(self) -> None:
        # Claude Code drops a request with no response headers after 60 s, so waiting for the command loses the result.
        self.client('''
t = time.time()
resp = open_call("tools/call", {"name": "bash", "arguments": {"command": "sleep 17; printf 'a\\\\nb'"}})
headers = time.time() - t
raw = resp.read().decode()
OUT.write_text(json.dumps({"headers": headers, "total": time.time() - t, "type": resp.headers["Content-Type"], "raw": raw}))
text("ok")
''')
        self.run_once()
        got = self.result()
        self.assertLess(got["headers"], 2, got)
        self.assertGreater(got["total"], 16.5, got)
        self.assertEqual(got["type"], "text/event-stream")
        self.assertGreaterEqual(got["raw"].count(": running\n\n"), 2, "a quiet stream needs a keep-alive")
        data = [line for line in got["raw"].split("\n") if line.startswith("data: ")]
        self.assertEqual(json.loads(data[0][6:])["result"]["content"][0]["text"], "a\nb\n[exit 0]")

    def test_client_without_event_streams_still_gets_json(self) -> None:
        self.client('''
res, raw = tool("bash", {"command": "printf hi"}, accept="application/json")
OUT.write_text(raw)
text("ok")
''')
        self.run_once()
        self.assertEqual(self.result()["result"]["content"][0]["text"], "hi\n[exit 0]")

    def test_calls_overlap_and_the_todo_list_stays_current(self) -> None:
        self.client('''
t = time.time()
res = {}
def go(i): res[i] = tool("bash", {"command": f"sleep 3; echo call-{i}"}, ident=i)[0]
threads = [threading.Thread(target=go, args=(i,)) for i in range(1, 5)]
[th.start() for th in threads]
time.sleep(0.5)
t2 = time.time()
todo = tool("todo", {"action": "add", "task": "Added while commands run"}, ident=9)[0]
todo_ms = time.time() - t2
tool("todo", {"action": "done", "task": "Added while commands run"}, ident=11)
[th.join() for th in threads]
tool("bash", {"command": "true"}, ident=10)
OUT.write_text(json.dumps({"total": time.time() - t, "todo": todo_ms, "ids": {str(i): r["id"] for i, r in res.items()},
    "texts": {str(i): r["result"]["content"][0]["text"] for i, r in res.items()}}))
text("ok")
''')
        out = self.run_once()
        got = self.result()
        self.assertLess(got["total"], 8, f"four 3 s commands must overlap: {got}")
        self.assertLess(got["todo"], 1.5, "a running command must not hold up another request")
        for i in range(1, 5):
            self.assertEqual(got["ids"][str(i)], i)
            self.assertEqual(got["texts"][str(i)], f"call-{i}\n\n[exit 0]")
        meta = json.loads((Path(out["session"]).parent / "meta.json").read_text())
        self.assertEqual([(t["task"], t["status"]) for t in meta["todos"]], [("Added while commands run", "done")],
                         "a finished command must not restore an old list")

    def test_todo_init_takes_a_plain_list(self) -> None:
        self.client('''
OUT.write_text(tool("todo", {"action": "init", "items": ["one", "two"]})[0]["result"]["content"][0]["text"])
text("ok"); emit({"type": "result", "subtype": "success", "is_error": False, "result": "ok"})
''')
        self.run_once("--max-turns", "1")  # the tasks stay open, so Gauss would ask to go on until the limit
        self.assertEqual([(t["task"], t["status"]) for t in self.result()], [("one", "in_progress"), ("two", "pending")])

    def test_no_tool_claims_to_be_read_only(self) -> None:
        # Claude Code sends calls marked readOnlyHint in parallel, but it also runs them in plan mode. bash can write anything.
        self.client('''
with open_call("tools/list", {}) as resp: OUT.write_bytes(resp.read())
text("ok")
''')
        self.run_once()
        tools = self.result()["result"]["tools"]
        self.assertEqual({t["name"] for t in tools}, {"bash", "usap_hub", "todo", "view_image", "usap_subagents"})
        self.assertEqual([t["name"] for t in tools if t.get("annotations", {}).get("readOnlyHint")], [])

    def test_max_parallel_bounds_bash(self) -> None:
        self.client('''
def go(i): tool("bash", {"command": f"python3 -c 'import time;print(time.time())' > s{i}; sleep 0.6; python3 -c 'import time;print(time.time())' > e{i}"}, ident=i)
threads = [threading.Thread(target=go, args=(i,)) for i in range(4)]
[th.start() for th in threads]; [th.join() for th in threads]
text("ok")
''')
        for limit in (1, 2):
            self.run_once("--max-parallel", str(limit))
            spans = [(float((self.work / f"s{i}").read_text()), float((self.work / f"e{i}").read_text())) for i in range(4)]
            most = max(sum(a <= t < b for a, b in spans) for t, _ in spans)
            self.assertEqual(most, limit, f"--max-parallel {limit}: {spans}")

    def test_simultaneous_dispatches_cannot_claim_the_same_path(self) -> None:
        self.client('''
def go(i, out):
    out[i] = tool("usap_subagents", {"goal": f"g{i}", "background": True, "tasks": [{"label": f"w{i}", "task": "edit", "ownedPaths": ["same.txt"]}]}, ident=i)[0]["result"]
rounds = []
for _ in range(3):
    out = {}
    threads = [threading.Thread(target=go, args=(i, out)) for i in range(2)]
    [th.start() for th in threads]; [th.join() for th in threads]
    rounds.append([out[0]["isError"], out[1]["isError"]])
    tool("usap_hub", {"action": "wait", "timeoutSeconds": 60}, ident=9)
OUT.write_text(json.dumps(rounds))
text("ok")
''')
        self.run_once()
        for pair in self.result():
            self.assertEqual(sorted(pair), [False, True], "exactly one of two runs may own the path")

    def test_a_client_that_stops_reading_holds_up_nothing(self) -> None:
        self.client('''
runs = next(Path(os.environ["GAUSS_SESSIONS_DIR"]).glob("*")) / "transcript.json.usap"
runs.mkdir(parents=True, exist_ok=True)
(runs / "usap-1-1.json").write_text(json.dumps({"runId": "usap-1-1", "goal": "x" * 6_000_000, "state": "completed", "workers": []}))
stuck = raw_call("usap_hub", {"action": "status", "runId": "usap-1-1"}, 1)
time.sleep(0.7)
t = time.time()
with open_call("ping", {}) as resp: resp.read()
ping = time.time() - t
size = len(tool("usap_hub", {"action": "status", "runId": "usap-1-1"}, ident=3)[1])
OUT.write_text(json.dumps({"ping": ping, "size": size, "end": time.time()}))
text("ok")
if os.fork() == 0:
    os.close(1); os.setsid(); time.sleep(20); os._exit(0)
''')
        self.run_once()
        ended = time.time()
        got = self.result()
        self.assertGreater(got["size"], 6_000_000, "the reply must be larger than the socket buffers")
        self.assertLess(got["ping"], 3.5, got)
        self.assertLess(ended - got["end"], 5, "a stuck client must not delay the end of the turn")

    def test_a_tool_finishes_after_the_cli_closed_its_output(self) -> None:
        self.client('''
text("ok")
sys.stdout.flush(); os.close(1)
OUT.write_text(json.dumps(tool("bash", {"command": "sleep 1; echo late"})[0]))
os._exit(0)
''')
        self.run_once()
        self.assertIn("late", self.result()["result"]["content"][0]["text"])

    def test_a_cancelled_call_stops_its_command(self) -> None:
        self.client('''
running = raw_call("bash", {"command": "sleep 2; touch ran"}, "a")
queued = raw_call("bash", {"command": "touch waited"}, "b")
time.sleep(0.5)
codes = [notify("notifications/cancelled", {"requestId": i}) for i in ("a", "b")]
after = tool("bash", {"command": "echo next"}, ident="c")[0]["result"]["content"][0]["text"]
time.sleep(2.5)
OUT.write_text(json.dumps({"codes": codes, "after": after}))
text("ok")
''')
        self.run_once("--max-parallel", "1")
        self.assertEqual(self.result(), {"codes": [202, 202], "after": "next\n\n[exit 0]"})
        self.assertFalse((self.work / "ran").exists(), "a cancelled command kept running")
        self.assertFalse((self.work / "waited").exists(), "a cancelled call still started")

    def test_a_late_cancel_does_not_stop_the_next_call_with_that_id(self) -> None:
        self.client('''
first, _ = tool("bash", {"command": "printf one"}, ident="same")
status = notify("notifications/cancelled", {"requestId": "same"})
second, _ = tool("bash", {"command": "printf two"}, ident="same")
OUT.write_text(json.dumps([status, first["result"]["content"][0]["text"], second["result"]["content"][0]["text"]]))
text("ok")
''')
        self.run_once()
        self.assertEqual(self.result(), [202, "one\n[exit 0]", "two\n[exit 0]"])

    def test_a_client_that_closed_its_sending_side_still_gets_the_result(self) -> None:
        self.client('''
got = []
for stream in (STREAM, "application/json"):
    STREAM = stream
    s = raw_call("bash", {"command": "sleep 0.3; printf hi"}, 1)
    s.shutdown(socket.SHUT_WR)
    raw = b""
    while chunk := s.recv(4096): raw += chunk
    got.append(raw.decode())
OUT.write_text(json.dumps(got))
text("ok")
''')
        self.run_once()
        for raw in self.result():
            self.assertIn("hi\\n[exit 0]", raw)

    def test_steering_reaches_the_call_that_is_still_connected(self) -> None:
        self.client('''
gone = raw_call("bash", {"command": "sleep 2.5"}, 1)
gone.settimeout(5); gone.recv(4096); gone.close()
Path("ready").write_text("1")
OUT.write_text(json.dumps(tool("bash", {"command": "sleep 4; echo kept"}, ident=2)[0]))
text("ok")
time.sleep(0.5)
''', agy=True)
        master, proc = self.tui()
        try:
            self.opened(master)
            os.write(master, b"go\r")
            self.pump(master, 8, lambda: (self.work / "ready").exists())
            os.write(master, b"use the blue one\r")
            self.pump(master, 9, lambda: (self.work / "out.json").exists() and (self.work / "out.json").stat().st_size > 0)
        finally:
            proc.kill(); proc.wait(); os.close(master)
        got = self.result()["result"]["content"][0]["text"]
        self.assertIn("kept", got)
        self.assertIn("use the blue one", got)

    def test_a_cancel_arrives_while_another_reply_is_stuck(self) -> None:
        self.client('''
runs = next(Path(os.environ["GAUSS_SESSIONS_DIR"]).glob("*")) / "transcript.json.usap"
runs.mkdir(parents=True, exist_ok=True)
(runs / "usap-1-1.json").write_text(json.dumps({"runId": "usap-1-1", "goal": "x" * 6_000_000, "state": "completed", "workers": []}))
slow = raw_call("bash", {"command": "sleep 1.6; touch side"}, 7)
stuck = raw_call("usap_hub", {"action": "status", "runId": "usap-1-1"}, 1)
time.sleep(0.6)
t = time.time()
notify("notifications/cancelled", {"requestId": 7})
OUT.write_text(json.dumps(time.time() - t))
time.sleep(2)
text("ok")
''')
        self.run_once()
        self.assertLess(self.result(), 0.5)
        self.assertFalse((self.work / "side").exists(), "the cancelled command ran to its end")

    def test_steering_keeps_its_order_when_a_client_stops_reading(self) -> None:
        # The first message rides on a reply nobody reads. It must reach the next call before the second one, not after it.
        self.client('''
runs = next(Path(os.environ["GAUSS_SESSIONS_DIR"]).glob("*")) / "transcript.json.usap"
runs.mkdir(parents=True, exist_ok=True)
(runs / "usap-1-1.json").write_text(json.dumps({"runId": "usap-1-1", "goal": "x" * 6_000_000, "state": "completed", "workers": []}))
Path("ready").write_text("1")
time.sleep(1.5)
stuck = raw_call("usap_hub", {"action": "status", "runId": "usap-1-1"}, 1)
Path("stuck").write_text("1")
time.sleep(3.5)
OUT.write_text(json.dumps(tool("bash", {"command": "printf kept"}, ident=2)[0]))
text("ok")
time.sleep(0.5)
''', agy=True)
        master, proc = self.tui()
        try:
            self.opened(master)
            os.write(master, b"go\r")
            self.pump(master, 8, lambda: (self.work / "ready").exists())
            os.write(master, b"make it blue\r")
            self.pump(master, 8, lambda: (self.work / "stuck").exists())
            self.pump(master, 0.7)
            os.write(master, b"no, make it green\r")
            self.pump(master, 9, lambda: (self.work / "out.json").exists() and (self.work / "out.json").stat().st_size > 0)
        finally:
            proc.kill(); proc.wait(); os.close(master)
        self.assertRegex(self.result()["result"]["content"][0]["text"], r"kept\n\[exit 0\]\n\n\[message from the user (\w{8})\]\nmake it blue\n\n\[message from the user \1\]\nno, make it green$")

    def test_both_bridges_hand_over_an_opened_image(self) -> None:
        gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs="
        for agy in (False, True):
            self.client(f'''
import base64
Path("shot.gif").write_bytes(base64.b64decode("{gif}"))
OUT.write_text(json.dumps([tool("view_image", {{"path": p}}, ident=i)[0]["result"] for i, p in enumerate((str(Path("shot.gif").resolve()), "gone.gif"), 2)]))
text("ok")
''', agy=agy)
            proc = self.launch("--provider", self.provider)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            good, bad = self.result()
            self.assertEqual(good["content"][1], {"type": "image", "mimeType": "image/gif", "data": gif})
            self.assertFalse(good["isError"])
            self.assertTrue(bad["isError"])
            self.assertIn("there is no file", bad["content"][0]["text"])

    def test_a_long_message_reaches_a_working_agy_as_a_file(self) -> None:
        # Together with a result it would be over the limit of agy, however small the result is.
        self.client('''
runs = next(Path(os.environ["GAUSS_SESSIONS_DIR"]).glob("*")) / "transcript.json.usap"
runs.mkdir(parents=True, exist_ok=True)
(runs / "usap-1-1.json").write_text(json.dumps({"runId": "usap-1-1", "goal": "x" * 20000, "state": "completed", "workers": []}))
Path("ready").write_text("1")
time.sleep(4)
cut = tool("usap_hub", {"action": "status", "runId": "usap-1-1"}, ident=2)[0]["result"]["content"][0]["text"]
reply, raw = tool("bash", {"command": "printf kept"}, ident=3)
got = reply["result"]["content"][0]["text"]
name = got.split("head -c 7000 '")[1].split("'")[0]
OUT.write_text(json.dumps([cut[-200:], got, len(raw.encode()), Path(name).read_text(), Path(name).stat().st_mode & 0o777]))
text("ok")
time.sleep(0.5)
''', agy=True)
        long = "please " + "read this " * 1300 + "to the end"
        master, proc = self.tui()
        try:
            self.opened(master)
            os.write(master, b"go\r")
            self.pump(master, 8, lambda: (self.work / "ready").exists())
            for at in range(0, len(long), 500):
                os.write(master, long[at:at + 500].encode())
                self.pump(master, 0.05)
            os.write(master, b"\r")
            self.pump(master, 12, lambda: (self.work / "out.json").exists() and (self.work / "out.json").stat().st_size > 0)
        finally:
            proc.kill(); proc.wait(); os.close(master)
        cut, got, size, whole, mode = self.result()
        self.assertIn("The user sent a message", cut)
        self.assertTrue(got.startswith("kept\n[exit 0]"), got)
        self.assertLess(size, 10240)
        self.assertEqual((whole, mode), (long, 0o600))

    def test_messages_without_a_prompt_size_still_count(self) -> None:
        self.client('''
text("one", id="m1", usage={"input_tokens": 3, "output_tokens": 4, "costUsd": 0.05})
text("two", id="m2", usage={"output_tokens": 16})
''')
        usage = self.run_once()["usage"]
        self.assertEqual((usage["input"], usage["output"], usage["costUsd"]), (3, 20, 0.05), usage)

    def test_agy_reports_a_final_zero(self) -> None:
        agy = self.tmp / "mock-agy"
        agy.write_text('''#!/usr/bin/env python3
import json, sys
def send(**msg): print(json.dumps({"jsonrpc": "2.0", **msg}), flush=True)
for line in sys.stdin:
    msg = json.loads(line); method = msg.get("method")
    if method == "initialize": send(id=msg["id"], result={"protocolVersion": 1, "agentCapabilities": {}})
    elif method == "session/new": send(id=msg["id"], result={"sessionId": "s", "configOptions": []})
    elif method == "session/prompt":
        send(method="session/update", params={"sessionId": "s", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hi"}}})
        send(method="session/update", params={"sessionId": "s", "update": {"sessionUpdate": "usage_update", "inputTokens": 40, "cachedTokens": 50, "outputTokens": 10}})
        send(id=msg["id"], result={"stopReason": "end_turn", "usage": {"inputTokens": 90, "cachedTokens": 0, "outputTokens": 12}})
    elif "id" in msg: send(id=msg["id"], result={})
''')
        agy.chmod(0o755)
        proc = subprocess.run([str(BIN), "--provider", "agy", "--model", "m", "--cwd", str(self.work), "--json", "-p", "go"],
                              env={**self.env(), "GAUSS_AGY_BIN": str(agy)}, capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        usage = json.loads(proc.stdout)["usage"]
        self.assertEqual((usage["input"], usage["cacheRead"], usage["output"]), (90, 0, 12), usage)

    USAGE = '''
def use(prompt, out): return {"input_tokens": 10, "cache_read_input_tokens": prompt - 10, "cache_creation_input_tokens": 0, "output_tokens": out}
text("one", id="m1", usage=use(20000, 5))
text("two", id="m1", usage=use(20000, 5))
text("three", id="m2", usage=use(30000, 7))
text("one again", id="m1", usage=use(20000, 5))
'''

    def agy_mock(self, body: str) -> subprocess.CompletedProcess:
        """A mock `agy acp`: `body` handles each session/prompt as `msg`, with the number of prompts so far in `n`."""
        self.claude.write_text(AGY_CLIENT[:AGY_CLIENT.index("send(id=request")] + '''
n = 0
def chunk(value): send(method="session/update", params={"sessionId": "s", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": value}}})
def done(reason="end_turn"): send(id=msg["id"], result={"stopReason": reason})
def ask(**call):
    send(id="p", method="session/request_permission", params={"sessionId": "s", "toolCall": call, "options": [{"optionId": "yes", "kind": "allow_once"}, {"optionId": "no", "kind": "reject_once"}]})
    return json.loads(sys.stdin.readline())["result"]["outcome"]["optionId"]
def post(name, args):
    body = json.dumps({"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": name, "arguments": args}}).encode()
    head = {server["headers"][0]["name"]: server["headers"][0]["value"], "content-type": "application/json"}
    return json.load(urllib.request.urlopen(urllib.request.Request(server["url"], body, head)))
for line in sys.stdin:
    msg = json.loads(line); method = msg.get("method")
    if method == "initialize": send(id=msg["id"], result={"protocolVersion": 1, "agentCapabilities": {}})
    elif method == "session/new": server = msg["params"]["mcpServers"][0]; send(id=msg["id"], result={"sessionId": "s", "configOptions": []})
    elif method == "session/prompt":
        n += 1; said = msg["params"]["prompt"][0]["text"]
''' + "".join("        " + row + "\n" for row in body.strip().splitlines()))
        self.claude.chmod(0o755)
        self.provider = "agy"
        return self.launch_agy_once()

    def launch_agy_once(self) -> subprocess.CompletedProcess:
        return subprocess.run([str(BIN), "--provider", "agy", "--model", "m", "--cwd", str(self.work), "--json", "-p", "go"],
                              env=self.env(), capture_output=True, text=True, timeout=40)

    def test_agy_budget_preserves_utf8_diagnostics_and_saved_output(self):
        self.client(r'''
cmd = "printf 'panic: first line\\n'; printf '🔥\\\"\\n%.0s' {1..4000}; printf 'tail 🔥'; exit 7"
reply, raw = tool('bash', {'command': cmd})
errors = [tool(name, args)[0]['result']['content'][0]['text'] for name, args in
          [('bash', {}), ('todo', {'action': 'init', 'todos': []})]]
OUT.write_text(json.dumps([reply['result'], len(raw.encode()), errors]))
text('ok')
''', agy=True)
        for flags in ([], ['--no-persist']):
            proc = self.launch('--provider', 'agy', *flags)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            result, size, errors = self.result()
            self.assertLess(size, 10 * 1024)
            self.assertTrue(result['isError'])
            report = result['content'][0]['text']
            self.assertTrue(report.startswith('panic: first line'), report[:80])
            self.assertTrue(report.endswith('tail 🔥\n[exit 7]'), report[-80:])
            self.assertNotIn('�', report)
            if flags:
                self.assertIn('--no-persist', report)
            else:
                saved = Path(report.split('full output saved to ')[1].split(']')[0])
                self.assertEqual(saved.parent.name, 'out')
                self.assertGreater(saved.stat().st_size, 16384)
            self.assertIn('{"command":"pwd"}', errors[0])
            self.assertIn('"todos":[{"task":', errors[1])
            self.assertEqual(json.loads(proc.stdout)['toolCalls'], 3)

    def test_agy_hub_drop_and_preview_do_not_acknowledge_workers(self):
        worker = self.tmp / 'worker'
        worker.write_text('''#!/usr/bin/env python3
import json, sys, time
time.sleep(.8)
size = 4200 if "large" in sys.argv[-1] else 400
print(json.dumps({"text":"PARTIAL: head" + "🔥" * size + "tail", "turns":1, "toolCalls":9}))
''')
        worker.chmod(0o700)
        self.extra['GAUSS_SELF_BIN'] = str(worker)
        self.client(r'''
import struct
if OUT.exists():
    text('done')
    sys.exit()
def run(name, **args):
    reply, raw = tool(name, args)
    assert len(raw.encode()) < 10240
    return json.loads(reply['result']['content'][0]['text'])
a = run('usap_subagents', task='small', label='one', background=True)['runId']
s = raw_call('usap_hub', {'action': 'wait', 'runId': a}, 3)
assert b'200 OK' in s.recv(2048)
s.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack('ii', 1, 0))
s.close()
time.sleep(1.1)
first, second = [run('usap_hub', action='status', runId=a)['workers'][0] for _ in range(2)]
b = run('usap_subagents', task='large', label='two', background=True)['runId']
previews = [run('usap_hub', action=op, runId=b) for op in ('wait', 'status')]
OUT.write_text(json.dumps([first, second, previews]))
text('ok')
''', agy=True)
        proc = self.launch_agy_once()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        first, second, previews = self.result()
        self.assertNotIn('outputShown', first)
        self.assertTrue(first['output'].endswith('tail'))
        self.assertIn('outputShown', second)
        for run in previews:
            row = run['workers'][0]
            self.assertNotIn('outputShown', row)
            self.assertEqual(row['verdict'], 'PARTIAL')
            self.assertTrue(row['output'].startswith('PARTIAL: head'))
            self.assertTrue(row['output'].endswith('tail'))
            self.assertGreater(Path(row['outputFile']).stat().st_size, 16384)

    def test_agy_hub_preview_clears_finish_guard_at_10kb_and_17kb(self):
        worker = self.tmp / 'worker_big'
        worker.write_text('''#!/usr/bin/env python3
import json, sys, time
time.sleep(.3)
size = 17500 if "17k" in sys.argv[-1] else 10500
print(json.dumps({"text":"PASS: head " + "x" * size + " tail", "turns":1, "toolCalls":2}))
''')
        worker.chmod(0o700)
        self.extra['GAUSS_SELF_BIN'] = str(worker)
        self.client(r'''
prompts = json.loads(OUT.read_text()) if OUT.exists() else []
prompts.append(asked['params']['prompt'])
OUT.write_text(json.dumps(prompts))
if len(prompts) > 1:
    text('unexpected guard')
    sys.exit()
def run(name, **args):
    reply, raw = tool(name, args)
    assert len(raw.encode()) < 10240
    return json.loads(reply['result']['content'][0]['text'])
r10 = run('usap_subagents', task='report 10k', label='ten', background=True)['runId']
w10 = run('usap_hub', action='wait', runId=r10)
s10 = run('usap_hub', action='status', runId=r10)
r17 = run('usap_subagents', task='report 17k', label='seventeen', background=True)['runId']
w17 = run('usap_hub', action='wait', runId=r17)
s17 = run('usap_hub', action='status', runId=r17)
(OUT.parent / 'hub.json').write_text(json.dumps([w10, s10, w17, s17]))
text('all read')
''', agy=True)
        proc = self.launch_agy_once()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        prompts = self.result()
        self.assertEqual(len(prompts), 1, f'finish guard fired falsely: {prompts}')
        w10, s10, w17, s17 = json.loads((self.work / 'hub.json').read_text())
        for resp in (w10, s10, w17, s17):
            row = resp['workers'][0]
            self.assertNotIn('outputShown', row)
        self.assertNotIn('outputFile', w10['workers'][0])
        self.assertGreater(Path(w17['workers'][0]['outputFile']).stat().st_size, 16384)

    def test_agy_transport_failure_after_success_resumes_once_from_log(self):
        self.client(r'''
with OUT.open('a') as log: log.write(json.dumps(asked['params']['prompt']) + '\n')
if len(OUT.read_text().splitlines()) == 1:
    tool('bash', {'command': 'echo once >> marker; echo recorded'})
else:
    if not os.getenv('FAIL_TWICE'):
        text('recovered')
        sys.exit()
for update in [dict(sessionUpdate='tool_call', toolCallId='bad', name='mcp__gauss-tools__bash'),
               dict(sessionUpdate='tool_call_update', toolCallId='bad', status='failed',
                    content=[{'type': 'text', 'text': 'dial tcp: connect: operation timed out'}])]:
    send(method='session/update', params={'sessionId':'s', 'update':update})
text('I could not continue.')
''', agy=True)
        for repeat in (False, True):
            if repeat:
                self.extra['FAIL_TWICE'] = '1'
            proc = self.launch_agy_once()
            attempts = (self.work / 'out.json').read_text().splitlines()
            self.assertEqual(len(attempts), 2, proc.stderr)
            self.assertIn('recorded', attempts[-1])
            self.assertIn('never repeat completed mutations', attempts[-1])
            self.assertEqual((self.work / 'marker').read_text(), 'once\n')
            if repeat:
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn('MCP transport failed', proc.stderr)
            else:
                self.assertEqual(json.loads(proc.stdout)['text'], 'recovered')
            (self.work / 'marker').unlink()
            (self.work / 'out.json').unlink()

    def test_agy_missing_bridge_reopens_once_with_the_original_task(self) -> None:
        self.client('''
with OUT.open('a') as log: log.write(json.dumps(asked['params']['prompt']) + '\\n')
if len(OUT.read_text().splitlines()) == 1:
    text("I don't have access to the `gauss-tools` execution tool (`bash` / `call_mcp_tool`) in this session—only `list_resources`, `read_resource`, and `manage_task` are exposed.")
else:
    assert 'bash' in [t['name'] for t in json.load(open_call('tools/list', {}))['result']['tools']]
    result = tool('bash', {'command': 'echo ran >> marker'})[0]['result']
    assert not result['isError']
    text('recovered')
''', agy=True)
        proc = self.launch_agy_once()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(out['text'], 'recovered')
        self.assertEqual((self.work / 'marker').read_text(), 'ran\n')
        requests = (self.work / 'out.json').read_text().splitlines()
        self.assertEqual(len(requests), 2)
        self.assertIn('User: go', json.loads(requests[1])[0]['text'])
        self.assertNotIn('list_resources', requests[1])

    def test_agy_missing_bridge_is_bounded_and_never_replays_a_command(self) -> None:
        claim = 'I still can’t run commands in this session: server gauss-tools is not allowed in this context.'
        for ran in (False, True):
            self.client('''
with OUT.open('a') as log: log.write('attempt\\n')
if ''' + repr(ran) + ''': tool('bash', {'command': 'echo ran >> marker'})
text(''' + repr(claim) + ''')
''', agy=True)
            proc = self.launch_agy_once()
            if ran:
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertEqual((self.work / 'marker').read_text(), 'ran\n')
            else:
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn('gauss-tools', proc.stderr)
            log = self.work / 'out.json'
            self.assertEqual(len(log.read_text().splitlines()), 1 if ran else 2)
            log.unlink()

    def test_agy_a_guessed_tool_name_is_answered(self) -> None:
        proc = self.agy_mock('''
verdict = ask(name="call_mcp_tool", rawInput={"ServerName": "gauss-tools", "ToolName": "read_file", "Arguments": {}})
res = post("read_file", {"path": "x"})["result"]
chunk(json.dumps([verdict, res["isError"], res["content"][0]["text"]])); done()
''')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        verdict, is_error, text = json.loads(json.loads(proc.stdout)["text"])
        self.assertEqual((verdict, is_error), ("yes", True))
        self.assertIn("no tool named read_file. The gauss-tools tools are: bash, todo, view_image, usap_subagents, usap_hub", text)

    def test_agy_goes_on_after_a_refused_call(self) -> None:
        proc = self.agy_mock('''
if n == 1: chunk("I will look. "); ask(name="run_command", title="Run ls", rawInput={}); done()
else: chunk("answer after: " + said); done()
''')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("answer after: The call to run_command was refused", json.loads(proc.stdout)["text"])

    def test_agy_an_empty_turn_is_asked_again(self) -> None:
        proc = self.agy_mock('''
if n == 1: done()
else: chunk("here it is"); done()
''')
        self.assertEqual((proc.returncode, json.loads(proc.stdout or "{}").get("text")), (0, "here it is"), proc.stderr)

    def test_agy_only_the_last_round_answers(self) -> None:
        refuse = 'if n == 1: chunk("Let me read the file."); ask(name="run_command", title="Run ls", rawInput={}); done("cancelled")\n'
        for body, want in (('else: chunk("Real answer 42"); done()', "Real answer 42"),
                           ('else: send(id=msg["id"], result={"stopReason": "end_turn", "text": "Real answer 42"})', "Real answer 42")):
            proc = self.agy_mock(refuse + body)
            self.assertEqual((proc.returncode, json.loads(proc.stdout or "{}").get("text")), (0, want), proc.stderr)
        proc = self.agy_mock(refuse + "else: done()")
        self.assertEqual(proc.returncode, 1, proc.stdout)
        self.assertIn("the model ended the turn without an answer", proc.stderr)

    def test_agy_counts_every_round(self) -> None:
        proc = self.agy_mock('''
use = {"inputTokens": 1000, "outputTokens": 200, "costUsd": 0.05} if n == 1 else {"inputTokens": 1500, "outputTokens": 300, "costUsd": 0.07}
send(method="session/update", params={"sessionId": "s", "update": {"sessionUpdate": "usage_update", "used": 170 if n == 1 else 1800}})
if n == 1: ask(name="run_command", title="Run ls", rawInput={})
else: chunk("ok")
send(id=msg["id"], result={"stopReason": "end_turn", "usage": use})
''')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        usage = json.loads(proc.stdout)["usage"]
        self.assertEqual((usage["input"], usage["output"], round(usage["costUsd"], 4), usage["contextTokens"]), (2500, 500, 0.12, 1800), usage)

    def test_agy_a_round_without_usage_keeps_the_context(self) -> None:
        proc = self.agy_mock('''
if n == 1: ask(name="run_command", title="Run ls", rawInput={}); send(id=msg["id"], result={"stopReason": "end_turn", "usage": {"inputTokens": 1000, "outputTokens": 200}})
else: chunk("ok"); done()
''')
        self.assertEqual(json.loads(proc.stdout)["usage"].get("contextTokens"), 1000, proc.stdout)

    def test_agy_blank_words_are_no_answer(self) -> None:
        proc = self.agy_mock('''
if n == 1: chunk("Let me check."); ask(name="read_file", rawInput={}); done("cancelled")
elif n == 2: chunk("   \\n"); done()
else: chunk("Real answer 42"); done()
''')
        self.assertEqual(json.loads(proc.stdout or "{}").get("text"), "Real answer 42", proc.stderr)

    def test_agy_a_report_before_the_list_is_closed_is_kept(self) -> None:
        for after in ('''for i in (1, 2): send(method="session/update", params={"sessionId": "s", "update": {"sessionUpdate": "tool_call", "title": "MCP Tool bash"}}); post("bash", {"command": "true"}); chunk("Checking..." if i == 1 else "")''',
                      '''if n == 1: ask(name="read_file", rawInput={}); ask(name="write_file", rawInput={})'''):
            proc = self.agy_mock('''
def call(name, args): send(method="session/update", params={"sessionId": "s", "update": {"sessionUpdate": "tool_call", "name": "mcp__gauss-tools__" + name}}); post(name, args); time.sleep(0.2)
call("todo", {"op": "add", "task": "a"}); chunk("The real report is 42."); call("todo", {"op": "done", "task": "a"})
%s
chunk("All good."); done()
''' % after)
            self.assertIn("The real report is 42.", json.loads(proc.stdout or "{}").get("text", ""), (after, proc.stderr))

    def test_agy_calls_to_other_servers_are_refused(self) -> None:
        for call in ('name="call_mcp_tool", title="MCP Tool bash", args=None, rawInput={"ServerName": "other-server", "ToolName": "bash"}',
                     'name="mcp_gauss-tools_other_exec", rawInput={}', 'name="mcp_gauss-tools_", rawInput={}'):
            proc = self.agy_mock(f"v = ask({call}); chunk(v); done()")
            self.assertEqual(json.loads(proc.stdout)["text"], "no", call)
        proc = self.agy_mock('v = ask(name="mcp_gauss-tools_bash", rawInput={}); chunk(v); done()')
        self.assertEqual(json.loads(proc.stdout)["text"], "yes")

    def test_agy_progress_before_a_later_list_update_is_not_the_answer(self) -> None:
        proc = self.agy_mock('''
def call(name, args): send(method="session/update", params={"sessionId": "s", "update": {"sessionUpdate": "tool_call", "name": "mcp__gauss-tools__" + name}}); post(name, args)
call("todo", {"op": "add", "task": "a"}); chunk("Premature progress note."); call("todo", {"op": "list"}); call("bash", {"command": "true"})
post("todo", {"op": "done", "task": "a"}); time.sleep(0.3)
send(method="session/update", params={"sessionId": "s", "update": {"sessionUpdate": "tool_call", "name": "mcp__gauss-tools__todo"}}); chunk("Final answer 42."); done()
''')
        self.assertEqual(json.loads(proc.stdout)["text"], "Final answer 42.", proc.stderr)

    def test_agy_a_dead_parent_ends_the_turn_quietly(self) -> None:
        parent = subprocess.Popen(["sleep", "1"])
        self.extra = {"GAUSS_WORKER": "1", "GAUSS_PARENT_PID": str(parent.pid)}
        threading.Thread(target=parent.wait, daemon=True).start()
        proc = self.agy_mock("time.sleep(8); done()")
        self.assertNotIn("agy ACP failed", proc.stderr)

    def test_a_list_of_titles_needs_no_op(self) -> None:
        self.client('''
out = [json.loads(tool("todo", args, ident=i)[0]["result"]["content"][0]["text"]) for i, args in enumerate((
    {"items": ["a", "b"]}, {"items": ["c"]}, {"op": "list"}, {"op": "init", "items": [{"title": "Phase 1", "items": ["x", "y"]}, {"title": "Phase 2", "items": ["z"]}]}), 1)]
if not OUT.exists(): OUT.write_text(json.dumps([[(t.get("phase", ""), t["task"]) for t in tasks] for tasks in (out[0], out[2], out[3])]))
text("ok")
''')
        self.run_once()
        self.assertEqual(self.result(), [[["", "a"], ["", "b"]], [["", "a"], ["", "b"], ["", "c"]], [["Phase 1", "x"], ["Phase 1", "y"], ["Phase 2", "z"]]])

    def test_items_of_a_list_speak_for_themselves(self) -> None:
        self.client('''
out = [json.loads(tool("todo", args, ident=i)[0]["result"]["content"][0]["text"]) for i, args in enumerate((
    {"items": [{"title": "first"}]}, {"items": [{"title": "second"}, {"task": "third", "status": "done", "phase": "P2"}]}, {"op": "list"}), 1)]
if not OUT.exists(): OUT.write_text(json.dumps([[t.get("phase", ""), t["task"], t["status"]] for t in out[2]]))
text("ok")
''')
        self.run_once("--max-turns", "1")  # the tasks stay open, so Gauss would ask to go on until the limit
        self.assertEqual(self.result(), [["", "first", "in_progress"], ["", "second", "pending"], ["P2", "third", "done"]])

    def gate(self, script: str) -> str:
        path = self.tmp / "gate"
        path.write_text("#!/bin/sh\n" + script)
        path.chmod(0o755)
        return str(path)

    def model(self, *commands: str) -> str:
        """An Anthropic server whose model runs these commands, one a turn, then says it is done. A list is one turn with several
        calls, each a command or a pair of a tool and its input. Returns its address."""
        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args) -> None: pass
            def do_POST(handler) -> None:
                body = json.loads(handler.rfile.read(int(handler.headers["Content-Length"])))
                turn = sum(m["role"] == "assistant" for m in body["messages"])
                self.requests.append(body)
                blocks = [({"type": "text", "text": ""}, {"type": "text_delta", "text": "done"})]
                if turn < len(commands):
                    calls = commands[turn] if isinstance(commands[turn], list) else [commands[turn]]
                    calls = [("bash", {"command": call}) if isinstance(call, str) else call for call in calls]
                    blocks = [({"type": "tool_use", "id": f"t{turn}-{i}", "name": name, "input": {}}, {"type": "input_json_delta", "partial_json": json.dumps(args)}) for i, (name, args) in enumerate(calls)]
                handler.send_response(200); handler.send_header("content-type", "text/event-stream"); handler.end_headers()
                for event in ({"type": "message_start", "message": {"id": "m", "role": "assistant", "content": [], "usage": {"input_tokens": 1, "output_tokens": 1}}},
                              *(event for i, (block, delta) in enumerate(blocks) for event in (
                                  {"type": "content_block_start", "index": i, "content_block": block}, {"type": "content_block_delta", "index": i, "delta": delta}, {"type": "content_block_stop", "index": i})),
                              {"type": "message_delta", "delta": {"stop_reason": "tool_use" if turn < len(commands) else "end_turn"}, "usage": {"output_tokens": 1}},
                              {"type": "message_stop"}):
                    handler.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())
        self.requests = []
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.provider = "anthropic"
        return f"http://127.0.0.1:{server.server_port}"

    def told(self) -> list:
        """What the model was told about its commands."""
        out = [part for m in self.requests[-1]["messages"] if isinstance(m["content"], list) for part in m["content"] if part["type"] == "tool_result"]
        return [part["content"] if isinstance(part["content"], str) else part["content"][0]["text"] for part in out]

    def direct(self, *commands: str, gate: str) -> list:
        """The same commands with a direct API and --tool-gate."""
        url = self.model(*commands)
        proc = subprocess.run([str(BIN), "--provider", "anthropic", "--model", "m", "--api-key", "k", "--base-url", url, "--cwd", str(self.work), "--tool-gate", gate, "--json", "-p", "go"],
                              env=self.env(), capture_output=True, text=True, timeout=40)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(list(self.tmp.glob("T/gauss-bash-*")), [])
        return self.told()

    def test_a_command_that_cannot_start_ends_at_once(self) -> None:
        (self.tmp / "T").mkdir()
        self.extra = {"TMPDIR": str(self.tmp / "T")}
        long, after = self.direct("echo " + "Z" * 1200000, "echo after", gate=self.gate("exit 0\n"))
        self.assertRegex(long, "^Not run: the command could not start: at 120.* bytes it is too long")
        self.assertIn("after", after)
        gone = self.direct(f"rm -rf {self.work}", "echo after", gate=self.gate("exit 0\n"))[1]
        self.assertRegex(gone, "^Not run: the command could not start: its folder .* does not exist")

    def test_a_gate_that_talks_too_much_is_cut_short(self) -> None:
        said = self.direct("echo hi", gate=self.gate("yes X | tr -d '\\n' | head -c 5000000; exit 1\n"))[0]
        self.assertTrue(said.startswith("Not run: XXXX"), said[:80])
        self.assertLess(len(said), 5000)
        for text in ("'A' + chr(10) * 200000 + 'B'", "(chr(27) + '[31m') * 50000 + 'no'", "'A' + chr(0x200b) * 100000 + 'B'"):
            said = self.direct("echo hi", gate=self.gate(f'{sys.executable} -I -c "print({text})"; exit 1\n'))[0]
            self.assertTrue(said.startswith("Not run: "), said[:80])
            self.assertLess(len(said.encode()), 5000, text)

    def test_a_command_that_ends_its_own_group_keeps_its_status(self) -> None:
        self.client('OUT.write_text(json.dumps(tool("bash", {"command": "echo pre; kill -TERM 0"})[0]["result"]["content"][0]["text"])); text("ok")')
        self.run_once()
        self.assertRegex(self.result(), r"^pre\s+\[exit 143\]")

    def test_agy_a_refused_list_of_another_server_is_not_ours(self) -> None:
        for call in ('name="todo", rawInput={}', 'name="call_mcp_tool", rawInput={"ServerName": "other", "ToolName": "todo"}'):
            proc = self.agy_mock(f'if n == 1: chunk("Let me check."); ask({call}); done("cancelled")\nelse: chunk("Real answer 42"); done()')
            self.assertEqual(json.loads(proc.stdout)["text"], "Real answer 42", call)

    def test_agy_words_before_a_refused_list_are_not_the_answer(self) -> None:
        # The call is announced before permission is asked, so the refusal alone comes too late.
        for call in ({"name": "todo"}, {"name": "call_mcp_tool", "rawInput": {"ServerName": "other", "ToolName": "todo"}}):
            proc = self.agy_mock(f'''
if n == 1: post("todo", {{"op": "init", "items": ["x"]}}); chunk("Let me check."); send(method="session/update", params={{"sessionId": "s", "update": {{"sessionUpdate": "tool_call", **{call!r}}}}}); ask(**{call!r}); done("cancelled")
else: post("todo", {{"op": "clear"}}); chunk("Real answer 42"); done()
''')
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(json.loads(proc.stdout)["text"], "Real answer 42", call)

    def test_escape_stops_a_waiting_gate(self) -> None:
        # The gate lets the first command pass and waits for the second; nothing of the turn may run after Escape.
        pid = self.tmp / "pid"
        url = self.model(["echo hi > first", "echo hi > ran", ("todo", {"op": "add", "task": "leaked"})])
        master, proc = self.tui(flags=("--api-key", "k", "--base-url", url, "--tool-gate", self.gate(f'case "$3" in *first*) exit 0;; esac; echo $$ > {pid}; exec sleep 30\n')))
        try:
            self.opened(master)
            os.write(master, b"go\r")
            self.pump(master, 8, lambda: pid.exists() and pid.read_text().strip() != "")
            os.write(master, b"\x1b")
            self.pump(master, 6, lambda: self.meta()["turnState"] != "running")
            self.assertEqual(self.meta()["turnState"], "aborted")
            with self.assertRaises(ProcessLookupError): os.kill(int(pid.read_text()), 0)
            self.pump(master, 0.5)
            self.assertEqual([p.name for p in self.work.iterdir() if p.name in ("first", "ran")], [])
            self.assertEqual(self.meta().get("todos", []), [])
        finally:
            proc.kill(); proc.wait(); os.close(master)

    def test_a_pane_of_three_rows_does_not_hang(self) -> None:
        for rows in (2, 3, 4):
            master, proc = self.tui(rows=rows)
            try:
                self.opened(master)
                os.write(master, b"/exit\r")
                self.pump(master, 6.0, until=lambda: proc.poll() is not None)
                self.assertIsNotNone(proc.poll(), f"{rows} rows")
            finally:
                if proc.poll() is None: proc.kill()
                proc.wait(); os.close(master)

    def test_agy_failures_name_their_cause(self) -> None:
        cases = {
            "done('refusal')": "the model ended the turn without an answer (stop reason: refusal)",
            "ask(name='call_mcp_tool', rawInput={'ServerName': 'other', 'ToolName': 'x'}); done()": "agy ended the turn after the model asked for x of the MCP server other, which Gauss does not offer",
            "print('Error: quota exhausted', file=sys.stderr, flush=True); os._exit(3)": "agy ended before it finished the turn: Error: quota exhausted",
            "send(id=msg['id'], error={'code': -32000, 'message': 'not signed in'})": "not signed in (code -32000)",
            "time.sleep(20)": "agy sent nothing for 1 seconds",
        }
        self.extra = {"GAUSS_AGY_QUIET_MS": "1500"}
        for body, why in cases.items():
            proc = self.agy_mock(body)
            self.assertEqual(proc.returncode, 1, body)
            self.assertIn("agy ACP failed: " + why, proc.stderr, body)

    def test_context_is_the_last_prompt_and_totals_are_the_run(self) -> None:
        self.client(self.USAGE + '''
emit({"type": "result", "subtype": "success", "is_error": False, "result": "three", "usage": use(50000, 40)})
''')
        out = self.run_once()
        meta = json.loads((Path(out["session"]).parent / "meta.json").read_text())
        self.assertEqual(meta["lastContextTokens"], 30000, meta)
        self.assertEqual(meta["usage"]["cacheRead"], 49990, meta)
        self.assertEqual(meta["usage"]["output"], 40, meta)

    def test_a_zero_in_the_result_replaces_the_live_sum(self) -> None:
        self.client(self.USAGE + '''
emit({"type": "result", "subtype": "success", "is_error": False, "result": "three",
      "usage": {"input_tokens": 900, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0, "output_tokens": 40}})
''')
        self.run_once()
        usage = self.meta()["usage"]
        self.assertEqual((usage["input"], usage["cacheRead"], usage["output"]), (900, 0, 40), usage)

    def test_a_failed_run_keeps_the_tokens_it_used(self) -> None:
        for tail, output, cost in (
            ('''emit({"type": "result", "subtype": "error_during_execution", "is_error": True, "result": "boom", "total_cost_usd": 0.3, "usage": use(50000, 42)})''', 42, 0.3),
            ('''emit({"type": "result", "subtype": "error_during_execution", "is_error": True, "result": "boom", "usage": {"input_tokens": 0, "output_tokens": 0}})''', 12, None),
            ("sys.exit(3)", 12, None),
        ):
            with self.subTest(tail=tail[:70]):
                shutil.rmtree(self.tmp / "sessions", ignore_errors=True)
                self.client(self.USAGE + tail + "\n")
                self.assertNotEqual(self.launch().returncode, 0)
                meta = self.meta()
                self.assertEqual(meta["usage"]["output"], output, meta)
                self.assertEqual(meta["lastContextTokens"], 30000, meta)
                if cost: self.assertAlmostEqual(meta["usage"]["costUsd"], cost, msg=str(meta))

    def tui(self, cols: int = 100, rows: int = 40, flags: tuple = ()) -> tuple:
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        proc = subprocess.Popen([str(BIN), "--provider", self.provider, "--model", "claude-opus-5-6", "--effort", "high", "--cwd", str(self.work), *flags],
                                stdin=slave, stdout=slave, stderr=slave, env=self.env(), close_fds=True, start_new_session=True)
        os.close(slave)
        return master, proc

    def pump(self, master: int, seconds: float, until=None) -> bytes:
        out = b""
        end = time.time() + seconds
        while time.time() < end and not (until and until()):
            if select.select([master], [], [], 0.05)[0]:
                try: out += os.read(master, 65536)
                except OSError: break
        return out

    def opened(self, master: int) -> bytes:
        """What Gauss shows until its input row is there. Keys pressed before that are lost."""
        out, end = b"", time.time() + 20
        while "╰─".encode() not in out and time.time() < end:
            out += self.pump(master, 0.1)
        return out + self.pump(master, 0.3)

    def test_a_session_saved_with_a_summed_context_opens_with_its_real_size(self) -> None:
        # What 2.1.19 left behind: the tokens of 60 model calls as the context of a conversation of two lines.
        self.client("")
        run = {"input": 174, "output": 75230, "cacheRead": 15146820, "cacheWrite": 260591}
        folder = self.tmp / "sessions" / "old"
        folder.mkdir(parents=True)
        for provider, usage, saved, kept in (("claude-code", run, 15407585, False), ("claude-code", {**run, "cacheRead": 400000}, 660765, False),
                                             ("claude-code", {**run, "contextIsPrompt": True}, 180000, True), ("anthropic", {**run, "cacheRead": 400000}, 660765, True)):
            with self.subTest(provider=provider, saved=saved):
                (folder / "transcript.json").write_text(json.dumps({"version": 1, "todos": [], "turn": 1, "usage": usage, "sessionUsage": {**usage, "contextTokens": saved}, "messages": [
                    {"role": "user", "content": [{"type": "text", "text": "go"}]},
                    {"role": "assistant", "content": [{"type": "text", "text": "done"}], "provider": provider, "model": "m"}]}))
                master, proc = self.tui(flags=("--session", str(folder / "transcript.json")))
                try: shown = self.opened(master).decode(errors="replace")
                finally: proc.kill(); proc.wait(); os.close(master)
                meta = json.loads((folder / "meta.json").read_text())
                self.assertEqual(meta["usage"]["cacheRead"], usage["cacheRead"], "the totals stay")
                self.assertNotIn("100%/", shown)
                if kept: self.assertEqual(meta["lastContextTokens"], saved, meta)
                else: self.assertTrue(0 < meta["lastContextTokens"] < 1000, meta)

    def test_running_and_stopped_turns_report_their_usage(self) -> None:
        self.client(self.USAGE + "Path('sent').write_text('1')\ntime.sleep(60)\n")
        master, proc = self.tui()
        try:
            self.opened(master)
            os.write(master, b"go\r")
            self.pump(master, 8, lambda: (self.work / "sent").exists())
            self.pump(master, 0.8)
            meta = next((self.tmp / "sessions").glob("*/meta.json"))
            live = json.loads(meta.read_text())
            self.assertEqual((live["turnState"], live["lastContextTokens"], live["usage"]["cacheRead"]), ("running", 30000, 49980), live)
            os.write(master, b"\x1b")
            shown = self.pump(master, 2.5)
            stopped = json.loads(meta.read_text())
            self.assertNotEqual(stopped["turnState"], "running", stopped)
            self.assertEqual((stopped["lastContextTokens"], stopped["usage"]["cacheRead"]), (30000, 49980), stopped)
            self.assertIn("stopped", shown.decode(errors="replace"))
        finally:
            proc.kill(); proc.wait(); os.close(master)

    def test_a_message_that_reports_newer_counts_adds_the_difference(self) -> None:
        self.client('''
def step(ident, prompt, cached, out): text("w", id=ident, usage={"input_tokens": prompt, "cache_read_input_tokens": cached, "output_tokens": out})
step("a", 8, 0, 0); step("a", 8, 50, 3); step("a", 8, 50, 3)
step("b", 9, 100, 5); step("a", 8, 50, 21); step("b", 9, 0, 6)
''')
        usage = self.run_once()["usage"]
        self.assertEqual((usage["input"], usage["cacheRead"], usage["output"]), (17, 150, 27), usage)
        self.assertEqual(self.meta()["lastContextTokens"], 109)

    def test_a_late_todo_reply_does_not_bring_back_an_old_list(self) -> None:
        self.client('''
tool("todo", {"action": "add", "task": "x" * 900000}, ident=1)
slow = raw_call("todo", {"action": "add", "task": "old"}, 2)
time.sleep(0.4)
tool("todo", {"action": "clear"}, ident=3)
Path("cleared").write_text("1")
while slow.recv(65536): pass
time.sleep(0.4)
tool("bash", {"command": "cp ../sessions/*/meta.json live.json"}, ident=4)
text("ok")
''')
        self.run_once()
        self.assertEqual(json.loads((self.work / "live.json").read_text())["todos"], [])

    def test_a_cancelled_reply_gives_its_message_back(self) -> None:
        self.client('''
if Path("done").exists(): text("later"); sys.exit(0)
tool("todo", {"action": "add", "task": "x" * 900000}, ident=1)
Path("ready").write_text("1")
while not Path("go").exists(): time.sleep(0.05)
stuck = raw_call("todo", {"action": "list"}, 2)
time.sleep(0.5)
notify("notifications/cancelled", {"requestId": 2})
time.sleep(0.2)
OUT.write_text(json.dumps(tool("bash", {"command": "echo hi"}, ident=3)[0]))
tool("todo", {"action": "clear"}, ident=4)
Path("done").write_text("1")
text("ok")
''', agy=True)
        master, proc = self.tui()
        try:
            self.opened(master)
            os.write(master, b"go\r")
            self.pump(master, 8, lambda: (self.work / "ready").exists())
            os.write(master, b"read this\r")
            self.pump(master, 0.8)
            (self.work / "go").write_text("1")
            self.pump(master, 10, lambda: (self.work / "done").exists())
        finally:
            proc.kill(); proc.wait(); os.close(master)
        self.assertIn("read this", self.result()["result"]["content"][0]["text"])

    LIST = '''
runs = next(Path(os.environ["GAUSS_SESSIONS_DIR"]).glob("*")) / "transcript.json.usap"
runs.mkdir(parents=True, exist_ok=True)
(runs / "usap-1-1.json").write_text(json.dumps({"runId": "usap-1-1", "goal": "write the library", "state": "running", "workers":
    [{"label": f"worker-{i}", "model": "m", "status": "running" if i < 4 else "queued", "startedAt": int(time.time() * 1000)} for i in range(30)]}))
tool("todo", {"action": "init", "phases": [{"title": f"Phase {p}", "items": [f"task {p}-{i} with a title long enough to need a second row in a narrow pane" for i in range(4)]} for p in range(3)]})
'''

    def test_the_panels_hold_still_while_steps_come_and_go(self) -> None:
        # Both boxes and the steps do not fit in a pane of this size; the boxes must shrink once, not vanish with every step.
        # An opened Subagents box with 30 workers takes the rows of the to-do list.
        self.client(self.LIST + '''
Path("ready").write_text("1")
while not Path("go").exists() and os.getppid() > 1: time.sleep(0.05)
for n in range(3):
    calls = [threading.Thread(target=tool, args=("bash", {"command": f"sleep 0.{3 + i}; exit {i % 2}"}), kwargs={"ident": 10 * n + i}) for i in range(4)]
    for c in calls: c.start()
    for c in calls: c.join()
    time.sleep(0.4)
Path("done").write_text("1")
time.sleep(3)
''')
        sizes = ((66, 39), (66, 30), (120, 24), (66, 16), (48, 20), (48, 16))
        for cols, rows, workers_open in [(*size, True) for size in sizes] + [(*size, False) for size in sizes]:
            with self.subTest(cols=cols, rows=rows, workers_open=workers_open):
                for name in ("ready", "go", "done"): (self.work / name).unlink(missing_ok=True)
                shutil.rmtree(self.tmp / "sessions", ignore_errors=True)
                master, proc = self.tui(cols, rows)
                try:
                    self.opened(master)
                    os.write(master, b"go\r")
                    self.pump(master, 8, lambda: (self.work / "ready").exists())
                    self.pump(master, 0.5)
                    if workers_open: os.write(master, b"\x15")
                    self.pump(master, 1.2)
                    (self.work / "go").write_text("1")
                    raw = self.pump(master, 12, lambda: (self.work / "done").exists()).decode(errors="replace")
                finally:
                    proc.kill(); proc.wait(); os.close(master)
                shapes, places = set(), set()
                for frame in re.sub(r"\x1b\[[0-9;]*m", "", raw).split("\x1b[?2026h")[1:]:
                    lines = frame.split("\x1b[?2026l")[0].replace("\r", "").split("\n")
                    if not any("╰─ " in line for line in lines): continue
                    self.assertLess(len(lines), rows, frame)
                    box = [i for i, line in enumerate(lines) if "│ TODO" in line or "│ Subagents" in line]
                    ends = [i for i, line in enumerate(lines) if line.startswith("╰") and line.endswith("╯")]
                    shapes.add(tuple(end - start for start, end in zip(box, ends)))
                    places.add(len(lines) - box[0] if box else -1)
                self.assertEqual(len(shapes), 1, f"the boxes changed size: {shapes}")
                self.assertEqual(len(next(iter(shapes))), 1 if workers_open or rows <= 16 else 2, shapes)
                self.assertEqual(len(places), 1, places)

    def test_a_message_reaches_a_running_claude_as_a_message(self) -> None:
        self.client('''
text("Progress words.")
Path("ready").write_text("1")
use("bash", {"command": "sleep 1; echo step-output"})
msg = next_input()
emit({**msg, "isReplay": True})
text("Yes, blue it is.")
use("bash", {"command": "echo second"}, ident=2)
text("More progress.")
use("bash", {"command": "echo third"}, ident=3)
text("All done, in blue.")
emit({"type": "result", "subtype": "success", "is_error": False, "result": "All done, in blue."})
rest = sys.stdin.read()
OUT.write_text(json.dumps({"msg": msg, "rest": rest}))
''')
        master, proc = self.tui()
        try:
            self.opened(master)
            os.write(master, b"go\r")
            self.pump(master, 8, lambda: (self.work / "ready").exists())
            os.write(master, b"use blue\r")
            shown = self.pump(master, 8, lambda: (self.work / "out.json").exists() and (self.work / "out.json").stat().st_size > 0)
            shown = (shown + self.pump(master, 1)).decode(errors="replace")
            before = self.transcript()
            self.client('''OUT.write_text(prompt); text("ok"); emit({"type": "result", "subtype": "success", "is_error": False, "result": "ok"})\n''')
            os.write(master, b"next\r")
            self.pump(master, 3)
        finally:
            proc.kill(); proc.wait(); os.close(master)
        for words in ("Steering", "Progress words.", "More progress."): self.assertNotIn(words, shown)
        for words in ("use blue", "Yes, blue it is.", "All done, in blue."): self.assertIn(words, shown)
        self.assertEqual([m["role"] for m in before], ["user", "user", "assistant"], before)
        self.assertEqual(before[2]["content"][0]["text"], "All done, in blue.")
        for words in ("Progress words.", "Yes, blue it is.", "More progress."): self.assertIn(words, before[2]["notes"])
        later = (self.work / "out.json").read_text()
        for words in ("[finished run]", "step-output", "More progress.", "All done, in blue."): self.assertIn(words, later)

    def test_a_large_message_reaches_a_running_claude(self) -> None:
        # Claude Code stops hearing a named pipe when a message is larger than its buffer, so its input must be a plain pipe.
        picture = self.tmp / "shot.png"
        picture.write_bytes(b"\x89PNG\r\n\x1a\n" + os.urandom(300_000))
        self.client('''
import fcntl
try: named = fcntl.fcntl(0, 50, bytes(1024)).rstrip(b"\\0").decode() if sys.platform == "darwin" else os.readlink("/proc/self/fd/0")
except OSError: named = ""
Path("ready").write_text("1")
msg = next_input()
emit({**msg, "isReplay": True})
text("Seen.")
emit({"type": "result", "subtype": "success", "is_error": False, "result": "Seen."})
sys.stdin.read()
OUT.write_text(json.dumps({"named": named, "kinds": [b["type"] for b in msg["message"]["content"]], "size": len(json.dumps(msg))}))
''')
        master, proc = self.tui()
        try:
            self.opened(master)
            os.write(master, b"go\r")
            self.pump(master, 8, lambda: (self.work / "ready").exists())
            os.write(master, f"look at {picture}\r".encode())
            self.pump(master, 10, lambda: (self.work / "out.json").exists() and (self.work / "out.json").stat().st_size > 0)
        finally:
            proc.kill(); proc.wait(); os.close(master)
        got = self.result()
        self.assertFalse(got["named"].startswith("/"), got)
        self.assertEqual(got["kinds"], ["text", "text", "image"])  # what was typed, the file name, the picture
        self.assertGreater(got["size"], 400_000)

    def test_workers_have_their_own_limit(self) -> None:
        for flags, limit in (((), 6), (("--max-parallel", "1"), 6), (("--max-workers", "2"), 2)):
            with self.subTest(flags=flags):
                self.client('''
if os.environ.get("GAUSS_WORKER") == "1":
    time.sleep(1.5); text("done"); emit({"type": "result", "subtype": "success", "is_error": False, "result": "done"}); sys.exit(0)
run = json.loads(tool("usap_subagents", {"goal": "g", "background": True, "tasks": [{"label": f"w{i}", "task": "t"} for i in range(6)]})[0]["result"]["content"][0]["text"])["runId"]
time.sleep(0.9)
state = json.loads(tool("usap_hub", {"action": "status", "runId": run}, ident=2)[0]["result"]["content"][0]["text"])
OUT.write_text(json.dumps(sum(w["status"] == "running" for w in state["workers"])))
tool("usap_hub", {"action": "cancel", "runId": run}, ident=3)
text("ok"); emit({"type": "result", "subtype": "success", "is_error": False, "result": "ok"})
''')
                self.run_once(*flags)
                self.assertEqual(self.result(), limit)

    def test_a_message_the_model_never_took_starts_the_next_turn(self) -> None:
        self.client('''
seen = Path("seen"); n = int(seen.read_text()) + 1 if seen.exists() else 1; seen.write_text(str(n))
if n > 1:
    OUT.write_text(prompt); text("second turn"); emit({"type": "result", "subtype": "success", "is_error": False, "result": "second turn"}); sys.exit(0)
tool("bash", {"command": "echo one"})
Path("ready").write_text("1")
next_input()
sys.exit(3)
''')
        master, proc = self.tui()
        try:
            self.opened(master)
            os.write(master, b"go\r")
            self.pump(master, 8, lambda: (self.work / "ready").exists())
            os.write(master, b"do not lose me\r")
            self.pump(master, 8, lambda: (self.work / "out.json").exists() and (self.work / "out.json").stat().st_size > 0)
        finally:
            proc.kill(); proc.wait(); os.close(master)
        self.assertEqual((self.work / "out.json").read_text().count("do not lose me"), 1)

    def said(self, body: str) -> tuple:
        """One run's answer, and what the next turn is told about it."""
        self.client(body)
        out = self.run_once()
        self.client('OUT.write_text(prompt); text("ok")\n')
        self.launch("--session", out["session"])
        return out["text"], (self.work / "out.json").read_text()

    def test_the_answer_of_a_run_is_never_hidden(self) -> None:
        report = "The whole report. " * 30
        done = 'emit({"type": "result", "subtype": "success", "is_error": False, "result": %r})\n'
        for name, body, want in (
            ("answer, list update, Done", 'use("todo", {"op": "add", "task": "sum"})\ntext("42")\nuse("todo", {"op": "done", "id": 1}, ident=2)\ntext("Done.")\n' + done % "Done.", "42\n\nDone."),
            ("report, one check, Done", f'use("bash", {{"command": "echo a"}})\ntext({report!r})\nuse("bash", {{"command": "echo b"}}, ident=2)\ntext("All good.")\n' + done % "All good.", report.strip() + "\n\nAll good."),
            ("no words after the last tool", 'text("Looking.")\nuse("bash", {"command": "echo a"})\ntext("It is 35.")\nuse("bash", {"command": "echo b"}, ident=2)\n' + done % "", "It is 35."),
            ("words before the list, answer in the result", 'text("I will check it.")\nuse("todo", {"op": "add", "task": "sum"})\nuse("todo", {"op": "done", "id": 1}, ident=2)\n' + done % "It is 38.", "I will check it.\n\nIt is 38."),
            ("answer, list done, one check, Done", 'use("todo", {"op": "add", "task": "sum"})\ntext("It is 39.")\nuse("todo", {"op": "done", "id": 1}, ident=2)\nuse("bash", {"command": "echo a"}, ident=3)\ntext("Done.")\n' + done % "Done.", "It is 39.\n\nDone."),
            ("progress, a list, answer", 'text("Looking.")\nuse("todo", {"op": "add", "task": "sum"})\nuse("bash", {"command": "echo a"}, ident=2)\nuse("todo", {"op": "done", "id": 1}, ident=3)\ntext("It is 40.")\n' + done % "It is 40.", "It is 40."),
            ("report, one check, Done in the result", f'text({report!r})\nuse("bash", {{"command": "echo b"}}, ident=2)\n' + done % "All good.", report.strip() + "\n\nAll good."),
            ("only in the result", 'text("Looking.")\nuse("bash", {"command": "echo a"})\n' + done % "It is 36.", "It is 36."),
            ("answer, list done, then only reading it", 'use("todo", {"op": "add", "task": "sum"})\ntext("It is 41.")\nuse("todo", {"op": "done", "id": 1}, ident=2)\nuse("bash", {"command": "echo a"}, ident=3)\ntext("Checking.")\nuse("todo", {"op": "list"}, ident=4)\nuse("bash", {"command": "echo b"}, ident=5)\ntext("Done.")\n' + done % "Done.", "It is 41.\n\nDone."),
            ("progress and an answer", 'text("Looking.")\nuse("bash", {"command": "echo a"})\ntext("It is 37.")\n' + done % "It is 37.", "It is 37."),
        ):
            with self.subTest(name):
                got, later = self.said(body)
                self.assertEqual(got, want)
                self.assertEqual(later.count(want.split("\n")[-1]), 1, later)
                self.assertEqual(later.count("Looking."), body.count("Looking."), later)
                rows = [json.loads(line) for line in later.splitlines()[1:]]
                self.assertEqual([m["role"] for m in rows], ["user", "assistant", "user"], rows)

    BOUNDARY = '''
n = 1 + len(list(Path(".").glob("call*"))); Path(f"call{n}").write_text(prompt)
def result(s): emit({"type": "result", "subtype": "success", "is_error": False, "result": s})
if n > 1: text("Next turn."); result("Next turn."); sys.exit(0)
Path("ready").write_text("1")
msg = next_input()
def take(m=msg): emit({**m, "isReplay": True})
def another(): Path("more").write_text("1"); return next_input()
'''

    def test_a_message_at_the_end_of_a_run(self) -> None:
        user, first, second = ("user", "sky blue"), ("assistant", "First answer."), ("assistant", "Second answer.")
        both, reply = [first, user, second], [user, ("assistant", "Direct reply.")]
        user2, later = ("user", "rose red"), [first, user, ("assistant", "Next turn.")]
        for name, body, calls, history, flags in (
            ("list closed and checked before the message", 'use("todo", {"op": "add", "task": "sum"}); text("First answer."); use("todo", {"op": "done", "id": 1}, ident=2); use("bash", {"command": "echo a"}, ident=3); take(); text("Second answer."); result("Second answer.")', 1, both, ()),
            ("both answers spoken", 'text("First answer."); result("First answer."); take(); text("Second answer."); result("Second answer.")', 1, both, ()),
            ("the first only in the result", 'result("First answer."); take(); text("Second answer."); result("Second answer.")', 1, both, ()),
            ("the second only in the result", 'text("First answer."); result("First answer."); take(); result("Second answer.")', 1, both, ()),
            ("a reply, a tool, no more words", 'take(); text("Direct reply."); use("bash", {"command": "echo 1"}); result("")', 1, reply, ()),
            ("a reply, a tool, the reply again", 'take(); text("Direct reply."); use("bash", {"command": "echo 1"}); result("Direct reply.")', 1, reply, ()),
            ("a reply, then the CLI fails", 'take(); text("Direct reply."); sys.exit(3)', 1, reply, ()),
            ("taken without a reaction", 'text("First answer."); result("First answer."); take(); sys.exit(0)', 2, later, ()),
            ("never taken, no step left", 'text("First answer."); result("First answer."); sys.exit(0)', 2, later, ("--max-turns", "1")),
            ("taken just before the result", 'text("First answer."); take(); result("First answer."); result("Second answer.")', 1, both, ()),
            ("taken just before the result, both spoken", 'text("First answer."); take(); result("First answer."); text("Second answer."); result("Second answer.")', 1, both, ()),
            ("taken just before the result, nothing more", 'text("First answer."); take(); result("First answer.")', 2, later, ()),
            ("a reply only in the result, then the CLI fails", 'take(); result("Direct reply."); sys.exit(3)', 1, reply, ("--config-dir", f"{self.tmp}/one,{self.tmp}/two")),
            ("a tool Gauss runs itself", 'take(); text("Direct reply."); emit({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "t1", "name": "bash", "input": {"command": "echo 1"}}]}})', 2, reply + [("tool", None), ("assistant", "Next turn.")], ()),
            ("a long silence after it was taken", 'text("First answer."); result("First answer."); take(); time.sleep(21.5); text("Second answer."); result("Second answer.")', 1, both, ()),
            ("two messages, the same reply", 'take(); text("Direct reply."); use("bash", {"command": "echo 1"}); take(another()); text("Direct reply."); result("Direct reply.")', 1, reply + [user2, reply[1]], ()),
            ("two messages, one never taken", 'another(); text("First answer."); result("First answer."); take(); result("Second answer."); sys.exit(3)', 2, both + [user2, ("assistant", "Next turn.")], ()),
            ("never taken, the CLI waits", 'text("First answer."); result("First answer."); sys.stdin.read()', 2, later, ()),
        ):
            with self.subTest(name):
                shutil.rmtree(self.tmp / "sessions", ignore_errors=True)
                for f in self.work.iterdir(): f.unlink()
                self.client(self.BOUNDARY + body + "\n")
                ident = str(uuid.uuid4())
                ui = self.tmp / f"{ident}.jsonl"
                self.extra = {"TMPDIR": str(self.tmp), "ULTRATERM_UI_SESSION_ID": ident, "ULTRATERM_UI_TRANSCRIPT_FILE": str(ui)}
                master, proc = self.tui(flags=flags)
                try:
                    self.opened(master)
                    os.write(master, b"go\r")
                    self.pump(master, 8, lambda: (self.work / "ready").exists())
                    os.write(master, b"sky blue\r")
                    raw = b""
                    if "another()" in body:
                        raw += self.pump(master, 5, lambda: (self.work / "more").exists())
                        os.write(master, b"rose red\r")
                    raw += self.pump(master, 26, lambda: len(self.transcript()) == len(history) + 1 and self.meta()["turnState"] != "running")
                    raw += self.pump(master, 0.5)
                finally:
                    proc.kill(); proc.wait(); os.close(master)
                got = [(m["role"], m["content"][0]["text"] if m["role"] != "tool" else None) for m in self.transcript()]
                self.assertEqual(got, [("user", "go")] + history)
                # UltraTerm's transcript has every message once, at the same place. It does not get the words of a failed run.
                seen = [json.loads(line)["message"] for line in ui.read_text().splitlines() if '"message"' in line]
                seen = [(m["role"], m["content"] if m["role"] == "user" else "".join(p.get("text", "") for p in m["content"])) for m in seen if m["role"] != "toolResult"]
                if "fails" not in name: self.assertEqual([m for m in seen if m[1]], [("user", "go")] + [m for m in history if m[1]])
                self.assertEqual(len(list(self.work.glob("call*"))), calls)
                shown = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", raw.decode(errors="replace"))
                for row in history:
                    if row[1]: self.assertEqual(shown.count(row[1]), history.count(row), f"{row[1]!r} in {shown!r}")

    def test_escape_ends_a_request_the_server_leaves_open(self) -> None:
        server = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(server.close)
        self.provider = "anthropic"
        master, proc = self.tui(flags=("--api-key", "k", "--base-url", f"http://127.0.0.1:{server.getsockname()[1]}"))
        try:
            self.opened(master)
            os.write(master, b"go\r")
            # Drain the PTY like a real terminal. A full output buffer can block
            # the initial paint before the request even leaves the process.
            self.pump(master, 8, lambda: bool(select.select([server], [], [], 0)[0]))
            server.settimeout(8)
            conn, _ = server.accept()
            self.addCleanup(conn.close)
            conn.recv(65536)
            conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n: hello\n\n")
            self.pump(master, 0.5)
            os.write(master, b"\x1b")
            self.pump(master, 5, lambda: self.meta()["turnState"] != "running")
            self.assertEqual(self.meta()["turnState"], "aborted")
        finally:
            proc.kill(); proc.wait(); os.close(master)

    def test_a_command_may_close_a_pipe_early(self) -> None:
        # Gauss survives broken pipes; the commands it starts must still end on one, or `ls | head` counts as failed.
        self.client('''
res, raw = tool("bash", {"command": "yes | head -1; echo ${PIPESTATUS[0]}; python3 -c 'import os; print(os.environ[\\"GAUSS_SESSION\\"])'"})
OUT.write_text(raw if raw.startswith("{") else json.dumps(res))
text("ok")
''')
        env = self.env()
        env["GAUSS_SESSION"] = "/an/older/session"
        for ignored in (False, True):
            proc = subprocess.run([str(BIN), "--provider", "claude-code", "--model", "m", "--cwd", str(self.work), "--json", "-p", "go"], env=env,
                                  capture_output=True, text=True, timeout=40, restore_signals=False,
                                  preexec_fn=lambda: signal.signal(signal.SIGPIPE, signal.SIG_IGN if ignored else signal.SIG_DFL))
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = self.result()["result"]["content"][0]["text"].split("\n")
            self.assertEqual(out[:2], ["y", "141"], out)
            self.assertEqual(out[2], str(Path(json.loads(proc.stdout)["session"]).parent), out)

    def test_pictures_reach_the_cli(self) -> None:
        picture = self.tmp / "red.png"
        picture.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(40))
        self.claude.write_text('''#!/usr/bin/env python3
import json, sys
from pathlib import Path
Path("out.json").write_text(json.dumps({"argv": sys.argv[1:], "stdin": sys.stdin.read()}))
print(json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "ok"}]}}), flush=True)
''')
        self.claude.chmod(0o755)
        run = [str(BIN), "--provider", "claude-code", "--model", "m", "--cwd", str(self.work), "--json", "-p"]
        subprocess.run([*run, f"look at {picture}"], env=self.env(), check=True, capture_output=True, timeout=40)
        got = self.result()
        self.assertEqual(got["argv"][got["argv"].index("--input-format") + 1], "stream-json")
        self.assertEqual(got["stdin"].count("\n"), 1)
        content = json.loads(got["stdin"])["message"]["content"]
        self.assertIn("look at", content[0]["text"])
        self.assertEqual(content[1]["text"], f"Image {picture}:")
        self.assertEqual(content[2]["source"]["media_type"], "image/png")
        self.assertEqual(base64.b64decode(content[2]["source"]["data"]), picture.read_bytes())

    def test_the_prompt_cache_is_reused_across_folders_and_turns(self) -> None:
        picture = self.tmp / "red.png"
        picture.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(40))
        self.client('''
use("bash", {"command": "echo step"})
OUT.write_text(json.dumps([Path(argv[argv.index("--system-prompt-file") + 1]).read_text(), first])); text("ok")
''')
        other = self.tmp / "other"
        other.mkdir()
        def turn(cwd: Path, *flags: str) -> str:
            run = [str(BIN), "--provider", "claude-code", "--model", "m", "--json", "--cwd", str(cwd), *flags]
            return json.loads(subprocess.run(run, env=self.env(), check=True, capture_output=True, timeout=40).stdout)["session"]
        turn(other, "-p", "one")
        elsewhere = json.loads((other / "out.json").read_text())
        session = turn(self.work, "-p", "one")
        turns = [self.result()]
        self.assertEqual(turns[0], elsewhere)
        self.assertNotIn(str(self.work), turns[0][0])
        for prompt in (f"look at {picture}", "three", "four"):
            turn(self.work, "--session", session, "-p", prompt)
            turns.append(self.result())
        for before, after in zip(turns, turns[1:]):
            self.assertEqual(after[0], before[0])
            self.assertEqual(after[1][:len(before[1])], before[1])
            self.assertLess(len(after[1]) - len(before[1]), 8)
            for part in after[1]: self.assertFalse(part.get("text", "").endswith("\n"), part)
        self.assertEqual(sum(part["type"] == "image" for part in turns[-1][1]), 1)

    def test_a_long_conversation_goes_out_whole_and_in_order(self) -> None:
        """System text once, 20 pictures of 25 with their data only as pictures, a step's results closed before the next words."""
        shots = [{"type": "image", "mime": "image/png", "path": f"/x/{n}.png", "data": base64.b64encode(b"\x89PNG\r\n\x1a\n" + bytes([n] * 9)).decode()} for n in range(25)]
        call = [{"type": "tool_use", "id": f"c{n}", "name": "bash", "input": {"command": "x"}} for n in (1, 2)]
        messages = [{"role": "system", "content": "SYS-1"}, {"role": "user", "content": [{"type": "text", "text": "a"}, *shots[:10]]},
                    {"role": "assistant", "content": call}, *({"role": "tool", "content": f"r{n}", "tool_use_id": f"c{n}", "name": "bash"} for n in (1, 2)),
                    {"role": "assistant", "content": [{"type": "text", "text": "b"}]}, {"role": "user", "content": [{"type": "text", "text": "c"}, *shots[10:]]},
                    {"role": "assistant", "content": [{"type": "text", "text": "d"}]}]
        path = self.tmp / "transcript.json"
        path.write_text(json.dumps({"messages": messages}))
        self.client('OUT.write_text(json.dumps([Path(argv[argv.index("--system-prompt-file") + 1]).read_text(), first])); text("ok")\n')
        self.launch("--session", str(path))
        system, parts = self.result()
        said = "".join(part.get("text", "") for part in parts)
        self.assertEqual((system.count("SYS-1"), said.count("SYS-1")), (1, 0))
        self.assertEqual([part["source"]["data"] for part in parts if part["type"] == "image"], [shot["data"] for shot in shots[5:]])
        self.assertFalse([shot for shot in shots if shot["data"] in said])
        said = "".join(part["text"] for part in parts if part["type"] == "text" and not part["text"].startswith("Image "))
        rows = [json.loads(line) for line in said.splitlines()[1:]]
        self.assertEqual([row["role"] for row in rows], ["user", "assistant", "tool", "tool", "assistant", "user", "assistant", "user"])
        self.assertTrue(any(part.get("text", "").rstrip().endswith('"name":"bash"}') for part in parts), parts)

    def transcript(self) -> list:
        return json.loads(next((self.tmp / "sessions").glob("*/transcript.json")).read_text())["messages"]

    WORK = '''
seen = Path("seen"); n = int(seen.read_text()) + 1 if seen.exists() else 1; seen.write_text(str(n))
if n > 1: text("later turn"); sys.exit(0)
text("Starting on it.")
tool("bash", {"command": "echo first-result; exit 3"}, ident=1)
tool("todo", {"action": "add", "task": "Finish it"}, ident=2)
'''

    def test_a_stopped_turn_keeps_its_work(self) -> None:
        self.client(self.WORK + '''
Path("sent").write_text("1")
tool("bash", {"command": "echo unfinished; sleep 60"}, ident=3)
''')
        master, proc = self.tui()
        try:
            self.opened(master)
            os.write(master, b"go\r")
            self.pump(master, 8, lambda: (self.work / "sent").exists())
            self.pump(master, 0.8)
            os.write(master, b"\x1b")
            self.pump(master, 2.5)
            msgs = self.transcript()
        finally:
            proc.kill(); proc.wait(); os.close(master)
        self.assertEqual([m["role"] for m in msgs], ["user", "assistant", "user"], msgs)
        self.assertEqual(msgs[1]["content"][0]["text"], "Starting on it.")
        note = msgs[2]["content"][0]["text"]
        self.assertIn("[interrupted turn] The run above was stopped", note)
        parts = ("- bash: echo first-result; exit 3\n  => first-result", "[exit 3]", "- todo: add", "- bash: echo unfinished; sleep 60")
        self.assertEqual(sorted(parts, key=note.index), list(parts), note)

    def test_a_failed_turn_keeps_its_work_within_a_limit(self) -> None:
        self.client(self.WORK + '''
for i in range(60): tool("bash", {"command": f"echo {i}-{'x' * 600}"}, ident=100 + i)
print("API error: Bearer example-token", file=sys.stderr)
sys.exit(3)
''')
        self.assertNotEqual(self.launch().returncode, 0)
        msgs = self.transcript()
        note = msgs[-1]["content"][0]["text"]
        self.assertIn("ended by an error before it finished", note)
        self.assertNotIn("example-token", json.dumps(msgs))
        self.assertRegex(note, r"\d+ earlier calls are left out")
        self.assertIn("echo 59-", note)
        self.assertNotIn("first-result", note)
        self.assertLess(len(note), 17000)

    def test_a_turn_that_did_nothing_leaves_nothing(self) -> None:
        self.client("print('Not logged in', file=sys.stderr)\nsys.exit(1)\n")
        self.assertNotEqual(self.launch().returncode, 0)
        self.assertEqual([m["role"] for m in self.transcript()], ["user"])

    def test_only_the_models_own_words_are_kept(self) -> None:
        self.client('''
text("Useful partial answer.", model="m")
text("API error: Bearer example-token", model="<synthetic>")
emit({"type": "result", "is_error": True, "result": "Bearer example-token refused"})
sys.exit(1)
''')
        self.assertNotEqual(self.launch().returncode, 0)
        msgs = self.transcript()
        self.assertEqual([(m["role"], m["content"][0]["text"]) for m in msgs], [("user", "go"), ("assistant", "Useful partial answer.")])

    def test_a_cli_that_is_slow_to_read_cannot_block(self) -> None:
        picture = self.tmp / "big.png"
        picture.write_bytes(b"\x89PNG\r\n\x1a\n" + os.urandom(900000))
        # It writes more than a pipe holds before it reads anything.
        self.claude.write_text('''#!/usr/bin/env python3
import json, sys, time
from pathlib import Path
print(json.dumps({"type": "system", "subtype": "init", "pad": "x" * 300000}), flush=True)
Path("started").write_text("1")
if Path("wait").exists(): time.sleep(30)
sys.stdin.read()
print(json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "ok"}]}}), flush=True)
''')
        self.claude.chmod(0o755)
        run = [str(BIN), "--provider", "claude-code", "--model", "m", "--cwd", str(self.work), "--json", "-p", f"look at {picture}"]
        proc = subprocess.run(run, env=self.env(), capture_output=True, text=True, timeout=15)
        self.assertEqual(json.loads(proc.stdout)["text"], "ok", proc.stderr)
        (self.work / "started").unlink()
        (self.work / "wait").write_text("1")
        master, proc = self.tui()
        try:
            self.opened(master)
            os.write(master, f"look at {picture}\r".encode())
            self.pump(master, 8, lambda: (self.work / "started").exists())
            os.write(master, b"\x1b")
            began = time.time()
            newest = lambda: max((self.tmp / "sessions").glob("*/meta.json"), key=lambda p: p.stat().st_mtime)
            self.pump(master, 6, lambda: json.loads(newest().read_text())["turnState"] == "aborted")
            self.assertLess(time.time() - began, 2)
        finally:
            proc.kill(); proc.wait(); os.close(master)

    def test_shortening_the_history_keeps_an_interrupted_request(self) -> None:
        self.client('''
n = len(list(Path(".").glob("run*"))) + 1
Path(f"run{n}").write_text("1")
if n == 1: text("unrelated " * 1500); sys.exit(0)
if n == 2:
    text("partial " * 800)
    tool("bash", {"command": "echo one"}, ident=1)
    tool("usap_subagents", {"goal": "g" * 17000, "tasks": []}, ident=2)
    sys.exit(3)
text("ok")
''')
        path = self.tmp / "sessions" / "1-1" / "transcript.json"
        for prompt in ("First topic", "ONLY edit BLUE.md", "please continue"):
            subprocess.run([str(BIN), "--provider", "claude-code", "--model", "m", "--cwd", str(self.work), "--context-window", "8192", "--session", str(path), "--json", "-p", prompt],
                           env={**self.env(), "GAUSS_ULTRACOMPRESS_BIN": "/nonexistent"}, capture_output=True, timeout=30)
        msgs = json.loads(path.read_text())["messages"]
        texts = [m["content"][0]["text"] for m in msgs]
        self.assertFalse(any("unrelated" in t for t in texts), "the history was not shortened")
        at = texts.index("ONLY edit BLUE.md")
        self.assertIn("partial partial", texts[at + 1])
        self.assertIn("- bash: echo one", texts[at + 2])
        self.assertIn("- usap_subagents: ggg", texts[at + 2])
        self.assertEqual(texts[at + 3:], ["please continue", "ok"])

    def failing_workers(self, body: str) -> None:
        """Workers that say what they were refused for, and take long about it while a file named slow exists."""
        self.client(body)
        code = self.claude.read_text()
        assert code.count("    time.sleep(3)\n") == 1
        self.claude.write_text(code.replace("    time.sleep(3)\n", '''    Path("started").write_text(f"{os.getpid()} {os.getppid()}")
    if Path("slow").exists(): time.sleep(20)
    print("Error: Bearer example-token refused", file=sys.stderr); sys.exit(1)
'''))

    def test_a_workers_error_text_is_not_kept(self) -> None:
        self.failing_workers('''
tool("usap_subagents", {"goal": "g", "tasks": [{"label": "one", "task": "x"}, {"label": "two", "task": "y"}]})
hub = lambda **args: json.loads(tool("usap_hub", args, ident=2)[0]["result"]["content"][0]["text"])
hub(action="status", runId=hub(action="list")[0]["runId"], worker="two")
sys.exit(3)
''')
        self.assertNotEqual(self.launch().returncode, 0)
        note = self.transcript()[-1]["content"][0]["text"]
        self.assertRegex(note, r"- usap_subagents: .*\n  => usap-\S+ (completed|failed): one failed, two failed\n")
        self.assertRegex(note, r"- usap_hub: .*\n  => usap-\S+ (completed|failed): one failed, two failed")
        self.assertRegex(note, r"- usap_hub: .*\n  => usap-\S+ (completed|failed): two failed$")
        self.assertNotIn("example-token", json.dumps(self.transcript()))

    def test_the_command_of_a_cancelled_worker_stops(self) -> None:
        self.client('''
run = json.loads(tool("usap_subagents", {"goal": "g", "background": True, "tasks": [{"label": "one", "task": "x"}]})[0]["result"]["content"][0]["text"])["runId"]
while len(list(Path(".").glob("started*"))) < 2: time.sleep(0.05)
tool("usap_hub", {"action": "cancel", "runId": run}, ident=2)
Path("draft").write_text("user")
time.sleep(3)
text("ok")
''')
        calls = [{"type": "tool_use", "id": f"w{n}", "name": "bash", "input": {"command": f"touch started{n}; sleep 2; echo worker > draft"}} for n in (1, 2)]
        script = self.claude.read_text()
        self.claude.write_text(script.replace("    time.sleep(3)\n", f"    print(json.dumps({{'type': 'assistant', 'message': {{'content': {calls!r}}}}}), flush=True); sys.exit(0)\n", 1))
        self.assertEqual(self.run_once()["text"], "ok")
        self.assertEqual((self.work / "draft").read_text(), "user")

    def test_a_cancelled_worker_leaves_nothing_behind(self) -> None:
        (self.work / "slow").write_text("1")
        scratch = self.tmp / "scratch"
        scratch.mkdir()
        self.failing_workers('''
run = tool("usap_subagents", {"goal": "g", "background": True, "tasks": [{"label": "one", "task": "SECRET-TASK"}]})[0]
run = json.loads(run["result"]["content"][0]["text"])["runId"]
while not Path("started").exists(): time.sleep(0.05)
tool("usap_hub", {"action": "cancel", "runId": run}, ident=2)
text("ok")
''')
        env = {**self.env(), "TMPDIR": str(scratch)}
        proc = subprocess.run([str(BIN), "--provider", "claude-code", "--model", "m", "--cwd", str(self.work), "--json", "-p", "go"], env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(json.loads(proc.stdout)["text"], "ok", proc.stderr)
        self.assertEqual(list(scratch.rglob("*")), [])
        for pid in (self.work / "started").read_text().split():
            with self.assertRaises(ProcessLookupError, msg="the worker's CLI still runs"): os.kill(int(pid), 0)

    def test_update_in_a_session_keeps_it_open(self) -> None:
        feed = self.tmp / "latest.json"
        for body, shown in (('{"tag_name": "v99.0.0"}', "Gauss 99.0.0 is available"), ("", "Could not check for updates"), ('{"tag_name": "v0.1.0"}', "is up to date")):
            feed.write_text(body)
            os.environ["GAUSS_UPDATE_URL"] = feed.as_uri()
            try: master, proc = self.tui()
            finally: del os.environ["GAUSS_UPDATE_URL"]
            try:
                self.opened(master)
                os.write(master, b"/update\r")
                out = self.pump(master, 2).decode(errors="replace")
                self.assertIsNone(proc.poll(), "the session ended")
                self.assertIn(shown, " ".join(re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", out).split()))
            finally:
                proc.kill(); proc.wait(); os.close(master)

    def test_narrow_pane_rows_fit(self) -> None:
        self.client('''
Path("ready").write_text("1")
tool("bash", {"command": "echo first; sleep 0.2"})
tool("bash", {"command": "sleep 3; echo a rather long command line that cannot fit in a narrow pane"})
text("A reply that is longer than any of these panes, so it has to wrap.")
''')
        for cols in (20, 22, 24, 30, 36, 39):
            (self.work / "ready").unlink(missing_ok=True)
            master, proc = self.tui(cols)
            try:
                raw = self.opened(master)
                os.write(master, b"/")
                raw += self.pump(master, 0.4)
                os.write(master, b"\x7fgo\r")
                raw += self.pump(master, 8, lambda: (self.work / "ready").exists())
                raw += self.pump(master, 0.8)
                os.write(master, b"\x0f")
                # The open list names its key once the turn is over, and only then is the reply there.
                end, text = time.time() + 30, lambda: re.sub(r"\x1b\][^\x07]*\x07|\x1b\[[0-9;]*m", "", raw.decode(errors="replace"))
                while "Ctrl" not in text().replace("\n", "") and time.time() < end:
                    raw += self.pump(master, 0.3)
                raw += self.pump(master, 0.8)
            finally:
                proc.kill(); proc.wait(); os.close(master)
            shown = text()
            self.assertIn("Ctrl", shown.replace("\n", ""), f"{cols} columns: the tool list never opened")
            # What is left between cursor moves and line ends is one row on the screen.
            for row in re.split(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b.|[\r\n]", shown):
                self.assertLessEqual(len(row), cols, f"{cols} columns: {row!r}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", dest="gauss_bin")
    known, rest = ap.parse_known_args()
    if known.gauss_bin:
        BIN = Path(known.gauss_bin).resolve()
    unittest.main(argv=[__file__, *rest])
