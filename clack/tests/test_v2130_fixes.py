#!/usr/bin/env python3
"""Gauss 2.1.30: a break of the model service does not cost agy its work, its errors are no answers, and workers have time."""
import argparse
import json
import os
import subprocess
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_v2120_bridge as v20
import test_v2122_persistence as v22

# A mock `agy acp` that keeps count of its processes: `run` is the number of this one, `n` the prompt in it, `said` its words.
# Every session it opens or resumes is noted in log.jsonl.
AGY = v20.AGY_CLIENT[:v20.AGY_CLIENT.index("send(id=request")] + '''
import time
here = Path(WORK)
note = lambda **row: open(here / "log.jsonl", "a").write(json.dumps(row) + "\\n")
run = len(list(here.glob("run-*"))) + 1
(here / f"run-{run}").write_text("")
def chunk(value, part=""): send(method="session/update", params={"sessionId": "s1", "update": {"sessionUpdate": "agent_message_chunk", "messageId": part, "content": {"type": "text", "text": value}}})
def done(reason="end_turn", **more): send(id=msg["id"], result={"stopReason": reason, **more})
def bash(command):
    send(method="session/update", params={"sessionId": "s1", "update": {"sessionUpdate": "tool_call", "name": "mcp__gauss-tools__bash"}})
    body = json.dumps({"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "bash", "arguments": {"command": command}}}).encode()
    head = {server["headers"][0]["name"]: server["headers"][0]["value"], "content-type": "application/json"}
    return json.load(urllib.request.urlopen(urllib.request.Request(server["url"], body, head)))["result"]["content"][0]["text"]
n = 0
for line in sys.stdin:
    msg = json.loads(line); method = msg.get("method")
    if method == "initialize": send(id=msg["id"], result={"protocolVersion": 1, "agentCapabilities": {}})
    elif method in ("session/new", "session/resume"):
        note(run=run, method=method, sid=msg["params"].get("sessionId"), system="systemPrompt" in json.dumps(msg["params"].get("_meta")))
        server = msg["params"]["mcpServers"][0]
        if method == "session/resume" and (here / "no-resume").exists(): send(id=msg["id"], error={"code": -32002, "message": "Session not found"})
        else: send(id=msg["id"], result={"sessionId": "s1", "configOptions": []})
    elif method == "session/prompt":
        n += 1; said = msg["params"]["prompt"][0]["text"]; note(run=run, prompt=said)
'''
UNREADY = "\\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\\n"
QUOTA = "\\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h7m54s.\\n"


