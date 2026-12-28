#!/usr/bin/env python3
"""Gauss 2.1.27: worker status and to-do answers without repetition, a second try for a login, error lines that can be read."""
import argparse
import json
import os
import shlex
import subprocess
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_v2120_bridge as v20
import test_v2126_fixes as v26

AUTH = "Failed to authenticate: OAuth session expired and could not be refreshed"
# `fails` says how many runs are turned away before the login works again.
DENIED = v26.LOGIN + f'''
def denied():
    emit({{"type": "result", "subtype": "success", "is_error": True, "result": {AUTH!r}, "usage": {{"input_tokens": 1, "output_tokens": 1}}}})
    sys.exit(1)
count = len(Path("runs.jsonl").read_text().splitlines())
'''
ONCE = DENIED + 'if count == 1: denied()\ndone("Back again.")\n'
AFTER_A_TOOL = DENIED + '''
if count == 1:
    use("bash", {"command": "echo first-part-ran"})
    denied()
done("Back again.")
'''
ALWAYS = DENIED + 'use("bash", {"command": "echo ran"})\ndenied()\n'
# 250 characters of more than one byte each.
LONG = "é€" * 125


class Fixes(v26.Fixes):
    def setUp(self) -> None:
        super().setUp()
        self.extra = {"GAUSS_AUTH_RETRY_MS": "50"}

    def script(self, body: str) -> list:
        self.client(body)
        self.run_once()
        return self.result()

    # usap_hub

    def test_a_worker_output_is_given_whole_once(self) -> None:
        self.extra = {"WORKER_SAYS": LONG}
        got = self.script('''
def ask(name, args):
    ask.n += 1
    return tool(name, args, ident=ask.n)[0]["result"]["content"][0]["text"]
ask.n = 0
def hub(**args): return ask("usap_hub", args)
run = json.loads(ask("usap_subagents", {"goal": "g", "background": True, "tasks": [{"label": "w", "task": "t"}]}))["runId"]
first = hub(action="wait", runId=run, timeout_s=30)
saved = next(Path(os.environ["GAUSS_SESSIONS_DIR"]).rglob(run + ".json"))
before = saved.read_text()
out = {"first": first, "again": hub(action="wait", runId=run), "status": hub(action="status"), "named": hub(action="status", worker="w"),
       "unknown": hub(action="status", worker="nobody"), "list": hub(action="list"), "same": saved.read_text() == before, "file": before}
sync = json.loads(ask("usap_subagents", {"goal": "h", "tasks": [{"label": "s", "task": "t"}]}))
out["sync"] = sync
out["after_sync"] = hub(action="status", runId=sync["runId"])
OUT.write_text(json.dumps(out))
text("ok")
''')
        worker = lambda raw: json.loads(raw)["workers"][0]
        self.assertEqual(worker(got["first"])["output"], LONG)
        for key in ("again", "status", "after_sync"):
            self.assertEqual(worker(got[key])["output"], LONG[:200], key)
            self.assertIn("gives it whole", worker(got[key])["outputShown"], key)
        self.assertEqual(json.loads(got["named"])["worker"]["output"], LONG)
        self.assertEqual(got["sync"]["workers"][0]["output"], LONG)
        self.assertIn("unknown worker", got["unknown"])
        self.assertNotIn("é€é€", got["list"])
        for run in json.loads(got["list"]):
            self.assertEqual(sorted(run), ["goal", "runId", "startedAt", "state", "workers"])
            self.assertEqual(sorted(run["workers"][0]), ["label", "status", "toolCalls", "turns"])
        self.assertTrue(got["same"])
        self.assertIn(LONG, got["file"])

    # todo

    def test_a_change_to_the_list_answers_with_what_changed(self) -> None:
        got = self.script('''
out = [json.loads(tool("todo", args, ident=i)[0]["result"]["content"][0]["text"]) for i, args in enumerate((
    {"op": "init", "items": ["one", "two", "three"]}, {"op": "done", "id": 1}, {"op": "start", "id": 3}, {"op": "block", "id": 3, "reason": "r"},
    {"op": "rm", "id": 3}, {"op": "add", "task": "four"}, {"op": "done", "items": ["two", "four"]}, {"op": "list"}), 1)]
if not OUT.exists(): OUT.write_text(json.dumps(out))
text("ok")
''')
        init, done, start, block, gone, add, last, listed = got
        short = lambda answer: [(t["id"], t.get("status"), t.get("removed")) for t in answer["changed"]]
        self.assertEqual(len(init), 3)
        self.assertEqual(short(done), [(1, "done", None), (2, "in_progress", None)])
        self.assertEqual((done["active"], done["open"], done["done"]), ({"id": 2, "task": "two"}, 2, 1))
        self.assertEqual(short(start), [(2, "pending", None), (3, "in_progress", None)])
        self.assertEqual(short(block), [(2, "in_progress", None), (3, "blocked", None)])
        self.assertEqual(block["changed"][1]["reason"], "r")
        self.assertEqual(short(gone), [(3, None, True)])
        self.assertEqual(short(add), [(3, "pending", None)])
        self.assertEqual((last["open"], last["done"]), (0, 3))
        self.assertNotIn("active", last)
        self.assertEqual([t["status"] for t in listed], ["done", "done", "done"])

    # A login that another program renews at the same moment

    def test_the_only_login_is_tried_once_more(self) -> None:
        for name, extra in (("router", {}), ("folders", {"GAUSS_CLAUDE_CODE_CONFIG_DIR": str(self.tmp / "a")}),
                            ("neither", {})):
            for body in (ONCE, AFTER_A_TOOL):
                with self.subTest(name=name, tool=body is AFTER_A_TOOL):
                    (self.work / "runs.jsonl").unlink(missing_ok=True)
                    self.logins("a")
                    self.extra = {"GAUSS_AUTH_RETRY_MS": "50", **extra}
                    if name == "neither": self.router = self.tmp / "no-router"
                    self.client(body)
                    self.assertEqual(self.run_once("--no-persist")["text"], "Back again.")
                    self.assertEqual(len(self.runs()), 2)
                    if name != "neither": self.assertEqual([r["login"] for r in self.runs()], ["a", "a"])

    def test_a_login_that_stays_broken_is_reported_after_one_more_try(self) -> None:
        for extra in ({}, {"GAUSS_CLAUDE_CODE_CONFIG_DIR": str(self.tmp / "a")}):
            with self.subTest(extra=extra):
                (self.work / "runs.jsonl").unlink(missing_ok=True)
                self.logins("a")
                self.extra = {"GAUSS_AUTH_RETRY_MS": "50", **extra}
                self.client(ALWAYS)
                proc = self.launch()
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn("OAuth session expired", proc.stderr)
                self.assertEqual(len(self.runs()), 2)

    def test_the_stop_key_ends_the_wait_and_the_notice_shows(self) -> None:
        self.logins("a")
        self.extra = {"GAUSS_AUTH_RETRY_MS": "60000"}
        self.client(ONCE)
        master, proc = self.tui()
        try:
            shown = self.opened(master)
            os.write(master, b"go\r")
            shown += self.pump(master, 12, lambda: len(self.runs()) == 1) + self.pump(master, 1)
            self.assertIn(b"Trying Login A again", shown)
            start = time.time()
            os.write(master, b"\x1b")
            self.pump(master, 8, self.idle(1))
            self.assertTrue(self.idle(1)(), "the turn still runs")
            self.assertLess(time.time() - start, 5)
        finally:
            proc.kill(); proc.wait(); os.close(master)
        self.assertEqual(len(self.runs()), 1)

    # Error lines in a narrow pane

    def test_an_error_wraps_and_stays_readable(self) -> None:
        self.logins("a")
        self.client(ALWAYS)
        for cols in (40, 66):
            with self.subTest(cols=cols):
                (self.work / "runs.jsonl").unlink(missing_ok=True)
                socket = f"gauss2127-{os.getpid()}-{cols}"
                tmux = ["tmux", "-L", socket, "-f", "/dev/null"]
                env = self.env()
                command = " ".join(shlex.quote(x) for x in ["env", "-i", *(f"{k}={v}" for k, v in env.items()), str(v20.BIN), "--provider", "claude-code", "--model", "m", "--cwd", str(self.work)])
                subprocess.run([*tmux, "new-session", "-d", "-x", str(cols), "-y", "30", command], check=True)
                screen = lambda: subprocess.check_output([*tmux, "capture-pane", "-p", "-S", "-200"], text=True)
                def wait(word: str) -> str:
                    end = time.time() + 20
                    while word not in screen() and time.time() < end: time.sleep(0.1)
                    time.sleep(0.5)
                    return screen()
                try:
                    wait("╰─")
                    subprocess.run([*tmux, "send-keys", "go", "Enter"], check=True)
                    lines = wait("◇ claude-code failed").splitlines()
                finally:
                    subprocess.run([*tmux, "kill-server"], check=False)
                at = next(i for i, line in enumerate(lines) if "◇ claude-code failed" in line)
                rows = [lines[at].split("◇ ")[1]]
                for line in lines[at + 1:]:
                    if not line.startswith("   ") or not line.strip(): break
                    rows.append(line[3:])
                self.assertEqual(" ".join(r.strip() for r in rows), f"claude-code failed after executing a tool: {AUTH} — and No Claude account is available: every login is at its limit", "\n".join(lines))
                self.assertGreater(len(rows), 1)
                self.assertTrue(any("╰─" in line for line in lines[at + len(rows):]), "\n".join(lines))


def load_tests(loader, tests, pattern):
    return unittest.TestSuite(Fixes(name) for name in vars(Fixes) if name.startswith("test_"))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", dest="gauss_bin")
    known, rest = ap.parse_known_args()
    if known.gauss_bin:
        v20.BIN = Path(known.gauss_bin).resolve()
    unittest.main(argv=[sys.argv[0]] + rest, verbosity=2)
