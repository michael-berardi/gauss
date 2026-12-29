#!/usr/bin/env python3
"""The Subagents panel on a real screen: titles, models and times, every worker when opened, and no run numbers. Needs tmux."""
import json
import shlex
import shutil
import subprocess
import unittest

from test_v233_fixes import Case, call, say, until


@unittest.skipUnless(shutil.which("tmux"), "needs tmux")
class Panel(Case):
    def answer(self, http, body: dict, messages: list) -> None:
        text = json.dumps(messages[-1])
        http.begin()
        if "FIRST" in text or "SECOND" in text:
            names = range(1, 7) if "FIRST" in text else range(7, 12)
            tasks = [{"label": f"audit-page-{n:02}", "task": "QUICK" if n in (2, 5, 9) else "HOLD", "model": "vendor/model-large-6-1"} for n in names]
            http.wfile.write(call("usap_subagents", goal="Audit every page", tasks=tasks, background=True))
        elif "HOLD" in text:
            self.release.wait(60)
        else:
            http.wfile.write(say("done"))

    def test_rows(self) -> None:
        sock = self.tmp / "tmux"

        def tm(*args: str) -> str:
            return subprocess.check_output(["tmux", "-S", str(sock), "-f", "/dev/null", *args], text=True, timeout=5)

        def screen() -> str:
            return tm("capture-pane", "-p")

        def snap(*wanted: str) -> str:
            self.assertTrue(until(lambda: all(w in screen() for w in wanted), 15), (wanted, screen()))
            return screen()

        line = shlex.join(["env", "-i", *(f"{k}={v}" for k, v in self.env(LANG="en_US.UTF-8").items()), *self.args("--no-persist", "--max-workers", "12")])
        tm("new-session", "-d", "-x", "50", "-y", "40", line)
        self.addCleanup(lambda: subprocess.run(["tmux", "-S", str(sock), "kill-server"], capture_output=True))
        snap("ready")
        tm("send-keys", "FIRST", "Enter")
        snap("2/6 done", "complete")
        tm("send-keys", "SECOND", "Enter")
        shut = snap("3/11 done", "+5 more · Ctrl+U to expand", "complete")
        tm("send-keys", "C-u")
        for cols in (50, 46, 54, 100):
            tm("resize-window", "-x", str(cols), "-y", "40")
            opened = snap("audit-page-11", "Ctrl+U to collapse")
            until(lambda: all(len(r) <= cols for r in screen().splitlines()))
            opened = screen()
            print(f"--- {cols} columns\n{opened.strip()}")
            rows = [r for r in opened.splitlines() if "audit-page-" in r]
            self.assertEqual(len(rows), 11, opened)
            done_pages = {"audit-page-02", "audit-page-05", "audit-page-09"}
            for row in rows:
                self.assertIn("model-large-6-1", row)
                if any(p in row for p in done_pages):
                    self.assertRegex(row, r"^│ ✓ audit-page-\d\d +\S+ │$")
                else:
                    self.assertRegex(row, r"^│ ◆ audit-page-\d\d +\S+ · \d+s │$")
            # In-progress jobs appear first, with completed jobs grouped at the bottom.
            self.assertEqual([r.split()[1] for r in rows], ["◆"] * 8 + ["✓"] * 3, opened)
            self.assertEqual([r.split()[2] for r in rows[-3:]], ["audit-page-02", "audit-page-05", "audit-page-09"], opened)
            self.assertNotIn("more workers", opened)
        for text in (shut, opened):
            panel = "\n".join(r for r in text.splitlines() if r.startswith("│"))
            for word in ("usap-", "running", "completed"):
                self.assertNotIn(word, panel)
        tm("send-keys", "C-u")
        snap("to expand")


if __name__ == "__main__":
    unittest.main()
