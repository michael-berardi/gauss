#!/usr/bin/env python3
"""Gauss 2.1.36: the shell around a command writes nothing on the screen, and a full disk is named."""
import argparse
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_v2120_bridge as v20
import test_v2126_fixes as v26

# The shell names the whole command, so the words of a no-op in it show that it leaked.
CRASH = "echo before; : SPILLED-TEXT; kill -SEGV $$"
LOST = "echo before; : SPILLED-TEXT; rm -rf $TMPDIR/gauss-bash-*; exit 7"


class Fixes(v26.Fixes):
    def setUp(self) -> None:
        super().setUp()
        (self.tmp / "T").mkdir()
        self.extra["TMPDIR"] = str(self.tmp / "T")

    def ask(self, command: str) -> str:
        self.client(f'OUT.write_text(json.dumps(tool("bash", {{"command": {command!r}}})[0]["result"]["content"][0]["text"])); text("ok")')
        proc = self.launch("--json")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("SPILLED-TEXT", proc.stderr)
        return self.result()

    def test_a_crash_keeps_its_status_and_spills_nothing(self) -> None:
        self.assertRegex(self.ask(CRASH), r"^before\s+\[exit 139\]")

    def test_a_status_that_cannot_be_saved_still_arrives(self) -> None:
        said = self.ask(LOST)
        self.assertIn("The disk may be full", said)
        self.assertTrue(said.endswith("[exit 7]"), said)

    def test_a_helper_that_is_killed_spills_nothing(self) -> None:
        self.client('tool("usap_subagents", {"goal": "g", "tasks": [{"label": "one", "task": "SPILLED-TEXT"}]}); text("ok")')
        code, start = self.claude.read_text(), 'if "bounded parallel worker" in prompt:\n'
        self.assertIn(start, code)
        self.claude.write_text(code.replace(start, start + '''    import subprocess
    helper = subprocess.run(["ps", "-o", "ppid=", "-p", str(os.getppid())], capture_output=True, text=True).stdout
    Path("killed").touch(); os.kill(int(helper), 9); sys.exit()
''', 1))
        proc = self.launch("--json")
        self.assertTrue((self.work / "killed").exists())
        self.assertEqual(proc.stderr, "")

    def test_the_screen_stays_clean(self) -> None:
        for command in (CRASH, LOST):
            with self.subTest(command=command):
                self.client(v26.LOGIN + f'tool("bash", {{"command": {command!r}}})\ndone("Finished.")\n')
                shown = self.session((b"go\r", self.idle(1)))
                self.assertIn("Finished.", shown)
                self.assertNotIn("</dev/null", shown)
                (self.work / "runs.jsonl").unlink()


def load_tests(loader, tests, pattern):
    return unittest.TestSuite(Fixes(name) for name in vars(Fixes) if name.startswith("test_"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin")
    args, rest = parser.parse_known_args()
    if args.bin:
        v20.BIN = Path(args.bin).resolve()
    unittest.main(argv=[sys.argv[0], *rest])
