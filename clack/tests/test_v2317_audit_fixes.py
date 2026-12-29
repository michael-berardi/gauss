#!/usr/bin/env python3
"""End-to-end regressions for Gauss v2.3.17 (G1-G5, F1-F3)."""
import argparse
import http.server
import json
import os
import shutil
import struct
import subprocess
import tempfile
import threading
import time
import unittest
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BIN = str(ROOT / "clack" / ".clack-out" / "gauss")


def make_png(path: Path, width: int, height: int):
    """Write a valid RGB PNG of width x height (fast solid/stripe pattern)."""
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    # Build minimal scanlines with alternating rows so it compresses fast yet decodes cleanly in sips/ImageMagick.
    row_a = b"\x00" + (b"\x20\x60\xa0" * width)
    row_b = b"\x00" + (b"\xd0\x40\x30" * width)
    comp = zlib.compressobj(level=1)
    parts = []
    for y in range(height):
        parts.append(comp.compress(row_a if (y & 1) == 0 else row_b))
    parts.append(comp.flush())
    idat = b"".join(parts)
    data = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")
    path.write_bytes(data)


def start_mock_anthropic(responses):
    seen = []

    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            n = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(n).decode("utf-8"))
            seen.append(body)
            turns_done = sum(1 for m in body.get("messages", []) if m.get("role") == "assistant")
            idx = min(turns_done, len(responses) - 1)
            resp = responses[idx]
            payload = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, seen


def clean_env(home: Path):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("GAUSS_", "ULTRATERM_"))}
    env["HOME"] = str(home)
    env["GAUSS_CONFIG_DIR"] = str(home / "cfg")
    env["GAUSS_CACHE_DIR"] = str(home / "cache")
    env["GAUSS_DATA_DIR"] = str(home / "data")
    env["ANTHROPIC_API_KEY"] = "test-key"
    return env


