#!/usr/bin/env python3
"""Regression tests for Gauss v2.1.13:
1. Click-to-expand on live thinking steps, committed tool bursts, and TODO panel in real PTY + tmux
2. Unfocused terminal cursor hiding (DECSET 1004 ?1004h, FocusOut -> ?25l, FocusIn -> ?25h, 2-space gap)
3. AGY ACP retired load_tools idempotent handling + real ACP error propagation + stderr isolation
4. Claude Code <synthetic> auth error surfacing + USAP worker 2>&1 capture (zero parent TUI stderr corruption)
5. Concurrent bash stress test (zero setpgid EPERM Operation not permitted failures)
"""
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import struct
import subprocess as sp
import sys
import tempfile
import termios
import time
os.environ["GAUSS_NO_UPDATE_CHECK"] = "1"  # the screens under test must not ask GitHub
os.environ["GAUSS_CONFIG_DIR"] = "/nonexistent"  # nor may the lists and bans of whoever runs them count
os.environ["GAUSS_CLAUDE_ACCOUNT_ROUTER"] = "off"  # nor depend on how full the Claude plans on this Mac are

BIN = str(Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / ".clack-out/gauss").resolve())
ANSI_RE = re.compile(r"\x1b\[[?;<=0-9]*[A-Za-z~]")


def strip_ansi(s):
    return ANSI_RE.sub("", s).replace("\r", "")


def read_pty(fd, secs):
    end = time.monotonic() + secs
    out = bytearray()
    while time.monotonic() < end:
        if select.select([fd], [], [], 0.03)[0]:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            out.extend(chunk)
    return out.decode("utf-8", errors="replace")


def write_script(path, body):
    path.write_text(body)
    os.chmod(path, 0o755)


