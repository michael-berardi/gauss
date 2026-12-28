#!/usr/bin/env python3
"""E2E regressions for Gauss 2.3.4: clean-machine no-Clack execution, auto Clack install (sync & background), and built-in Clack-first hints."""
import argparse, hashlib, http.server, io, json, os, pty, select, socketserver, subprocess, tarfile, tempfile, threading, time, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
GAUSS_BIN = None


def make_tar_gz(files: dict[str, tuple[bytes, int]]) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for name, (data, mode) in files.items():
            info = tarfile.TarInfo(name=name)
            info.size = len(data)
            info.mode = mode
            tf.addfile(info, io.BytesIO(data))
    return buf.getvalue()


class FixtureServer:
    def __init__(self, routes: dict[str, bytes]):
        self.routes = routes
        self.hits = []
        routes_ref = self.routes
        hits_ref = self.hits

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                hits_ref.append(self.path)
                body = routes_ref.get(self.path)
                if body is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, fmt, *args):
                pass

        self.srv = socketserver.TCPServer(("127.0.0.1", 0), Handler)
        self.port = self.srv.server_address[1]
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


class MockLLMServer:
    def __init__(self, script_steps):
        self.steps = list(script_steps)
        self.requests = []
        steps_ref = self.steps
        reqs_ref = self.requests

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(n).decode("utf-8", "replace")
                reqs_ref.append(json.loads(raw))
                req_obj = reqs_ref[-1]
                idx = 0 if len(req_obj.get("messages", [])) <= 1 else 1
                resp = steps_ref[min(idx, len(steps_ref) - 1)]
                body = json.dumps(resp).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, fmt, *args):
                pass

        self.srv = socketserver.TCPServer(("127.0.0.1", 0), Handler)
        self.port = self.srv.server_address[1]
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


def clean_path_without_clack() -> str:
    return "/usr/bin:/bin:/usr/sbin:/sbin"


def run_pty_quit(cmd, env):
    master, slave = pty.openpty()
    proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
    os.close(slave)
    try:
        time.sleep(0.35)
        os.write(master, b"/quit\r")
        end = time.time() + 10
        out = b""
        while time.time() < end:
            r, _, _ = select.select([master], [], [], 0.1)
            if r:
                try:
                    chunk = os.read(master, 4096)
                    if not chunk:
                        break
                    out += chunk
                except OSError:
                    break
            if proc.poll() is not None:
                break
        proc.wait(timeout=5)
        return proc.returncode, out.decode("utf-8", "replace")
    finally:
        try:
            os.close(master)
        except OSError:
            pass
        if proc.poll() is None:
            proc.kill()
            proc.wait()


