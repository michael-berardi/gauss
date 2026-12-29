#!/usr/bin/env python3
"""Gauss 2.3.12: --max-workers (default 8) applies per usage provider with fair scheduling and failover re-queuing."""
import json
import os
import subprocess
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BIN = Path(os.environ.get("GAUSS_BIN", Path(__file__).resolve().parents[1] / ".clack-out/gauss"))


def sse(events: list[object]) -> bytes:
    parts = []
    for ev in events:
        if isinstance(ev, str):
            parts.append(f"data: {ev}\n\n".encode())
        else:
            parts.append(f"data: {json.dumps(ev)}\n\n".encode())
    return b"".join(parts)


def anthropic_done(text: str) -> bytes:
    return sse([
        {"type": "message_start", "message": {"usage": {"input_tokens": 5}}},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "usage": {"output_tokens": 2}},
        {"type": "message_stop"},
    ])


def openai_done(text: str) -> bytes:
    return sse([
        {"type": "response.output_text.delta", "delta": text},
        {"type": "response.completed", "response": {"usage": {"input_tokens": 5, "output_tokens": 2}}},
    ])


def gemini_done(text: str) -> bytes:
    return sse([
        {"candidates": [{"content": {"parts": [{"text": text}]}, "finishReason": "STOP"}], "usageMetadata": {"promptTokenCount": 5, "candidatesTokenCount": 2}},
    ])


def chat_call(name: str, arguments: dict) -> bytes:
    return sse([
        {"choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "id": f"c{time.monotonic_ns()}", "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}}]}}]},
        {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]},
        "[DONE]",
    ])