def test_click_to_expand_and_focus_cursor_tmux():
    """Verify SGR mouse click-to-expand on live thinking steps, committed bursts, and TODO box + DECSET 1004 focus hiding."""
    mock_agy = r'''#!/usr/bin/env python3
import json, os, sys, time, urllib.request

def send(obj):
    print(json.dumps(obj), flush=True)

def mcp(url, token, method, params=None):
    req = urllib.request.Request(
        url,
        data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}).encode(),
        headers={"Content-Type": "application/json", "Authorization": token},
    )
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.loads(r.read().decode())

url = token = ""
sid = "s-v2113"
for raw in sys.stdin:
    msg = json.loads(raw)
    m = msg.get("method")
    if m == "initialize":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1, "agentCapabilities": {}}})
    elif m == "session/new":
        srv = msg["params"]["mcpServers"][0]
        url = srv["url"]
        token = srv["headers"][0]["value"]
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": sid}})
    elif m == "session/prompt":
        print("NOISY_AGY_STDERR_MUST_NOT_CORRUPT_TUI", file=sys.stderr, flush=True)
        send({
            "jsonrpc": "2.0", "id": 500, "method": "session/request_permission",
            "params": {
                "sessionId": sid,
                "toolCall": {"toolCallId": "lt1", "name": "call_mcp_tool", "rawInput": {"ServerName": "gauss-tools", "ToolName": "load_tools"}},
                "options": [{"optionId": "allow-once", "kind": "allow_once"}, {"optionId": "reject-once", "kind": "reject_once"}],
            },
        })
        perm_resp = json.loads(sys.stdin.readline())
        assert perm_resp["result"]["outcome"]["optionId"] == "allow-once", f"load_tools was rejected: {perm_resp}"
        lt = mcp(url, token, "tools/call", {"name": "load_tools", "arguments": {"tools": ["todo", "usap_subagents"]}})
        assert lt["result"]["isError"] is False and "already loaded" in lt["result"]["content"][0]["text"], lt

        mcp(url, token, "tools/call", {"name": "todo", "arguments": {
            "action": "init",
            "phases": [{"title": "Phase 1", "items": [{"text": "Step Alpha", "status": "in_progress"}, *[{"text": f"Step {n}"} for n in ("Beta", "Gamma", "Delta", "Epsilon", "Zeta", "Eta", "Theta", "Iota", "Omega")]]}],
        }})
        mcp(url, token, "tools/call", {"name": "bash", "arguments": {"command": "echo first-step-ok"}})
        mcp(url, token, "tools/call", {"name": "bash", "arguments": {"command": "sleep 1.4 && echo second-step-ok"}})

        send({"jsonrpc": "2.0", "method": "session/update", "params": {
            "sessionId": sid,
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "All steps verified."}},
        }})
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}})
'''
    with tempfile.TemporaryDirectory() as tmp:
        td = Path(tmp)
        agy_bin = td / "mock-agy"
        write_script(agy_bin, mock_agy)

        # Part A: Raw PTY test for FocusOut (?25l) / FocusIn (?25h) + SGR mouse mode enable/disable
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
        env = os.environ.copy()
        env.update({"TERM": "xterm-256color", "COLORTERM": "truecolor", "GAUSS_AGY_BIN": str(agy_bin)})
        env.pop("GAUSS_NO_MOUSE", None)
        proc = sp.Popen(
            [BIN, "--provider", "agy", "--model", "gemini-4-neon", "--effort", "high", "--no-persist", "--cwd", tmp],
            stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True,
        )
        os.close(slave)
        try:
            boot = read_pty(master, 0.45)
            assert "\x1b[?2004h\x1b[?1004h\x1b[?1000h\x1b[?1006h" in boot, f"Missing mouse+focus enter modes: {boot!r}"
            assert "╰─   Message" in strip_ansi(boot), f"Missing 2-space composer gap: {strip_ansi(boot)!r}"

            os.write(master, b"\x1b[O")
            blur_out = read_pty(master, 0.25)
            assert "\x1b[?25l" in blur_out and "\x1b[?25h" not in blur_out, f"FocusOut did not hide cursor: {blur_out!r}"

            os.write(master, b"\x1b[I")
            focus_out = read_pty(master, 0.25)
            assert "\x1b[?25h" in focus_out, f"FocusIn did not restore cursor: {focus_out!r}"
            # Differential rendering may write only the cursor mode; no input may leak.
            assert strip_ansi(focus_out) == "", f"Focus events leaked into composer: {strip_ansi(focus_out)!r}"

            os.write(master, b"/quit\r")
            exit_out = read_pty(master, 0.45)
            assert "\x1b[?1006l\x1b[?1000l\x1b[?1004l\x1b[?2004l\x1b[?25h" in exit_out, f"Missing clean mode teardown: {exit_out!r}"
            proc.wait(timeout=3)
        finally:
            if proc.poll() is None:
                proc.kill()
            os.close(master)

        # Part B: Real tmux session testing live thinking click-to-expand, committed burst click-to-expand, and TODO click-to-expand/close
        sess = f"gauss-v2113-click-{os.getpid()}"
        cmd = f"TERM=tmux-256color COLORTERM=truecolor GAUSS_AGY_BIN={agy_bin} {BIN} --provider agy --model gemini-4-neon --effort high --no-persist --max-turns 1 --cwd {tmp}"
        sp.run(["tmux", "new-session", "-d", "-s", sess, "-x", "100", "-y", "30", cmd], check=True)
        try:
            time.sleep(0.5)
            sp.run(["tmux", "send-keys", "-t", sess, "run test", "Enter"], check=True)

            live_row = None
            screen = ""
            for _ in range(30):
                screen = sp.check_output(["tmux", "capture-pane", "-p", "-t", sess], text=True)
                lines = screen.splitlines()
                for idx, ln in enumerate(lines, 1):
                    if "◆ Working" in ln or "◆ Thinking" in ln:
                        live_row = idx
                        break
                if live_row and "TODO" in screen:
                    break
                time.sleep(0.08)
            assert live_row is not None, f"Never saw live thinking/working row:\n{screen}"
            assert "NOISY_AGY_STDERR_MUST_NOT_CORRUPT_TUI" not in screen, f"AGY stderr leaked into TUI:\n{screen}"

            sp.run(["tmux", "send-keys", "-t", sess, "-l", f"\x1b[<0;12;{live_row}M\x1b[<0;12;{live_row}m"], check=True)
            time.sleep(0.25)
            live_exp = sp.check_output(["tmux", "capture-pane", "-p", "-t", sess], text=True)
            assert "▾" in live_exp and "echo first-step-ok" in live_exp, f"Click did not expand live thinking burst!\n{live_exp}"
            assert "╰─   Message" in live_exp, f"Mouse sequence leaked into composer during live click!\n{live_exp}"

            done_screen = ""
            for _ in range(40):
                done_screen = sp.check_output(["tmux", "capture-pane", "-p", "-t", sess], text=True)
                if "All steps verified." in done_screen and "✓ complete" in done_screen:
                    break
                time.sleep(0.1)
            assert "All steps verified." in done_screen, f"Turn did not finish:\n{done_screen}"

            lines = done_screen.splitlines()
            burst_row = next((i for i, l in enumerate(lines, 1) if "▾" in l and "steps" in l), None)
            assert burst_row is not None, f"Expected expanded committed burst row:\n{done_screen}"
            sp.run(["tmux", "send-keys", "-t", sess, "-l", f"\x1b[<0;10;{burst_row}M\x1b[<0;10;{burst_row}m"], check=True)
            time.sleep(0.25)
            collapsed_burst = sp.check_output(["tmux", "capture-pane", "-p", "-t", sess], text=True)
            assert "echo first-step-ok" not in collapsed_burst, f"Click did not collapse committed burst!\n{collapsed_burst}"

            lines2 = collapsed_burst.splitlines()
            burst_row2 = next((i for i, l in enumerate(lines2, 1) if "✓ 3 steps" in l), None)
            assert burst_row2 is not None, f"Expected collapsed '✓ 3 steps' row:\n{collapsed_burst}"
            sp.run(["tmux", "send-keys", "-t", sess, "-l", f"\x1b[<0;10;{burst_row2}M\x1b[<0;10;{burst_row2}m"], check=True)
            time.sleep(0.25)
            reexpanded_burst = sp.check_output(["tmux", "capture-pane", "-p", "-t", sess], text=True)
            assert "▾" in reexpanded_burst and "echo first-step-ok" in reexpanded_burst, f"Click did not re-expand committed burst!\n{reexpanded_burst}"

            lines3 = reexpanded_burst.splitlines()
            todo_row = next((i for i, l in enumerate(lines3, 1) if "TODO 0/10 done" in l), None)
            assert todo_row is not None, f"Expected TODO box row:\n{reexpanded_burst}"
            assert "Step Alpha" in reexpanded_burst and "more tasks" in reexpanded_burst and "to expand" in reexpanded_burst, f"Expected the closed TODO box:\n{reexpanded_burst}"

            sp.run(["tmux", "send-keys", "-t", sess, "-l", f"\x1b[<0;15;{todo_row}M\x1b[<0;15;{todo_row}m"], check=True)
            time.sleep(0.25)
            todo_expanded = sp.check_output(["tmux", "capture-pane", "-p", "-t", sess], text=True)
            assert "Step Alpha" in todo_expanded and "Step Omega" in todo_expanded and "to collapse" in todo_expanded, f"Click did not show the whole list!\n{todo_expanded}"

            lines4 = todo_expanded.splitlines()
            todo_row2 = next((i for i, l in enumerate(lines4, 1) if "TODO 0/10 done" in l), None)
            assert todo_row2 is not None, f"Expected expanded TODO header row:\n{todo_expanded}"
            sp.run(["tmux", "send-keys", "-t", sess, "-l", f"\x1b[<0;15;{todo_row2}M\x1b[<0;15;{todo_row2}m"], check=True)
            time.sleep(0.25)
            todo_closed = sp.check_output(["tmux", "capture-pane", "-p", "-t", sess], text=True)
            assert "Step Alpha" in todo_closed and "Step Omega" not in todo_closed and "to expand" in todo_closed, f"Click did not close the TODO box!\n{todo_closed}"
            assert "╰─   Message" in todo_closed, f"Clicks leaked characters into composer!\n{todo_closed}"
        finally:
            sp.run(["tmux", "kill-session", "-t", sess], stderr=sp.DEVNULL)
    print("PASS 1/4: click-to-expand (live thinking, committed burst, TODO) + DECSET 1004 focus hiding + AGY load_tools & stderr isolation")


