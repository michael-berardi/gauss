#!/usr/bin/env python3
"""Gauss 2.1.33: a command that takes the terminal and does not give it back leaves the keyboard with Gauss; an attached image shows once."""
import argparse
import json
import shlex
import subprocess
import sys
import time
import unittest
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_v2120_bridge as v20
import test_v2126_fixes as v26

# A sibling (not a Gauss tool) can still take the pane's controlling terminal.
# LEAVE: the mode of the terminal it leaves; STAY: how long it lives on.
THIEF = '''
import os, signal, sys, termios, time
for _ in range(500):
    if os.path.exists("steal"): break
    time.sleep(.02)
else: sys.exit()
os.setpgid(0, 0); signal.signal(signal.SIGTTOU, signal.SIG_IGN)
tty = os.open("/dev/tty", os.O_RDWR); os.tcsetpgrp(tty, os.getpgrp())
if sys.argv[1] == "cooked":
    mode = termios.tcgetattr(tty); mode[0] |= termios.ICRNL; mode[3] |= termios.ICANON | termios.ECHO | termios.ISIG; termios.tcsetattr(tty, termios.TCSANOW, mode)
open("taken", "w").close(); time.sleep(float(sys.argv[2])); os.kill(os.getpid(), 9)
'''
BUSY = v26.LOGIN + '''
use("bash", {"command": "%s; sleep 8; touch slept"})
done("Finished.")
'''
IDLE = v26.LOGIN + '''
use("bash", {"command": "(sleep 2; %s) >/dev/null 2>&1 &"})
done("Finished.")
'''


