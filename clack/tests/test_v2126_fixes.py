#!/usr/bin/env python3
"""Gauss 2.1.26: a login at its limit hands over to the next one, usage while a claude-code turn runs, longer commands."""
import argparse
import json
import os
import stat
import subprocess
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_v2120_bridge as v20

LIMIT = "You've hit your weekly limit · resets 6pm (Etc/UTC)"
ROUTER = '''#!/usr/bin/env python3
import json, sys, time
from pathlib import Path
here = Path(__file__).resolve().parent
args = sys.argv[1:]
row = {"args": args}
if args[0] == "ingest": row["event"] = json.loads(sys.stdin.read())
with open(here / "router.jsonl", "a") as f: f.write(json.dumps(row) + "\\n")
if args[0] == "ingest": print(json.dumps({"ok": True})); sys.exit()
out = args[args.index("--exclude") + 1].split(",") if "--exclude" in args else []
if args[0] == "select" and (here / "slow").exists():
    (here / "choosing").touch(); time.sleep(1.5)
for name in json.loads((here / "logins.json").read_text()):
    if name not in out:
        folder = str(here / name)
        print(json.dumps({"ok": True, "account": {"id": name, "label": "Login " + name.upper(), "launchEnv": {"set": {"CLAUDE_CONFIG_DIR": folder}}}})); break
else: print(json.dumps({"ok": False, "error": "every login is at its limit"}))
'''
# The start of every mock run: which login it is, and how a login that is at its limit ends.
LOGIN = f'''
login = Path(os.environ.get("CLAUDE_CONFIG_DIR", "/none")).name
with open("runs.jsonl", "a") as f: f.write(json.dumps({{"login": login, "argv": argv, "prompt": prompt}}) + "\\n")
WINDOWS = {{"seven_day": {{"utilization": 1.0, "resetsAt": 4102444800, "status": "rejected"}}}}
def rate(**info): emit({{"type": "rate_limit_event", "rate_limit_info": {{"status": "allowed", "resetsAt": 4102444800, "rateLimitType": "seven_day", "isUsingOverage": False, "unifiedWindows": WINDOWS, "usageScopes": {{"x": 1}}, **info}}}})
def spent():
    rate(status="rejected")
    text({LIMIT!r}, model="<synthetic>")
    emit({{"type": "result", "subtype": "success", "is_error": True, "result": {LIMIT!r}, "total_cost_usd": 0.25, "usage": {{"input_tokens": 5, "output_tokens": 7}}}})
    sys.exit(1)
def done(words):
    text(words)
    emit({{"type": "result", "subtype": "success", "is_error": False, "result": words, "total_cost_usd": 0.5, "usage": {{"input_tokens": 50, "output_tokens": 70}}}})
'''
HALF_WAY = LOGIN + '''
if login == "a":
    text("I start with the first part.")
    use("bash", {"command": "echo first-part-ran"})
    spent()
done("Both parts are done.")
'''