def test_agy_acp_error_names_cause():
    """Verify AGY ACP RPC errors surface their actual message instead of a generic failure."""
    mock_agy = r'''#!/usr/bin/env python3
import json, sys
for raw in sys.stdin:
    msg = json.loads(raw)
    m = msg.get("method")
    if m == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1, "agentCapabilities": {}}}), flush=True)
    elif m == "session/new":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": "s-err"}}), flush=True)
    elif m == "session/prompt":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32001, "message": "upstream quota exhausted"}}), flush=True)
        break
'''
    with tempfile.TemporaryDirectory() as tmp:
        agy_bin = Path(tmp) / "mock-agy-err"
        write_script(agy_bin, mock_agy)
        env = os.environ.copy()
        env["GAUSS_AGY_BIN"] = str(agy_bin)
        r = sp.run([BIN, "--provider", "agy", "--model", "gemini-4-neon", "--no-persist", "--json", "-p", "hi"], env=env, capture_output=True, text=True)
        assert r.returncode != 0
        combined = r.stdout + r.stderr
        assert "upstream quota exhausted" in combined and "-32001" in combined, f"ACP error message lost: {combined!r}"
    print("PASS 2/4: AGY ACP RPC errors name exact cause & code")


def test_claude_synthetic_error_and_usap_stderr_capture():
    """Verify claude-code <synthetic> OAuth error is surfaced AND USAP worker captures stderr without leaking to parent TUI."""
    mock_claude = r'''#!/usr/bin/env python3
import json, sys
print("claude stderr warning must stay captured", file=sys.stderr, flush=True)
print(json.dumps({"type": "assistant", "message": {"model": "<synthetic>", "content": [{"type": "text", "text": "Failed to authenticate: OAuth session expired"}]}}), flush=True)
print(json.dumps({"type": "result", "terminal_reason": "api_error", "is_error": True, "result": ""}), flush=True)
sys.exit(1)
'''
    mock_agy_parent = r'''#!/usr/bin/env python3
import json, os, sys, time, urllib.request

def send(obj):
    print(json.dumps(obj), flush=True)

def mcp(url, token, method, params=None):
    req = urllib.request.Request(
        url,
        data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}).encode(),
        headers={"Content-Type": "application/json", "Authorization": token},
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode())

url = token = ""
sid = "s-usap-err"
for raw in sys.stdin:
    msg = json.loads(raw)
    m = msg.get("method")
    if m == "initialize":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1, "agentCapabilities": {}}})
    elif m == "session/new":
        srv = msg["params"]["mcpServers"][0]
        url = srv["url"]
        token = srv["headers"][0]["value"]
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": sid}})
    elif m == "session/prompt":
        res = mcp(url, token, "tools/call", {"name": "usap_subagents", "arguments": {
            "goal": "test worker stderr capture",
            "background": False,
            "tasks": [{"label": "bad-claude", "provider": "claude-code", "model": "claude-fable-5-2", "task": "say hi"}],
        }})
        txt = res["result"]["content"][0]["text"]
        send({"jsonrpc": "2.0", "method": "session/update", "params": {
            "sessionId": sid,
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": txt}},
        }})
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}})
'''
    with tempfile.TemporaryDirectory() as tmp:
        td = Path(tmp)
        claude_bin = td / "mock-claude"
        agy_bin = td / "mock-agy-usap"
        write_script(claude_bin, mock_claude)
        write_script(agy_bin, mock_agy_parent)
        env = os.environ.copy()
        env["GAUSS_CLAUDE_BIN"] = str(claude_bin)
        env["GAUSS_AGY_BIN"] = str(agy_bin)
        env["GAUSS_SELF_BIN"] = BIN

        r1 = sp.run([BIN, "--provider", "claude-code", "--model", "claude-fable-5-2", "--no-persist", "--json", "-p", "hi"], env=env, capture_output=True, text=True)
        assert r1.returncode != 0
        assert "Failed to authenticate: OAuth session expired" in r1.stderr, f"Claude auth error lost: {r1.stderr!r}"
        assert "claude stderr warning" not in r1.stderr, f"Claude raw stderr leaked: {r1.stderr!r}"

        r2 = sp.run([BIN, "--provider", "agy", "--model", "gemini-4-neon", "--no-persist", "--json", "--cwd", tmp, "-p", "dispatch"], env=env, capture_output=True, text=True)
        assert r2.returncode == 0, f"Parent failed: {r2.stderr}"
        assert r2.stderr.strip() == "", f"Worker stderr leaked to parent stderr (would ghost TUI rows!): {r2.stderr!r}"
        payload = json.loads(r2.stdout)
        run = json.loads(payload["text"])
        w = run["workers"][0]
        assert w["status"] == "failed", w
        assert "Failed to authenticate: OAuth session expired" in w["output"], f"USAP worker lost error detail: {w}"
    print("PASS 3/4: claude-code <synthetic> error surfacing + USAP worker 2>&1 capture (zero parent stderr leak)")


