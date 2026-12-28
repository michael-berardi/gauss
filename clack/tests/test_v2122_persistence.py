#!/usr/bin/env python3
"""Gauss 2.1.22: a conversation outlives a crash in the middle of a turn, and UltraTerm finds it again."""
import argparse
import fcntl
import http.server
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_v2120_bridge as v20

UI_ID = "12345678-1234-4234-8234-123456789abc"
WORK = '''
text("I will look at the folder first.")
use("bash", {"command": "echo alpha-out"}, ident=1)
use("todo", {"op": "add", "task": "Ship the fix"}, ident=2)
text("Now the slow part.")
Path("ready").write_text("1")
use("bash", {"command": "echo beta-start; sleep 30"}, ident=3)
'''
ANSWER = '''
OUT.write_text(json.dumps(prompt))
use("todo", {"op": "clear"}, ident=9)
text("Done now.")
emit({"type": "result", "subtype": "success", "is_error": False, "result": "Done now."})
'''


class Persistence(v20.Bridge):
    def setUp(self) -> None:
        super().setUp()
        self.ui = self.tmp / "ui" / f"{UI_ID}.jsonl"
        self.ui.parent.mkdir()
        self.dir = self.tmp / "sessions" / "s1"
        self.steps = self.dir / "steps.jsonl"
        self.extra = {"ULTRATERM_UI_TRANSCRIPT_FILE": str(self.ui), "ULTRATERM_UI_SESSION_ID": UI_ID}

    def rows(self) -> list:
        return [json.loads(line) for line in self.ui.read_text().splitlines()]

    def saved(self) -> list:
        return json.loads((self.dir / "transcript.json").read_text())["messages"]

    def crash(self, *flags: str) -> None:
        """Starts a turn and kills everything in it while its last command runs, as a power cut does."""
        ready = self.work / "ready"
        proc = subprocess.Popen([v20.BIN, "--provider", self.provider, "--model", "m", "--cwd", str(self.work), "--session-id", "s1", *flags, "--json", "-p", "fix it"],
                                env=self.env(), stdout=subprocess.DEVNULL, stderr=open(self.tmp / "stderr", "w"), start_new_session=True)
        end = time.time() + 30
        while time.time() < end and not (ready.exists() and self.steps.exists() and "beta-start" in self.steps.read_text()):
            self.assertIsNone(proc.poll(), (self.tmp / "stderr").read_text())
            time.sleep(0.05)
        self.assertIn("beta-start", self.steps.read_text())
        kids = subprocess.run(["/usr/bin/pgrep", "-P", str(proc.pid)], capture_output=True, text=True).stdout.split()
        for pid in (proc.pid, *map(int, kids)):
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        proc.wait()
        ready.unlink()

    def go_on(self, *flags: str) -> dict:
        proc = subprocess.run([v20.BIN, "--provider", self.provider, "--model", "m", "--cwd", str(self.work), *(flags or ("--resume", "s1")), "--json", "-p", "go on"],
                              env=self.env(), capture_output=True, text=True, timeout=40)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def check_recovered(self) -> None:
        self.client(ANSWER)
        self.assertEqual(self.go_on()["text"], "Done now.")
        asked = json.dumps(self.result())
        for part in ("fix it", "I will look at the folder first.", "echo alpha-out", "=> alpha-out", "Now the slow part.", "echo beta-start",
                     "it was still running", "cut off, because Gauss or the computer stopped", "go on"):
            self.assertIn(part, asked)
        self.assertFalse(self.steps.exists(), "a saved turn needs no log")
        self.assertEqual([m["content"][0]["text"] for m in self.saved() if m["role"] == "user" and not m.get("interrupted")], ["fix it", "go on"])

    def test_a_killed_turn_keeps_its_steps(self) -> None:
        self.client(WORK)
        self.crash()
        self.assertEqual(len(self.saved()), 1, "only the request was saved before the crash")
        self.check_recovered()

    def test_a_line_cut_in_half_by_the_crash_is_skipped(self) -> None:
        self.client(WORK)
        self.crash()
        with open(self.steps, "a") as f:
            f.write('{"said":"half a li')
        self.check_recovered()

    def test_an_agy_turn_keeps_its_steps(self) -> None:
        self.client('''
def use(name, args, ident=1):
    send(method="session/update", params={"sessionId": "s", "update": {"sessionUpdate": "tool_call", "name": "mcp__gauss-tools__" + name}})
    tool(name, args, ident=ident)
def say(value): send(method="session/update", params={"sessionId": "s", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": value}}})
''' + WORK.replace("\ntext(", "\nsay("), agy=True)
        self.crash()
        self.provider = "claude-code"
        self.check_recovered()

    def test_the_list_of_a_killed_turn_is_kept(self) -> None:
        self.client(WORK)
        self.crash()
        self.client('text("ok")\nemit({"type": "result", "subtype": "success", "is_error": False, "result": "ok"})\n')
        self.go_on("--resume", "s1", "--max-turns", "1")
        self.assertEqual([t["task"] for t in json.loads((self.dir / "transcript.json").read_text())["todos"]], ["Ship the fix"])

    def test_a_log_that_was_saved_already_is_not_read_twice(self) -> None:
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        before = self.saved()
        self.steps.write_text('{"after":1,"turn":0}\n{"said":"old words"}\n')
        self.go_on()
        self.assertNotIn("old words", json.dumps(self.saved()))
        self.assertEqual(self.saved()[:len(before)], before)
        self.assertFalse(self.steps.exists())

    def other_gauss(self) -> subprocess.Popen:
        """A live process with the name of a second Gauss."""
        fake = self.tmp / "gauss"
        if not fake.exists():
            source = self.tmp / "stand-in.c"
            source.write_text("#include <unistd.h>\nint main(void) { sleep(900); return 0; }\n")
            subprocess.run(["cc", "-o", str(fake), str(source)], check=True)
        holder = subprocess.Popen([str(fake)])
        self.addCleanup(holder.wait)
        self.addCleanup(holder.kill)
        self.assertIn("gauss", subprocess.run(["/bin/ps", "-o", "comm=", "-p", str(holder.pid)], capture_output=True, text=True).stdout)
        return holder

    def lock(self, pid: str, age: float) -> None:
        lock = self.dir / ".turn.lock"
        lock.mkdir(exist_ok=True)
        (lock / "pid").write_text(pid)
        (lock / "at").write_text(str(int((time.time() - age) * 1000)))

    def test_a_log_of_a_running_turn_is_left_alone(self) -> None:
        self.client(WORK)
        self.crash()
        holder = self.other_gauss()
        self.lock(str(holder.pid), 0)
        before, shown = self.steps.read_text(), self.ui.read_text()
        self.client(ANSWER)
        proc = subprocess.run([v20.BIN, "--provider", "claude-code", "--model", "m", "--cwd", str(self.work), "--resume", "s1", "--json", "-p", "go on"],
                              env=self.env(), capture_output=True, text=True, timeout=40)
        self.assertIn("already running", proc.stderr)
        self.assertEqual(self.steps.read_text(), before)
        self.assertEqual(self.ui.read_text(), shown, "the running turn is not shown as stopped")
        holder.kill()
        holder.wait()
        self.check_recovered()

    def test_a_lock_from_before_a_restart_does_not_hold(self) -> None:
        # After a restart the number in the lock may belong to any program: here it is this test.
        self.client(WORK)
        self.crash()
        self.assertTrue((self.dir / ".turn.lock").is_dir())
        (self.dir / ".turn.lock" / "pid").write_text(str(os.getpid()))
        (self.dir / ".turn.lock" / "at").write_text("1700000000000")
        self.check_recovered()

    def test_a_lock_of_a_gauss_that_started_later_does_not_hold(self) -> None:
        # After a restart every terminal starts a Gauss, and one of them can get the number in the lock.
        self.client(WORK)
        self.crash()
        self.lock(str(self.other_gauss().pid), 3600)
        self.check_recovered()

    def test_a_lock_a_power_cut_emptied_does_not_hold(self) -> None:
        self.client(WORK)
        self.crash()
        self.lock("", 3600)
        self.check_recovered()

    def test_two_that_reopen_a_killed_turn_bring_it_back_once(self) -> None:
        self.client(WORK)
        self.crash()
        self.client(ANSWER)
        both = [self.start_turn() for _ in range(2)]
        ends = [(p.communicate(timeout=40), p.returncode) for p in both]
        self.assertIn(0, [code for _, code in ends], ends)
        for (_, err), code in ends:
            if code:
                self.assertIn("already running", err)
        self.assertEqual(json.dumps(self.saved()).count("[interrupted turn]"), 1)
        self.assertEqual([p.name for p in self.dir.iterdir() if p.name.startswith((".turn", "steps"))], [])

    def test_a_dead_lock_is_taken_by_one_only(self) -> None:
        self.take_dead_locks({})

    def stand_in(self, name: str, code: str) -> dict:
        """A library that Gauss loads first. On a Mac it lists what it replaces; on Linux it has the names of what it replaces."""
        source, lib = self.tmp / f"{name}.c", self.tmp / f"{name}.so"
        mac = sys.platform == "darwin"
        if mac and "runtime" in subprocess.run(["codesign", "-dv", v20.BIN], capture_output=True, text=True).stderr.partition("flags=")[2].split(" ")[0]:
            self.skipTest("a release signature refuses a stand-in for a system call; run this on the build before it is signed")
        source.write_text(code)
        subprocess.run(["cc", "-shared", "-fPIC", "-o", str(lib), str(source)], check=True)
        return {"DYLD_INSERT_LIBRARIES" if mac else "LD_PRELOAD": str(lib)}

    def without_file_locks(self, anywhere: bool) -> dict:
        """Some network drives have no flock. It still works in /tmp, unless it is to fail anywhere."""
        return self.stand_in(f"no-flock-{anywhere}", f"#define ANYWHERE {int(anywhere)}" + '''
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <sys/file.h>
#include <sys/stat.h>
static int served(int fd) {
    struct stat a, b;
    return !ANYWHERE && !fstat(fd, &a) && !stat("/tmp", &b) && a.st_ino == b.st_ino && a.st_dev == b.st_dev;
}
#ifdef __APPLE__
static int some(int fd, int op) { if (served(fd)) return flock(fd, op); errno = ENOTSUP; return -1; }
__attribute__((used, section("__DATA,__interpose"))) static struct { const void *now, *was; } swap = { some, flock };
#else
int flock(int fd, int op) { if (served(fd)) return ((int (*)(int, int))dlsym(RTLD_NEXT, "flock"))(fd, op); errno = ENOTSUP; return -1; }
#endif
''')

    def held_at(self, moment: str) -> dict:
        """Gauss stops once, right after it "found" the dead lock or right before it "takes" it, until the file "go" is there."""
        return self.stand_in(f"held-{moment}", f"#define FOUND {int(moment == 'found')}\n#define DIR {json.dumps(str(self.dir))}" + '''
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
static void hold(void) {
    static int done;
    if (done++) return;
    int was = errno;
    close(open(DIR "/held", O_CREAT | O_WRONLY, 0600));
    for (int i = 0; i < 20000 && access(DIR "/go", F_OK); i++) usleep(1000);
    errno = was;
}
#ifdef __APPLE__
#define REAL(name, ...) name
#define OURS(name) our_##name
#else
#define REAL(name, ...) ((int (*)(__VA_ARGS__))dlsym(RTLD_NEXT, #name))
#define OURS(name) name
#endif
int OURS(mkdir)(const char *path, mode_t mode) {
    int got = REAL(mkdir, const char *, mode_t)(path, mode);
    if (FOUND && got && !strcmp(path, DIR "/.turn.lock")) hold();
    return got;
}
int OURS(rename)(const char *from, const char *to) {
    if (!FOUND && !strcmp(from, DIR "/.turn.lock/claim") && !strcmp(to, DIR "/.turn.lock/pid")) hold();
    return REAL(rename, const char *, const char *)(from, to);
}
#ifdef __APPLE__
__attribute__((used, section("__DATA,__interpose"))) static struct { const void *now, *was; } swap[] = { { our_mkdir, mkdir }, { our_rename, rename } };
#endif
''')

    def test_a_dead_lock_is_taken_by_one_only_without_file_locks(self) -> None:
        self.take_dead_locks(self.without_file_locks(False))

    def test_a_dead_lock_is_taken_by_one_only_without_file_locks_anywhere(self) -> None:
        self.take_dead_locks(self.without_file_locks(True))

    def test_one_after_the_other_at_an_empty_dead_lock(self) -> None:
        # Each looks at an empty lock for a second. They took it from each other then, until the first gave up.
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        for more in ({}, self.without_file_locks(False)):
            self.extra = more
            for wait in (0.06, 0.3, 0.7):
                (self.dir / ".turn.lock").mkdir()
                start, both = time.time(), []
                for _ in range(2):
                    both.append(self.start_turn())
                    time.sleep(wait)
                ends = [(p.communicate(timeout=60)[1], p.returncode) for p in both]
                self.assertIn(0, [code for _, code in ends], (wait, more, ends))
                self.assertLess(time.time() - start, 20, (wait, more, ends))

    def test_a_drive_without_file_locks_uses_the_guard_of_tmp(self) -> None:
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        self.extra = self.without_file_locks(False)
        guard = os.open("/tmp", os.O_RDONLY)
        fcntl.flock(guard, fcntl.LOCK_EX)
        proc = self.start_turn()
        with self.assertRaises(subprocess.TimeoutExpired):
            proc.wait(4)
        self.assertFalse((self.dir / ".turn.lock").exists())
        os.close(guard)
        self.assertEqual((proc.communicate(timeout=40), proc.returncode)[1], 0)

    def start_turn(self) -> subprocess.Popen:
        return subprocess.Popen([v20.BIN, "--provider", "claude-code", "--model", "m", "--cwd", str(self.work), "--resume", "s1", "--json", "-p", "go on"],
                                env=self.env(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def test_a_lock_of_an_older_gauss_that_came_first_is_kept(self) -> None:
        # Gauss before 2.1.22 does not ask for the guard: it can put its lock there while this one still looks at the dead one.
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        holder, lock = self.other_gauss(), self.dir / ".turn.lock"
        for moment in ("found", "takes"):
            with self.subTest(moment=moment):
                self.extra = self.held_at(moment)
                self.lock(str(os.getpid()), 0)
                proc = self.start_turn()
                end = time.time() + 20
                while not (self.dir / "held").exists() and proc.poll() is None and time.time() < end:
                    time.sleep(0.01)
                self.assertTrue((self.dir / "held").exists(), "Gauss never came to that moment")
                shutil.rmtree(lock)
                lock.mkdir()
                (lock / "pid").write_text(str(holder.pid))
                (self.dir / "go").touch()
                _, err = proc.communicate(timeout=40)
                self.assertIn("already running", err)
                self.assertEqual([(p.name, p.read_text()) for p in lock.iterdir()], [("pid", str(holder.pid))])
                shutil.rmtree(lock)
                for name in ("held", "go"): (self.dir / name).unlink()

    def take_dead_locks(self, more: dict) -> None:
        # Each turn leaves a mark while it runs and counts the marks it sees.
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        self.client('''
marks = Path("marks"); marks.mkdir(exist_ok=True); mine = marks / str(os.getpid()); mine.write_text("")
most = 0
for _ in range(12): most = max(most, len(list(marks.iterdir()))); time.sleep(0.05)
with open("most", "a") as f: f.write(f"{most}\\n")
mine.unlink()
text("ok")
''')
        self.extra = more
        for pid, at in ((str(os.getpid()), 1700000000000), (str(os.getpid()), None), ("", None)) * 3:
            lock = self.dir / ".turn.lock"
            lock.mkdir()
            if pid:
                (lock / "pid").write_text(pid)
            if at:
                (lock / "at").write_text(str(at))
            four = [self.start_turn() for _ in range(4)]
            ends = [(p.communicate(timeout=60)[1], p.returncode) for p in four]
            self.assertIn(0, [code for _, code in ends], ends)
            for err, code in ends:
                if code:
                    self.assertIn("already running", err)
            self.assertFalse(lock.exists())
        self.assertEqual(set((self.work / "most").read_text().split()), {"1"}, "two turns ran at once")
        self.assertEqual([p.name for p in self.dir.iterdir() if p.name.startswith(".turn")], [])

    def test_a_turn_starts_from_what_another_gauss_saved(self) -> None:
        self.client(WORK)
        self.crash()
        # This terminal opens while another Gauss holds the conversation, so it cannot bring the turn back itself.
        holder = self.other_gauss()
        self.lock(str(holder.pid), 0)
        self.client(ANSWER)
        master, proc = self.tui(flags=("--resume", "s1"))
        self.addCleanup(proc.kill)
        self.opened(master)
        holder.kill()
        holder.wait()
        ui, self.extra = self.extra, {}
        self.go_on()
        self.extra = ui
        before = self.saved()
        self.assertIn("alpha-out", json.dumps(before))
        self.type(master, "hello")
        self.pump(master, 20, lambda: len(self.saved()) >= len(before) + 2)
        self.assertEqual(self.saved()[:len(before)], before, "nothing of the other one is lost")
        self.assertIn("alpha-out", json.dumps(self.result()))
        self.pump(master, 5, lambda: "hello" in self.ui.read_text())
        shown = [r["message"].get("content") for r in self.rows()[1:] if r["message"]["role"] == "user"]
        self.assertEqual(shown, ["fix it", "go on", "hello"])

    def test_a_conversation_at_its_own_path_leaves_another_ones_file(self) -> None:
        self.client(ANSWER)
        ui = self.extra
        for taken in (False, True):
            path = self.tmp / f"own-{taken}.json"
            self.extra = ui
            master, proc = self.tui(flags=("--session", str(path)))
            self.addCleanup(proc.kill)
            self.type(master, "first")
            self.pump(master, 20, lambda: path.exists() and "Done now." in path.read_text())
            if taken:
                other = self.launch("--no-persist")
                self.assertEqual(other.returncode, 0, other.stderr)
                shown = self.ui.read_text()
            # Another Gauss goes on with the conversation, outside this terminal.
            self.extra = {}
            self.go_on("--session", str(path))
            self.type(master, "second")
            self.pump(master, 20, lambda: path.read_text().count("Done now.") >= 3)
            self.pump(master, 1)
            if taken:
                self.assertEqual(self.ui.read_text(), shown, "the other conversation stays")
            else:
                said = [r["message"].get("content") for r in self.rows()[1:] if r["message"]["role"] == "user"]
                self.assertEqual(said, ["first", "go on", "second"])
            proc.kill()
            proc.wait()
        # Neither has a message yet, so the two files differ in nothing but their mark.
        first, second = self.tmp / "own-1.json", self.tmp / "own-2.json"
        self.extra = ui
        one, two = self.tui(flags=("--session", str(first))), None
        self.addCleanup(one[1].kill)
        self.opened(one[0])
        two = self.tui(flags=("--session", str(second)))
        self.addCleanup(two[1].kill)
        self.opened(two[0])
        shown = self.ui.read_text()
        self.assertEqual(shown.count("\n"), 1)
        self.extra = {}
        self.go_on("--session", str(first))
        self.type(one[0], "third")
        self.pump(one[0], 20, lambda: first.read_text().count("Done now.") >= 2)
        self.pump(one[0], 1)
        self.assertEqual(self.ui.read_text(), shown, "the other conversation stays")

    def test_a_log_that_does_not_fit_is_gone_before_another_conversation_starts(self) -> None:
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        self.steps.write_text('{"after":7,"turn":7}\n{"said":"old words"}\n')
        master, proc = self.tui(flags=("--resume", "s1"))
        self.addCleanup(proc.kill)
        self.pump(master, 10, lambda: not self.steps.exists())
        self.assertFalse(self.steps.exists())
        self.type(master, "/new")
        self.pump(master, 10, lambda: self.rows()[0]["conversationId"] != "s1")
        # Meanwhile another Gauss works on the first conversation.
        self.steps.write_text("live")
        self.type(master, "hello")
        self.pump(master, 20, lambda: self.rows()[-1].get("message", {}).get("stopReason") == "stop")
        self.assertEqual(self.steps.read_text(), "live")

    def type(self, master: int, text: str) -> None:
        self.pump(master, 0.5)
        os.write(master, text.encode())
        self.pump(master, 0.4)
        os.write(master, b"\r")

    def test_a_terminal_file_that_another_conversation_took_is_left_alone(self) -> None:
        # Also when the other file is just as long.
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        for same_size in (False, True):
            master, proc = self.tui(flags=("--resume", "s1"))
            self.addCleanup(proc.kill)
            self.opened(master)
            now = self.ui.read_text()
            self.assertIn('"conversationId":"s1"', now)
            taken = now.replace('"conversationId":"s1"', '"conversationId":"s2"')
            if not same_size:
                taken = taken.splitlines(keepends=True)[0]
            self.assertEqual(len(taken) == len(now), same_size)
            fresh = self.ui.with_suffix(".new")
            fresh.write_text(taken)
            fresh.replace(self.ui)
            before = len(self.saved())
            self.type(master, "hello")
            self.pump(master, 20, lambda: len(self.saved()) >= before + 2)
            self.assertGreaterEqual(len(self.saved()), before + 2)
            self.assertEqual(self.ui.read_text(), taken)
            proc.kill()
            proc.wait()

    def test_a_terminal_file_that_another_conversation_took_survives_a_changed_conversation(self) -> None:
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        master, proc = self.tui(flags=("--resume", "s1"))
        self.addCleanup(proc.kill)
        self.opened(master)
        taken = self.ui.read_text().splitlines(keepends=True)[0].replace('"conversationId":"s1"', '"conversationId":"s2"')
        fresh = self.ui.with_suffix(".new")
        fresh.write_text(taken)
        fresh.replace(self.ui)
        ui, self.extra = self.extra, {}
        self.go_on()
        self.extra = ui
        before = len(self.saved())
        self.type(master, "hello")
        self.pump(master, 20, lambda: len(self.saved()) >= before + 2)
        self.assertGreaterEqual(len(self.saved()), before + 2)
        self.assertEqual(self.ui.read_text(), taken)

    def test_a_conversation_that_changed_without_growing_is_read_whole(self) -> None:
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        master, proc = self.tui(flags=("--resume", "s1"))
        self.addCleanup(proc.kill)
        self.opened(master)
        # Another Gauss cleared the conversation and went on: as many messages as before, all of them new.
        path = self.dir / "transcript.json"
        root = json.loads(path.read_text())
        before = len(root["messages"])
        root["messages"][0]["content"][0]["text"] = "brand new topic"
        root.update(todos=[{"id": 1, "task": "New list", "status": "pending"}], sessionUsage={"input": 99999, "output": 7})
        fresh = self.dir / "fresh"
        fresh.write_text(json.dumps(root))
        fresh.replace(path)
        self.type(master, "hello")
        self.pump(master, 20, lambda: len(self.saved()) >= before + 2)
        self.pump(master, 5, lambda: "hello" in self.ui.read_text())
        self.assertEqual([r["message"]["content"] for r in self.rows()[1:] if r["message"]["role"] == "user"], ["brand new topic", "hello"])
        self.assertGreaterEqual(json.loads(path.read_text())["sessionUsage"]["input"], 99999)

    def test_a_replaced_terminal_file_is_not_kept_open(self) -> None:
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        master, proc = self.tui(flags=("--session-id", "s2"))
        self.addCleanup(proc.kill)
        self.pump(master, 10, lambda: self.rows()[0]["conversationId"] == "s2")
        self.opened(master)
        held = subprocess.run(["lsof", "-a", "-p", str(proc.pid), "-d", "0-255", "-Fan"], capture_output=True, text=True).stdout
        self.assertEqual(held.count(self.ui.name), 1, held)

    def test_a_terminal_file_written_again_closes_the_killed_turn(self) -> None:
        self.client(WORK.replace('text("I will look at the folder first.")', "").replace('text("Now the slow part.")', ""))
        self.crash()
        with open(self.ui, "a") as f:
            f.write('{"type":"mess')
        master, proc = self.tui(flags=("--resume", "s1"))
        self.addCleanup(proc.kill)
        self.pump(master, 10, lambda: self.ui.read_text().endswith("\n"))
        self.assertEqual([r["message"].get("stopReason") for r in self.rows()[1:]], [None, "aborted"])

    def test_nothing_is_left_after_a_normal_turn(self) -> None:
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        self.assertEqual(sorted(p.name for p in self.dir.iterdir() if p.name not in ("transcript.json.usap", ".open")), ["meta.json", "transcript.json"])
        self.assertEqual((self.dir / "transcript.json").stat().st_mode & 0o777, 0o600)

    def test_a_run_without_a_session_writes_no_log(self) -> None:
        self.client(ANSWER)
        self.go_on("--no-session")
        self.assertFalse((self.tmp / "sessions").exists() and list((self.tmp / "sessions").rglob("*")))
        self.assertNotIn("conversationId", self.rows()[0])

    def test_the_terminal_file_names_its_conversation_and_goes_on(self) -> None:
        self.client(WORK)
        self.crash()
        first, inode = self.ui.read_text(), self.ui.stat().st_ino
        head = json.loads(first.splitlines()[0])
        self.assertEqual((head["type"], head["id"], head["conversationId"]), ("session", UI_ID, "s1"))
        self.client(ANSWER)
        self.go_on()
        self.assertTrue(self.ui.read_text().startswith(first), "rows are only added")
        self.assertEqual(self.ui.stat().st_ino, inode)
        self.assertEqual(self.ui.stat().st_mode & 0o777, 0o600)
        rows = self.rows()
        self.assertEqual([r["type"] for r in rows].count("session"), 1)
        self.assertEqual(len({r["id"] for r in rows}), len(rows))
        for before, row in zip(rows[1:], rows[2:]):
            self.assertEqual(row["parentId"], before["id"], "one unbroken chain")
        reasons = [r["message"]["stopReason"] for r in rows[1:] if "stopReason" in r["message"]]
        self.assertEqual(reasons, ["aborted", "stop"], "the killed turn is closed, the next one completes")
        self.assertEqual(rows[-1]["message"]["stopReason"], "stop")

    def test_another_conversation_replaces_the_terminal_file(self) -> None:
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        self.go_on("--session-id", "s2")
        self.assertEqual(self.rows()[0]["conversationId"], "s2")
        self.go_on("--resume", "s1")
        rows = self.rows()
        self.assertEqual(rows[0]["conversationId"], "s1")
        said = [r["message"]["content"] for r in rows[1:] if r["message"]["role"] == "user"]
        self.assertEqual(said, ["go on", "go on"], "the messages it already had are in the new file")
        self.assertEqual([r["message"].get("stopReason") for r in rows[1:4]], [None, None, "stop"])

    def test_a_terminal_file_cut_in_half_is_written_again(self) -> None:
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        with open(self.ui, "a") as f:
            f.write('{"type":"message","id":"x","mess')
        self.go_on()
        self.assertEqual([r["message"]["content"] for r in self.rows()[1:] if r["message"]["role"] == "user"], ["go on", "go on"])

    def test_a_direct_turn_keeps_the_calls_of_its_last_step(self) -> None:
        seen = []

        class Api(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                seen.append(body)
                if len(seen) == 1:
                    msg = dict(content="Looking.", tool_calls=[dict(index=0, id="c1", type="function", function=dict(name="bash", arguments=json.dumps(dict(command="echo beta-start; sleep 30"))))])
                else:
                    msg = dict(content="Done now.")
                data = "".join(f"data: {json.dumps(c)}\n\n" for c in (dict(choices=[dict(index=0, delta=msg, finish_reason=None)]),
                               dict(choices=[dict(index=0, delta={}, finish_reason="tool_calls" if len(seen) == 1 else "stop")], usage=dict(prompt_tokens=5, completion_tokens=5)))) + "data: [DONE]\n\n"
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data.encode())

            def log_message(self, *a):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Api)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        self.provider = "openai-chat"
        flags = ("--base-url", f"http://127.0.0.1:{server.server_port}/v1", "--api-key", "none")
        (self.work / "ready").write_text("1")
        self.crash(*flags)
        self.assertEqual(self.go_on("--resume", "s1", *flags)["text"], "Done now.")
        asked = json.dumps(seen[-1]["messages"])
        for part in ("fix it", "Looking.", "echo beta-start; sleep 30", "it was still running", "go on"):
            self.assertIn(part, asked)
        self.assertNotIn("tool_calls", asked, "a call without its result breaks the next request")

    def test_a_worker_run_that_died_with_gauss_is_over(self) -> None:
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        runs = self.dir / "transcript.json.usap"
        runs.mkdir(exist_ok=True)
        later = self.other_gauss()
        run = {"runId": "usap-1-1", "goal": "g", "state": "running", "workers": [{"label": "a", "status": "completed", "output": "kept"}, {"label": "b", "status": "running", "ownedPaths": ["x.txt"]}]}
        # The number of a process that is gone, one that belongs to another program now, and none (before 2.1.22).
        gone = subprocess.Popen(["/usr/bin/true"])
        gone.wait()
        # The last one belongs to a Gauss that started long after the run.
        for n, owner in enumerate(({"pid": gone.pid}, {"pid": os.getpid()}, {}, {"pid": later.pid, "startedAt": 1700000000000}), 1):
            (runs / f"usap-1-{n}.json").write_text(json.dumps({**run, "runId": f"usap-1-{n}", **owner}))
        self.client('OUT.write_text(json.dumps([tool("usap_hub", {"action": "status", "runId": f"usap-1-{n}"}, ident=n)[0]["result"]["content"][0]["text"] for n in (1, 2, 3, 4, 5)]))\ntext("ok")\n')
        self.go_on()
        *known, unknown = self.result()
        for got in map(json.loads, known):
            self.assertEqual((got["state"], [w["status"] for w in got["workers"]], got["workers"][0]["output"]), ("cancelled", ["completed", "cancelled"], "kept"))
            self.assertIn("computer stopped", got["note"])
        self.assertIn("action list", unknown)

    def test_a_dead_worker_run_under_the_number_of_this_gauss_is_over(self) -> None:
        # After a restart Gauss can get the very number its last run was started with.
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        runs = self.dir / "transcript.json.usap"
        runs.mkdir(exist_ok=True)
        self.client('OUT.write_text(tool("usap_hub", {"action": "status", "runId": "usap-1-1"}, ident=1)[0]["result"]["content"][0]["text"])\ntext("ok")\n')
        start = """import json, os, sys
run = {"runId": "usap-1-1", "goal": "g", "state": "running", "pid": os.getpid(), "startedAt": 1700000000000, "workers": [{"label": "a", "status": "running"}]}
open(sys.argv[1], "w").write(json.dumps(run))
os.execv(sys.argv[2], sys.argv[2:])"""
        proc = subprocess.run([sys.executable, "-c", start, str(runs / "usap-1-1.json"), str(v20.BIN), "--provider", "claude-code", "--model", "m", "--cwd", str(self.work),
                               "--resume", "s1", "--json", "-p", "go on"], env=self.env(), capture_output=True, text=True, timeout=40)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        got = json.loads((self.work / "out.json").read_text())
        self.assertEqual((got["state"], got["workers"][0]["status"]), ("cancelled", "cancelled"))
        self.assertIn("computer stopped", got["note"])

    def test_a_worker_run_of_another_live_gauss_goes_on(self) -> None:
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        runs = self.dir / "transcript.json.usap"
        runs.mkdir(exist_ok=True)
        run = {"runId": "usap-1-1", "goal": "g", "state": "running", "pid": self.other_gauss().pid, "startedAt": int(time.time() * 1000),
               "workers": [{"label": "a", "status": "running"}, {"label": "b", "status": "blocked"}]}
        (runs / "usap-1-1.json").write_text(json.dumps(run))
        (runs / "usap-1-1.jobs.json").write_text("{}")
        self.go_on()
        self.assertEqual(json.loads((runs / "usap-1-1.json").read_text()), run)
        self.assertTrue((runs / "usap-1-1.jobs.json").exists())

    def test_a_list_for_any_todo_op_is_a_batch(self) -> None:
        self.client('''
def todo(**args):
    calls.append(args)
    return tool("todo", args, ident=len(calls))[0]["result"]["content"][0]["text"]
got, calls = [], []
for args in ({"op": "init", "items": ["one", "two", "three", "four"]}, {"action": "update", "todos": [{"task": "one", "status": "done"}, {"task": "two", "status": "blocked"}]},
             {"op": "done", "items": ["3"]}, {"op": "update", "list": [{"id": 4, "task": "four renamed", "status": "done"}]}, {"op": "clear", "todos": []},
             {"op": "init", "tasks": ["five", "six"]}, {"op": "list", "items": []}, {"op": "clear", "items": []}):
    todo(**args)
    got.append(todo(op="list"))  # a change answers with what changed
OUT.write_text(json.dumps(got)); text("ok")
''')
        self.go_on("--session-id", "s1")
        states = [[(t["task"], t["status"]) for t in json.loads(g)] for g in self.result()]
        self.assertEqual(states[1][:2], [("one", "done"), ("two", "blocked")])
        self.assertEqual(states[2][2], ("three", "done"))
        self.assertEqual(states[3][3], ("four renamed", "done"))
        self.assertEqual(states[4], [])
        self.assertEqual([t for t, _ in states[5]], ["five", "six"])
        self.assertEqual((states[6], states[7]), (states[5], []))

    def test_a_long_worker_answer_is_kept_whole(self) -> None:
        said = "first line\n" + "x" * 40000 + "\nlast line"
        self.extra["WORKER_SAYS"] = said
        self.client('OUT.write_text(tool("usap_subagents", {"goal": "g", "tasks": [{"label": "one", "task": "t"}]}, ident=1)[0]["result"]["content"][0]["text"])\ntext("ok")\n')
        self.go_on("--session-id", "s1")
        answer = self.result()["workers"][0]["output"]
        self.assertTrue(answer.startswith("first line\n") and answer.endswith("\nlast line"), answer[-200:])
        whole = Path(answer.split("the whole answer is in ")[1].split("]")[0])
        self.assertEqual(whole.read_text().strip(), said)
        self.assertLess(len(answer), 17000)

    def test_a_worker_on_a_provider_that_does_not_exist_is_refused_before_it_starts(self) -> None:
        self.client('OUT.write_text(json.dumps(tool("usap_subagents", {"goal": "g", "tasks": [{"label": "one", "task": "t", "provider": "claude", "model": "m"}]}, ident=1)[0]["result"]))\ntext("ok")\n')
        self.go_on("--session-id", "s1")
        got = self.result()
        self.assertTrue(got["isError"])
        self.assertIn("worker one: there is no provider claude; use one of anthropic, openai, ", got["content"][0]["text"])
        self.assertEqual(list(self.dir.glob("transcript.json.usap/usap-*")), [])

    def test_a_new_session_and_a_cleared_one_start_a_new_terminal_file(self) -> None:
        self.client(ANSWER)
        self.go_on("--session-id", "s1")
        v20.BIN, master, proc = str(v20.BIN), *self.tui(flags=("--resume", "s1"))
        self.addCleanup(proc.kill)
        self.opened(master)
        for command, same in (("/clear", True), ("/new", False)):
            os.write(master, command.encode())
            self.pump(master, 0.4)
            os.write(master, b"\r")
            self.pump(master, 10, lambda: len(self.rows()) == 1 and (self.rows()[0]["conversationId"] == "s1") == same)
            rows = self.rows()
            self.assertEqual(len(rows), 1, rows)
            self.assertEqual(rows[0]["conversationId"] == "s1", same)
            self.assertEqual(rows[0]["id"], UI_ID)


def load_tests(loader, tests, pattern):
    return unittest.TestSuite(Persistence(name) for name in vars(Persistence) if name.startswith("test_"))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin")
    opts, rest = ap.parse_known_args()
    if opts.bin:
        v20.BIN = Path(opts.bin).resolve()
    v20.BIN = str(v20.BIN)
    if "gauss" not in Path(v20.BIN).name:
        sys.exit("name the program under test gauss: a running Gauss is recognised by its name")
    unittest.main(argv=[sys.argv[0], *rest])