class Fixes(v20.Bridge):
    def setUp(self) -> None:
        super().setUp()
        self.router = self.tmp / "router"
        self.router.write_text(ROUTER)
        self.router.chmod(self.router.stat().st_mode | stat.S_IEXEC)
        self.logins("a", "b")

    def logins(self, *names: str) -> None:
        for name in names: (self.tmp / name).mkdir(exist_ok=True)
        (self.tmp / "logins.json").write_text(json.dumps(names))

    def env(self) -> dict:
        return {**super().env(), "GAUSS_CLAUDE_ACCOUNT_ROUTER": str(self.router), **self.extra}

    def rows(self, path: Path) -> list:
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def runs(self) -> list:
        return self.rows(self.work / "runs.jsonl")

    def asked(self) -> list:
        return self.rows(self.tmp / "router.jsonl")

    def messages(self) -> list:
        return json.loads(next((self.tmp / "sessions").glob("*/transcript.json")).read_text())["messages"]

    def session(self, *steps, seconds: float = 12) -> str:
        """A session at a terminal. A step is what to type and what must be true before the next one."""
        master, proc = self.tui()
        shown = b""
        try:
            shown += self.opened(master)
            for keys, until in steps:
                os.write(master, keys)
                shown += self.pump(master, seconds, until)
                self.assertTrue(until(), f"after {keys!r}: {shown.decode(errors='replace')[-1500:]}")
                shown += self.pump(master, 0.4)
        finally:
            proc.kill(); proc.wait(); os.close(master)
        return shown.decode(errors="replace")

    def idle(self, turns: int = 1):
        def check() -> bool:
            try: return self.meta()["turnState"] != "running" and len(self.runs()) >= turns
            except (OSError, StopIteration, ValueError): return False
        return check

    # A login at its limit

    def test_work_goes_on_with_another_login(self) -> None:
        self.client(HALF_WAY)
        out = self.run_once()
        self.assertEqual(out["text"], "Both parts are done.")
        self.assertEqual([r["login"] for r in self.runs()], ["a", "b"])
        prompt = self.runs()[1]["prompt"]
        for part in ("go", "I start with the first part.", "echo first-part-ran", "=> first-part-ran", "another login"): self.assertIn(part, prompt)
        self.assertNotIn("weekly limit", prompt)
        self.assertAlmostEqual(self.meta()["usage"]["costUsd"], 0.75)
        self.assertEqual(self.meta()["turnState"], "idle")

    def test_the_router_learns_of_the_limit_before_it_chooses_again(self) -> None:
        self.client(HALF_WAY)
        self.run_once()
        end = time.time() + 5
        while len(self.asked()) < 4 and time.time() < end: time.sleep(0.05)
        asked = self.asked()
        self.assertEqual([r["args"][0] for r in asked], ["select", "ingest", "select"], asked)
        self.assertEqual(asked[1]["args"], ["ingest", "--provider", "claude", "--account", "a"])
        event = asked[1]["event"]
        self.assertEqual((event["account"], event["type"], event["rate_limit_info"]["status"]), ("a", "rate_limit_event", "rejected"))
        self.assertNotIn("usageScopes", event["rate_limit_info"])
        self.assertAlmostEqual(event["observedAt"], time.time(), delta=60)
        self.assertEqual(asked[2]["args"][-2:], ["--exclude", "a"])

    def test_a_limit_before_any_work_moves_on_too(self) -> None:
        self.client(LOGIN + 'if login == "a": spent()\ndone("ok")\n')
        self.assertEqual(self.run_once()["text"], "ok")
        self.assertEqual([m["role"] for m in self.messages()], ["user", "assistant"], "nothing was done, so there is nothing to tell")

    def test_no_login_left_names_both_causes(self) -> None:
        self.logins("a")
        self.client(HALF_WAY)
        proc = self.launch()
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("weekly limit", proc.stderr)
        self.assertIn("every login is at its limit", proc.stderr)
        self.assertIn("first-part-ran", json.dumps(self.messages()), "the work is kept for the next message")

    def test_the_next_message_does_not_go_to_the_spent_login(self) -> None:
        self.logins("a")
        self.client(HALF_WAY)
        master, proc = self.tui()
        try:
            shown = self.opened(master)
            os.write(master, b"go\r")
            shown += self.pump(master, 12, self.idle(1)) + self.pump(master, 0.5)
            self.logins("a", "b")
            os.write(master, b"go on\r")
            shown += self.pump(master, 12, self.idle(2)) + self.pump(master, 0.5)
        finally:
            proc.kill(); proc.wait(); os.close(master)
        self.assertEqual([r["login"] for r in self.runs()], ["a", "b"], shown.decode(errors="replace")[-1500:])
        self.assertIn("Both parts are done.", shown.decode(errors="replace"))

    def test_a_terminal_says_that_the_login_changed(self) -> None:
        self.client(HALF_WAY)
        shown = self.session((b"go\r", self.idle(2)))
        self.assertIn("Login A", shown)
        self.assertIn("Login B", shown)
        self.assertNotIn("claude-code failed", shown)

    def test_a_list_of_login_folders_moves_on_as_well(self) -> None:
        self.client(HALF_WAY)
        self.extra = {"GAUSS_CLAUDE_CODE_CONFIG_DIR": f"{self.tmp / 'a'},{self.tmp / 'b'}"}
        self.assertEqual(self.run_once()["text"], "Both parts are done.")
        self.assertEqual([r["login"] for r in self.runs()], ["a", "b"])
        self.assertEqual(self.asked(), [])

    def test_a_spent_folder_of_the_list_is_left_alone(self) -> None:
        # The first message finds folder a spent and folder b out of order; the second must not ask a again.
        self.client(LOGIN + '''
if login == "a": spent()
if len(Path("runs.jsonl").read_text().splitlines()) == 2:
    emit({"type": "result", "subtype": "error_during_execution", "is_error": True, "result": "API Error: 529 overloaded"}); sys.exit(1)
done("Done by b.")
''')
        self.extra = {"GAUSS_CLAUDE_CODE_CONFIG_DIR": f"{self.tmp / 'a'},{self.tmp / 'b'}"}
        shown = self.session((b"go\r", self.idle(2)), (b"again\r", self.idle(3)))
        self.assertEqual([r["login"] for r in self.runs()], ["a", "b", "b"], shown[-1500:])

    def test_a_limit_that_is_over_at_once_does_not_send_the_turn_round(self) -> None:
        self.client(LOGIN.replace("4102444800", "int(time.time()) + 1") + '''
if len(Path("runs.jsonl").read_text().splitlines()) > 4: done("round and round")
use("bash", {"command": "sleep 2.2"})
spent()
''')
        proc = self.launch()
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("weekly limit", proc.stderr)
        self.assertEqual([r["login"] for r in self.runs()], ["a", "b"])

    def test_a_turn_changes_logins_twenty_times_at_most(self) -> None:
        self.logins(*(f"l{i}" for i in range(25)))
        self.client(LOGIN + 'use("bash", {"command": "echo work"})\nspent()\n')
        proc = self.launch()
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("20 times", proc.stderr)
        self.assertEqual(len(self.runs()), 21)

    def test_escape_while_the_next_login_is_chosen(self) -> None:
        self.client(HALF_WAY.replace("    spent()", "    Path('../slow').touch(); spent()"))
        shown = self.session((b"go\r", (self.tmp / "choosing").exists), (b"\x1b", self.idle(1)))
        self.assertEqual([r["login"] for r in self.runs()], ["a"], shown[-1500:])
        self.assertEqual(self.meta()["turnState"], "aborted")
        kept = json.dumps(self.messages())
        self.assertIn("first-part-ran", kept)
        self.assertNotIn("another login", kept)

    def test_escape_while_the_first_login_is_chosen(self) -> None:
        self.client(LOGIN + 'done("ok")\n')
        (self.tmp / "slow").touch()
        shown = self.session((b"go\r", (self.tmp / "choosing").exists), (b"\x1b", lambda: self.meta()["turnState"] != "running"))
        self.assertEqual(self.runs(), [], shown[-1500:])
        self.assertEqual(self.meta()["turnState"], "aborted")

    def test_an_empty_entry_in_the_list_is_no_login(self) -> None:
        self.client(LOGIN + 'spent()\n')
        self.extra = {"GAUSS_CLAUDE_CODE_CONFIG_DIR": f"{self.tmp / 'a'},,{self.tmp / 'b'},"}
        proc = self.launch()
        self.assertIn("weekly limit", proc.stderr)
        self.assertEqual([r["login"] for r in self.runs()], ["a", "b"])

    def test_a_folder_that_works_again_does_not_wake_the_others(self) -> None:
        # Both are spent; then b works again, and later fails for a moment. That is no reason to ask a.
        self.client(LOGIN + '''
turn = len(Path("runs.jsonl").read_text().splitlines())
if login == "a" or turn == 3: spent()
if turn == 5: emit({"type": "result", "subtype": "error_during_execution", "is_error": True, "result": "API Error: 529 overloaded"}); sys.exit(1)
done("ok")
''')
        self.extra = {"GAUSS_CLAUDE_CODE_CONFIG_DIR": f"{self.tmp / 'a'},{self.tmp / 'b'}"}
        shown = self.session((b"go\r", self.idle(2)), (b"again\r", self.idle(3)), (b"more\r", self.idle(4)), (b"last\r", self.idle(5)))
        self.assertEqual([r["login"] for r in self.runs()], ["a", "b", "b", "b", "b"], shown[-1500:])

    def test_another_failure_does_not_wake_a_spent_folder(self) -> None:
        # Both are spent. The next message tries b first, which is overloaded now: that says nothing for a.
        self.client(LOGIN + '''
turn = len(Path("runs.jsonl").read_text().splitlines())
if turn < 4 and (login == "a" or turn == 3): spent()
if turn == 4: emit({"type": "result", "subtype": "error_during_execution", "is_error": True, "result": "API Error: 529 overloaded"}); sys.exit(1)
done("ok")
''')
        self.extra = {"GAUSS_CLAUDE_CODE_CONFIG_DIR": f"{self.tmp / 'a'},{self.tmp / 'b'}"}
        shown = self.session((b"go\r", self.idle(2)), (b"again\r", self.idle(3)), (b"more\r", self.idle(4)))
        self.assertEqual([r["login"] for r in self.runs()], ["a", "b", "b", "b"], shown[-1500:])

    def test_a_change_of_folder_is_never_silent(self) -> None:
        self.client(LOGIN + '''
if login == "a": emit({"type": "result", "subtype": "error_during_execution", "is_error": True, "result": "API Error: 529 overloaded"}); sys.exit(1)
done("ok")
''')
        self.extra = {"GAUSS_CLAUDE_CODE_CONFIG_DIR": f"{self.tmp / 'a'},{self.tmp / 'b'}"}
        self.assertIn("Going on with b", self.session((b"go\r", self.idle(2))))

    def test_every_folder_of_the_list_at_its_limit_ends_the_turn(self) -> None:
        self.client(LOGIN + 'use("bash", {"command": "echo work"})\nspent()\n')
        self.extra = {"GAUSS_CLAUDE_CODE_CONFIG_DIR": f"{self.tmp / 'a'},{self.tmp / 'b'}"}
        proc = self.launch()
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("weekly limit", proc.stderr)
        self.assertEqual([r["login"] for r in self.runs()], ["a", "b"])

    def test_other_failures_and_words_about_limits_do_not_move(self) -> None:
        for body in ('use("bash", {"command": "echo x"})\ntext("The weekly limit is described in the file.")\nsys.exit(3)\n',
                     'emit({"type": "result", "subtype": "error_during_execution", "is_error": True, "result": "API Error: 529 overloaded"})\nsys.exit(1)\n'):
            with self.subTest(body=body[:40]):
                (self.work / "runs.jsonl").unlink(missing_ok=True)
                self.client(LOGIN + body)
                self.assertNotEqual(self.launch().returncode, 0)
                self.assertEqual([r["login"] for r in self.runs()], ["a"])

    def test_a_message_the_spent_login_took_is_answered_by_the_next(self) -> None:
        self.client(LOGIN + '''
if login == "a":
    use("bash", {"command": "echo first-part-ran"})
    Path("ready").write_text("1")
    emit({**next_input(), "isReplay": True})
    spent()
done("Both.")
''')
        self.session((b"go\r", (self.work / "ready").exists), (b"and use blue\r", self.idle(2)))
        prompt = self.runs()[1]["prompt"]
        self.assertEqual(prompt.count("and use blue"), 1, prompt)
        self.assertIn("first-part-ran", prompt)

    # Paid usage credits

    def test_a_login_on_paid_credits_is_left(self) -> None:
        body = LOGIN + '''
if login == "a":
    use("bash", {"command": "echo first-part-ran"})
    rate(isUsingOverage=True)
    time.sleep(1)
    use("bash", {"command": "echo paid > paid"}, ident=2)
done("done by " + login)
'''
        self.client(body)
        self.assertEqual(self.run_once()["text"], "done by b")
        self.assertFalse((self.work / "paid").exists(), "the run went on with paid credits")
        self.logins("a")
        proc = self.launch()
        self.assertIn("usage credits", proc.stderr)
        self.assertIn("GAUSS_CLAUDE_CODE_ALLOW_USAGE_CREDITS=1", proc.stderr)
        self.extra = {"GAUSS_CLAUDE_CODE_ALLOW_USAGE_CREDITS": "1"}
        self.assertEqual(self.run_once()["text"], "done by a")

    # What the CLI is started with

    def test_a_hook_can_tell_that_gauss_runs_the_cli(self) -> None:
        # The hooks of the user stay on, guards among them. One that describes Claude Code to the model needs to know better.
        self.client(LOGIN + '''
use("bash", {"command": "echo tool:$GAUSS_CLAUDE_CODE_RUN > seen"})
done(os.environ.get("GAUSS_CLAUDE_CODE_RUN", "unset"))
''')
        self.assertEqual(self.run_once()["text"], "1")
        self.assertEqual((self.work / "seen").read_text(), "tool:\n", "a Claude Code that a command starts is not a run of Gauss")
        self.assertNotIn("--settings", self.runs()[0]["argv"])

    def test_the_model_is_told_which_tools_are_its_own(self) -> None:
        # CLAUDE.md files and hooks reach the model too, and may name the tools of Claude Code for the same work.
        self.client(LOGIN + 'OUT.write_text(json.dumps(Path(argv[argv.index("--system-prompt-file") + 1]).read_text()))\ndone("ok")\n')
        self.run_once()
        self.assertIn("You run in Gauss, not in the Claude Code program: your tools are bash, todo, view_image, usap_subagents and usap_hub.", self.result())

    def test_a_message_like_a_command_reaches_the_model(self) -> None:
        self.client(LOGIN + '''
Path("ready").write_text("1")
msg = next_input()
OUT.write_text(json.dumps(msg["message"]["content"][0]["text"]))
emit({**msg, "isReplay": True})
done("Read.")
''')
        self.session((b"go\r", (self.work / "ready").exists), (b"/review the last change\r", self.idle(1)))
        self.assertEqual(self.result(), " /review the last change")
        self.assertIn("/review the last change", [m["content"][0]["text"] for m in self.messages() if m["role"] == "user"])

    # Usage of a run that is not over

    STREAM = LOGIN + '''
def stream(kind, **more): emit({"type": "stream_event", "event": {"type": kind, **more}, "api_message_id": "m1"})
stream("message_start", message={"id": "m1", "usage": {"input_tokens": 3, "cache_read_input_tokens": 9000, "output_tokens": 1}})
for piece in ("Long ", "thought ", '"message_delta"'): stream("content_block_delta", index=0, delta={"type": "text_delta", "text": piece})
text("Working.", id="m1", usage={"input_tokens": 3, "cache_read_input_tokens": 9000, "output_tokens": 1})
stream("message_delta", delta={"stop_reason": "tool_use"}, usage={"input_tokens": 3, "cache_read_input_tokens": 9000, "output_tokens": 4321})
stream("message_stop")
Path("ready").write_text("1")
'''

    def test_output_tokens_are_right_while_the_turn_runs(self) -> None:
        self.client(self.STREAM + "time.sleep(60)\n")
        def live() -> bool:
            return (self.work / "ready").exists() and self.meta()["usage"]["output"] == 4321
        self.session((b"go\r", live))
        self.assertIn("--include-partial-messages", self.runs()[0]["argv"])
        self.assertEqual((self.meta()["usage"]["cacheRead"], self.meta()["lastContextTokens"]), (9000, 9003))

    def test_a_stopped_run_reports_its_cost(self) -> None:
        self.client(self.STREAM + '''
ask = next_input()
Path("ask").write_text(json.dumps(ask))
emit({"type": "result", "subtype": "error_during_execution", "is_error": True, "total_cost_usd": 1.5, "usage": {"input_tokens": 0, "output_tokens": 0}})
time.sleep(60)
''')
        self.session((b"go\r", (self.work / "ready").exists), (b"\x1b", self.idle(1)))
        self.assertEqual(json.loads((self.work / "ask").read_text())["request"], {"subtype": "interrupt"})
        meta = self.meta()
        self.assertEqual((meta["turnState"], meta["usage"]["output"]), ("aborted", 4321), meta)
        self.assertAlmostEqual(meta["usage"]["costUsd"], 1.5)

    def test_a_cli_that_does_not_answer_still_stops_at_once(self) -> None:
        self.client(self.STREAM + "time.sleep(60)\n")
        master, proc = self.tui()
        try:
            self.opened(master)
            os.write(master, b"go\r")
            self.pump(master, 12, (self.work / "ready").exists)
            self.pump(master, 0.3)
            start = time.time()
            os.write(master, b"\x1b")
            self.pump(master, 8, self.idle(1))
            took = time.time() - start
        finally:
            proc.kill(); proc.wait(); os.close(master)
        self.assertEqual(self.meta()["turnState"], "aborted")
        self.assertLess(took, 2.5)

    # Limits

    def test_the_tools_name_the_limit_of_their_provider(self) -> None:
        ask = 'OUT.write_text(open_call("tools/list", {}).read().decode())\ntext("ok")\n'
        for agy, most in ((False, 600), (True, 170)):
            self.client(ask, agy=agy)
            proc = subprocess.run([str(v20.BIN), "--provider", self.provider, "--model", "m", "--cwd", str(self.work), "--json", "-p", "go"], env=self.env(), capture_output=True, text=True, timeout=40)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            raw = (self.work / "out.json").read_text()
            data = [line[6:] for line in raw.split("\n") if line.startswith("data: ")]
            tools = {t["name"]: t["description"] for t in json.loads(data[0] if data else raw)["result"]["tools"]}
            self.assertIn(f"at most {most}s", tools["bash"])
            self.assertIn(f"at most {most}s", tools["usap_hub"])

    def test_a_message_ends_a_wait_for_workers(self) -> None:
        self.client('''
use("usap_subagents", {"goal": "g", "background": True, "tasks": [{"label": "w", "task": "slow"}]})
Path("ready").write_text("1")
start = time.time()
got = tool("usap_hub", {"action": "wait", "timeout_s": 100}, ident=2)[0]["result"]["content"][0]["text"]
OUT.write_text(json.dumps({"took": time.time() - start, "got": got}))
emit({**next_input(), "isReplay": True})
text("Answered.")
emit({"type": "result", "subtype": "success", "is_error": False, "result": "Answered."})
''')
        self.claude.write_text(self.claude.read_text().replace("time.sleep(3)", "time.sleep(30)"))
        out = self.work / "out.json"
        self.session((b"go\r", (self.work / "ready").exists), (b"how far are you?\r", lambda: out.exists() and out.stat().st_size > 0))
        got = self.result()
        self.assertLess(got["took"], 6)
        self.assertEqual(json.loads(got["got"])["state"], "running")

    def test_a_message_that_came_back_ends_the_next_wait(self) -> None:
        # The answer that carried the message is cancelled before the model has it.
        self.client('''
tool("todo", {"action": "add", "task": "x" * 900000}, ident=1)
tool("usap_subagents", {"goal": "g", "background": True, "tasks": [{"label": "w", "task": "slow", "provider": "claude-code", "model": "m"}]}, ident=2)
Path("ready").write_text("1")
while not Path("go").exists(): time.sleep(0.05)
stuck = raw_call("todo", {"action": "list"}, 3)
time.sleep(0.5)
notify("notifications/cancelled", {"requestId": 3})
time.sleep(0.2)
start = time.time()
got = json.dumps(tool("usap_hub", {"action": "wait", "timeout_s": 8}, ident=4)[0])
OUT.write_text(json.dumps({"took": time.time() - start, "got": got}))
tool("todo", {"action": "clear"}, ident=5)
text("ok")
''', agy=True)
        self.claude.write_text(self.claude.read_text().replace("from pathlib import Path\n", "from pathlib import Path\nif '--mcp-config' in sys.argv: time.sleep(30)\n", 1))
        out = self.work / "out.json"
        self.session((b"go\r", (self.work / "ready").exists), (b"read this\r", lambda: True), (b"", lambda: (self.work / "go").touch() or (out.exists() and out.stat().st_size > 0)))
        got = self.result()
        self.assertIn("read this", got["got"])
        self.assertLess(got["took"], 2)

    def test_a_message_that_could_not_go_with_a_wait_ends_the_next(self) -> None:
        # The first wait ends for the message, but its client has hung up by half and gets nothing that must arrive.
        self.client('''
tool("usap_subagents", {"goal": "g", "background": True, "tasks": [{"label": "w", "task": "slow", "provider": "claude-code", "model": "m"}]}, ident=1)
half = raw_call("usap_hub", {"action": "wait", "timeout_s": 20}, 2)
half.shutdown(socket.SHUT_WR)
time.sleep(0.3)
Path("ready").write_text("1")
while half.recv(65536): pass
start = time.time()
got = json.dumps(tool("usap_hub", {"action": "wait", "timeout_s": 8}, ident=3)[0])
OUT.write_text(json.dumps({"took": time.time() - start, "got": got}))
text("ok")
''', agy=True)
        self.claude.write_text(self.claude.read_text().replace("from pathlib import Path\n", "from pathlib import Path\nif '--mcp-config' in sys.argv: time.sleep(30)\n", 1))
        out = self.work / "out.json"
        self.session((b"go\r", (self.work / "ready").exists), (b"read this\r", lambda: out.exists() and out.stat().st_size > 0))
        got = self.result()
        self.assertIn("read this", got["got"])
        self.assertLess(got["took"], 2)

    def test_a_message_from_the_call_before_ends_the_wait_too(self) -> None:
        # Claude Code makes the calls of one step one after another and hands the message over after the last.
        self.client('''
use("usap_subagents", {"goal": "g", "background": True, "tasks": [{"label": "w", "task": "slow"}]})
Path("ready").write_text("1")
tool("bash", {"command": "until test -e go; do sleep 0.1; done"}, ident=2)
start = time.time()
tool("usap_hub", {"action": "wait", "timeout_s": 8}, ident=3)
OUT.write_text(json.dumps(time.time() - start))
emit({**next_input(), "isReplay": True})
text("Answered.")
emit({"type": "result", "subtype": "success", "is_error": False, "result": "Answered."})
''')
        self.claude.write_text(self.claude.read_text().replace("time.sleep(3)", "time.sleep(30)"))
        out = self.work / "out.json"
        self.session((b"go\r", (self.work / "ready").exists), (b"how far are you?\r", lambda: True), (b"", lambda: (self.work / "go").touch() or (out.exists() and out.stat().st_size > 0)))
        self.assertLess(self.result(), 2)

    def test_a_message_that_was_read_does_not_end_the_next_wait(self) -> None:
        self.client('''
Path("ready").write_text("1")
first = json.dumps(tool("bash", {"command": "until test -e go; do sleep 0.1; done"}, ident=1)[0])
tool("usap_subagents", {"goal": "g", "background": True, "tasks": [{"label": "w", "task": "slow", "provider": "claude-code", "model": "m"}]}, ident=2)
start = time.time()
tool("usap_hub", {"action": "wait", "timeout_s": 2}, ident=3)
OUT.write_text(json.dumps({"took": time.time() - start, "first": first}))
text("ok")
''', agy=True)
        # The same file is the claude of the worker.
        self.claude.write_text(self.claude.read_text().replace("from pathlib import Path\n", "from pathlib import Path\nif '--mcp-config' in sys.argv: time.sleep(30)\n", 1))
        out = self.work / "out.json"
        self.session((b"go\r", (self.work / "ready").exists), (b"how far are you?\r", lambda: True), (b"", lambda: (self.work / "go").touch() or (out.exists() and out.stat().st_size > 0)))
        got = self.result()
        self.assertIn("how far are you?", got["first"])
        self.assertGreater(got["took"], 1.5)

    def test_too_many_workers_says_how_many(self) -> None:
        self.client('''
OUT.write_text(tool("usap_subagents", {"goal": "g", "tasksJson": json.dumps([{"label": f"w{i}", "task": "t"} for i in range(41)])})[0]["result"]["content"][0]["text"])
text("ok")
''')
        self.run_once()
        said = (self.work / "out.json").read_text()
        self.assertIn("41", said)
        self.assertIn("1 to 32", said)

    def test_a_refused_todo_call_names_the_item_and_the_cause(self) -> None:
        self.client('''
def todo(**args): return tool("todo", args)[0]["result"]["content"][0]["text"]
todo(op="init", items=["Read the code", "Read the tests", "Fix it"])
said = [todo(op="done", items=["3", "43"]), todo(op="done", items=["Read"]), todo(op="done", id=9), todo(op="start", task="Read"), todo(op="done"),
        todo(op="add"), todo(op="finish", id=1), todo(op="init")]
OUT.write_text(json.dumps([said, json.loads(todo(op="list"))]))
text("ok")
''')
        self.run_once()
        said, tasks = json.loads((self.work / "out.json").read_text())
        for words, parts in zip(said, (['no task "43"', "Nothing changed"], ['more than one task starts with "Read"'], ['no task "9"'], ['more than one task starts with "Read"'],
                                       ["done needs"], ["add needs"], ['"finish"', "start, done"], ["init needs"]), strict=True):
            for part in parts: self.assertIn(part, words)
        self.assertEqual([t["status"] for t in tasks], ["in_progress", "pending", "pending"])


def load_tests(loader, tests, pattern):
    return unittest.TestSuite(Fixes(name) for name in vars(Fixes) if name.startswith("test_"))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", dest="gauss_bin")
    known, rest = ap.parse_known_args()
    if known.gauss_bin:
        v20.BIN = Path(known.gauss_bin).resolve()
    unittest.main(argv=[__file__, *rest])