class TestV2317AuditFixes(unittest.TestCase):
    def setUp(self):
        self.td = Path(tempfile.mkdtemp(prefix="gauss-v2317-"))
        self.addCleanup(shutil.rmtree, self.td, True)

    def test_g1_view_image_auto_shrinks_tall_screenshot(self):
        tall = self.td / "tall.png"
        # 200x8400 exceeds MOST_SIDE (8000) but is a real decodable PNG.
        make_png(tall, 200, 8400)
        responses = [
            {
                "id": "m1", "type": "message", "role": "assistant", "stop_reason": "tool_use",
                "usage": {"input_tokens": 10, "output_tokens": 10},
                "content": [{"type": "tool_use", "id": "t1", "name": "view_image", "input": {"path": str(tall)}}],
            },
            {
                "id": "m2", "type": "message", "role": "assistant", "stop_reason": "end_turn",
                "usage": {"input_tokens": 10, "output_tokens": 5},
                "content": [{"type": "text", "text": "viewed ok"}],
            },
        ]
        srv, seen = start_mock_anthropic(responses)
        self.addCleanup(lambda: (srv.shutdown(), srv.server_close()))
        env = clean_env(self.td)
        res = subprocess.run(
            [BIN, "--no-persist", "--json", "--provider", "anthropic", "--model", "test-model",
             "--base-url", f"http://127.0.0.1:{srv.server_address[1]}",
             "--prompt", "open the image"],
            cwd=str(self.td), env=env, capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
        self.assertGreaterEqual(len(seen), 2)
        # Check the tool_result sent back to the model was NOT an error and included an image block!
        last_user = seen[-1]["messages"][-1]
        tr = [b for b in last_user["content"] if b.get("type") == "tool_result"][0]
        self.assertFalse(tr.get("is_error", False), f"expected auto-resize to succeed: {tr}")
        content_blocks = tr["content"]
        self.assertTrue(any(b.get("type") == "image" for b in content_blocks), f"missing image block: {content_blocks}")
        txt = " ".join(b.get("text", "") for b in content_blocks if b.get("type") == "text")
        self.assertIn("auto-resized", txt)

    def test_f3_prompt_and_f1_f2_bash_hints(self):
        responses = [
            {
                "id": "m1", "type": "message", "role": "assistant", "stop_reason": "tool_use",
                "usage": {"input_tokens": 10, "output_tokens": 10},
                "content": [{
                    "type": "tool_use", "id": "t1", "name": "bash",
                    "input": {"command": "clack -e 'println!(1)' && echo \"$(python3 -Ic 'print(2)')\""},
                }],
            },
            {
                "id": "m2", "type": "message", "role": "assistant", "stop_reason": "end_turn",
                "usage": {"input_tokens": 10, "output_tokens": 5},
                "content": [{"type": "text", "text": "done"}],
            },
        ]
        srv, seen = start_mock_anthropic(responses)
        self.addCleanup(lambda: (srv.shutdown(), srv.server_close()))
        env = clean_env(self.td)
        res = subprocess.run(
            [BIN, "--no-persist", "--json", "--provider", "anthropic", "--model", "test-model",
             "--base-url", f"http://127.0.0.1:{srv.server_address[1]}",
             "--prompt", "check clack"],
            cwd=str(self.td), env=env, capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
        sys_txt = seen[0].get("system", "")
        if isinstance(sys_txt, list):
            sys_txt = " ".join(b.get("text", "") for b in sys_txt)
        self.assertIn("multiline/quotes", sys_txt)
        self.assertIn("replace_once", sys_txt)
        # F2: mixed clack -e + inline python3 -Ic STILL gets the Clack hint!
        tr = [b for b in seen[-1]["messages"][-1]["content"] if b.get("type") == "tool_result"][0]
        out_txt = tr["content"] if isinstance(tr["content"], str) else " ".join(b.get("text", "") for b in tr["content"])
        self.assertIn("[hint]", out_txt)
        self.assertIn("clack -e", out_txt)

    def test_g3_usap_hub_cancel_single_worker(self):
        # Two workers: 'slow' sleeps on mock API until halted; 'fast' finishes immediately.
        # Parent cancels ONLY 'slow' via usap_hub(cancel, runId, worker='slow') and checks 'fast' stays completed.
        gate = threading.Event()

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                n = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(n).decode("utf-8"))
                raw = json.dumps(body)
                if "Worker label: slow" in raw:
                    # Wait briefly until cancelled
                    gate.wait(8.0)
                    resp = {"id": "ws", "type": "message", "role": "assistant", "stop_reason": "end_turn",
                            "usage": {"input_tokens": 5, "output_tokens": 5},
                            "content": [{"type": "text", "text": "slow done"}]}
                elif "Worker label: fast" in raw:
                    resp = {"id": "wf", "type": "message", "role": "assistant", "stop_reason": "end_turn",
                            "usage": {"input_tokens": 5, "output_tokens": 5},
                            "content": [{"type": "text", "text": "fast done"}]}
                else:
                    # Parent turns indexed by completed assistant turns (robust against stream fallback)
                    turn = sum(1 for m in body.get("messages", []) if m.get("role") == "assistant") + 1
                    if turn == 1:
                        resp = {"id": "p1", "type": "message", "role": "assistant", "stop_reason": "tool_use",
                                "usage": {"input_tokens": 5, "output_tokens": 5},
                                "content": [{"type": "tool_use", "id": "u1", "name": "usap_subagents", "input": {
                                    "goal": "single worker cancel test",
                                    "background": True,
                                    "tasks": [
                                        {"label": "fast", "task": "finish immediately"},
                                        {"label": "slow", "task": "wait for cancel"},
                                    ],
                                }}]}
                    elif turn == 2:
                        # Extract runId from previous tool_result
                        tr_txt = json.dumps(body["messages"][-1])
                        import re
                        m = re.search(r'usap-\d+', tr_txt)
                        H.run_id = m.group(0)
                        resp = {"id": "p2", "type": "message", "role": "assistant", "stop_reason": "tool_use",
                                "usage": {"input_tokens": 5, "output_tokens": 5},
                                "content": [{"type": "tool_use", "id": "u2", "name": "usap_hub", "input": {
                                    "action": "cancel", "runId": H.run_id, "worker": "slow",
                                }}]}
                    elif turn == 3:
                        H.cancel_result = json.dumps(body["messages"][-1])
                        resp = {"id": "p3", "type": "message", "role": "assistant", "stop_reason": "tool_use",
                                "usage": {"input_tokens": 5, "output_tokens": 5},
                                "content": [{"type": "tool_use", "id": "u3", "name": "usap_hub", "input": {
                                    "action": "wait", "runId": H.run_id, "timeout_s": 10,
                                }}]}
                    else:
                        H.wait_result = json.dumps(body["messages"][-1])
                        resp = {"id": "p4", "type": "message", "role": "assistant", "stop_reason": "end_turn",
                                "usage": {"input_tokens": 5, "output_tokens": 5},
                                "content": [{"type": "text", "text": "all checked"}]}
                payload = json.dumps(resp).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        H.turn = 0
        H.run_id = ""
        H.cancel_result = ""
        H.wait_result = ""
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (gate.set(), srv.shutdown(), srv.server_close()))

        env = clean_env(self.td)
        res = subprocess.run(
            [BIN, "--no-persist", "--json", "--provider", "anthropic", "--model", "test-model",
             "--base-url", f"http://127.0.0.1:{srv.server_address[1]}",
             "--prompt", "run two workers and cancel slow"],
            cwd=str(self.td), env=env, capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
        self.assertNotIn("cancel does not support worker", H.cancel_result)
        tr_msg = json.loads(H.wait_result)
        run_obj = json.loads(tr_msg["content"][0]["content"])
        by_lbl = {w["label"]: w for w in run_obj["workers"]}
        self.assertEqual(run_obj["state"], "completed", f"single-worker cancel must not mark whole run cancelled: {run_obj}")
        self.assertEqual(by_lbl["fast"]["status"], "completed")
        self.assertEqual(by_lbl["fast"]["output"], "fast done")
        self.assertEqual(by_lbl["slow"]["status"], "cancelled")

    def test_g2_over_50_view_image_calls_in_one_turn(self):
        img = self.td / "tiny.png"
        make_png(img, 4, 4)
        # 55 view_image calls across 1 turn (batched in one tool_use turn)
        calls = [{"type": "tool_use", "id": f"t{i}", "name": "view_image", "input": {"path": str(img)}} for i in range(55)]
        responses = [
            {"id": "m1", "type": "message", "role": "assistant", "stop_reason": "tool_use",
             "usage": {"input_tokens": 10, "output_tokens": 10}, "content": calls},
            {"id": "m2", "type": "message", "role": "assistant", "stop_reason": "end_turn",
             "usage": {"input_tokens": 10, "output_tokens": 5}, "content": [{"type": "text", "text": "all 55 ok"}]},
        ]
        srv, seen = start_mock_anthropic(responses)
        self.addCleanup(lambda: (srv.shutdown(), srv.server_close()))
        env = clean_env(self.td)
        res = subprocess.run(
            [BIN, "--no-persist", "--json", "--provider", "anthropic", "--model", "test-model",
             "--base-url", f"http://127.0.0.1:{srv.server_address[1]}",
             "--prompt", "open 55 images"],
            cwd=str(self.td), env=env, capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
        results = [b for b in seen[-1]["messages"][-1]["content"] if b.get("type") == "tool_result"]
        self.assertEqual(len(results), 55)
        errs = [b for b in results if b.get("is_error")]
        self.assertEqual(errs, [], f"unexpected 50-image refusal: {errs[:2]}")

    def test_g4_install_sh_writes_installed_version_marker(self):
        # Verify scripts/install.sh contains atomic installed-version marker write.
        txt = (ROOT / "scripts" / "install.sh").read_text()
        self.assertIn("installed-version", txt)
        self.assertIn("GAUSS_CACHE_DIR", txt)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", default=BIN)
    args, rest = ap.parse_known_args()
    BIN = os.path.abspath(args.bin)
    unittest.main(argv=[__file__] + rest)
