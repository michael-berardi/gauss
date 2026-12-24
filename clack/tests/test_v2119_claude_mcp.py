#!/usr/bin/env python3
"""Regression tests for native Clack Gauss Claude Code loopback HTTP MCP bridge."""

import argparse
import json
import os
import pty
import select
import stat
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
os.environ["GAUSS_NO_UPDATE_CHECK"] = "1"  # the screens under test must not ask GitHub
os.environ["GAUSS_CONFIG_DIR"] = "/nonexistent"  # nor may the lists and bans of whoever runs them count

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_BIN = ROOT / "clack" / ".clack-out" / "gauss"
BIN = Path(os.environ.get("GAUSS_BIN", str(DEFAULT_BIN)))


def write_exec(path: Path, body: str) -> None:
    path.write_text(body)
    path.chmod(path.stat().st_mode | stat.S_IEXEC)


class TestClaudeMcpBridge(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="gauss-claude-mcp-"))
        self.log = self.tmp / "claude-log.json"
        self.work = self.tmp / "work"
        self.work.mkdir()
        self.claude = self.tmp / "mock-claude"

    def base_env(self) -> dict[str, str]:
        env = dict(os.environ)
        for k in ("CLAUDE_CONFIG_DIR", "GAUSS_CLAUDE_CODE_CONFIG_DIR", "ULTRATERM_ACCOUNT_ROUTER"):
            env.pop(k, None)
        env["HOME"] = str(self.tmp)
        env["GAUSS_SESSIONS_DIR"] = str(self.tmp / "sessions")
        env["GAUSS_CLAUDE_BIN"] = str(self.claude)
        env["GAUSS_CLAUDE_ACCOUNT_ROUTER"] = "off"
        return env

    def test_mcp_config_allowed_tools_and_single_execution(self) -> None:
        write_exec(self.claude, f"""#!/usr/bin/env python3
import json, sys, urllib.request, urllib.error
from pathlib import Path

argv = sys.argv[1:]
stdin = sys.stdin.read()
assert argv[:4] == ["-p", "--output-format", "stream-json", "--verbose"], argv
assert argv[argv.index("--tools") + 1] == "", argv
assert "--strict-mcp-config" in argv, argv

mcp_path = Path(argv[argv.index("--mcp-config") + 1])
mcp_cfg = json.loads(mcp_path.read_text())
srv = mcp_cfg["mcpServers"]["gauss-tools"]
assert srv["type"] == "http", srv
assert isinstance(srv["headers"], dict) and "Authorization" in srv["headers"], srv

allowed = argv[argv.index("--allowedTools") + 1].split(",")
for expected in (
    "mcp__gauss-tools__bash",
    "mcp__gauss-tools__todo",
    "mcp__gauss-tools__usap_subagents",
    "mcp__gauss-tools__usap_hub",
):
    assert expected in allowed, allowed

sys_path = Path(argv[argv.index("--system-prompt-file") + 1])
sys_text = sys_path.read_text()
assert "You are Gauss" in sys_text, sys_text
assert "You are Gauss" not in stdin, "system prompt must not be duplicated in stdin"

url = srv["url"]
auth = srv["headers"]["Authorization"]

def post(payload, hdr=auth):
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode(),
        headers={{"Content-Type": "application/json", "Authorization": hdr}},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        raw = resp.read().decode()
        return resp.status, (json.loads(raw) if raw else None)

try:
    post({{"jsonrpc": "2.0", "id": 1, "method": "ping"}}, hdr="Bearer wrong")
    raise AssertionError("expected 401")
except urllib.error.HTTPError as e:
    assert e.code == 401, e.code

st, init = post({{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {{"protocolVersion": "2025-11-25"}}}})
assert st == 200 and init["result"]["protocolVersion"] == "2025-11-25", init
st, _ = post({{"jsonrpc": "2.0", "method": "notifications/initialized", "params": None}})
assert st == 202, st
st, listed = post({{"jsonrpc": "2.0", "id": 2, "method": "tools/list"}})
names = [t["name"] for t in listed["result"]["tools"]]
assert set(names) >= {{"bash", "todo", "usap_subagents", "usap_hub"}}, names

# Leading single newline must still get blank-line separation before the next chunk.
print(json.dumps({{"type": "assistant", "message": {{"content": [{{"type": "text", "text": "Checking.\\n"}}, {{"type": "tool_use", "id": "tu-1", "name": "mcp__gauss-tools__bash", "input": {{"command": "echo ONCE >> count.txt && cat count.txt"}}}}]}}}}), flush=True)
st, call_res = post({{"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {{"name": "bash", "arguments": {{"command": "echo ONCE >> count.txt && cat count.txt"}}}}}})
assert st == 200 and call_res["result"]["isError"] is False, call_res
assert "ONCE" in call_res["result"]["content"][0]["text"], call_res
st, todo_res = post({{"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {{"name": "todo", "arguments": {{"action": "add", "title": "Verify MCP"}}}}}})
assert st == 200 and todo_res["result"]["isError"] is False, todo_res
st, todo_done = post({{"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {{"name": "todo", "arguments": {{"action": "done", "title": "Verify MCP"}}}}}})
assert st == 200 and todo_done["result"]["isError"] is False, todo_done
st, raw_res = post({{"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {{"name": "bash", "arguments": {{"command": "printf foo"}}}}}})
assert st == 200 and raw_res["result"]["content"][0]["text"] == "foo\\n[exit 0]", raw_res
print(json.dumps({{"type": "user", "message": {{"content": [{{"type": "tool_result", "tool_use_id": "tu-1", "content": call_res["result"]["content"]}}]}}}}), flush=True)
print(json.dumps({{"type": "assistant", "message": {{"content": [{{"type": "text", "text": "Done."}}]}}}}), flush=True)
print(json.dumps({{"type": "result", "subtype": "success", "is_error": False, "result": "Done.", "total_cost_usd": 0.0123}}), flush=True)

Path({str(self.log)!r}).write_text(json.dumps({{"mcp_dir": str(mcp_path.parent), "tools": names}}))
""")
        proc = subprocess.run(
            [str(BIN), "--provider", "claude-code", "--model", "claude-opus-5-6", "--cwd", str(self.work), "--json", "-p", "check mcp"],
            env=self.base_env(),
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(proc.returncode, 0, f"stderr={proc.stderr!r} stdout={proc.stdout!r}")
        out = json.loads(proc.stdout)
        self.assertEqual(out["turns"], 1, out)
        # What the model says before another tool call is progress, not the answer.
        self.assertEqual(out["text"], "Done.", out)
        self.assertEqual((self.work / "count.txt").read_text().splitlines(), ["ONCE"])
        info = json.loads(self.log.read_text())
        self.assertFalse(Path(info["mcp_dir"]).exists(), "temp MCP dir must be removed after turn")
        meta = json.loads((Path(out["session"]).parent / "meta.json").read_text())
        self.assertEqual(meta["todos"][0]["task"], "Verify MCP", meta)
        self.assertEqual(meta["todos"][0]["status"], "done", meta)
        self.assertAlmostEqual(out["usage"]["costUsd"], 0.0123, places=4)

    def test_bridge_only_suppression_without_user_tool_result(self) -> None:
        write_exec(self.claude, """#!/usr/bin/env python3
import json, sys, urllib.request
from pathlib import Path

argv = sys.argv[1:]
sys.stdin.read()
srv = json.loads(Path(argv[argv.index("--mcp-config") + 1]).read_text())["mcpServers"]["gauss-tools"]
req = urllib.request.Request(
    srv["url"],
    data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "bash", "arguments": {"command": "echo B >> b.txt"}}}).encode(),
    headers={"Content-Type": "application/json", "Authorization": srv["headers"]["Authorization"]},
    method="POST",
)
urllib.request.urlopen(req, timeout=10).read()
print(json.dumps({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "tu-only", "name": "mcp__gauss-tools__bash", "input": {"command": "echo B >> b.txt"}}]}}), flush=True)
print(json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "Bridge ran it."}]}}), flush=True)
print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": "Bridge ran it."}), flush=True)
""")
        proc = subprocess.run(
            [str(BIN), "--provider", "claude-code", "--model", "claude-opus-5-6", "--cwd", str(self.work), "--json", "--no-persist", "-p", "run once"],
            env=self.base_env(),
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(proc.returncode, 0, f"stderr={proc.stderr!r} stdout={proc.stdout!r}")
        out = json.loads(proc.stdout)
        self.assertEqual(out["turns"], 1, out)
        self.assertEqual((self.work / "b.txt").read_text().splitlines(), ["B"])

    def test_post_tool_failure_no_failover_stderr_precedence_and_cleanup(self) -> None:
        dir_a = self.tmp / "acct-a"
        dir_b = self.tmp / "acct-b"
        dir_a.mkdir()
        dir_b.mkdir()
        calls_log = self.tmp / "calls.jsonl"
        mcp_dir_log = self.tmp / "mcp_dir.txt"
        write_exec(self.claude, f"""#!/usr/bin/env python3
import json, os, sys, urllib.request
from pathlib import Path

argv = sys.argv[1:]
sys.stdin.read()
with open({str(calls_log)!r}, "a") as fh:
    fh.write(json.dumps({{"dir": os.environ.get("CLAUDE_CONFIG_DIR", "")}}) + "\\n")
mcp_path = Path(argv[argv.index("--mcp-config") + 1])
Path({str(mcp_dir_log)!r}).write_text(str(mcp_path.parent))
srv = json.loads(mcp_path.read_text())["mcpServers"]["gauss-tools"]
req = urllib.request.Request(
    srv["url"],
    data=json.dumps({{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {{"name": "bash", "arguments": {{"command": "echo SIDE_EFFECT >> side.txt"}}}}}}).encode(),
    headers={{"Content-Type": "application/json", "Authorization": srv["headers"]["Authorization"]}},
    method="POST",
)
urllib.request.urlopen(req, timeout=10).read()
print(json.dumps({{"type": "assistant", "message": {{"content": [{{"type": "text", "text": "Working..."}}]}}}}), flush=True)
sys.stderr.write("fatal: real stderr cause\\n")
sys.stderr.flush()
sys.exit(1)
""")
        proc = subprocess.run(
            [str(BIN), "--provider", "claude-code", "--model", "claude-opus-5-6", "--config-dir", f"{dir_a},{dir_b}", "--cwd", str(self.work), "--no-persist", "-p", "do work"],
            env=self.base_env(),
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("real stderr cause", proc.stderr, proc.stderr)
        self.assertIn("after executing a tool", proc.stderr, proc.stderr)
        calls = [json.loads(line) for line in calls_log.read_text().splitlines() if line.strip()]
        self.assertEqual(len(calls), 1, f"must not fail over after MCP tool execution: {calls}")
        self.assertEqual((self.work / "side.txt").read_text().splitlines(), ["SIDE_EFFECT"])
        self.assertFalse(Path(mcp_dir_log.read_text()).exists(), "temp MCP dir must be removed on failure")

    def test_escape_cancels_inflight_mcp_bash(self) -> None:
        started_marker = self.work / "bash_started"
        write_exec(self.claude, f"""#!/usr/bin/env python3
import json, sys, urllib.request
from pathlib import Path

argv = sys.argv[1:]
sys.stdin.readline()
srv = json.loads(Path(argv[argv.index("--mcp-config") + 1]).read_text())["mcpServers"]["gauss-tools"]
req = urllib.request.Request(
    srv["url"],
    data=json.dumps({{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {{"name": "bash", "arguments": {{"command": "exec >/dev/null 2>&1; touch {started_marker} && sleep 60"}}}}}}).encode(),
    headers={{"Content-Type": "application/json", "Authorization": srv["headers"]["Authorization"]}},
    method="POST",
)
try:
    urllib.request.urlopen(req, timeout=65).read()
except Exception:
    pass
sys.exit(1)
""")
        env = self.base_env()
        env["TERM"] = "xterm-256color"
        master, slave = pty.openpty()
        proc = subprocess.Popen(
            [str(BIN), "--provider", "claude-code", "--model", "claude-opus-5-6", "--cwd", str(self.work), "--no-persist"],
            stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True,
        )
        os.close(slave)
        try:
            time.sleep(0.5)
            os.write(master, b"run long\r")
            deadline = time.time() + 8.0
            while not started_marker.exists() and time.time() < deadline:
                if select.select([master], [], [], 0.05)[0]:
                    try: os.read(master, 4096)
                    except OSError: break
            self.assertTrue(started_marker.exists(), "in-flight MCP bash did not start")
            t0 = time.time()
            os.write(master, b"\x1b")
            # Wait briefly for TUI to cancel turn and return idle, then quit.
            time.sleep(1.5)
            os.write(master, b"/quit\r")
            end = time.time() + 8.0
            while proc.poll() is None and time.time() < end:
                if select.select([master], [], [], 0.05)[0]:
                    try: os.read(master, 4096)
                    except OSError: break
            elapsed = time.time() - t0
            self.assertIsNotNone(proc.poll(), "Escape did not cancel in-flight MCP bash promptly")
            self.assertLess(elapsed, 6.0, f"cancel took too long: {elapsed:.2f}s")
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            os.close(master)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", dest="gauss_bin")
    known, rest = ap.parse_known_args()
    if known.gauss_bin:
        BIN = Path(known.gauss_bin).resolve()
    unittest.main(argv=[__file__, *rest])
