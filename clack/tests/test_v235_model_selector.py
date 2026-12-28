#!/usr/bin/env python3
"""End-to-end PTY and CLI tests for the interactive /model TUI selector and `gauss models`."""
import json
import os
import re
import stat
import subprocess
import time
import unittest
from pathlib import Path

import test_v2120_bridge as bridge

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")


def plain(raw: bytes) -> str:
    return ANSI_RE.sub("", raw.decode("utf-8", errors="replace"))


class ModelSelectorTests(unittest.TestCase):
    def setUp(self):
        self.h = bridge.Bridge()
        self.h.setUp()
        self.addCleanup(self.h.doCleanups)
        self.cfg_dir = self.h.tmp / "gauss-cfg"
        self.cfg_dir.mkdir()
        self.codex_dir = self.h.tmp / "codex-home"
        self.codex_dir.mkdir()
        self.bin_dir = self.h.tmp / "mock-bin"
        self.bin_dir.mkdir()

        # Write a mock `agy` binary that emits tab-separated models including a blocked one.
        self.mock_agy = self.bin_dir / "mock-agy"
        self.mock_agy.write_text(
            "#!/bin/sh\n"
            "if [ \"$1\" = \"models\" ]; then\n"
            "  echo \"Fetching available models...\"\n"
            "  printf 'agy-live-one\\tAGY Live One\\n'\n"
            "  printf 'agy-live-two\\tAGY Live Two\\n'\n"
            "  printf 'blocked-agy-model\\tBlocked AGY\\n'\n"
            "  exit 0\n"
            "fi\n"
            "exit 0\n"
        )
        self.mock_agy.chmod(self.mock_agy.stat().st_mode | stat.S_IEXEC)

        # Write mock Codex auth + models_cache.json
        (self.codex_dir / "auth.json").write_text(json.dumps({
            "tokens": {"access_token": "mock-token", "account_id": "acct-test"}
        }))
        (self.codex_dir / "models_cache.json").write_text(json.dumps({
            "models": [
                {
                    "slug": "codex-fast",
                    "display_name": "Codex Fast",
                    "visibility": "list",
                    "default_reasoning_level": "medium",
                    "supported_reasoning_levels": [{"effort": "low"}, {"effort": "medium"}, {"effort": "xhigh"}],
                },
                {
                    "slug": "blocked-codex-old",
                    "display_name": "Blocked Codex",
                    "visibility": "list",
                },
                {
                    "slug": "hidden-codex",
                    "display_name": "Hidden",
                    "visibility": "hide",
                },
            ]
        }))

        # Write Gauss config.json with explicit models, workers, and blockedModels
        (self.cfg_dir / "config.json").write_text(json.dumps({
            "models": [
                "claude-code/claude-alpha@high",
                {"provider": "openai-chat", "model": "vendor/local-z", "label": "Local Z", "baseUrl": "http://127.0.0.1:9/v1"},
            ],
            "workers": {
                "default": ["openai-codex/codex-fast@xhigh", "agy/agy-live-one", "agy/blocked-worker"],
                "review": ["claude-code/claude-beta@medium"],
            },
            "blockedModels": [
                {"match": "*/blocked-*", "reason": "retired test fixture"}
            ],
        }))

        self.env = {
            "PATH": os.environ["PATH"],
            "HOME": str(self.h.tmp),
            "GAUSS_CONFIG_DIR": str(self.cfg_dir),
            "CODEX_HOME": str(self.codex_dir),
            "GAUSS_AGY_BIN": str(self.mock_agy),
            "GAUSS_NO_UPDATE_CHECK": "1",
            "TERM": "xterm-256color",
            "NO_COLOR": "1",
        }

    def run_pty(self, flags, steps, extra_env=None):
        env = {**self.env, **(extra_env or {})}
        master, slave = os.openpty()
        try:
            proc = subprocess.Popen(
                [str(bridge.BIN.resolve()), *flags],
                cwd=self.h.work,
                env=env,
                stdin=slave,
                stdout=slave,
                stderr=slave,
                start_new_session=True,
            )
        finally:
            os.close(slave)
        try:
            out = self.h.opened(master)
            for payload, wait_s in steps:
                if payload:
                    os.write(master, payload)
                out += self.h.pump(master, wait_s)
            os.write(master, b"/quit\r")
            out += self.h.pump(master, 4, lambda: proc.poll() is not None)
            if proc.poll() is None:
                self.fail("still running; output:\n" + plain(out))
            self.assertEqual(proc.wait(timeout=4), 0, plain(out))
            return plain(out)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            os.close(master)

    def test_cli_models_and_json_unifies_sources_and_blocks_retired(self):
        r = subprocess.run(
            [str(bridge.BIN.resolve()), "models", "--json", "--refresh"],
            env=self.env,
            text=True,
            capture_output=True,
            timeout=10,
            check=True,
        )
        data = json.loads(r.stdout)
        models = data["models"]
        ids = [(m["provider"], m["model"]) for m in models]
        self.assertIn(("claude-code", "claude-alpha"), ids)
        self.assertIn(("openai-chat", "vendor/local-z"), ids)
        self.assertIn(("openai-codex", "codex-fast"), ids)
        self.assertIn(("claude-code", "claude-beta"), ids)
        self.assertIn(("agy", "agy-live-one"), ids)
        self.assertIn(("agy", "agy-live-two"), ids)
        # Blocked and hidden models must never be returned
        all_names = [m["model"] for m in models]
        self.assertNotIn("blocked-agy-model", all_names)
        self.assertNotIn("blocked-codex-old", all_names)
        self.assertNotIn("blocked-worker", all_names)
        self.assertNotIn("hidden-codex", all_names)
        # Codex model enriched with efforts while preserving workers @xhigh
        codex_entry = next(m for m in models if m["model"] == "codex-fast")
        self.assertEqual(codex_entry["effort"], "xhigh")
        self.assertEqual(codex_entry["efforts"], ["low", "medium", "xhigh"])
        # Plain text output works too
        r2 = subprocess.run(
            [str(bridge.BIN.resolve()), "models"],
            env=self.env,
            text=True,
            capture_output=True,
            timeout=10,
            check=True,
        )
        self.assertIn("Available models", r2.stdout)
        self.assertIn("agy / agy-live-two", r2.stdout)

    def test_direct_qualified_routes_use_catalog_gateway_and_explicit_effort(self):
        for route in ('openai-chat/vendor/local-z@low', 'openai-chat vendor/local-z low'):
            with self.subTest(route=route):
                out = self.run_pty(
                    ['--provider', 'agy', '--model', 'agy-live-one'],
                    [(f'/model {route}\r'.encode(), .45)],
                    extra_env={'GAUSS_NO_MODEL_PROBE': '1', 'OPENAI_API_KEY': 'local'},
                )
                self.assertIn('Switched to openai-chat / vendor/local-z', out)
                saved = json.loads((self.cfg_dir / 'last-route.json').read_text())
                self.assertTrue(saved.get('gateway'), saved)
                self.assertEqual(saved['effort'], 'low')

    def test_interactive_picker_filter_effort_cycle_and_apply(self):
        # Start on agy/agy-live-one, open /model, filter for "codex", cycle effort with Left (xhigh -> medium), press Enter
        out = self.run_pty(
            ["--provider", "agy", "--model", "agy-live-one"],
            [
                (b"/model\r", 0.5),
                (b"codex", 0.3),
                (b"\x1b[D", 0.25),   # Left arrow cycles xhigh -> medium
                (b"\r", 0.4),        # Enter applies selection
            ],
            extra_env={"GAUSS_NO_MODEL_PROBE": "1"},
        )
        self.assertIn("Select model", out)
        self.assertIn("openai-codex / codex-fast", out)
        self.assertIn("Switched to openai-codex / codex-fast", out)
        saved = json.loads((self.cfg_dir / "last-route.json").read_text())
        self.assertEqual(saved["provider"], "openai-codex")
        self.assertEqual(saved["model"], "codex-fast")
        self.assertEqual(saved["effort"], "medium")

    def test_interactive_picker_escape_cancels_cleanly(self):
        out = self.run_pty(
            ["--provider", "claude-code", "--model", "claude-alpha", "--effort", "high"],
            [
                (b"/model\r", 0.4),
                (b"\x1b[B", 0.2),   # move selection down
                (b"\x1b", 0.3),     # Escape cancels
            ],
            extra_env={"GAUSS_NO_MODEL_PROBE": "1"},
        )
        self.assertIn("Select model", out)
        self.assertNotIn("Switched to", out)
        saved = json.loads((self.cfg_dir / "last-route.json").read_text())
        self.assertEqual(saved["provider"], "claude-code")
        self.assertEqual(saved["model"], "claude-alpha")
        self.assertEqual(saved["effort"], "high")

    def test_interactive_picker_async_agy_refresh_and_selection(self):
        # Start with no models-cache.json; opening /model triggers async probe of mock-agy and adds agy-live-two
        cache = self.cfg_dir / "models-cache.json"
        if cache.exists():
            cache.unlink()
        out = self.run_pty(
            ["--provider", "claude-code", "--model", "claude-alpha"],
            [
                (b"/model\r", 0.8),       # opens immediately & finishes background mock-agy probe
                (b"live-two", 0.35),      # filter for newly discovered agy-live-two
                (b"\r", 0.4),             # confirm
            ],
        )
        self.assertIn("agy / agy-live-two", out)
        self.assertIn("Switched to agy / agy-live-two", out)
        self.assertTrue(cache.exists())
        self.assertEqual(cache.stat().st_mode & 0o777, 0o600)

    def test_composer_slash_model_suggestions_tab_complete_and_prefilter(self):
        # 1. Typing `/model claude-b` shows suggestion & Tab completes `/model claude-code/claude-beta`, Enter applies it
        out = self.run_pty(
            ["--provider", "agy", "--model", "agy-live-one"],
            [
                (b"/model claude-b", 0.35),
                (b"\t", 0.3),
                (b"\r", 0.4),
            ],
            extra_env={"GAUSS_NO_MODEL_PROBE": "1"},
        )
        self.assertIn("claude-code / claude-beta", out)
        self.assertIn("Switched to claude-code / claude-beta", out)

        # 2. `/model claude` (non-exact partial filter) opens pre-filtered picker; Down + Enter selects claude-beta
        out2 = self.run_pty(
            ["--provider", "agy", "--model", "agy-live-one"],
            [
                (b"/model claude\r", 0.4),
                (b"\x1b[B", 0.2),
                (b"\r", 0.4),
            ],
            extra_env={"GAUSS_NO_MODEL_PROBE": "1"},
        )
        self.assertIn("Select model", out2)
        self.assertIn("Switched to claude-code / claude-beta", out2)

    def test_empty_picker_accepts_typed_provider_model_and_direct_at_effort(self):
        # Clean empty config dir with zero models discovered
        empty_cfg = self.h.tmp / "empty-cfg"
        empty_cfg.mkdir()
        out = self.run_pty(
            [],
            [
                (b"/model\r", 0.4),
                (b"agy/custom-one@low\r", 0.4),
            ],
            extra_env={
                "GAUSS_CONFIG_DIR": str(empty_cfg),
                "CODEX_HOME": str(self.h.tmp / "no-codex"),
                "GAUSS_NO_MODEL_PROBE": "1",
            },
        )
        self.assertIn("No models discovered yet", out)
        self.assertIn("Switched to agy / custom-one", out)
        saved = json.loads((empty_cfg / "last-route.json").read_text())
        self.assertEqual(saved, {"provider": "agy", "model": "custom-one", "effort": "low"})


if __name__ == "__main__":
    unittest.main()