class Fixes(v22.Persistence):
    def mock(self, body: str) -> None:
        self.claude.write_text(AGY.replace("WORK", repr(str(self.tmp))) + "".join("        " + row + "\n" for row in body.strip().splitlines()))
        self.claude.chmod(0o755)
        self.provider = "agy"

    def agy(self, body: str, **extra) -> subprocess.CompletedProcess:
        self.mock(body)
        self.extra.update({"GAUSS_AGY_QUIET_MS": "1200", "GAUSS_AGY_RETRY_MS": "50", **extra})
        return subprocess.run([str(v20.BIN), "--provider", "agy", "--model", "m", "--cwd", str(self.work), "--json", "-p", "the task"],
                              env=self.env(), capture_output=True, text=True, timeout=60)

    def log(self) -> list:
        return [json.loads(row) for row in (self.tmp / "log.jsonl").read_text().splitlines()]

    def answer(self, proc) -> str:
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        return json.loads(proc.stdout)["text"]

    def test_a_silent_service_does_not_cost_the_work(self) -> None:
        proc = self.agy('''
if run == 1: chunk("I will look."); bash("echo x >> did"); chunk("Half a sent"); time.sleep(30)
else: chunk("All done."); done()
''')
        self.assertEqual(self.answer(proc), "All done.")
        self.assertEqual((self.work / "did").read_text(), "x\n")
        log = self.log()
        self.assertEqual([(r["method"], r["sid"], r["system"]) for r in log if "method" in r], [("session/new", None, True), ("session/resume", "s1", True)])
        said = [r["prompt"] for r in log if "prompt" in r]
        self.assertIn("the task", said[0])
        self.assertTrue(said[1].startswith("The connection to the model broke off there. Go on"), said[1])

    def test_a_silence_before_the_first_word_resumes_the_prompt(self) -> None:
        self.assertEqual(self.answer(self.agy('''
if run == 1: time.sleep(30)
else: chunk("here"); done()
''')), "here")
        self.assertEqual([r["sid"] for r in self.log() if "method" in r], [None, "s1"])

    def test_three_tries_without_work_end_it_and_work_counts_anew(self) -> None:
        proc = self.agy("time.sleep(30)")
        self.assertEqual(proc.returncode, 1)
        self.assertIn("agy ACP failed: agy sent nothing for 1 seconds", proc.stderr)
        self.assertEqual(len(list(self.tmp.glob("run-*"))), 4)
        for f in self.tmp.glob("run-*"): f.unlink()
        self.assertEqual(self.answer(self.agy('''
if run < 7: bash(f"echo {run} >> did"); time.sleep(30)
else: chunk("end"); done()
''')), "end")
        self.assertEqual((self.work / "did").read_text(), "1\n2\n3\n4\n5\n6\n")

    def test_a_silent_resume_keeps_the_conversation(self) -> None:
        self.assertEqual(self.answer(self.agy('''
if run in (1, 2): (bash("echo x >> did") if run == 1 else None); time.sleep(30)
else: chunk("end"); done()
''')), "end")
        self.assertEqual([r["sid"] for r in self.log() if "method" in r], [None, "s1", "s1"])

    def test_a_lost_conversation_goes_on_from_the_record(self) -> None:
        (self.tmp / "no-resume").write_text("")
        self.assertEqual(self.answer(self.agy('''
if run == 1: bash("echo x >> did"); time.sleep(30)
else: chunk("end"); done()
''')), "end")
        last = [r["prompt"] for r in self.log() if "prompt" in r][-1]
        self.assertIn("echo x >> did", last)
        self.assertIn("[same turn, a new conversation] Go on with the work", last)
        self.assertEqual((self.work / "did").read_text(), "x\n")

    def test_a_service_that_was_not_ready_is_asked_again(self) -> None:
        self.assertEqual(self.answer(self.agy(f'''
if run < 3: chunk("{UNREADY}", "step-1"); done()
else: chunk("real"); done()
''')), "real")
        said = [r["prompt"] for r in self.log() if "prompt" in r]
        self.assertEqual(said[0], said[2])
        self.assertEqual({r["method"] for r in self.log() if "method" in r}, {"session/new"})

    def test_an_error_of_the_service_is_no_answer(self) -> None:
        for body, why in ((f'chunk("{UNREADY}", "step-1"); done()', "failed to construct executor: plan model not specified"),
                          (f'chunk("{QUOTA}", "step-1"); done()', "Individual quota reached. Please upgrade"),
                          (f'bash("true"); chunk("I go on. ", "step-3"); chunk("{QUOTA}", "step-4"); done(usage={{"inputTokens": 9, "outputTokens": 9}})', "Individual quota reached. Please upgrade"),
                          ('chunk("⚠ PERMISSION_DENIED (code 403): no"); done()', "PERMISSION_DENIED (code 403): no")):
            with self.subTest(body=body[:60]):
                for f in self.tmp.glob("run-*"): f.unlink()
                proc = self.agy(body)
                self.assertEqual(proc.returncode, 1, proc.stdout)
                self.assertIn("agy ACP failed: " + why, proc.stderr)
                self.assertEqual(len(list(self.tmp.glob("run-*"))), 4 if "construct" in why else 1)

    def test_a_warning_before_the_silence_is_no_work(self) -> None:
        proc = self.agy(f'chunk("{UNREADY}", "step-1"); time.sleep(30)')
        self.assertEqual(proc.returncode, 1)
        self.assertIn("agy ACP failed: failed to construct executor", proc.stderr)
        self.assertEqual(len(list(self.tmp.glob("run-*"))), 4)

    def test_a_warning_before_the_end_of_agy_is_its_reason(self) -> None:
        for end in ("os._exit(3)", "time.sleep(30)"):
            for f in self.tmp.glob("run-*"): f.unlink()
            proc = self.agy(f'chunk("{QUOTA}", "step-1"); {end}')
            self.assertEqual(proc.returncode, 1)
            self.assertIn("agy ACP failed: Individual quota reached", proc.stderr)
            self.assertEqual(len(list(self.tmp.glob("run-*"))), 1)
        for f in self.tmp.glob("run-*"): f.unlink()
        proc = self.agy(f'chunk("{UNREADY}", "step-1"); os._exit(3)')
        self.assertIn("agy ACP failed: failed to construct executor", proc.stderr)
        self.assertEqual(len(list(self.tmp.glob("run-*"))), 4)

    def test_a_long_quoted_text_is_only_text(self) -> None:
        self.mock('chunk("ok"); done()')
        for lines in (3, 70, 3000):
            proc = subprocess.run([str(v20.BIN), "--provider", "agy", "--model", "m", "--cwd", str(self.work), "--json", "-p", '"' + "x\n" * lines + 'end.png"'],
                                  env=self.env(), capture_output=True, text=True, timeout=60)
            self.assertEqual(self.answer(proc), "ok")

    def test_a_passing_error_reply_is_tried_again(self) -> None:
        self.assertEqual(self.answer(self.agy('''
if run == 1: bash("echo x >> did"); send(id=msg["id"], error={"code": 503, "message": "UNAVAILABLE"})
else: chunk("end"); done()
''')), "end")
        self.assertEqual([r["sid"] for r in self.log() if "method" in r], [None, "s1"])

    def test_a_call_that_still_runs_is_work(self) -> None:
        self.assertEqual(self.answer(self.agy(f'''
import threading
if run == 1: threading.Thread(target=bash, args=("echo x >> did; sleep 2",), daemon=True).start(); time.sleep(1); chunk("{UNREADY}", "step-9"); done()
else: chunk("end"); done()
''')), "end")
        self.assertEqual([r["sid"] for r in self.log() if "method" in r], [None, "s1"])
        self.assertEqual((self.work / "did").read_text(), "x\n")

    def test_a_copied_path_attaches_its_image(self) -> None:
        import struct, zlib
        part = lambda kind, data: struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
        png = b"\x89PNG\r\n\x1a\n" + part(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)) + part(b"IDAT", zlib.compress(b"\0\0\0\0")) + part(b"IEND", b"")
        shot = self.tmp / "Shot at 3.19 PM.png"; shot.write_bytes(png)
        self.mock('chunk(json.dumps([b["type"] for b in msg["params"]["prompt"]])); done()')
        name = str(shot).replace("Shot at 3.19", "Sh\n   ot at\n   3.19")
        proc = subprocess.run([str(v20.BIN), "--provider", "agy", "--model", "m", "--cwd", str(self.work), "--json", "-p", f"'{name}' look"],
                              env=self.env(), capture_output=True, text=True, timeout=60)
        self.assertEqual(json.loads(self.answer(proc)), ["text", "image"])

    def test_a_warning_of_the_model_is_an_answer(self) -> None:
        for body, want in (('chunk("\\n⚠ Mind the gap.\\n", "step-2"); chunk("And more.", "step-2"); done(usage={"inputTokens": 9, "outputTokens": 9})', "⚠ Mind the gap.\nAnd more."),
                           ('chunk("Fine. ", "step-2"); chunk("\\n⚠ Mind the gap.\\n", "step-2"); done()', "Fine. \n⚠ Mind the gap."),
                           ('bash("true"); chunk("\\n⚠ No connection was lost.\\n", "step-4"); send(method="session/update", params={"sessionId": "s1", "update": {"sessionUpdate": "usage_update", "used": 9, "_meta": {"antigravity": {"turnUsage": {"outputTokens": 7}}}}}); done(usage={"outputTokens": 7})', "⚠ No connection was lost."),
                           ('chunk("⚠ Mind the gap."); done(usage={"inputTokens": 9, "outputTokens": 9})', "⚠ Mind the gap.")):
            with self.subTest(body=body[:60]):
                self.assertEqual(self.answer(self.agy(body)).strip(), want)

    def test_escape_ends_the_wait_for_the_service(self) -> None:
        self.mock('chunk("{UNREADY}"); (here / "asked").write_text(""); done()'.replace("{UNREADY}", UNREADY))
        self.extra["GAUSS_AGY_RETRY_MS"] = "600000"
        master, proc = self.tui()
        try:
            self.opened(master)
            os.write(master, b"go\r")
            self.pump(master, 10, lambda: (self.tmp / "asked").exists())
            shown = self.pump(master, 2)
            self.assertIn("Trying Antigravity again (1 of 3)", shown.decode(errors="replace"))
            began = time.time(); os.write(master, b"\x1b")
            self.pump(master, 6, lambda: self.meta()["turnState"] == "aborted")
            self.assertLess(time.time() - began, 5)
        finally:
            proc.kill(); proc.wait(); os.close(master)

    def test_claude_code_waits_as_long_as_a_call_may_take(self) -> None:
        self.client('OUT.write_text(json.dumps(json.load(open(argv[argv.index("--mcp-config") + 1]))["mcpServers"]["gauss-tools"].get("timeout")))\ntext("ok")\n')
        self.go_on("--session-id", "s1")
        self.assertEqual(self.result(), 86400000)

    def workers(self, tasks: list, **extra) -> dict:
        self.extra.update(extra)
        self.client('OUT.write_text(json.dumps(tool("usap_subagents", ' + repr({"goal": "g", "tasks": tasks}) + ', ident=1)[0]["result"]))\ntext("ok")\n')
        self.go_on("--session-id", "s1")
        return self.result()

    def test_a_worker_at_its_limit_says_so(self) -> None:
        got = self.workers([{"label": "one", "task": "t"}], GAUSS_WORKER_LIMIT_MS="1", WORKER_SAYS="late")
        out = json.loads(got["content"][0]["text"])["workers"][0]
        self.assertEqual(out["status"], "failed")
        self.assertIn("stopped at the limit of 0 seconds for one worker (GAUSS_WORKER_LIMIT_MS)", out["output"])

    def test_a_missing_worker_folder_is_named(self) -> None:
        got = self.workers([{"label": "one", "task": "t", "cwd": "/not/here"}])
        self.assertTrue(got["isError"])
        self.assertIn("worker one: there is no folder /not/here (its cwd). No worker was started.", got["content"][0]["text"])


def load_tests(loader, tests, pattern):
    return unittest.TestSuite(Fixes(name) for name in vars(Fixes) if name.startswith("test_"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin", required=True)
    args, rest = parser.parse_known_args()
    v20.BIN = Path(args.bin).resolve()
    unittest.main(argv=[sys.argv[0], *rest], verbosity=1)
