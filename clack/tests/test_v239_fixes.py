#!/usr/bin/env python3
"""Images for workers, work that did not happen, outages, kept outputs, reasons of a stop, and the daily cleanup."""
import base64
import json
import os
import signal
import socket
import struct
import sys
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from test_v233_fixes import Case, DEAD, call, say, until  # noqa: E402

GIF = b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;"


def words(message: dict) -> str:
    return message["content"] if isinstance(message["content"], str) else "".join(p.get("text", "") for p in message["content"])


def pictures(message: dict) -> list:
    return [p for p in message["content"] if p.get("type") == "image_url"] if isinstance(message["content"], list) else []


def forward(late: socket.socket, port: int) -> None:
    """The way to the server on `port`, once there is one."""
    def pump(a: socket.socket, b: socket.socket) -> None:
        try:
            while data := a.recv(65536):
                b.sendall(data)
            b.shutdown(socket.SHUT_WR)
        except OSError:
            pass
    while True:
        try:
            near = late.accept()[0]
        except OSError:
            return
        far = socket.create_connection(("127.0.0.1", port))
        for pair in ((near, far), (far, near)):
            threading.Thread(target=pump, args=pair, daemon=True).start()


class Workers(Case):
    tasks: list = []

    def answer(self, http, body: dict, messages: list) -> None:
        first, text = words(messages[0]), words(messages[-1])
        http.begin()
        if first == "DISPATCH":
            http.wfile.write(call("usap_subagents", goal="g", tasks=self.tasks) if messages[-1]["role"] == "user" else say("over"))
        elif messages[-1]["role"] == "tool":
            http.wfile.write(say(text[-1500:]))
        elif "PRINT" in text:
            http.wfile.write(call("bash", command="head -c 40000 /dev/zero | tr '\\0' x; echo; echo the end"))
        elif "WRITE" in text:
            http.wfile.write(call("bash", command="echo made > made.txt"))
        else:
            http.wfile.write(say(self.reply))

    reply = "I can't do that."

    def dispatch(self, *tasks: dict, **env: str) -> list:
        self.tasks = list(tasks)
        proc = self.start("--session-id", "s1", "--json", "-p", "DISPATCH", env=self.env(**env))
        out, err = proc.communicate(timeout=40)
        self.assertEqual(proc.returncode, 0, err)
        return self.runs()

    def test_a_refusal_is_no_work_and_holds_what_depends_on_it(self) -> None:
        run = self.dispatch({"label": "a", "task": "report", "ownedPaths": ["report.md"]}, {"label": "b", "task": "WRITE", "ownedPaths": ["made.txt"]},
                            {"label": "c", "task": "next", "dependsOn": ["a"]}, {"label": "d", "task": "next", "dependsOn": ["b"]})[0]
        a, b, c, d = run["workers"]
        self.assertEqual((a["status"], a["verdict"]), ("completed", "NO_WORK"))
        self.assertEqual((b["status"], b.get("verdict")), ("completed", None))
        self.assertEqual(c["status"], "cancelled")
        self.assertIn("held back: 'a'", c["output"])
        self.assertEqual(d["status"], "completed")
        self.assertEqual(run["state"], "failed")

    def test_blocked_is_asked_for(self) -> None:
        self.reply = "BLOCKED: there is no such tool"
        run = self.dispatch({"label": "a", "task": "look"})[0]
        self.assertEqual(run["workers"][0]["verdict"], "BLOCKED")
        self.assertIn("start your reply with BLOCKED:", words(self.seen[1]["body"]["messages"][-1]))

    def test_a_worker_gets_its_images(self) -> None:
        self.reply = "seen"
        (self.work / "my shot.gif").write_bytes(GIF)
        run = self.dispatch({"label": "a", "task": "look", "images": ["my shot.gif"]}, {"label": "b", "task": "look"})[0]
        self.assertEqual([w.get("imagesDelivered") for w in run["workers"]], [1, None])
        shown = [p for s in self.seen for p in pictures(s["body"]["messages"][-1])]
        self.assertEqual(len(shown), 1)
        self.assertTrue(shown[0]["image_url"]["url"].endswith(base64.b64encode(GIF).decode()))

    def test_a_missing_image_starts_nobody(self) -> None:
        self.assertEqual(self.dispatch({"label": "a", "task": "look"}, {"label": "b", "task": "look", "images": ["gone.png"]}), [])
        told = words(self.seen[-1]["body"]["messages"][-1])
        self.assertIn("worker 'b' images: there is no file", told)
        self.assertEqual(len(self.seen), 2)

    def worker(self, prompt: str, **env: str):
        return self.start("--json", "--no-persist", "-p", prompt, env=self.env(GAUSS_WORKER="1", **env))

    def test_large_output_of_a_worker_can_be_read_until_it_ends(self) -> None:
        kept = []

        def answer(http, body: dict, messages: list) -> None:
            text = words(messages[-1])
            if "full output saved to " in text:
                kept.append(Path(text.split("full output saved to ")[1].split("]")[0]))
                kept.append(kept[0].read_text())
                if "STOP" in words(messages[0]):
                    http.begin("application/json", 400)
                    return
            Workers.answer(self, http, body, messages)
        self.answer = answer
        for prompt, code in (("PRINT", 0), ("PRINT STOP", 1)):
            kept.clear()
            proc = self.worker(prompt)
            _, err = proc.communicate(timeout=30)
            self.assertEqual(proc.returncode, code, err)
            self.assertGreater(len(kept[1]), 40000)
            self.assertTrue(kept[0].is_relative_to(self.tmp))
            self.assertFalse(kept[0].exists(), "it goes with the worker")
            self.assertEqual([p.name for p in self.tmp.glob("gauss-*")], [])

    def test_a_worker_waits_out_an_outage(self) -> None:
        self.reply = "back again"
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        env = self.env(GAUSS_WORKER="1")
        del env["GAUSS_MAX_RETRIES"]
        there, self.url = int(self.url.split(":")[2].split("/")[0]), f"http://127.0.0.1:{port}/v1"
        proc = self.start("--json", "--no-persist", "-p", "hello", env=env)
        time.sleep(3)
        self.assertIsNone(proc.poll(), "two short tries are not enough")
        late = socket.create_server(("127.0.0.1", port))
        self.addCleanup(late.close)
        threading.Thread(target=forward, args=(late, there), daemon=True).start()
        out, err = proc.communicate(timeout=20)
        self.assertEqual(proc.returncode, 0, err)
        self.assertIn("back again", out)
        # Told to stop, it does not sit the wait out.
        self.url = "http://127.0.0.1:9/v1"
        proc = self.start("--json", "--no-persist", "-p", "hello", env=env)
        time.sleep(3)
        begun = time.monotonic()
        proc.send_signal(signal.SIGTERM)
        proc.wait(5)
        self.assertLess(time.monotonic() - begun, 2)

    def test_an_opened_image_reaches_the_model(self) -> None:
        (self.work / "shot.gif").write_bytes(GIF)
        asked = iter([call("view_image", path="shot.gif"), call("view_image", path="none.gif"), say("ok")])

        def answer(http, body: dict, messages: list) -> None:
            http.begin()
            http.wfile.write(next(asked))
        self.answer = answer
        proc = self.start("--session-id", "s1", "-p", "look")
        _, err = proc.communicate(timeout=30)
        self.assertEqual(proc.returncode, 0, err)
        second = self.seen[1]["body"]["messages"]
        self.assertEqual(second[-2]["role"], "tool")
        self.assertEqual(len(pictures(second[-1])), 1)
        self.assertIn("there is no file", json.dumps(self.seen[2]["body"]["messages"][-1]))
        # The conversation keeps a path, not the picture.
        self.assertNotIn(base64.b64encode(GIF).decode(), (self.sessions / "s1" / "transcript.json").read_text())

    def picky(self, *steps: bytes, status: int = 400) -> None:
        """A provider that refuses every request with a picture in it."""
        left = iter(steps)

        def answer(http, body: dict, messages: list) -> None:
            if any(pictures(m) for m in messages):
                http.begin("application/json", status)
                http.wfile.write(b'{"error":{"message":"image not supported"}}')
                return
            http.begin()
            http.wfile.write(next(left))
        self.answer = answer

    def test_a_refused_image_does_not_end_the_conversation(self) -> None:
        # The header is right and the rest is not, which only the provider finds out.
        (self.work / "cut.gif").write_bytes(GIF[:20])
        for number, status in enumerate((400, 413, 415, 422)):
            with self.subTest(status=status):
                self.seen.clear()
                sid = f"s{number}"
                self.picky(call("view_image", path="cut.gif"), say("cannot see it"), say("still here"), status=status)
                proc = self.start("--session-id", sid, "-p", "look")
                out, err = proc.communicate(timeout=30)
                self.assertEqual((proc.returncode, out.strip()), (0, "cannot see it"), err)
                self.assertEqual(len(self.seen), 3, "one more try, without the picture")
                self.assertIn("the provider refused a request with this image", words(self.seen[2]["body"]["messages"][-1]))
                self.assertNotIn('"images"', (self.sessions / sid / "transcript.json").read_text())
                proc = self.start("--resume", sid, "-p", "go on")
                out, err = proc.communicate(timeout=30)
                self.assertEqual((proc.returncode, out.strip()), (0, "still here"), err)
                self.assertEqual(len(self.seen), 4, "the next turn is not refused first")

    def test_images_stay_when_they_were_not_the_reason(self) -> None:
        (self.work / "shot.gif").write_bytes(GIF)

        def answer(http, body: dict, messages: list) -> None:
            if messages[-1]["role"] == "user" and not pictures(messages[-1]) and len(self.seen) == 1:
                http.begin()
                http.wfile.write(call("view_image", path="shot.gif"))
            else:
                http.begin("application/json", 400)
        self.answer = answer
        proc = self.start("--session-id", "s1", "-p", "look")
        _, err = proc.communicate(timeout=30)
        self.assertEqual(proc.returncode, 1)
        self.assertIn("HTTP 400", err)
        self.assertEqual(len(self.seen), 3)
        self.assertIn('"images"', (self.sessions / "s1" / "transcript.json").read_text())

    def test_an_image_too_large_or_damaged_is_named_and_not_sent(self) -> None:
        head = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
        (self.work / "long.png").write_bytes(head + struct.pack(">II", 1920, 12000) + b"\x08\x02\x00\x00\x00" + bytes(40))
        (self.work / "junk.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"junk" * 20)
        self.picky(call("view_image", path="long.png"), call("view_image", path="junk.png"), say("ok"))
        proc = self.start("--session-id", "s1", "-p", "look")
        _, err = proc.communicate(timeout=30)
        self.assertEqual(proc.returncode, 0, err)
        self.assertEqual(len(self.seen), 3, "no request was refused")
        self.assertIn("1920x12000 pixels and the limit is 8000", words(self.seen[1]["body"]["messages"][-1]))
        self.assertIn("is damaged", words(self.seen[2]["body"]["messages"][-1]))

    def test_a_worker_is_not_started_with_an_image_too_large(self) -> None:
        (self.work / "long.png").write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + struct.pack(">II", 1920, 12000) + bytes(45))
        self.assertEqual(self.dispatch({"label": "a", "task": "look", "images": ["long.png"]}), [])
        self.assertIn("1920x12000 pixels", words(self.seen[-1]["body"]["messages"][-1]))

    def limited(self, *more: str, task: dict = None, body: bytes = b'{"error":{"message":"Quota used up. Resets in 1h53m, key sk-secret"}}') -> list:
        """One dispatch with the model `one` at its limit; the models that were asked, in order."""
        (self.home / "cfg").mkdir(exist_ok=True)
        (self.home / "cfg" / "config.json").write_text(json.dumps({"workers": {"default": ["openai-chat/one", "openai-chat/two"]}}))
        asked = []

        def answer(http, sent: dict, messages: list) -> None:
            if sent["model"] != "mock":
                asked.append(sent["model"])
            if sent["model"] == "one":
                http.begin("application/json", 429)
                http.wfile.write(body)
            else:
                Workers.answer(self, http, sent, messages)
        self.answer, self.tasks = answer, [{"label": "a", "task": "say", **(task or {})}]
        proc = self.start(*more, "--json", "-p", "DISPATCH")
        out, err = proc.communicate(timeout=40)
        self.assertEqual(proc.returncode, 0, err)
        self.assertNotIn("sk-secret", out + err)
        return asked

    def test_a_limit_is_remembered_with_its_time(self) -> None:
        self.reply = "fine"
        file = self.home / "cache" / "route-cooldowns.json"
        self.assertEqual(self.limited("--no-persist"), ["one", "two"])
        self.assertFalse(file.exists(), "--no-persist saves nothing")
        self.assertEqual(self.limited("--session-id", "s1"), ["one", "two"])
        kept = json.loads(file.read_text())
        self.assertEqual(len(kept), 1)
        self.assertAlmostEqual(next(iter(kept.values())) / 1000, time.time() + 6780, delta=30)
        self.assertNotIn("sk-secret", "".join(p.read_text() for p in self.sessions.rglob("*.json")))
        self.assertEqual(self.limited("--session-id", "s2"), ["two"])
        # Named by the task, it is tried first all the same.
        self.assertEqual(self.limited("--session-id", "s3", task={"model": "openai-chat/one"}), ["one", "two"])

    def test_a_stopped_turn_says_why(self) -> None:
        def answer(http, body: dict, messages: list) -> None:
            http.begin()
            self.release.wait(20)
        self.answer = answer
        proc = self.start("--session-id", "s1", "-p", "wait")
        self.assertTrue(until(lambda: self.seen))
        proc.send_signal(signal.SIGTERM)
        proc.wait(8)
        self.assertEqual((self.meta()["turnState"], self.meta()["abortReason"]), ("aborted", "stopped by SIGTERM"))