class Fixes(v26.Fixes):
    def gauss(self, client: str, thief: str, shell: bool = False) -> None:
        (self.work / "thief.py").write_text(THIEF)
        self.client(client.replace("%s", "touch steal"))
        env = self.env()
        keep = ("HOME", "PATH", "TMPDIR", "GAUSS_SESSIONS_DIR", "GAUSS_CLAUDE_BIN", "GAUSS_AGY_BIN", "GAUSS_CLAUDE_ACCOUNT_ROUTER", *self.extra)
        gauss = shlex.join(["env", "-i", "TERM=tmux-256color", "LANG=en_US.UTF-8", "GAUSS_NO_UPDATE_CHECK=1", *(f"{k}={env[k]}" for k in keep if k in env),
                            str(v20.BIN), "--provider", "claude-code", "--model", "claude-opus-5-6", "--cwd", str(self.work)])
        if "%s" in client:
            (self.work / "steal").unlink(missing_ok=True)
            # Start in the same session, before the child is isolated, and wait for the tool's signal.
            script = f"cd {shlex.quote(str(self.work))}; {shlex.quote(sys.executable)} thief.py {thief} & exec {gauss}"
            gauss = shlex.join(["/bin/sh", "-c", script])
        self.tmux = ["tmux", "-L", f"gauss-{uuid.uuid4().hex[:8]}", "-f", "/dev/null"]
        self.addCleanup(subprocess.run, [*self.tmux, "kill-server"], capture_output=True)
        subprocess.run([*self.tmux, "new-session", "-d", "-s", "g", "-x", "90", "-y", "36", "env PS1='shell> ' bash --norc --noprofile -i" if shell else gauss], check=True)
        if shell: self.seen("shell>"); self.keys(gauss, "Enter")
        self.seen("╰─"); time.sleep(0.3)

    def screen(self) -> str:
        return subprocess.run([*self.tmux, "capture-pane", "-p", "-t", "g"], capture_output=True, text=True).stdout

    def keys(self, *keys: str) -> None:
        subprocess.run([*self.tmux, "send-keys", "-t", "g", *keys], check=True)

    def until(self, check, what: str) -> None:
        end = time.time() + 6
        while time.time() < end:
            if check(): return
            time.sleep(0.05)
        self.fail(f"no {what} in:\n{self.screen()}")

    def seen(self, text: str) -> None:
        self.until(lambda: text in self.screen(), repr(text))

    def taken(self) -> None:
        self.until((self.work / "taken").exists, "command that took the terminal")
        time.sleep(0.3)

    def test_noisy_descendant_and_timeout(self) -> None:
        # The mock CLI and a nested tool both try to bypass stderr. An unrelated
        # writer can still disturb the cached cursor: Ctrl-L must replay the draft.
        (self.work / "noise").write_text("""#!/bin/sh
if (echo EXTERNAL_LEAK >/dev/tty) 2>/dev/null; then echo leaked; else echo isolated; fi
echo captured-stderr >&2
""")
        self.gauss(v26.LOGIN + r'''
try: tty = os.open("/dev/tty", os.O_WRONLY)
except OSError: pass
else: Path("provider-leaked").touch(); os.write(tty, b"PROVIDER_LEAK\n"); os.close(tty)
def bash(cmd, limit):
    return tool("bash", {"command": cmd, "timeout_ms": limit})[0]["result"]["content"][0]["text"]
OUT.write_text(json.dumps([bash("sh noise; (sleep 3; touch late) & wait", 2000), bash("echo recovered", 5000)]))
done("Finished.")
''', "")
        subprocess.run([*self.tmux, "resize-window", "-t", "g", "-x", "65"], check=True)
        runs = next((self.tmp / "sessions").glob("*/transcript.json")).parent / "transcript.json.usap"
        runs.mkdir(exist_ok=True)
        workers = [dict(label=f"helper-{n}", model="m", status="running", startedAt=int(time.time()*1000)) for n in range(4)]
        (runs / "usap-1.json").write_text(json.dumps(dict(runId="usap-1", state="running", workers=workers)))
        self.keys("go", "Enter")
        self.seen("Running")
        self.seen("4 working")
        self.keys("draft text")
        self.seen("draft text")
        device = subprocess.check_output([*self.tmux, "display-message", "-p", "-t", "g", "#{pane_tty}"], text=True).strip()
        with open(device, "w") as pane:
            pane.write("\r\nforeign line\r\n" * 3)
        self.seen("foreign line")
        self.keys("C-l")
        self.until(lambda: "foreign line" not in self.screen(), "repaint")
        for _ in range(2):
            shown = self.screen()
            self.assertEqual(shown.count("Running"), 1, shown)
            self.assertEqual(shown.count("Subagents"), 1, shown)
            self.assertEqual(shown.count("helper-"), 3, shown)
            self.assertEqual(shown.count("draft text"), 1, shown)
            time.sleep(0.55)
        self.seen("Finished.")
        self.assertFalse((self.work / "provider-leaked").exists())
        self.assertNotIn("_LEAK", self.screen())
        self.assertNotIn("captured-stderr", self.screen())
        failed, ok = self.result()
        self.assertIn("isolated", failed)
        self.assertIn("captured-stderr", failed)
        self.assertIn("[timeout 2s · killed;", failed)
        self.assertIn("recovered", ok)
        time.sleep(1.3)
        self.assertFalse((self.work / "late").exists())

    def test_keys_arrive_while_a_command_runs(self) -> None:
        for shell in (False, True):
            for thief in ("raw 0", "cooked 0", "raw 30"):
                with self.subTest(shell=shell, thief=thief):
                    (self.work / "taken").unlink(missing_ok=True)
                    self.gauss(BUSY, thief, shell)
                    self.keys("go", "Enter")
                    self.taken()
                    self.keys("typed words")
                    self.seen("typed words")
                    self.assertEqual(self.screen().count("typed words"), 1, self.screen())
                    self.keys("C-u"); time.sleep(0.2)
                    self.keys("Escape")
                    self.seen("Interrupt requested")
                    self.assertFalse((self.work / "slept").exists())

    def test_the_prompt_stays_open(self) -> None:
        for shell in (False, True):
            for thief in ("raw 0", "cooked 0", "raw 30"):
                with self.subTest(shell=shell, thief=thief):
                    (self.work / "taken").unlink(missing_ok=True)
                    self.gauss(IDLE, thief, shell)
                    self.keys("go", "Enter")
                    self.seen("Finished.")
                    self.taken()
                    self.keys("typed words"); time.sleep(1)
                    self.seen("typed words")
                    self.assertIn("╰─", self.screen())

    def test_a_shell_that_took_the_terminal_back_keeps_it(self) -> None:
        self.gauss(v26.LOGIN + 'done("Finished.")\n', "", True)
        group = subprocess.run([*self.tmux, "display-message", "-p", "-t", "g", "#{pane_pid}"], capture_output=True, text=True).stdout.strip()
        rows = subprocess.run(["ps", "-axo", "pid=,ppid="], capture_output=True, text=True).stdout.split("\n")
        child = next(row.split()[0] for row in rows if row.split()[1:] == [group])
        subprocess.run(["kill", "-STOP", child], check=True)
        self.seen("Stopped")
        self.keys("bg", "Enter"); time.sleep(0.5)
        self.keys("echo $((40+2))", "Enter")
        self.until(lambda: "\n42" in self.screen().replace("\r", ""), "answer of the shell")
        self.keys("echo " + "x" * 200, "Enter"); time.sleep(1)
        state = subprocess.run(["ps", "-o", "stat=", "-p", child], capture_output=True, text=True).stdout.strip()
        self.assertRegex(state, "^[SR]", "Gauss ended or stopped")
        self.keys("fg", "Enter"); time.sleep(0.5)
        self.keys("typed words")
        self.seen("typed words")

    def test_an_attached_image_shows_once(self) -> None:
        png = b"\x89PNG\r\n\x1a\n" + b"\0\0\0\rIHDR" + b"\0" * 20
        shot, chart = self.work / "Screenshot at 10.16.24\u202fPM.png", self.work / "chart.png"
        shot.write_bytes(png); chart.write_bytes(png)
        self.gauss(v26.LOGIN + 'use("bash", {"command": "sleep 4"})\ndone("Finished.")\n', "raw 0")
        for message in (f"'{shot}'  fix this too", f"see ({chart}), then {self.work}/none.png"):  # at the prompt, then while Gauss works
            self.keys("-l", message); self.keys("Enter"); time.sleep(1)
        shown = " ".join(self.screen().replace("\u202f", " ").split())
        for text in ("[image: Screenshot at 10.16.24 PM.png] fix this too", "see ([image: chart.png]), then"):
            self.assertIn(text, shown)
        self.assertEqual(shown.count("Screenshot at"), 1, shown)
        self.assertEqual(shown.count("chart.png"), 1, shown)
        self.assertIn("none.png", shown.replace(" ", ""))


def load_tests(loader, tests, pattern):
    return unittest.TestSuite(Fixes(name) for name in vars(Fixes) if name.startswith("test_"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin", required=True)
    args, rest = parser.parse_known_args()
    v20.BIN = Path(args.bin).resolve()
    unittest.main(argv=[sys.argv[0], *rest], verbosity=1)
