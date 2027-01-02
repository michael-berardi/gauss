#!/usr/bin/env python3
"""End-to-end regression tests for Gauss 2.3.14 audit fixes (G3 SSE Retry-After, U2 ~/ & /** & symlink traversal, U3 cross-session claims/racing/fail-closed, U4 BLOCK verdict, U5 zero-tool refusal)."""
import argparse
import http.server
import json
import os
import queue
import socketserver
import subprocess
import tempfile
import threading
import time
from pathlib import Path


def run_gauss(bin_path, args, env, cwd=None, timeout=30):
    return subprocess.run(
        [str(bin_path), *args],
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def make_env(home_dir, extra=None):
    env = {
        k: v for k, v in os.environ.items()
        if not k.startswith("GAUSS_") and not k.startswith("ULTRATERM_")
    }
    env["HOME"] = str(home_dir)
    env["ANTHROPIC_API_KEY"] = "test-key"
    env["OPENAI_API_KEY"] = "test-key"
    if extra:
        env.update(extra)
    return env


class RpcClient:
    def __init__(self, bin_path, args, env, cwd):
        self.proc = subprocess.Popen(
            [str(bin_path), *args],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, bufsize=1, env=env, cwd=cwd,
        )
        self.q = queue.Queue()
        self.err_chunks = []
        threading.Thread(target=self._pump_out, daemon=True).start()
        threading.Thread(target=self._pump_err, daemon=True).start()

    def _pump_out(self):
        for line in self.proc.stdout:
            self.q.put(line)
        self.q.put(None)

    def _pump_err(self):
        for line in self.proc.stderr:
            self.err_chunks.append(line)

    def call(self, req_id, method, params=None, timeout=20):
        msg = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            msg["params"] = params
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()
        deadline = time.time() + timeout
        while True:
            rem = max(0.05, deadline - time.time())
            try:
                line = self.q.get(timeout=rem)
            except queue.Empty:
                raise AssertionError(f"rpc timeout on {method}; stderr={''.join(self.err_chunks)[-1000:]}")
            if line is None:
                raise AssertionError(f"rpc closed early on {method}; stderr={''.join(self.err_chunks)[-1000:]}")
            obj = json.loads(line)
            if obj.get("id") == req_id and "method" not in obj:
                return obj

    def close(self, expect_graceful=False):
        if self.proc.poll() is None:
            try:
                self.call(999, "shutdown", timeout=10)
            except Exception:
                if expect_graceful:
                    raise
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                if expect_graceful:
                    self.proc.kill()
                    self.proc.wait(timeout=5)
                    raise AssertionError(f"RPC server did not exit gracefully on shutdown; stderr={''.join(self.err_chunks)[-500:]}")
        if self.proc.poll() is None:
            self.proc.kill()
        rc = self.proc.wait(timeout=10)
        if expect_graceful:
            assert rc == 0, f"expected graceful rc=0 on shutdown, got {rc}; stderr={''.join(self.err_chunks)[-500:]}"


def test_g3_sse_header_only_retry_after(bin_path):
    """SSE 429 with header-only Retry-After: 90 emits workerFailed.until ~90s ahead (not 0 / 600s)."""
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0") or "0")
            if length:
                self.rfile.read(length)
            self.send_response(429)
            self.send_header("Content-Type", "application/json")
            self.send_header("Retry-After", "90")
            body = b'{"error":{"message":"slow down"}}'
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, fmt, *args):
            pass

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        home = tmp_path / "home"
        home.mkdir()
        server = socketserver.TCPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            env = make_env(home, {"GAUSS_WORKER": "1", "GAUSS_RETRY_MS": "50"})
            t0_ms = int(time.time() * 1000)
            r = run_gauss(
                bin_path,
                ["--json", "--no-persist", "--provider", "anthropic", "--model", "mock-m",
                 "--base-url", f"http://127.0.0.1:{port}", "--prompt", "hi"],
                env=env, cwd=tmp, timeout=25,
            )
            found = None
            for line in (r.stdout + "\n" + r.stderr).splitlines():
                line = line.strip()
                if not line.startswith("{"):
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                if obj.get("workerFailed"):
                    found = obj
                    break
            assert found is not None, f"expected workerFailed JSON, got rc={r.returncode} stdout={r.stdout!r} stderr={r.stderr!r}"
            until_ms = int(found.get("until", 0) or 0)
            delta_s = (until_ms - t0_ms) / 1000.0
            assert 70.0 <= delta_s <= 115.0, f"expected ~90s Retry-After cooldown, got delta_s={delta_s:.1f} obj={found}"
        finally:
            server.shutdown()
            server.server_close()