class Cleanup(Case):
    def test_the_daily_cleanup_repairs_and_removes_leftovers(self) -> None:
        then = time.time() - 5 * 86400
        dead = self.sessions / "dead"
        usap = dead / "transcript.json.usap"
        usap.mkdir(parents=True)
        (dead / "transcript.json").write_text('{"version":1,"messages":[{"role":"user","content":"x"}],"todos":[]}')
        (dead / "meta.json").write_text(json.dumps({"pid": DEAD, "turnState": "running", "updatedAtMs": 5}))
        (usap / "usap-1.json").write_text(json.dumps({"runId": "usap-1", "state": "running", "pid": DEAD, "startedAt": 5, "workers": [{"label": "a", "status": "running"}]}))
        orphan = self.tmp / "gauss-bash-1-2-3-4-5-"
        fresh = self.tmp / "gauss-bash-1-2-3-4-6-"
        for folder in (orphan, fresh):
            folder.mkdir()
            (folder / "out.bin").write_text("x")
        for path in (dead / "transcript.json", dead / "meta.json", usap / "usap-1.json", usap, orphan / "out.bin", orphan):
            os.utime(path, (then, then))
        old = self.home / ".local/share/gauss"
        for name in ("versions/2.0.1/bin", "versions/1.0.0", "versions/0.11.12", "versions/mine", "rollback", "sessions/x"):
            (old / name).mkdir(parents=True)
        os.symlink("versions/2.0.1", old / "app")
        (old / "install.json").write_text('{"current":"2.0.1","previous":"1.0.0"}')
        cache = self.home / "cache"
        cache.mkdir()
        (cache / "context-windows.json").write_text("{}")
        proc = self.start("--rpc", "--session-id", "current")
        self.assertEqual(self.ask(proc, "ping")["result"], "pong")
        self.assertTrue(until(lambda: not (old / "install.json").exists()))
        proc.stdin.close()
        self.assertEqual(proc.wait(10), 0)
        meta = json.loads((dead / "meta.json").read_text())
        self.assertEqual((meta["turnState"], meta["abortReason"]), ("aborted", "process exited unexpectedly"))
        self.assertLess(abs((dead / "meta.json").stat().st_mtime - then), 2, "nobody used the session")
        self.assertEqual(json.loads((usap / "usap-1.json").read_text())["state"], "cancelled")
        self.assertEqual((orphan.exists(), fresh.exists()), (False, True))
        self.assertEqual(sorted(p.name for p in old.iterdir()), ["rollback", "sessions", "versions"])
        self.assertEqual([p.name for p in (old / "versions").iterdir()], ["mine"], "only what the old installer made")
        self.assertFalse((cache / "context-windows.json").exists())

    def test_an_old_install_in_use_stays(self) -> None:
        old = self.home / ".local/share/gauss"
        (old / "versions/2.0.1/bin").mkdir(parents=True)
        (old / "versions/2.0.1/bin/gauss").write_text("#!/bin/sh\n")
        (old / "install.json").write_text('{"current":"2.0.1"}')
        (self.home / ".local/bin").mkdir(parents=True)
        os.symlink(old / "versions/2.0.1/bin/gauss", self.home / ".local/bin/gauss")
        proc = self.start("--rpc", "--session-id", "current")
        self.assertEqual(self.ask(proc, "ping")["result"], "pong")
        self.assertTrue(until(lambda: (self.home / "cache" / "session-gc.json").exists()))
        time.sleep(1)
        proc.stdin.close()
        proc.wait(10)
        self.assertTrue((old / "install.json").exists() and (old / "versions/2.0.1/bin/gauss").exists())

    def test_an_old_install_behind_a_script_stays(self) -> None:
        old = self.home / ".local/share/gauss"
        (old / "versions/2.0.1/bin").mkdir(parents=True)
        os.symlink("versions/2.0.1", old / "app")
        (old / "install.json").write_text('{"current":"2.0.1"}')
        launcher = self.home / ".local/bin/gauss"
        launcher.parent.mkdir(parents=True)
        launcher.write_text('#!/bin/sh\nexec "$HOME/.local/share/gauss/app/bin/gauss" "$@"\n')
        launcher.chmod(0o755)
        proc = self.start("--rpc", "--session-id", "current")
        self.assertEqual(self.ask(proc, "ping")["result"], "pong")
        self.assertTrue(until(lambda: (self.home / "cache" / "session-gc.json").exists()))
        time.sleep(1)
        proc.stdin.close()
        proc.wait(10)
        self.assertTrue((old / "install.json").exists() and (old / "app").is_symlink() and (old / "versions/2.0.1/bin").exists())


del Case
if __name__ == "__main__":
    unittest.main()
