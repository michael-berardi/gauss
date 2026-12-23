#!/usr/bin/env python3
"""Gauss 2.1.29: the live step lines stay inside the pane, so a redraw leaves no copies behind."""
import argparse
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

# One failed command, then the model thinks for a while: the live line is drawn again every second.
FAILED = v26.LOGIN + '''
use("bash", {"command": "ls -la ./a-folder-with-a-long-name-that-is-not-here ./another-long-name-that-is-not-here ./and-a-third-one"})
time.sleep(5)
done("Finished.")
'''


class Fixes(v26.Fixes):
    def test_a_failed_step_is_shown_once(self) -> None:
        self.client(FAILED)
        env = self.env()
        keep = ("HOME", "PATH", "TMPDIR", "GAUSS_SESSIONS_DIR", "GAUSS_CLAUDE_BIN", "GAUSS_AGY_BIN", "GAUSS_CLAUDE_ACCOUNT_ROUTER", *self.extra)
        gauss = ["env", "-i", "TERM=tmux-256color", "LANG=en_US.UTF-8", "GAUSS_NO_UPDATE_CHECK=1", *(f"{k}={env[k]}" for k in keep if k in env),
                 str(v20.BIN), "--provider", "claude-code", "--model", "claude-opus-5-6", "--effort", "high", "--cwd", str(self.work)]
        for cols in (60, 66, 100):
            with self.subTest(cols=cols):
                tmux = ["tmux", "-L", f"gauss-{uuid.uuid4().hex[:8]}", "-f", "/dev/null"]
                screen = lambda: subprocess.run([*tmux, "capture-pane", "-p", "-t", "g"], capture_output=True, text=True).stdout
                def wait(text: str) -> str:
                    end = time.time() + 20
                    while time.time() < end:
                        if text in screen(): return screen()
                        time.sleep(0.05)
                    self.fail(f"no {text!r} in:\n{screen()}")
                subprocess.run([*tmux, "new-session", "-d", "-s", "g", "-x", str(cols), "-y", "36", shlex.join(gauss)], check=True)
                try:
                    wait("╰─"); time.sleep(0.3)
                    subprocess.run([*tmux, "send-keys", "-t", "g", "go", "Enter"], check=True)
                    wait("◆ Thinking ·"); time.sleep(3.2)
                    shown = screen()
                    self.assertEqual(shown.count("◆ Thinking ·"), 1, shown)
                    self.assertRegex(shown, r"◆ Thinking · ! ls .*… failed\n")
                    self.assertNotIn("◆ Thinking ·", wait("Finished."))
                finally:
                    subprocess.run([*tmux, "kill-server"], capture_output=True)


def load_tests(loader, tests, pattern):
    return unittest.TestSuite(Fixes(name) for name in vars(Fixes) if name.startswith("test_"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin", required=True)
    args, rest = parser.parse_known_args()
    v20.BIN = Path(args.bin).resolve()
    unittest.main(argv=[sys.argv[0], *rest], verbosity=1)