class V234ClackFirstTests(unittest.TestCase):
    def test_1_clean_machine_without_clack_and_opt_out(self):
        with tempfile.TemporaryDirectory() as td:
            env = os.environ.copy()
            env["HOME"] = td
            env["PATH"] = clean_path_without_clack()
            env["GAUSS_BIN_DIR"] = os.path.join(td, "custom-tools")
            env["GAUSS_CONFIG_DIR"] = os.path.join(td, "cfg")
            env["GAUSS_CACHE_DIR"] = os.path.join(td, "cache")
            env["GAUSS_NO_CLACK"] = "1"
            env["GAUSS_NO_UPDATE_CHECK"] = "1"
            res = subprocess.run([GAUSS_BIN, "doctor", "--json"], env=env, capture_output=True, text=True, check=True)
            info = json.loads(res.stdout)
            self.assertFalse(info["clackFirst"])
            self.assertEqual(info["clackBin"], "")

            # Clean machine agent turn works with zero Clack prompt/hints
            llm = MockLLMServer([
                {
                    "id": "m1", "role": "assistant", "stop_reason": "tool_use",
                    "content": [{"type": "tool_use", "id": "t1", "name": "bash", "input": {"command": "python3 -c 'print(42)'"}}],
                    "usage": {"input_tokens": 10, "output_tokens": 5},
                },
                {
                    "id": "m2", "role": "assistant", "stop_reason": "end_turn",
                    "content": [{"type": "text", "text": "done 42"}],
                    "usage": {"input_tokens": 10, "output_tokens": 5},
                },
            ])
            try:
                env["ANTHROPIC_API_KEY"] = "test-key"
                r2 = subprocess.run(
                    [GAUSS_BIN, "--provider", "anthropic", "--model", "mock-m", "--base-url", llm.base, "--no-persist", "--json", "-p", "run"],
                    env=env, capture_output=True, text=True, check=True,
                )
                self.assertIn("done 42", r2.stdout)
                sys_txt = json.dumps(llm.requests[0].get("system", ""))
                self.assertNotIn("`clack -e`", sys_txt)
                tool_res_txt = json.dumps(llm.requests[-1].get("messages", []))
                self.assertNotIn("[hint] Clack is installed", tool_res_txt)
            finally:
                llm.close()

            # Opt-out (`clackFirst: false`) must NOT export off-PATH clack bin dir into tool PATH
            os.makedirs(env["GAUSS_BIN_DIR"], exist_ok=True)
            fake_clack = os.path.join(env["GAUSS_BIN_DIR"], "clack")
            Path(fake_clack).write_text("#!/bin/sh\necho 'clack 0.10.7'\n")
            os.chmod(fake_clack, 0o755)
            os.makedirs(env["GAUSS_CONFIG_DIR"], exist_ok=True)
            Path(env["GAUSS_CONFIG_DIR"], "config.json").write_text('{"clackFirst": false}\n')
            llm2 = MockLLMServer([
                {
                    "id": "m1", "role": "assistant", "stop_reason": "tool_use",
                    "content": [{"type": "tool_use", "id": "t1", "name": "bash", "input": {"command": "echo PATH=$PATH"}}],
                    "usage": {"input_tokens": 10, "output_tokens": 5},
                },
                {
                    "id": "m2", "role": "assistant", "stop_reason": "end_turn",
                    "content": [{"type": "text", "text": "opt-out-ok"}],
                    "usage": {"input_tokens": 10, "output_tokens": 5},
                },
            ])
            try:
                r3 = subprocess.run(
                    [GAUSS_BIN, "--provider", "anthropic", "--model", "mock-m", "--base-url", llm2.base, "--no-persist", "--json", "-p", "check-path"],
                    env=env, capture_output=True, text=True, check=True,
                )
                self.assertIn("opt-out-ok", r3.stdout)
                msgs_txt = json.dumps(llm2.requests[-1].get("messages", []))
                self.assertNotIn("custom-tools", msgs_txt)
            finally:
                llm2.close()

    def test_2_install_sh_auto_installs_clack_custom_dir_and_fails_soft(self):
        if os.uname().sysname != "Darwin" or os.uname().machine != "arm64":
            self.skipTest("macOS arm64 prebuilt Clack test")
        with tempfile.TemporaryDirectory() as td:
            fake_gauss = b"#!/bin/sh\necho 'gauss 2.3.4'\n"
            fake_clack = b"#!/bin/sh\necho 'clack 0.10.7'\n"
            gauss_tgz = make_tar_gz({"gauss": (fake_gauss, 0o755)})
            clack_tgz = make_tar_gz({
                "clack-0.10.7/bin/clack": (fake_clack, 0o755),
                "clack-0.10.7/share/clack/runtime/clack_rt.h": (b"/* rt */\n", 0o644),
                "clack-0.10.7/share/clack/runtime/clack_rt.c": (b"/* rt */\n", 0o644),
            })
            g_sha = hashlib.sha256(gauss_tgz).hexdigest()
            c_sha = hashlib.sha256(clack_tgz).hexdigest()
            srv = FixtureServer({
                "/gauss/SHA256SUMS": f"{g_sha}  gauss-2.3.4-macos-arm64.tar.gz\n".encode(),
                "/gauss/gauss-2.3.4-macos-arm64.tar.gz": gauss_tgz,
                "/clack/SHA256SUMS": f"{c_sha}  clack-0.10.7-macos-arm64.tar.gz\n".encode(),
                "/clack/clack-0.10.7-macos-arm64.tar.gz": clack_tgz,
                "/badclack/SHA256SUMS": f"{'0'*64}  clack-0.10.7-macos-arm64.tar.gz\n".encode(),
                "/badclack/clack-0.10.7-macos-arm64.tar.gz": clack_tgz,
            })
            try:
                # Non-`bin` directory: Clack's cas.c expects <exe-dir>/../share/clack/runtime
                bin_dir = os.path.join(td, "prefix", "tools")
                env = os.environ.copy()
                env["HOME"] = td
                env["PATH"] = clean_path_without_clack()
                env["GAUSS_BIN_DIR"] = bin_dir
                env["GAUSS_VERSION"] = "v2.3.4"
                env["GAUSS_BASE_URL"] = f"{srv.base}/gauss"
                env["GAUSS_CLACK_VERSION"] = "v0.10.7"
                env["GAUSS_CLACK_BASE_URL"] = f"{srv.base}/clack"
                r = subprocess.run(["sh", str(ROOT / "scripts/install.sh")], env=env, capture_output=True, text=True, check=True)
                self.assertIn("Installed gauss v2.3.4", r.stdout)
                self.assertIn("Installed clack v0.10.7", r.stdout)
                self.assertTrue(os.access(os.path.join(bin_dir, "gauss"), os.X_OK))
                self.assertTrue(os.access(os.path.join(bin_dir, "clack"), os.X_OK))
                self.assertTrue(os.path.isfile(os.path.join(td, "prefix", "share", "clack", "runtime", "clack_rt.h")))

                # Fail-soft on checksum mismatch: Clack rejected, Gauss still installs with exit 0
                bin_dir2 = os.path.join(td, "prefix2", "bin")
                env2 = env.copy()
                env2["GAUSS_BIN_DIR"] = bin_dir2
                env2["GAUSS_CLACK_BASE_URL"] = f"{srv.base}/badclack"
                r2 = subprocess.run(["sh", str(ROOT / "scripts/install.sh")], env=env2, capture_output=True, text=True, check=True)
                self.assertIn("Installed gauss v2.3.4", r2.stdout)
                self.assertIn("optional Clack setup skipped", r2.stderr)
                self.assertTrue(os.access(os.path.join(bin_dir2, "gauss"), os.X_OK))
                self.assertFalse(os.path.exists(os.path.join(bin_dir2, "clack")))
            finally:
                srv.close()

    def test_3_gauss_update_clack_sync_and_background_and_builtin_hints(self):
        if os.uname().sysname != "Darwin" or os.uname().machine != "arm64":
            self.skipTest("macOS arm64 prebuilt Clack test")
        with tempfile.TemporaryDirectory() as td:
            fake_clack = b"#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'clack 0.10.7'; else echo 'clack-ran-ok'; fi\n"
            clack_tgz = make_tar_gz({
                "clack-0.10.7/bin/clack": (fake_clack, 0o755),
                "clack-0.10.7/share/clack/runtime/clack_rt.h": (b"/* rt */\n", 0o644),
            })
            c_sha = hashlib.sha256(clack_tgz).hexdigest()
            srv = FixtureServer({
                "/v0.10.7/SHA256SUMS": f"{c_sha}  clack-0.10.7-macos-arm64.tar.gz\n".encode(),
                "/v0.10.7/clack-0.10.7-macos-arm64.tar.gz": clack_tgz,
                "/bad/v0.10.7/SHA256SUMS": f"{'0'*64}  clack-0.10.7-macos-arm64.tar.gz\n".encode(),
                "/bad/v0.10.7/clack-0.10.7-macos-arm64.tar.gz": clack_tgz,
            })
            try:
                bin_dir = os.path.join(td, "custom", "mybin")
                env = os.environ.copy()
                env["HOME"] = td
                env["PATH"] = clean_path_without_clack()
                env["GAUSS_BIN_DIR"] = bin_dir
                env["GAUSS_CONFIG_DIR"] = os.path.join(td, "cfg")
                env["GAUSS_CACHE_DIR"] = os.path.join(td, "cache")
                env["GAUSS_CLACK_VERSION"] = "0.10.7"
                env["GAUSS_CLACK_RELEASE_BASE_URL"] = f"{srv.base}/bad"
                env["GAUSS_NO_UPDATE_CHECK"] = "1"
                # Reject --clack combined with --check
                r_comb = subprocess.run([GAUSS_BIN, "update", "--clack", "--check"], env=env, capture_output=True, text=True)
                self.assertNotEqual(r_comb.returncode, 0)
                self.assertIn("cannot be combined", r_comb.stderr)

                # Fail closed on checksum mismatch
                r_bad = subprocess.run([GAUSS_BIN, "update", "--clack"], env=env, capture_output=True, text=True)
                self.assertNotEqual(r_bad.returncode, 0)
                self.assertIn("checksum mismatch", r_bad.stderr)
                self.assertFalse(os.path.exists(os.path.join(bin_dir, "clack")))

                # Test default interactive PTY background auto-install path + daily throttling!
                env_bg = env.copy()
                env_bg["GAUSS_CLACK_RELEASE_BASE_URL"] = srv.base
                env_bg.pop("GAUSS_NO_UPDATE_CHECK", None)
                env_bg["GAUSS_UPDATE_URL"] = f"{srv.base}/no-gauss-update"
                env_bg["ANTHROPIC_API_KEY"] = "test-key"
                t0 = time.monotonic()
                rc, _ = run_pty_quit(
                    [GAUSS_BIN, "--provider", "anthropic", "--model", "mock-m", "--cwd", td],
                    env_bg,
                )
                elapsed = time.monotonic() - t0
                self.assertEqual(rc, 0)
                self.assertLess(elapsed, 6.0, "interactive startup must not block on network")
                # Wait up to 8s for background `gauss update --clack --background` to finish installing
                clack_bin = os.path.join(bin_dir, "clack")
                deadline = time.time() + 8
                while time.time() < deadline and not os.access(clack_bin, os.X_OK):
                    time.sleep(0.1)
                self.assertTrue(os.access(clack_bin, os.X_OK), "background interactive setup must install clack")
                self.assertTrue(os.path.isfile(os.path.join(td, "custom", "share", "clack", "runtime", "clack_rt.h")))
                self.assertTrue(os.path.isfile(os.path.join(td, "cache", "clack-setup.json")))

                # Daily throttling: removing clack and launching again within 24h must NOT hit server again
                hits_before = len(srv.hits)
                os.remove(clack_bin)
                rc2, _ = run_pty_quit(
                    [GAUSS_BIN, "--provider", "anthropic", "--model", "mock-m", "--cwd", td],
                    env_bg,
                )
                self.assertEqual(rc2, 0)
                time.sleep(0.5)
                self.assertEqual(
                    [h for h in srv.hits[hits_before:] if "clack" in h],
                    [],
                    "daily throttle must prevent repeated attempts within 24h",
                )

                # Sync forced auto-install + off-PATH bash availability + built-in bash hint
                env_sync = env.copy()
                env_sync["GAUSS_CLACK_RELEASE_BASE_URL"] = srv.base
                env_sync["GAUSS_AUTO_INSTALL_CLACK"] = "1"
                env_sync["ANTHROPIC_API_KEY"] = "test-key"
                llm = MockLLMServer([
                    {
                        "id": "m1", "role": "assistant", "stop_reason": "tool_use",
                        "content": [
                            {"type": "tool_use", "id": "t1", "name": "bash", "input": {"command": "python3 -c 'print(123)'"}},
                            {"type": "tool_use", "id": "t2", "name": "bash", "input": {"command": "clack --version"}},
                        ],
                        "usage": {"input_tokens": 10, "output_tokens": 5},
                    },
                    {
                        "id": "m2", "role": "assistant", "stop_reason": "end_turn",
                        "content": [{"type": "text", "text": "all good"}],
                        "usage": {"input_tokens": 10, "output_tokens": 5},
                    },
                ])
                try:
                    r_ok = subprocess.run(
                        [GAUSS_BIN, "--provider", "anthropic", "--model", "mock-m", "--base-url", llm.base, "--no-persist", "--json", "-p", "check"],
                        env=env_sync, capture_output=True, text=True, check=True,
                    )
                    self.assertIn("all good", r_ok.stdout)
                    self.assertTrue(os.access(clack_bin, os.X_OK))
                    sys_txt = json.dumps(llm.requests[0].get("system", ""))
                    self.assertIn("`clack -e`", sys_txt)
                    self.assertIn("serde_json", sys_txt)
                    msgs_txt = json.dumps(llm.requests[-1].get("messages", []))
                    self.assertIn("[hint] Clack is installed: prefer `clack -e`", msgs_txt)
                    self.assertIn("clack 0.10.7", msgs_txt)
                finally:
                    llm.close()
            finally:
                srv.close()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", required=True)
    args, rest = ap.parse_known_args()
    GAUSS_BIN = os.path.abspath(args.bin)
    unittest.main(argv=[__file__] + rest)
