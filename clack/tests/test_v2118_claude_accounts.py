#!/usr/bin/env python3
"""Tests for Clack Gauss Claude Code account-router resolution and auth failover."""

import argparse
import json
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_BIN = ROOT / "clack" / ".clack-out" / "gauss"
os.environ["GAUSS_CONFIG_DIR"] = "/nonexistent"  # nor may the lists and bans of whoever runs them count
BIN = Path(os.environ.get("GAUSS_BIN", str(DEFAULT_BIN)))


def write_exec(path: Path, body: str) -> None:
    path.write_text(body)
    path.chmod(path.stat().st_mode | stat.S_IEXEC)


class TestClaudeAccountRouting(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="gauss-claude-acct-"))
        self.state_file = self.tmp / "state.json"
        self.router_log = self.tmp / "router.jsonl"
        self.claude_log = self.tmp / "claude.jsonl"
        self.router = self.tmp / "mock-router"
        self.claude = self.tmp / "mock-claude"
        self.dir_a = self.tmp / "acct-a"
        self.dir_b = self.tmp / "acct-b"
        self.dir_a.mkdir()
        self.dir_b.mkdir()
        self.state_file.write_text(json.dumps({
            "mode": "failover",
            "dir_a": str(self.dir_a),
            "dir_b": str(self.dir_b),
        }))

        write_exec(self.router, f"""#!/usr/bin/env python3
import json, sys
from pathlib import Path

args = sys.argv[1:]
state = json.loads(Path({str(self.state_file)!r}).read_text())
with open({str(self.router_log)!r}, "a") as fh:
    fh.write(json.dumps(args) + "\\n")

mode = state.get("mode", "failover")
if mode == "none":
    print(json.dumps({{"ok": False, "error": "all accounts exhausted"}}))
    sys.exit(0)

excluded = []
if "--exclude" in args:
    i = args.index("--exclude")
    if i + 1 < len(args):
        excluded = [x for x in args[i + 1].split(",") if x]

if mode == "repeat_excluded":
    print(json.dumps({{
        "ok": True,
        "account": {{
            "id": "a",
            "label": "Account A",
            "configDir": state["dir_a"],
            "launchEnv": {{"set": {{"CLAUDE_CONFIG_DIR": state["dir_a"]}}}},
        }},
    }}))
    sys.exit(0)

if "a" not in excluded:
    acct = {{"id": "a", "label": "Account A", "configDir": state["dir_a"], "launchEnv": {{"set": {{"CLAUDE_CONFIG_DIR": state["dir_a"]}}}}}}
elif "b" not in excluded:
    acct = {{"id": "b", "label": "Account B", "configDir": state["dir_b"], "launchEnv": {{"set": {{"CLAUDE_CONFIG_DIR": state["dir_b"]}}}}}}
else:
    print(json.dumps({{"ok": False, "error": "no eligible account left"}}))
    sys.exit(0)

print(json.dumps({{"ok": True, "account": acct}}))
""")

        write_exec(self.claude, f"""#!/usr/bin/env python3
import json, os, sys
from pathlib import Path

_ = sys.stdin.read()
cdir = os.environ.get("CLAUDE_CONFIG_DIR", "")
state = json.loads(Path({str(self.state_file)!r}).read_text())
with open({str(self.claude_log)!r}, "a") as fh:
    fh.write(json.dumps({{"configDir": cdir, "args": sys.argv[1:]}}) + "\\n")

claude_mode = state.get("claude_mode", "a_expired_b_ok")
if claude_mode == "a_expired_b_ok" and cdir == state["dir_a"]:
    msg = "Failed to authenticate: OAuth session expired and could not be refreshed"
    print(json.dumps({{"type": "assistant", "message": {{"model": "<synthetic>", "content": [{{"type": "text", "text": msg}}]}}}}))
    print(json.dumps({{"type": "result", "subtype": "error_during_execution", "is_error": True, "result": msg}}))
    sys.exit(1)

if claude_mode == "a_529":
    msg = "API 529: overloaded"
    print(json.dumps({{"type": "assistant", "message": {{"model": "<synthetic>", "content": [{{"type": "text", "text": msg}}]}}}}))
    print(json.dumps({{"type": "result", "subtype": "error_during_execution", "is_error": True, "result": msg}}))
    sys.exit(1)

print(json.dumps({{"type": "assistant", "message": {{"model": "claude-opus-5-6", "content": [{{"type": "text", "text": "ok:" + (os.path.basename(cdir) if cdir else "default")}}]}}}}))
print(json.dumps({{"type": "result", "subtype": "success", "is_error": False, "result": "ok:" + (os.path.basename(cdir) if cdir else "default")}}))
""")

    def base_env(self) -> dict[str, str]:
        env = dict(os.environ)
        for k in ("CLAUDE_CONFIG_DIR", "GAUSS_CLAUDE_CODE_CONFIG_DIR", "GAUSS_CLAUDE_ACCOUNT_ROUTER", "ULTRATERM_ACCOUNT_ROUTER"):
            env.pop(k, None)
        env["HOME"] = str(self.tmp)
        env["GAUSS_SESSIONS_DIR"] = str(self.tmp / "sessions")
        env["GAUSS_CLAUDE_BIN"] = str(self.claude)
        env["ULTRATERM_ACCOUNT_ROUTER"] = str(self.router)
        return env

    def run_gauss(self, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [str(BIN), "--provider", "claude-code", "--model", "claude-opus-5-6", "--effort", "low", "-p", "say ok"],
            env=env,
            cwd=str(self.tmp),
            capture_output=True,
            text=True,
            timeout=20,
        )

    def read_jsonl(self, path: Path) -> list:
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]

    def test_router_select_and_failover_on_oauth_expired(self) -> None:
        proc = self.run_gauss(self.base_env())
        self.assertEqual(proc.returncode, 0, f"stderr={proc.stderr!r} stdout={proc.stdout!r}")
        self.assertEqual(proc.stdout.strip(), "ok:acct-b")
        rcalls = self.read_jsonl(self.router_log)
        self.assertEqual(len(rcalls), 2, rcalls)
        self.assertIn("--model", rcalls[0])
        self.assertIn("--exclude", rcalls[1])
        self.assertEqual(rcalls[1][rcalls[1].index("--exclude") + 1], "a")
        ccalls = self.read_jsonl(self.claude_log)
        self.assertEqual([c["configDir"] for c in ccalls], [str(self.dir_a), str(self.dir_b)])

    def test_router_off_uses_default_login(self) -> None:
        env = self.base_env()
        env["GAUSS_CLAUDE_ACCOUNT_ROUTER"] = "off"
        proc = self.run_gauss(env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip(), "ok:default")
        self.assertEqual(self.read_jsonl(self.router_log), [])

    def test_explicit_gauss_config_dir_bypasses_router(self) -> None:
        env = self.base_env()
        env["GAUSS_CLAUDE_CODE_CONFIG_DIR"] = str(self.dir_b)
        proc = self.run_gauss(env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip(), "ok:acct-b")
        self.assertEqual(self.read_jsonl(self.router_log), [])

    def test_router_failure_fails_closed_without_default_fallback(self) -> None:
        self.state_file.write_text(json.dumps({"mode": "none", "dir_a": str(self.dir_a), "dir_b": str(self.dir_b)}))
        proc = self.run_gauss(self.base_env())
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("No Claude account is available", proc.stderr)
        self.assertIn("all accounts exhausted", proc.stderr)
        self.assertEqual(self.read_jsonl(self.claude_log), [])

    def test_router_repeating_excluded_account_fails_closed(self) -> None:
        self.state_file.write_text(json.dumps({
            "mode": "repeat_excluded",
            "claude_mode": "a_expired_b_ok",
            "dir_a": str(self.dir_a),
            "dir_b": str(self.dir_b),
        }))
        proc = self.run_gauss({**self.base_env(), "GAUSS_AUTH_RETRY_MS": "50"})
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("excluded", proc.stderr)
        # The login is tried once more, in case another program was renewing it, and no other one is used.
        self.assertEqual([c["configDir"] for c in self.read_jsonl(self.claude_log)], [str(self.dir_a)] * 2)

    def test_non_auth_error_does_not_failover(self) -> None:
        self.state_file.write_text(json.dumps({
            "mode": "failover",
            "claude_mode": "a_529",
            "dir_a": str(self.dir_a),
            "dir_b": str(self.dir_b),
        }))
        proc = self.run_gauss(self.base_env())
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("529", proc.stderr)
        self.assertEqual(len(self.read_jsonl(self.claude_log)), 1)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", dest="gauss_bin")
    known, rest = ap.parse_known_args()
    if known.gauss_bin:
        BIN = Path(known.gauss_bin).resolve()
    unittest.main(argv=[__file__, *rest])