def test_parallel_bash_no_eperm_race():
    """Stress 40 rapid bash invocations through gauss to verify setpgid EPERM race is eliminated."""
    mock_agy = r'''#!/usr/bin/env python3
import json, sys, urllib.request

def send(obj):
    print(json.dumps(obj), flush=True)

def mcp(url, token, cmd):
    req = urllib.request.Request(
        url,
        data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "bash", "arguments": {"command": cmd}}}).encode(),
        headers={"Content-Type": "application/json", "Authorization": token},
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode())

url = token = ""
sid = "s-stress"
for raw in sys.stdin:
    msg = json.loads(raw)
    m = msg.get("method")
    if m == "initialize":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": 1, "agentCapabilities": {}}})
    elif m == "session/new":
        srv = msg["params"]["mcpServers"][0]
        url = srv["url"]
        token = srv["headers"][0]["value"]
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": sid}})
    elif m == "session/prompt":
        errs = []
        for i in range(40):
            res = mcp(url, token, f"echo ok-{i}")
            txt = res["result"]["content"][0]["text"]
            if res["result"]["isError"] or f"ok-{i}" not in txt:
                errs.append((i, txt))
        send({"jsonrpc": "2.0", "method": "session/update", "params": {
            "sessionId": sid,
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": json.dumps({"errs": errs})}},
        }})
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}})
'''
    with tempfile.TemporaryDirectory() as tmp:
        agy_bin = Path(tmp) / "mock-agy-stress"
        write_script(agy_bin, mock_agy)
        env = os.environ.copy()
        env["GAUSS_AGY_BIN"] = str(agy_bin)
        r = sp.run([BIN, "--provider", "agy", "--model", "gemini-4-neon", "--no-persist", "--json", "--cwd", tmp, "-p", "stress"], env=env, capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
        data = json.loads(json.loads(r.stdout)["text"])
        assert data["errs"] == [], f"Bash EPERM/errors detected: {data['errs']}"
    print("PASS 4/4: 40/40 rapid bash calls succeeded with zero Operation not permitted [exit -1]")


if __name__ == "__main__":
    test_click_to_expand_and_focus_cursor_tmux()
    test_agy_acp_error_names_cause()
    test_claude_synthetic_error_and_usap_stderr_capture()
    test_parallel_bash_no_eperm_race()
    print("\nALL 4 V2.1.13 REGRESSION SUITES PASSED!")