def chat_done(text: str) -> bytes:
    return sse([
        {"choices": [{"index": 0, "delta": {"content": text}}]},
        {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
        "[DONE]",
    ])


class PerProviderConcurrencyTest(unittest.TestCase):
    def setUp(self) -> None:
        held = tempfile.TemporaryDirectory()
        self.addCleanup(held.cleanup)
        self.tmp = Path(held.name).resolve()
        self.home = self.tmp / "home"
        self.work = self.tmp / "work"
        self.home.mkdir()
        self.work.mkdir()
        self.lock = threading.Lock()
        self.active: dict[str, int] = {}
        self.peak: dict[str, int] = {}
        self.peak_total = 0
        self.total_active = 0
        self.release = threading.Event()
        self.addCleanup(self.release.set)
        self.step = 0
        self.tasks: list[dict] = []
        self.target_concurrent = 0
        self.reached = threading.Event()
        self.final_snapshot: dict = {}
        self.completed_snapshot: dict = {}
        self.cancel_mode = False
        self.fail_prov_a = False
        self.fail_wait = 0.5
        self.prov_a_seen = threading.Event()
        self.prov_b_seen = threading.Event()
        test = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_: object) -> None:
                pass

            def reply(self, payload: bytes, status: int = 200, ctype: str = "text/event-stream") -> None:
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.end_headers()
                try:
                    self.wfile.write(payload)
                    self.wfile.flush()
                except OSError:
                    pass

            def hold_worker(self, bucket: str, payload: bytes, hold: bool = True) -> None:
                with test.lock:
                    test.active[bucket] = test.active.get(bucket, 0) + 1
                    test.peak[bucket] = max(test.peak.get(bucket, 0), test.active[bucket])
                    test.total_active += 1
                    test.peak_total = max(test.peak_total, test.total_active)
                    if test.target_concurrent and test.total_active >= test.target_concurrent:
                        test.reached.set()
                try:
                    if hold:
                        test.release.wait(20)
                finally:
                    with test.lock:
                        test.active[bucket] -= 1
                        test.total_active -= 1
                self.reply(payload)

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", 0))
                body = json.loads(self.rfile.read(length))
                if self.path.startswith("/parent/"):
                    test.step += 1
                    if test.step == 1:
                        self.reply(chat_call("usap_subagents", {"goal": "parallel test", "background": True, "tasks": test.tasks}))
                    elif test.step == 2:
                        if test.fail_prov_a:
                            # Wait for prov-b worker to be active AND prov-a worker to fail and requeue into prov-b.
                            test.prov_b_seen.wait(10)
                            test.prov_a_seen.wait(10)
                            time.sleep(test.fail_wait)
                        elif test.target_concurrent:
                            test.reached.wait(15)
                            time.sleep(0.35)
                        run_id = json.loads(body["messages"][-1]["content"])["runId"]
                        if test.cancel_mode:
                            self.reply(chat_call("usap_hub", {"action": "cancel", "runId": run_id}))
                        else:
                            self.reply(chat_call("usap_hub", {"action": "status", "runId": run_id}))
                    elif test.step == 3:
                        test.final_snapshot = json.loads(body["messages"][-1]["content"])
                        test.release.set()
                        run_id = test.final_snapshot["runId"]
                        if test.cancel_mode:
                            self.reply(chat_call("usap_hub", {"action": "wait", "runId": run_id, "timeout_s": 30}))
                        else:
                            self.reply(chat_call("usap_hub", {"action": "wait", "runId": run_id, "timeout_s": 30}))
                    elif test.step == 4:
                        test.completed_snapshot = json.loads(body["messages"][-1]["content"])
                        self.reply(chat_done("all done"))
                    else:
                        self.reply(chat_done("ok"))
                    return

                prompt_text = json.dumps(body)
                hold = "NOHOLD" not in prompt_text
                if self.path.endswith("/messages"):
                    self.hold_worker("anthropic", anthropic_done("ok-anthropic"), hold=hold)
                elif self.path.endswith("/responses"):
                    self.hold_worker("openai", openai_done("ok-openai"), hold=hold)
                elif ":streamGenerateContent" in self.path:
                    self.hold_worker("gemini", gemini_done("ok-gemini"), hold=hold)
                elif self.path.startswith("/prov-a/"):
                    if test.fail_prov_a:
                        test.prov_a_seen.set()
                        self.reply(json.dumps({"error": {"message": "rate limit quota exceeded"}}).encode(), status=429, ctype="application/json")
                        return
                    self.hold_worker("prov-a", chat_done("ok-a"), hold=hold)
                elif self.path.startswith("/prov-b/"):
                    test.prov_b_seen.set()
                    self.hold_worker("prov-b", chat_done("ok-b"), hold=hold)
                else:
                    self.send_error(404, self.path)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_port
        self.base = f"http://127.0.0.1:{self.port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.server_close)

    def run_gauss(self, *extra: str, config_obj: dict | None = None, extra_env: dict | None = None) -> dict:
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(self.home),
            "ANTHROPIC_API_KEY": "test-a",
            "OPENAI_API_KEY": "test-o",
            "GEMINI_API_KEY": "test-g",
            "GAUSS_NO_UPDATE_CHECK": "1",
            "GAUSS_MAX_RETRIES": "0",
        }
        if extra_env:
            env.update(extra_env)
        if config_obj is not None:
            cfg_dir = self.tmp / "cfg"
            cfg_dir.mkdir(exist_ok=True)
            (cfg_dir / "config.json").write_text(json.dumps(config_obj))
            env["GAUSS_CONFIG_DIR"] = str(cfg_dir)
        else:
            env["GAUSS_CONFIG_DIR"] = str(self.tmp / "no-cfg")
        cmd = [
            str(BIN),
            "--provider", "openai-chat",
            "--model", "parent-model",
            "--base-url", f"{self.base}/parent",
            "--api-key", "test-parent",
            "--no-persist",
            "--json",
            "-C", str(self.work),
            *extra,
            "-p", "run subagents",
        ]
        proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=45)
        self.assertEqual(proc.returncode, 0, (proc.stdout, proc.stderr))
        return json.loads(proc.stdout)

    def test_per_provider_buckets_do_not_queue_across_providers(self) -> None:
        self.tasks = [
            *[{"label": f"a-{i}", "task": "hold", "provider": "anthropic", "model": "m-a", "baseUrl": self.base} for i in range(4)],
            *[{"label": f"o-{i}", "task": "hold", "provider": "openai", "model": "m-o", "baseUrl": self.base} for i in range(3)],
            *[{"label": f"g-{i}", "task": "hold", "provider": "gemini", "model": "m-g", "baseUrl": self.base} for i in range(3)],
        ]
        self.target_concurrent = 6
        self.run_gauss("--max-workers", "2")
        self.assertTrue(self.reached.is_set(), f"never reached 6 concurrent workers: peaks={self.peak}, total={self.peak_total}")
        self.assertEqual(self.peak, {"anthropic": 2, "openai": 2, "gemini": 2})
        self.assertEqual(self.peak_total, 6)
        by_status = {}
        for w in self.final_snapshot["workers"]:
            key = (w["provider"], w["status"])
            by_status[key] = by_status.get(key, 0) + 1
        self.assertEqual(by_status.get(("anthropic", "running")), 2, by_status)
        self.assertEqual(by_status.get(("anthropic", "queued")), 2, by_status)
        self.assertEqual(by_status.get(("openai", "running")), 2, by_status)
        self.assertEqual(by_status.get(("openai", "queued")), 1, by_status)
        self.assertEqual(by_status.get(("gemini", "running")), 2, by_status)
        self.assertEqual(by_status.get(("gemini", "queued")), 1, by_status)
        self.assertEqual(self.completed_snapshot["state"], "completed")
        self.assertEqual(sum(w["status"] == "completed" for w in self.completed_snapshot["workers"]), 10)

    def test_default_eight_per_provider_runs_twenty_four_across_three_providers(self) -> None:
        self.tasks = [
            *[{"label": f"a-{i}", "task": "hold", "provider": "anthropic", "model": "m-a", "baseUrl": self.base} for i in range(10)],
            *[{"label": f"o-{i}", "task": "hold", "provider": "openai", "model": "m-o", "baseUrl": self.base} for i in range(8)],
            *[{"label": f"g-{i}", "task": "hold", "provider": "gemini", "model": "m-g", "baseUrl": self.base} for i in range(8)],
        ]
        self.target_concurrent = 24
        self.run_gauss()
        self.assertTrue(self.reached.is_set(), f"never reached 24 concurrent workers: peaks={self.peak}, total={self.peak_total}")
        self.assertEqual(self.peak, {"anthropic": 8, "openai": 8, "gemini": 8})
        self.assertEqual(self.peak_total, 24)
        by_status = {}
        for w in self.final_snapshot["workers"]:
            key = (w["provider"], w["status"])
            by_status[key] = by_status.get(key, 0) + 1
        self.assertEqual(by_status.get(("anthropic", "running")), 8, by_status)
        self.assertEqual(by_status.get(("anthropic", "queued")), 2, by_status)
        self.assertEqual(by_status.get(("openai", "running")), 8, by_status)
        self.assertEqual(by_status.get(("gemini", "running")), 8, by_status)
        self.assertEqual(self.completed_snapshot["state"], "completed")
        self.assertEqual(sum(w["status"] == "completed" for w in self.completed_snapshot["workers"]), 26)

    def test_openai_chat_distinct_base_urls_get_separate_buckets(self) -> None:
        self.tasks = [
            *[{"label": f"pa-{i}", "task": "hold", "provider": "openai-chat", "model": "m-a", "baseUrl": f"{self.base}/prov-a"} for i in range(3)],
            *[{"label": f"pb-{i}", "task": "hold", "provider": "openai-chat", "model": "m-b", "baseUrl": f"{self.base}/prov-b"} for i in range(2)],
        ]
        self.target_concurrent = 4
        self.run_gauss("--max-workers", "2")
        self.assertTrue(self.reached.is_set(), f"never reached 4 concurrent workers: peaks={self.peak}, total={self.peak_total}")
        self.assertEqual(self.peak, {"prov-a": 2, "prov-b": 2})
        self.assertEqual(self.peak_total, 4)
        self.assertEqual(self.completed_snapshot["state"], "completed")
        self.assertEqual(sum(w["status"] == "completed" for w in self.completed_snapshot["workers"]), 5)

    def test_cross_provider_failover_respects_destination_provider_limit(self) -> None:
        self.fail_prov_a = True
        cfg = {
            "workers": {
                "failover": [
                    {"provider": "openai-chat", "model": "m-a", "baseUrl": f"{self.base}/prov-a"},
                    {"provider": "openai-chat", "model": "m-b", "baseUrl": f"{self.base}/prov-b"},
                ]
            }
        }
        self.tasks = [
            {"label": "b-occupier", "task": "hold", "provider": "openai-chat", "model": "m-b", "baseUrl": f"{self.base}/prov-b"},
            {"label": "a-fails-to-b", "task": "hold", "kind": "failover"},
        ]
        self.run_gauss("--max-workers", "1", config_obj=cfg)
        self.assertEqual(self.peak.get("prov-b"), 1, f"failover bypassed prov-b --max-workers=1 cap: peaks={self.peak}")
        statuses = {w["label"]: w["status"] for w in self.final_snapshot["workers"]}
        self.assertEqual(statuses.get("b-occupier"), "running", statuses)
        self.assertEqual(statuses.get("a-fails-to-b"), "queued", statuses)
        self.assertEqual(self.completed_snapshot["state"], "completed")
        self.assertEqual(sum(w["status"] == "completed" for w in self.completed_snapshot["workers"]), 2)

    def test_cancel_while_queued_across_providers_and_cross_provider_dag(self) -> None:
        self.cancel_mode = True
        self.tasks = [
            *[{"label": f"a-{i}", "task": "hold", "provider": "anthropic", "model": "m-a", "baseUrl": self.base} for i in range(3)],
            *[{"label": f"o-{i}", "task": "hold", "provider": "openai", "model": "m-o", "baseUrl": self.base} for i in range(3)],
        ]
        self.target_concurrent = 2
        self.run_gauss("--max-workers", "1")
        self.assertEqual(self.completed_snapshot["state"], "cancelled")
        self.assertTrue(all(w["status"] == "cancelled" for w in self.completed_snapshot["workers"]), self.completed_snapshot)

    def test_dag_transition_across_different_providers(self) -> None:
        self.tasks = [
            {"label": "wave0-a", "task": "NOHOLD step 1", "provider": "anthropic", "model": "m-a", "baseUrl": self.base},
            {"label": "wave1-o", "task": "NOHOLD step 2", "provider": "openai", "model": "m-o", "baseUrl": self.base, "dependsOn": ["wave0-a"]},
        ]
        self.target_concurrent = 0
        self.run_gauss("--max-workers", "1")
        self.assertEqual(self.completed_snapshot["state"], "completed")
        self.assertEqual(sum(w["status"] == "completed" for w in self.completed_snapshot["workers"]), 2)


    def test_queued_failover_expires_without_new_messages_and_cascades_dag(self) -> None:
        # b-occupier holds prov-b while a-fails-to-b fails over into prov-b and sits queued.
        # With GAUSS_WORKER_LIMIT_MS=1800, a-fails-to-b must expire while queued (no incoming messages)
        # and cascade cancellation to dependent-c BEFORE b-occupier is released.
        self.fail_prov_a = True
        self.fail_wait = 2.4
        cfg = {
            "workers": {
                "failover": [
                    {"provider": "openai-chat", "model": "m-a", "baseUrl": f"{self.base}/prov-a"},
                    {"provider": "openai-chat", "model": "m-b", "baseUrl": f"{self.base}/prov-b"},
                ]
            }
        }
        self.tasks = [
            {"label": "b-occupier", "task": "hold", "provider": "openai-chat", "model": "m-b", "baseUrl": f"{self.base}/prov-b"},
            {"label": "a-fails-to-b", "task": "hold", "kind": "failover"},
            {"label": "dependent-c", "task": "NOHOLD after failover", "provider": "openai", "model": "m-o", "baseUrl": self.base, "dependsOn": ["a-fails-to-b"]},
        ]
        self.run_gauss("--max-workers", "1", config_obj=cfg, extra_env={"GAUSS_WORKER_LIMIT_MS": "1800"})
        statuses = {w["label"]: w["status"] for w in self.final_snapshot["workers"]}
        self.assertEqual(statuses.get("a-fails-to-b"), "failed", self.final_snapshot)
        self.assertEqual(statuses.get("dependent-c"), "cancelled", self.final_snapshot)
        self.assertEqual(self.completed_snapshot["state"], "failed")


if __name__ == "__main__":
    unittest.main(verbosity=2)
