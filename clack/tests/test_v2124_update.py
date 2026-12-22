#!/usr/bin/env python3
"""Gauss 2.1.24: an update keeps the version it replaces, and a session says when there is a newer one without waiting for the network."""
import argparse
import hashlib
import io
import json
import os
import platform
import pty
import re
import select
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BIN = os.environ.get("GAUSS_BIN", "")
ASSET = f"gauss-9.9.9-{'macos' if sys.platform == 'darwin' else 'linux'}-{'arm64' if platform.machine().lower() in ('arm64', 'aarch64') else 'x86_64'}.tar.gz"


def program(version: str) -> bytes:
    return f'#!/bin/sh\necho "gauss {version}"\n'.encode()


class Update(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="gauss-update-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.bin, self.config, self.cache = self.tmp / "bin", self.tmp / ".config/gauss/config.json", self.tmp / ".cache/gauss/update-check.json"
        self.bin.mkdir()
        self.put(self.bin / "gauss", "1.0.0")
        self.meanwhile = lambda: None
        self.extra, self.wait, self.asked, self.body = {}, 0.0, [], "### Fixed\n- one thing\x1b[31m\n"
        self.release("9.9.9")
        test = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                test.asked.append((self.path, self.headers["User-Agent"]))
                time.sleep(test.wait)
                if self.path.endswith(".tar.gz"):
                    test.meanwhile()
                body = {"/latest": json.dumps({"tag_name": test.tag, "body": test.body}).encode(),
                        "/download/v9.9.9/SHA256SUMS": f"{test.sha}  {ASSET}\n".encode(), f"/download/v9.9.9/{ASSET}": test.archive}.get(self.path)
                self.send_response(200 if body is not None else 404)
                self.send_header("Content-Length", str(len(body or b"")))
                self.end_headers()
                try:
                    self.wfile.write(body or b"")
                except OSError:
                    pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def put(self, path: Path, version: str) -> None:
        path.write_bytes(program(version))
        path.chmod(0o755)

    def release(self, says: str) -> None:
        out = io.BytesIO()
        with tarfile.open(fileobj=out, mode="w:gz") as tar:
            info = tarfile.TarInfo("gauss")
            info.size, info.mode = len(program(says)), 0o755
            tar.addfile(info, io.BytesIO(program(says)))
        self.tag, self.archive = "v9.9.9", out.getvalue()
        self.sha = hashlib.sha256(self.archive).hexdigest()

    def env(self) -> dict:
        port = self.server.server_port
        env = {k: v for k, v in os.environ.items() if not k.startswith(("GAUSS_", "XDG_", "ULTRATERM_")) and k != "CI"}
        env.update(HOME=str(self.tmp), TERM="xterm-256color", GAUSS_BIN_DIR=str(self.bin), GAUSS_UPDATE_URL=f"http://127.0.0.1:{port}/latest",
                   GAUSS_RELEASE_BASE_URL=f"http://127.0.0.1:{port}/download")
        env.update(self.extra)
        return env

    def update(self, *flags: str, code: int = 0) -> str:
        proc = subprocess.run([BIN, "update", *flags], env=self.env(), stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, code, proc.stdout + proc.stderr)
        return proc.stdout + proc.stderr

    def version(self, name: str = "gauss") -> str:
        return subprocess.run([self.bin / name], capture_output=True, text=True, check=True).stdout.strip()

    def note(self, **values) -> None:
        self.cache.parent.mkdir(parents=True, exist_ok=True)
        self.cache.write_text(json.dumps({"checkedAt": int(time.time() * 1000), "latest": "9.9.9", "error": None, **values}))

    def typed(self, flags: list, steps: list, called: str = "", cwd: str = "", piped: tuple = (), raw: bool = False) -> str:
        """Runs Gauss in a terminal and types each answer when its question is on the screen."""
        pid, fd = pty.fork()
        if pid == 0:
            try:
                os.chdir(cwd or self.tmp)
                for out in piped:
                    os.dup2(os.open(self.tmp / f"piped{out}", os.O_CREAT | os.O_WRONLY, 0o600), out)
                os.execve(BIN, [called or BIN, *flags], self.env())
            finally:
                os._exit(127)  # never a second copy of the tests
        seen, at, end = "", 0, time.time() + 40
        try:
            while time.time() < end:
                if steps and re.search(steps[0][0], seen[at:]):
                    at = len(seen)
                    os.write(fd, steps.pop(0)[1])
                if select.select([fd], [], [], 0.1)[0]:
                    try:
                        data = os.read(fd, 65536)
                    except OSError:
                        break
                    if not data:
                        break
                    text = data.decode(errors="replace")
                    seen += text if raw else re.sub(r"\x1b\[[?;0-9]*[a-zA-Z]", "", text)
            self.assertEqual(steps, [], seen)
        finally:
            os.close(fd)
            os.waitpid(pid, 0)
        return seen

    def session(self, **how) -> str:
        return self.typed(["--provider", "claude-code", "--model", "m", "--no-persist", "--cwd", str(self.tmp)], [("ready", b"/quit\r")], **how)

    def eventually(self, what, seconds: float = 20) -> None:
        end = time.time() + seconds
        while not what() and time.time() < end:
            time.sleep(0.05)
        self.assertTrue(what())

    def test_the_replaced_version_stays_and_comes_back(self) -> None:
        self.config.parent.mkdir(parents=True)
        self.config.write_text('{"model": "m", "updates": {"check": true}}')
        self.update()
        self.assertEqual((self.version(), self.version("gauss.previous")), ("gauss 9.9.9", "gauss 1.0.0"))
        self.update()
        self.assertEqual(self.version("gauss.previous"), "gauss 1.0.0", "a second install of one version leaves the way back")
        self.assertIn("back to gauss 1.0.0 from 9.9.9", self.update("--rollback"))
        self.assertEqual((self.version(), self.version("gauss.previous")), ("gauss 1.0.0", "gauss 9.9.9"))
        self.assertEqual(json.loads(self.config.read_text()), {"model": "m", "updates": {"check": True, "skippedVersion": "9.9.9"}})
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o600)
        self.assertEqual(json.loads(self.update("--rollback", "--json")), {"rolled_back": True, "from": "1.0.0", "current": "9.9.9"})
        self.assertEqual(sorted(p.name for p in self.bin.iterdir()), ["gauss", "gauss-agy", "gauss-claude", "gauss.previous"])

    def test_without_an_earlier_version_nothing_changes(self) -> None:
        self.assertIn("there is no earlier version in", self.update("--rollback", code=1))
        self.assertEqual(self.version(), "gauss 1.0.0")
        self.assertFalse(self.config.exists())

    def test_a_program_that_does_not_start_is_not_installed(self) -> None:
        for says in ("9.9.8", '"; exit 3; "'):
            self.release(says)
            self.assertIn("does not start here as gauss 9.9.9, so the installed one stays", self.update(code=1))
            self.assertEqual(sorted(p.name for p in self.bin.iterdir()), ["gauss"])
            self.assertEqual(self.version(), "gauss 1.0.0")

    def test_only_a_plain_version_is_a_release(self) -> None:
        for self.tag in ("v9.9.9-beta", "v9.9", "v9.9.9/../../x", "latest"):
            self.assertIn("GitHub did not answer with a release", self.update("--check", code=1))
        self.assertIsNotNone(json.loads(self.cache.read_text())["error"])

    def test_settings(self) -> None:
        self.assertIn("automatic updates are off", self.update("--auto", "status"))
        self.assertIn("automatic updates are on", self.update("--auto", "on"))
        self.assertIn("automatic updates are on", self.update("--auto"))
        self.assertIn("--auto takes on, off or status", self.update("--auto", "yes", code=1))
        self.assertIn("gauss 9.9.9 is not mentioned again", self.update("--skip"))
        self.assertEqual(json.loads(self.config.read_text())["updates"], {"auto": True, "skippedVersion": "9.9.9"})
        self.config.write_text('{"model": "m",}')
        self.assertIn("is not valid JSON, so nothing was changed in it", self.update("--auto", "off", code=1))
        self.assertEqual(self.config.read_text(), '{"model": "m",}')
        proc = subprocess.run([BIN, "--rollback"], env=self.env(), stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20)
        self.assertEqual((proc.returncode, "belong to `gauss update`" in proc.stderr), (1, True))
        self.assertEqual(self.version(), "gauss 1.0.0")

    def test_a_linked_settings_file_stays_a_link(self) -> None:
        real = self.tmp / "dotfiles.json"
        real.write_text('{"model": "m"}')
        self.config.parent.mkdir(parents=True)
        self.config.symlink_to(real)
        self.update("--auto", "on")
        self.assertTrue(self.config.is_symlink())
        self.assertEqual(json.loads(real.read_text()), {"model": "m", "updates": {"auto": True}})

    def test_a_session_says_it_once_a_day(self) -> None:
        self.note()
        seen = self.session()
        self.assertIn("Gauss 9.9.9 is available", seen)
        self.assertIn("gauss update --skip", seen)
        self.assertNotIn("is available", self.session())
        self.note(lastNoticeVersion="9.9.9", lastNoticeAt=int(time.time() * 1000) - 90000000)
        self.assertIn("is available", self.session())
        for quiet in ({"CI": "1"}, {"GAUSS_NO_UPDATE_CHECK": "1"}, {"GAUSS_WORKER": "1"}):
            self.note()
            self.extra = quiet
            self.assertNotIn("is available", self.session())
        self.extra = {}
        for updates in ({"skippedVersion": "9.9.9"}, {"check": False}):
            self.note()
            self.config.parent.mkdir(parents=True, exist_ok=True)
            self.config.write_text(json.dumps({"updates": updates}))
            self.assertNotIn("is available", self.session())
        self.note(latest="0.0.1")
        self.assertNotIn("is available", self.session())
        self.assertEqual(self.asked, [], "the note of today is enough")

    def test_the_daily_look_never_holds_up_a_session(self) -> None:
        self.wait = 3.0
        start = time.time()
        self.assertNotIn("is available", self.session())
        self.assertFalse(self.cache.exists(), "the session ended before the answer came")
        self.assertLess(time.time() - start, 20)
        self.eventually(self.cache.exists)
        self.wait = 0.0
        self.assertEqual(json.loads(self.cache.read_text())["latest"], "9.9.9")
        self.assertEqual(stat.S_IMODE(self.cache.stat().st_mode), 0o600)
        self.assertIn("is available", self.session())
        self.assertEqual(self.asked, [("/latest", "gauss-update-check")])
        self.assertEqual(self.version(), "gauss 1.0.0", "nothing is installed unasked")

    def test_a_run_for_a_program_never_looks(self) -> None:
        subprocess.run([BIN, "--provider", "claude-code", "--model", "m", "--no-persist", "--json", "-p", "hi"], env={**self.env(), "GAUSS_CLAUDE_BIN": "/usr/bin/false"},
                       stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
        time.sleep(1)
        self.assertEqual(self.asked, [])
        self.assertFalse(self.cache.exists())

    def test_automatic_updates(self) -> None:
        self.update("--auto", "on")
        log = self.cache.with_name("update.log")
        good, self.sha = self.sha, "0" * 64
        self.session()
        self.eventually(log.exists)
        self.assertIn("9.9.9 was not installed: checksum mismatch", log.read_text())
        self.assertEqual(self.version(), "gauss 1.0.0")
        self.assertIn("is available", self.session(), "what could not be installed is said")
        self.sha = good
        self.cache.unlink()
        self.session()
        self.eventually(lambda: " installed 9.9.9" in log.read_text())
        self.assertEqual((self.version(), self.version("gauss.previous")), ("gauss 9.9.9", "gauss 1.0.0"))
        self.update("--rollback")
        self.cache.unlink()
        self.asked.clear()
        self.session()
        self.eventually(self.cache.exists)
        time.sleep(1)
        self.assertEqual([path for path, _ in self.asked], ["/latest"], "what was rolled back does not return by itself")
        self.update("--auto", "off")
        self.assertFalse(log.exists())

    def test_a_person_is_asked(self) -> None:
        seen = self.typed(["update"], [(r"Install 9.9.9 now\? \[Y/n\]", b"n\n")])
        self.assertIn("one thing", seen)
        self.assertIn("not installed", seen)
        self.assertEqual(self.version(), "gauss 1.0.0")
        self.typed(["update"], [(r"Install 9.9.9 now\?", b"\n"), (r"automatically\? \[y/N\]", b"\n")])
        self.assertEqual(self.version(), "gauss 9.9.9")
        self.assertEqual(json.loads(self.config.read_text()), {"updates": {"auto": False}})
        self.put(self.bin / "gauss", "1.0.0")
        self.assertNotIn("automatically?", self.typed(["update"], [(r"Install 9.9.9 now\?", b"y\n")]), "asked once only")

    def test_a_file_named_gauss_in_the_project_never_runs(self) -> None:
        work, data, path = self.tmp / "work", self.tmp / "data", self.tmp / "path"
        for folder in (work, data, path):
            folder.mkdir()
        (work / "gauss").write_text(f'#!/bin/sh\necho "$@" > "{self.tmp}/ran"\n')
        (work / "gauss").chmod(0o755)
        (data / "gauss").write_text("not a program")
        (path / "gauss").symlink_to(BIN)
        self.extra = {"PATH": f"{data}:{path}:{os.environ['PATH']}"}
        self.session(called="gauss", cwd=str(work))
        self.eventually(self.cache.exists)
        self.assertEqual([p for p, _ in self.asked], ["/latest"], "the running Gauss looks, wherever it is installed")
        self.assertFalse((self.tmp / "ran").exists())

    def test_what_a_release_says_cannot_drive_the_terminal(self) -> None:
        self.body = "- a\x0eb\x08\x08\x07\x0b\x0cc\n- d\u009b31me\n- \x1b]52;c;QUFB\x07f\n"
        seen = self.typed(["update"], [(r"Install 9.9.9 now\?", b"n\n")], raw=True)
        self.assertIsNone(re.search("[\x07\x08\x0b\x0c\x0e\x1b\x80-\x9f]", seen.split("Install")[0]), repr(seen))
        self.release('1\\033]52;c;QUFB\\007\\033[31mred')
        self.assertIsNone(re.search("[\x07\x1b]", self.update(code=1)))

    def test_two_updates_at_once_keep_the_way_back(self) -> None:
        script = Path(__file__).resolve().parents[2] / "scripts/install.sh"
        env = {**self.env(), "GAUSS_VERSION": "v9.9.9", "GAUSS_BASE_URL": f"http://127.0.0.1:{self.server.server_port}/download/v9.9.9"}
        for commands in ([[BIN, "update"]] * 3, [["sh", str(script)], [BIN, "update"]], [[BIN, "update"], ["sh", str(script)]]):
            for name in ("gauss", "gauss.previous"):
                (self.bin / name).unlink(missing_ok=True)
            (self.bin / "gauss").write_text('#!/bin/sh\nsleep 0.4\necho "gauss 1.0.0"\n')
            (self.bin / "gauss").chmod(0o755)
            procs = []
            for command in commands:
                procs.append(subprocess.Popen(command, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE))
                time.sleep(0.15)
            for proc in procs:
                self.assertEqual((proc.communicate(timeout=60)[1], proc.returncode), (b"", 0))
            self.assertEqual((self.version(), self.version("gauss.previous")), ("gauss 9.9.9", "gauss 1.0.0"))
            self.assertEqual([p.name for p in self.bin.iterdir() if p.name.startswith(".")], [])

    def test_a_link_and_a_read_only_program_outlive_two_updates(self) -> None:
        real = self.tmp / "elsewhere"
        for linked in (True, False):
            for name in ("gauss", "gauss.previous"):
                (self.bin / name).unlink(missing_ok=True)
            place = real if linked else self.bin / "gauss"
            place.write_text(f'#!/bin/sh\n[ -e "{self.tmp}/seen" ] || {{ : > "{self.tmp}/seen"; sleep 1.5; }}\necho "gauss 1.0.0"\n')
            place.chmod(0o555)
            if linked:
                (self.bin / "gauss").symlink_to(real)
            (self.tmp / "seen").unlink(missing_ok=True)
            first = subprocess.Popen([BIN, "update"], env=self.env(), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            self.eventually((self.tmp / "seen").exists)
            self.update()
            self.assertEqual((first.communicate(timeout=60)[1], first.returncode), (b"", 0))
            self.assertEqual((self.version(), self.version("gauss.previous")), ("gauss 9.9.9", "gauss 1.0.0"))
        self.assertIn(b"gauss 1.0.0", real.read_bytes())

    def test_two_ways_back_at_once(self) -> None:
        for wait in (0, 0.005, 0.01, 0.02, 0.04, 0.08):
            for name, version in (("gauss", "2.0.0"), ("gauss.previous", "1.0.0")):
                (self.bin / name).unlink(missing_ok=True)
                self.put(self.bin / name, version)
                with open(self.bin / name, "a") as f:
                    f.write("exit\n" + "#" * 4000000)
            procs = []
            for _ in range(2):
                procs.append(subprocess.Popen([BIN, "update", "--rollback"], env=self.env(), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
                time.sleep(wait)
            ended = [proc.wait(timeout=60) for proc in procs]
            self.assertIn(0, ended)
            now = (self.version(), self.version("gauss.previous"))
            self.assertEqual(sorted(now), ["gauss 1.0.0", "gauss 2.0.0"])
            if ended != [0, 0]:  # one that began when the other had ended is a way back of its own
                self.assertEqual(now, ("gauss 1.0.0", "gauss 2.0.0"), (wait, ended))
            self.assertEqual([p.name for p in self.bin.iterdir() if p.name.startswith(".")], [])

    def test_a_way_back_that_is_cut_short_keeps_both(self) -> None:
        # Tests that a shell runs in the background, or with nohup, ignore these signals and hand that down.
        for sent in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            self.addCleanup(signal.signal, sent, signal.signal(sent, lambda *_: sys.exit(1)))
        for sent in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGKILL):
            for place in ("gauss", "gauss.previous"):
                (self.tmp / "tried").unlink(missing_ok=True)
                for name, version in (("gauss", "2.0.0"), ("gauss.previous", "1.0.0")):
                    slow = f'ps -o pgid= -p $$ > "{self.tmp}/pid"; mv "{self.tmp}/pid" "{self.tmp}/tried"; sleep 1\n' if name == place else ""
                    # Only the copy is slow: the first look at the installed version is not the moment that counts.
                    (self.bin / name).write_text(f'#!/bin/sh\ncase "$0" in *.gauss.*) {slow or ":"}\n;; esac\necho "gauss {version}"\n')
                    (self.bin / name).chmod(0o755)
                proc = subprocess.Popen([BIN, "update", "--rollback"], env=self.env(), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                self.eventually((self.tmp / "tried").exists)
                os.killpg(int((self.tmp / "tried").read_text()), sent)
                self.assertEqual(proc.wait(timeout=20), 1)
                self.assertEqual((self.version(), self.version("gauss.previous")), ("gauss 2.0.0", "gauss 1.0.0"), sent)
                if sent != signal.SIGKILL:
                    self.assertEqual([p.name for p in self.bin.iterdir() if p.name.startswith(".")], [])

    def test_a_way_back_next_to_an_update(self) -> None:
        (self.bin / "gauss").write_text(f'#!/bin/sh\ncase "$0" in *.gauss.old.*) : > "{self.tmp}/tried"; sleep 1;; esac\necho "gauss 9.9.9"\n')
        self.put(self.bin / "gauss.previous", "1.0.0")
        proc = subprocess.Popen([BIN, "update", "--rollback"], env=self.env(), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.eventually((self.tmp / "tried").exists)
        self.update()
        self.assertIn(proc.wait(timeout=30), (0, 1))
        self.assertEqual(sorted((self.version(), self.version("gauss.previous"))), ["gauss 1.0.0", "gauss 9.9.9"])

    def test_a_folder_that_cannot_be_written(self) -> None:
        self.put(self.bin / "gauss.previous", "0.9.0")
        self.bin.chmod(0o555)
        try:
            self.assertIn("ermission denied", self.update("--rollback", code=1))
            self.assertIn("ermission denied", self.update(code=1))
        finally:
            self.bin.chmod(0o755)
        self.assertEqual((self.version(), self.version("gauss.previous")), ("gauss 1.0.0", "gauss 0.9.0"))

    def test_a_way_back_without_a_place_for_settings(self) -> None:
        self.put(self.bin / "gauss.previous", "0.9.0")
        self.extra = {"HOME": ""}
        self.assertIn("back to gauss 0.9.0 from 1.0.0", self.update("--rollback"))

    def test_a_way_back_that_cannot_be_taken_stays(self) -> None:
        (self.bin / "gauss.previous").write_bytes((self.bin / "gauss").read_bytes())
        (self.bin / "gauss.previous").chmod(0o755)
        self.assertIn("there is no earlier version in", self.update("--rollback", code=1))
        (self.bin / "gauss.previous").write_text("#!/bin/sh\nexit 127\n")
        self.assertIn("does not start", self.update("--rollback", code=1))
        self.assertEqual(sorted(p.name for p in self.bin.iterdir()), ["gauss", "gauss.previous"])
        self.put(self.bin / "gauss.previous", "0.9.0")
        (self.bin / "gauss").write_text("#!/bin/sh\nexit 127\n")
        self.assertIn("back to gauss 0.9.0; the next session", self.update("--rollback"))
        self.assertEqual((self.version(), [p.name for p in self.bin.iterdir()]), ("gauss 0.9.0", ["gauss"]), "a broken one is no way back")

    def test_a_beta_gets_its_release(self) -> None:
        self.put(self.bin / "gauss", "9.9.9-beta")
        self.update()
        self.assertEqual((self.version(), self.version("gauss.previous")), ("gauss 9.9.9", "gauss 9.9.9-beta"))

    def test_a_newer_program_that_came_meanwhile_stays(self) -> None:
        self.meanwhile = lambda: self.put(self.bin / "gauss", "9.10.0")
        self.assertIn("gauss 9.10.0 is installed already, and it is newer", self.update(code=1))
        self.assertEqual(sorted(p.name for p in self.bin.iterdir()), ["gauss"])
        self.assertEqual(self.version(), "gauss 9.10.0")

    def test_what_a_killed_update_left_goes(self) -> None:
        gone = subprocess.Popen(["true"])
        gone.wait()
        left, used = self.bin / f".gauss.new.{gone.pid}", self.bin / f".gauss.old.{os.getpid()}"
        for path in (left, used):
            path.write_text("half")
            os.utime(path, (1, 1))
        self.update()
        self.assertEqual((left.exists(), used.exists()), (False, True), "the copy of an update under way has the age of the program")

    def test_the_daily_look_follows_the_settings_and_never_goes_back(self) -> None:
        self.update("--auto", "on")
        self.put(self.bin / "gauss", "9.9.10")
        for quiet in ({"CI": "1"}, {"GAUSS_NO_UPDATE_CHECK": "1"}, {"GAUSS_WORKER": "1"}):
            self.extra = quiet
            self.update("--background")
        self.assertEqual(self.asked, [])
        self.extra = {}
        self.update("--background")
        self.assertEqual(([p for p, _ in self.asked], self.version()), (["/latest"], "gauss 9.9.10"))

    def test_output_that_goes_elsewhere_is_no_one_to_ask(self) -> None:
        for piped in ((1, 2), (2,)):
            self.typed(["--provider", "claude-code", "--model", "m", "--no-persist", "--cwd", str(self.tmp)], [("", b"/quit\r")], piped=piped)
        time.sleep(1)
        self.assertEqual((self.asked, self.cache.exists()), ([], False))
        self.typed(["update"], [], piped=(1,))
        self.assertEqual(self.version(), "gauss 9.9.9", "`gauss update | cat` does not wait for an answer no one sees asked")

    def test_only_the_user_can_look_into_the_folders(self) -> None:
        before = os.umask(0o022)
        try:
            self.update("--auto", "on")
            self.update("--check", code=10)
        finally:
            os.umask(before)
        self.assertEqual([stat.S_IMODE(p.parent.stat().st_mode) for p in (self.config, self.cache)], [0o700, 0o700])

    def test_a_broken_program_never_replaces_the_way_back(self) -> None:
        self.put(self.bin / "gauss.previous", "0.9.0")
        (self.bin / "gauss").write_text("#!/bin/sh\nexit 127\n")
        self.update()
        self.assertEqual((self.version(), self.version("gauss.previous")), ("gauss 9.9.9", "gauss 0.9.0"))

    def test_a_linked_program_comes_back_as_the_link(self) -> None:
        real = self.tmp / "elsewhere"
        (self.bin / "gauss").rename(real)
        (self.bin / "gauss").symlink_to(real)
        self.update()
        self.assertEqual((self.version(), subprocess.run([real], capture_output=True, text=True).stdout), ("gauss 9.9.9", "gauss 1.0.0\n"))
        self.update("--rollback")
        self.assertEqual((os.readlink(self.bin / "gauss"), self.version()), (str(real), "gauss 1.0.0"))

    def test_a_relative_folder(self) -> None:
        self.extra = {"GAUSS_BIN_DIR": "bin"}
        proc = subprocess.run([BIN, "update"], env=self.env(), cwd=self.tmp, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
        self.assertEqual((proc.returncode, self.version("gauss-agy")), (0, "gauss 9.9.9"), proc.stderr)

    def test_without_a_home_nothing_is_left_in_the_project(self) -> None:
        self.extra = {"HOME": ""}
        self.session()
        for flags, code, says in ((["--check"], 10, "update available"), (["--background"], 0, ""), (["--auto", "on"], 1, "HOME is not set"),
                                  (["--skip"], 1, "HOME is not set")):
            proc = subprocess.run([BIN, "update", *flags], env=self.env(), cwd=self.tmp, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
            self.assertEqual((proc.returncode, says in proc.stdout + proc.stderr), (code, True), proc.stdout + proc.stderr)
        self.assertEqual(sorted(p.name for p in self.tmp.iterdir()), ["bin"])
        # What a project holds under these names is neither run nor read, changed or removed.
        trap = f'#!/bin/sh\n: > "{self.tmp}/ran"\necho "gauss 1.0.0"\n'
        theirs = {".local/bin/gauss": trap, ".local/bin/gauss.previous": trap, ".cache/gauss/update.log": "theirs", ".config/gauss/config.json": '{"updates": {"auto": true}}'}
        for name, text in theirs.items():
            (self.tmp / name).parent.mkdir(parents=True, exist_ok=True)
            (self.tmp / name).write_text(text)
            (self.tmp / name).chmod(0o755)
        for flags, code, extra in (([], 1, {}), (["--rollback"], 1, {}), (["--background"], 0, {}), (["--auto", "off"], 0, {"GAUSS_CONFIG_DIR": str(self.bin)})):
            env = {**self.env(), **extra}
            del env["GAUSS_BIN_DIR"]
            proc = subprocess.run([BIN, "update", *flags], env=env, cwd=self.tmp, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
            self.assertEqual((proc.returncode, "HOME is not set" in proc.stderr), (code, code == 1), proc.stderr)
        self.assertFalse((self.tmp / "ran").exists())
        self.assertEqual({name: (self.tmp / name).read_text() for name in theirs}, theirs)
        self.assertEqual(sorted(p.name for p in self.tmp.iterdir()), [".cache", ".config", ".local", "bin"])

    def test_the_flags_belong_to_update(self) -> None:
        self.assertEqual(json.loads(self.update("--auto", "--json"))["auto"], False)
        for flag in ("--background", "--skip", "--check"):
            proc = subprocess.run([BIN, flag], env=self.env(), stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20)
            self.assertEqual((proc.returncode, "belong to `gauss update`" in proc.stderr), (1, True))

    def test_the_installer_refuses_a_program_that_does_not_start(self) -> None:
        script = Path(__file__).resolve().parents[2] / "scripts/install.sh"
        env = {**self.env(), "GAUSS_VERSION": "v9.9.9", "GAUSS_BASE_URL": f"http://127.0.0.1:{self.server.server_port}/download/v9.9.9"}
        for says, code, there in (('"; exit 127; "', 1, ["gauss 1.0.0"]), ("9.9.9", 0, ["gauss 9.9.9", "gauss 1.0.0"])):
            self.release(says)
            proc = subprocess.run(["sh", script], env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
            self.assertEqual(proc.returncode, code, proc.stdout + proc.stderr)
            self.assertEqual([self.version(n) for n in ("gauss", "gauss.previous") if (self.bin / n).exists()], there)
            self.assertEqual([p.name for p in self.bin.iterdir() if p.name.startswith(".")], [])


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", default=BIN)
    opts, rest = ap.parse_known_args()
    BIN = str(Path(opts.bin).resolve())
    unittest.main(argv=[sys.argv[0], *rest])