def test_u2_u3_u4_u5_deterministic(bin_path):
    """Deterministic barrier-based tests for U2 (~/, /**, symlink/..), U3 (cross-session lock, racing, fail-closed), U4 (BLOCK), U5 (refusal)."""
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        home = tmp_path / "home"
        home.mkdir()
        repo_a = home / "dev" / "repo-a"
        repo_b = home / "dev" / "repo-b"
        other = home / "dev" / "other" / "sub"
        (repo_a / "src").mkdir(parents=True)
        (repo_b / "src").mkdir(parents=True)
        other.mkdir(parents=True)
        # Symlink /repo-a/link -> /other/sub so /repo-a/link/../target resolves physically to /other/target!
        os.symlink(str(other), str(repo_a / "link"))
        claims_dir = tmp_path / "claims"
        ready_flag = tmp_path / "worker.ready"
        release_flag = tmp_path / "worker.release"

        def make_sse(events):
            return "".join(f"data: {json.dumps(e)}\n\n" for e in events).encode()

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0") or "0")
                req = json.loads(self.rfile.read(length).decode("utf-8", "replace"))
                msgs = req.get("messages", [])
                model = req.get("model", "")
                last_tool_res = None
                for m in msgs:
                    if m.get("role") == "user" and isinstance(m.get("content"), list):
                        for b in m["content"]:
                            if b.get("type") == "tool_result":
                                last_tool_res = b.get("content", "")

                if model == "worker-barrier":
                    if last_tool_res is None:
                        cmd = f"touch '{ready_flag}'; i=0; while [ ! -f '{release_flag}' ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done; echo done"
                        self._send_tool("tb", "bash", {"command": cmd})
                    else:
                        self._send_text("barrier worker completed")
                    return

                if model == "worker-fast":
                    self._send_text("fast ok")
                    return

                if model == "worker-block":
                    self._send_text("**BLOCK** — `abc123` has two P1 release blockers.")
                    return

                if model == "worker-refuse":
                    self._send_text("I can’t conduct the requested vulnerability discovery or live access-control probes; no files were inspected or modified.")
                    return

                if model == "parent-p1":
                    if last_tool_res is None:
                        self._send_tool("t1", "usap_subagents", {
                            "goal": "edit repo-a",
                            "background": True,
                            "tasks": [{
                                "label": "w-a",
                                "provider": "anthropic",
                                "model": "worker-barrier",
                                "ownedPaths": ["~/dev/repo-a/**"],
                                "task": "hold repo-a",
                            }],
                        })
                    else:
                        self._send_text("RESULT:" + last_tool_res)
                    return

                if model == "parent-p2-conflict":
                    if last_tool_res is None:
                        self._send_tool("t2", "usap_subagents", {
                            "goal": "edit repo-a child",
                            "background": True,
                            "tasks": [{
                                "label": "w-a-child",
                                "provider": "anthropic",
                                "model": "worker-fast",
                                "ownedPaths": [str(repo_a / "src")],
                                "task": "touch repo-a/src",
                            }],
                        })
                    else:
                        self._send_text("RESULT:" + last_tool_res)
                    return

                if model == "parent-p3-sibling":
                    if last_tool_res is None:
                        self._send_tool("t3", "usap_subagents", {
                            "goal": "edit repo-b",
                            "background": True,
                            "tasks": [{
                                "label": "w-b",
                                "provider": "anthropic",
                                "model": "worker-fast",
                                "ownedPaths": ["~/dev/repo-b/**"],
                                "task": "touch repo-b",
                            }],
                        })
                    else:
                        self._send_text("RESULT:" + last_tool_res)
                    return

                if model == "parent-symlink-conflict":
                    if last_tool_res is None:
                        # Worker A owns /repo-a/link/../target (physically /other/target); Worker B owns /other/target -> MUST conflict!
                        self._send_tool("ts", "usap_subagents", {
                            "goal": "symlink overlap",
                            "background": True,
                            "tasks": [
                                {"label": "wa", "provider": "anthropic", "model": "worker-fast", "ownedPaths": [str(repo_a / "link" / ".." / "target")], "task": "a"},
                                {"label": "wb", "provider": "anthropic", "model": "worker-fast", "ownedPaths": [str(home / "dev" / "other" / "target")], "task": "b"},
                            ],
                        })
                    else:
                        self._send_text("RESULT:" + last_tool_res)
                    return

                if model == "parent-verdicts":
                    if last_tool_res is None:
                        self._send_tool("tv", "usap_subagents", {
                            "goal": "check verdicts",
                            "background": False,
                            "tasks": [
                                {"label": "rev-block", "provider": "anthropic", "model": "worker-block", "task": "review"},
                                {"label": "sec-refuse", "provider": "anthropic", "model": "worker-refuse", "task": "probe"},
                            ],
                        })
                    else:
                        self._send_text("RESULT:" + last_tool_res)
                    return

                self._send_text("ok")

            def _send_tool(self, tid, name, inp):
                payload = make_sse([
                    {"type": "message_start", "message": {"usage": {"input_tokens": 10}}},
                    {"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": tid, "name": name, "input": {}}},
                    {"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": json.dumps(inp)}},
                    {"type": "content_block_stop", "index": 0},
                    {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 10}},
                    {"type": "message_stop"},
                ])
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def _send_text(self, txt):
                payload = make_sse([
                    {"type": "message_start", "message": {"usage": {"input_tokens": 10}}},
                    {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
                    {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": txt}},
                    {"type": "content_block_stop", "index": 0},
                    {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 10}},
                    {"type": "message_stop"},
                ])
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, fmt, *args):
                pass

        server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            env = make_env(home, {"GAUSS_USAP_CLAIMS_DIR": str(claims_dir)})

            # 1. U2 symlink traversal conflict check
            s_sym = tmp_path / "sym" / "t.json"
            s_sym.parent.mkdir(parents=True)
            rsym = run_gauss(bin_path, ["--print", "--provider", "anthropic", "--model", "parent-symlink-conflict",
                                        "--base-url", f"http://127.0.0.1:{port}", "--session", str(s_sym), "--prompt", "go"], env=env, cwd=tmp)
            assert rsym.returncode == 0, rsym.stderr
            assert "overlap" in rsym.stdout.lower(), f"U2 symlink traversal failed to conflict: {rsym.stdout}"

            # 2. U4 BLOCK verdict + U5 zero-tool refusal end-to-end
            s_verd = tmp_path / "verd" / "t.json"
            s_verd.parent.mkdir(parents=True)
            rverd = run_gauss(bin_path, ["--print", "--provider", "anthropic", "--model", "parent-verdicts",
                                         "--base-url", f"http://127.0.0.1:{port}", "--session", str(s_verd), "--prompt", "go"], env=env, cwd=tmp)
            assert rverd.returncode == 0, rverd.stderr
            v_json = json.loads(rverd.stdout.split("RESULT:", 1)[1].strip())
            by_lbl = {w["label"]: w for w in v_json["workers"]}
            assert by_lbl["rev-block"].get("verdict") == "BLOCKED", by_lbl["rev-block"]
            assert by_lbl["sec-refuse"].get("verdict") == "BLOCKED" and by_lbl["sec-refuse"].get("declined") is True, by_lbl["sec-refuse"]

            # 3. U3 deterministic cross-session claim + sibling + post-drain release
            s1 = tmp_path / "s1" / "t.json"
            s1.parent.mkdir(parents=True)
            p1 = RpcClient(bin_path, ["--rpc", "--provider", "anthropic", "--model", "parent-p1",
                                      "--base-url", f"http://127.0.0.1:{port}", "--session", str(s1)], env=env, cwd=tmp)
            try:
                reply = p1.call(1, "prompt", {"text": "go"})
                rtxt = json.dumps(reply)
                assert "RESULT:" in rtxt and "/~/" not in rtxt and "/**" not in rtxt, rtxt
                assert str(repo_a.resolve()) in rtxt, rtxt

                # Wait deterministically until barrier worker is running
                deadline = time.time() + 10
                while not ready_flag.exists() and time.time() < deadline:
                    time.sleep(0.05)
                assert ready_flag.exists(), "barrier worker did not reach ready_flag"

                # Overlapping child from parent 2 MUST fail closed
                s2 = tmp_path / "s2" / "t.json"
                s2.parent.mkdir(parents=True)
                r2 = run_gauss(bin_path, ["--print", "--provider", "anthropic", "--model", "parent-p2-conflict",
                                          "--base-url", f"http://127.0.0.1:{port}", "--session", str(s2), "--prompt", "go"], env=env, cwd=tmp)
                assert r2.returncode == 0 and "overlaps with active run" in r2.stdout, r2.stdout

                # Sibling repo-b from parent 3 MUST succeed
                s3 = tmp_path / "s3" / "t.json"
                s3.parent.mkdir(parents=True)
                r3 = run_gauss(bin_path, ["--print", "--provider", "anthropic", "--model", "parent-p3-sibling",
                                          "--base-url", f"http://127.0.0.1:{port}", "--session", str(s3), "--prompt", "go"], env=env, cwd=tmp)
                assert r3.returncode == 0 and "\"runId\"" in r3.stdout and "overlaps" not in r3.stdout, r3.stdout

                # Release barrier worker and prove orderly shutdown releases claim (rc=0, no kill)
                release_flag.write_text("go")
                p1.close(expect_graceful=True)
            finally:
                release_flag.write_text("go")
                p1.close()

            # After p1 drained and exited, parent 2 on fresh session MUST actually dispatch (runId present!)
            s2_after = tmp_path / "s2_after" / "t.json"
            s2_after.parent.mkdir(parents=True)
            r2_ok = run_gauss(bin_path, ["--print", "--provider", "anthropic", "--model", "parent-p2-conflict",
                                         "--base-url", f"http://127.0.0.1:{port}", "--session", str(s2_after), "--prompt", "go"], env=env, cwd=tmp)
            assert r2_ok.returncode == 0, r2_ok.stderr
            assert "\"runId\"" in r2_ok.stdout and "overlaps" not in r2_ok.stdout, r2_ok.stdout

            # 4. Concurrent cross-session race on the same path: two parents launch simultaneously -> at most 1 succeeds (or second fails with overlap)
            # Use two barrier parents racing on repo-a!
            ready_flag.unlink(missing_ok=True)
            release_flag.unlink(missing_ok=True)
            race_results = []
            race_errors = []
            start_barrier = threading.Barrier(2)
            done_barrier = threading.Barrier(2)
            def racer(idx):
                sr = tmp_path / f"race_{idx}" / "t.json"
                sr.parent.mkdir(parents=True, exist_ok=True)
                pc = RpcClient(bin_path, ["--rpc", "--provider", "anthropic", "--model", "parent-p1",
                                          "--base-url", f"http://127.0.0.1:{port}", "--session", str(sr)], env=env, cwd=tmp)
                try:
                    start_barrier.wait(timeout=10)
                    rep = pc.call(1, "prompt", {"text": "go"})
                    race_results.append((idx, rep.get('result', {}).get('text', '')))
                    done_barrier.wait(timeout=15)
                except BaseException as exc:
                    race_errors.append((idx, repr(exc)))
                finally:
                    try:
                        release_flag.write_text("go")
                    except BaseException as exc:
                        race_errors.append((idx, repr(exc)))
                    try:
                        pc.close(expect_graceful=True)
                    except BaseException as exc:
                        race_errors.append((idx, repr(exc)))
            th1 = threading.Thread(target=racer, args=(1,))
            th2 = threading.Thread(target=racer, args=(2,))
            th1.start()
            th2.start()
            th1.join(timeout=25)
            th2.join(timeout=25)
            assert not th1.is_alive() and not th2.is_alive(), "racer thread hung"
            assert not race_errors, f"racer thread errors: {race_errors}"
            assert len(race_results) == 2, race_results
            wins = [r for _, r in race_results if "\"runId\"" in r]
            blocked = [r for _, r in race_results if "overlaps with active run" in r]
            assert len(wins) == 1 and len(blocked) == 1, f"expected 1 winner + 1 overlap rejection, got wins={len(wins)} blocked={len(blocked)} results={race_results}"
        finally:
            server.shutdown()
            server.server_close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", default=".clack-out/gauss")
    args = ap.parse_args()
    b = Path(args.bin).resolve()
    test_g3_sse_header_only_retry_after(b)
    print("PASS g3_sse_header_only_retry_after")
    test_u2_u3_u4_u5_deterministic(b)
    print("PASS u2_u3_u4_u5_deterministic (symlink traversal, BLOCK/refusal verdicts, barrier claims, sibling, post-drain, concurrent race)")
    print("ALL V2.3.14 AUDIT FIX E2E TESTS PASSED!")


if __name__ == "__main__":
    main()
