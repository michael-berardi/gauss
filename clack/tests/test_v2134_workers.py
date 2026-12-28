#!/usr/bin/env python3
"""Gauss 2.1.34: the user's config chooses the models of workers and the next one takes over, no result is lost, workers cost less."""
import argparse
import http.server
import json
import shlex
import subprocess
import sys
import threading
import time
import unittest
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_v2120_bridge as v20
import test_v2126_fixes as v26

HELPERS = '''
def raw(name, args, ident=1): return tool(name, args, ident=ident)[0]["result"]
def start(tasks, **more): return raw("usap_subagents", {"goal": "g", "tasks": tasks, **more})
def rows(res): return {w["label"]: w for w in json.loads(res["content"][0]["text"])["workers"]}
def put(value): OUT.write_text(json.dumps(value))
'''
# What a worker does goes by the name of its model.
WORKER = '''    name = argv[argv.index("--model") + 1]
    with open("workers.jsonl", "a") as f: f.write(json.dumps({"model": name, "effort": argv[argv.index("--effort") + 1] if "--effort" in argv else "", "prompt": prompt, "system": Path(argv[argv.index("--system-prompt-file") + 1]).read_text()}) + "\\n")
    def say(**event): print(json.dumps(event), flush=True)
    if name == "spent":
        say(type="assistant", message={"content": [{"type": "text", "text": "You've hit your weekly limit"}], "model": "<synthetic>"})
        say(type="result", subtype="success", is_error=True, result="You've hit your weekly limit"); sys.exit(1)
    if name == "broken": print("Error: Prompt is too long: 214290 tokens > 200000 maximum", file=sys.stderr); sys.exit(1)
    if name == "blocked": say(type="result", subtype="success", is_error=True, result="API Error: 400 Output is blocked by content filtering policy (request id req_011429ab)"); sys.exit(1)
    if name == "talker":
        said = "I added the rate limit and quota checks, then"
        say(type="assistant", message={"content": [{"type": "text", "text": said}]}); say(type="result", subtype="success", is_error=True, result=said); sys.exit(1)
    if name in ("overage", "crashed", "quoted"):
        info = {"status": "allowed" if name == "overage" else "rejected", "resetsAt": 4102444800, "rateLimitType": "seven_day", "isUsingOverage": name == "overage"}
        if name != "quoted": say(type="rate_limit_event", rate_limit_info=info)
        if name == "overage": time.sleep(5)
        say(type="assistant", message={"content": [{"type": "text", "text": "The log says You've hit your weekly limit, as expected."}]})
        if name == "crashed": sys.exit(1)
        say(type="assistant", message={"content": [{"type": "text", "text": "You've hit your weekly limit"}], "model": "<synthetic>"})
        say(type="result", subtype="success", is_error=True, result="You've hit your weekly limit"); sys.exit(1)
    if name == "halfway":
        say(type="assistant", message={"content": [{"type": "text", "text": "Began."}]})
        say(type="result", subtype="success", is_error=True, result="You've hit your weekly limit", total_cost_usd=7.0, usage={"input_tokens": 9000, "output_tokens": 800}); sys.exit(1)
    if name == "tools":
        srv = json.loads(Path(argv[argv.index("--mcp-config") + 1]).read_text())["mcpServers"]["gauss-tools"]
        ask = urllib.request.Request(srv["url"], data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}).encode(), headers={"Content-Type": "application/json", "Authorization": srv["headers"]["Authorization"]}, method="POST")
        words = " ".join(t["name"] for t in json.loads(urllib.request.urlopen(ask, timeout=20).read())["result"]["tools"])
    else: words = f"{name} did it"
    if name == "slow": time.sleep(2)
    say(type="assistant", message={"content": [{"type": "text", "text": words}]})
    say(type="result", subtype="success", is_error=False, result=words, total_cost_usd=0.5, usage={"input_tokens": 50, "cache_read_input_tokens": 1000, "output_tokens": 70})
    sys.exit(0)
'''


class Workers(v26.Fixes):
    def mock(self, body: str, workers=None, **config) -> None:
        self.client(HELPERS + body)
        code = self.claude.read_text()
        assert code.count("    time.sleep(3)\n") == 1
        self.claude.write_text(code.replace("    time.sleep(3)\n", WORKER))
        folder = self.tmp / "config"
        folder.mkdir(exist_ok=True)
        if workers is not None: config["workers"] = workers
        (folder / "config.json").write_text(json.dumps(config))
        self.extra["GAUSS_CONFIG_DIR"] = str(folder)

    def server(self, status: int) -> tuple:
        """A provider that answers every request with `status`, and the headers it got."""
        seen = []
        class Refuses(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args): pass
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", 0)))
                seen.append(dict(self.headers))
                self.send_response(status); self.send_header("Content-Length", "2"); self.end_headers(); self.wfile.write(b"{}")
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Refuses)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return f"http://127.0.0.1:{srv.server_port}", seen

    def asked(self) -> list:
        return [json.loads(r) for r in (self.work / "asked.jsonl").read_text().splitlines()]

    def rpc(self, *prompts: str) -> str:
        proc = subprocess.run([str(v20.BIN), "--provider", "claude-code", "--model", "m", "--cwd", str(self.work), "--rpc"], env=self.env(), capture_output=True, text=True, timeout=90,
                              input="".join(json.dumps({"jsonrpc": "2.0", "id": n, "method": "prompt", "params": {"prompt": p}}) + "\n" for n, p in enumerate(prompts)))
        return proc.stdout + proc.stderr

    def ran(self) -> list:
        return [json.loads(row) for row in (self.work / "workers.jsonl").read_text().splitlines()]

    def test_the_next_route_takes_over_from_one_at_its_limit(self) -> None:
        self.mock('put(rows(start([{"label": "a", "task": "the work"}])))\ntext("ok")\n', {"default": ["claude-code/spent@high", "claude-code/fine@medium"]})
        self.run_once()
        row = self.result()["a"]
        self.assertEqual((row["status"], row["provider"], row["model"], row["effort"], row["output"]), ("completed", "claude-code", "fine", "medium", "fine did it"))
        self.assertEqual(len(row["tried"]), 1)
        self.assertIn("claude-code/spent: ", row["tried"][0])
        self.assertIn("weekly limit", row["tried"][0])
        self.assertEqual(row["usage"], {"input": 1050, "output": 70, "costUsd": 0.5})
        self.assertGreaterEqual(row["endedAt"], row["startedAt"])
        # The two logins of the mock router come first, then the next route.
        self.assertEqual([r["model"] for r in self.ran()], ["spent", "spent", "fine"])
        first, _, second = self.ran()
        self.assertEqual((first["model"], first["effort"]), ("spent", "high"))
        self.assertNotIn("earlier worker", first["prompt"])
        self.assertIn("An earlier worker on this task (claude-code/spent) had to stop", second["prompt"])

    def test_a_failure_of_the_task_does_not_wander(self) -> None:
        for name in ("broken", "blocked", "talker"):
            self.mock('put(rows(start([{"label": "a", "task": "t"}])))\ntext("ok")\n', {"default": [f"claude-code/{name}", "claude-code/fine"]})
            self.run_once()
            row = self.result()["a"]
            self.assertEqual((row["status"], row["model"]), ("failed", name), row)
            self.assertNotIn("tried", row)

    def test_a_provider_that_refuses_hands_over(self) -> None:
        self.extra.update(OPENAI_API_KEY="k", ANTHROPIC_API_KEY="k", GAUSS_MAX_RETRIES="0", GAUSS_CODEX_AUTH_PATH="/nonexistent", GEMINI_API_KEY="")
        for status, moves in ((401, True), (402, True), (403, True), (404, True), (429, True), (529, True), (400, False), (413, False)):
            address, _ = self.server(status)
            self.mock('put(rows(start([{"label": "a", "task": "t"}])))\ntext("ok")\n', {"default": [{"provider": "openai-chat", "model": "x", "baseUrl": address}, "claude-code/fine"]})
            self.run_once()
            self.assertEqual(self.result()["a"]["model"], "fine" if moves else "x", status)
        for route in ("openai-codex/x", "gemini/x"):
            self.mock('put(rows(start([{"label": "a", "task": "t"}])))\ntext("ok")\n', {"default": [route, "claude-code/fine"]})
            self.run_once()
            self.assertEqual(self.result()["a"]["model"], "fine", route)

    def test_a_limit_hands_over_however_it_is_told(self) -> None:
        for name in ("overage", "crashed", "quoted"):
            self.mock('put(rows(start([{"label": "a", "task": "t"}])))\ntext("ok")\n', {"default": [f"claude-code/{name}", "claude-code/fine"]})
            self.run_once()
            row = self.result()["a"]
            self.assertEqual((row["status"], row["model"]), ("completed", "fine"), (name, row))

    def keys(self, args: list, env: dict, workers=None, **config) -> list:
        """What the server of `config` or `env` sees of one plain run: the key of each request."""
        self.seen.clear()
        self.mock("", workers, **config)
        whole = {k: v for k, v in self.env().items() if not k.startswith("GAUSS_API") and k not in ("GAUSS_PROVIDER", "GAUSS_MODEL", "GAUSS_BASE_URL")}
        whole.update(OPENAI_API_KEY="openai-key", ANTHROPIC_API_KEY="anthropic-key", GW="gateway-key", GAUSS_MAX_RETRIES="0", https_proxy="http://127.0.0.1:9", HTTPS_PROXY="http://127.0.0.1:9", GAUSS_CODEX_AUTH_PATH=str(self.tmp / "codex.json"), **env)
        (self.tmp / "codex.json").write_text(json.dumps({"tokens": {"access_token": "codex-token", "account_id": "acc"}}))
        self.last = subprocess.run([str(v20.BIN), "--cwd", str(self.work), *args, "--json", "-p", "go"], env=whole, capture_output=True, text=True, timeout=60)
        return [h.get("x-api-key") or (h.get("Authorization") or "").removeprefix("Bearer ") for h in self.seen]

    def test_a_key_goes_only_to_its_own_provider(self) -> None:
        address, self.seen = self.server(401)
        gateway = {"provider": "openai-chat", "baseUrl": address, "apiKeyEnv": "GW"}
        self.assertEqual(self.keys(["-m", "x"], {}, **gateway), ["gateway-key"])
        self.assertEqual(self.keys(["-m", "openai-chat/x"], {}, **gateway), ["gateway-key"])
        self.assertEqual(self.keys(["-m", "anthropic/x"], {}, **gateway), [])
        self.assertEqual(self.keys(["-m", "openai-codex/x"], {}, provider="openai", baseUrl=address), [], self.last)
        self.assertNotIn("sign in with codex", self.last.stderr)
        # Without a provider in the file, and by variables, the address is for the provider Gauss starts with.
        self.assertEqual(self.keys(["-m", "anthropic/x"], {}, baseUrl=address), ["anthropic-key"])
        self.assertEqual(self.keys(["-m", "anthropic/x"], {"GAUSS_BASE_URL": address}), ["anthropic-key"])
        self.assertEqual(self.keys(["-m", "x"], {"GAUSS_BASE_URL": address, "GAUSS_PROVIDER": "openai-chat"}), ["openai-key"])
        self.assertEqual(self.keys(["-m", "anthropic/x"], {"GAUSS_BASE_URL": address, "GAUSS_PROVIDER": "openai-chat"}), [])
        self.assertEqual(self.keys(["-m", "anthropic/x", "--base-url", address, "--api-key", "given"], {}, **gateway), ["given"])

    def typed(self, start: list, env: dict, steps: list) -> None:
        """Gauss in a terminal: each step is what is typed and what must then be on the screen."""
        tmux = ["tmux", "-L", f"gauss-{uuid.uuid4().hex[:8]}", "-f", "/dev/null"]
        keep = ("HOME", "PATH", "TMPDIR", "GAUSS_SESSIONS_DIR", "GAUSS_CLAUDE_BIN", "GAUSS_CONFIG_DIR")
        env = {**{k: v for k, v in self.env().items() if k in keep}, "GAUSS_MAX_RETRIES": "0", "https_proxy": "http://127.0.0.1:9", "HTTPS_PROXY": "http://127.0.0.1:9", **env}
        gauss = shlex.join(["env", "-i", "TERM=tmux-256color", "LANG=en_US.UTF-8", "GAUSS_NO_UPDATE_CHECK=1", *(f"{k}={v}" for k, v in env.items()), str(v20.BIN), "--cwd", str(self.work), *start])
        def wait(text: str) -> None:
            end = time.time() + 20
            while time.time() < end:
                shown = subprocess.run([*tmux, "capture-pane", "-p", "-t", "g"], capture_output=True, text=True).stdout
                if text in shown: return
                time.sleep(0.05)
            self.fail(f"no {text!r} in:\n{shown}")
        subprocess.run([*tmux, "new-session", "-d", "-s", "g", "-x", "100", "-y", "36", gauss], check=True)
        try:
            wait("╰─")
            for keys, text in steps:
                time.sleep(0.3)
                subprocess.run([*tmux, "send-keys", "-t", "g", keys, "Enter"], check=True)
                wait(text)
        finally:
            subprocess.run([*tmux, "kill-server"], capture_output=True)

    def test_a_change_of_provider_takes_the_address_and_key_along(self) -> None:
        address, self.seen = self.server(401)
        for start, there in (("claude-code/x", True), ("anthropic/x", True), ("openai-chat/x", False)):
            self.seen.clear()
            self.mock("", None, provider="openai-chat", baseUrl=address, apiKeyEnv="GW")
            self.typed(["-m", start], {"GW": "gateway-key", "ANTHROPIC_API_KEY": "anthropic-key"},
                       [("/model openai-chat/y" if there else "/model anthropic/y", "Switched to"), ("hello", "HTTP 401" if there else "no reply")])
            self.assertEqual([h.get("Authorization") for h in self.seen], ["Bearer gateway-key"] if there else [], start)

    def test_a_helper_after_a_change_of_provider_gets_the_new_key(self) -> None:
        address, seen = self.talks()
        self.mock("", None, provider="openai-chat", baseUrl=address)
        self.typed(["-m", "anthropic/x", "--api-key", "flag-key"], {"OPENAI_API_KEY": "openai-key"}, [("/model openai-chat/y", "Switched to"), ("hello", "all done")])
        self.assertGreaterEqual(len(seen), 3)
        self.assertEqual(set(seen), {"Bearer openai-key"})

    def test_a_helper_sends_a_key_only_to_its_own_provider(self) -> None:
        address, self.seen = self.server(401)
        self.extra.update(ANTHROPIC_API_KEY="anthropic-key", OPENAI_API_KEY="openai-key", GW="gateway-key", GAUSS_MAX_RETRIES="0", https_proxy="http://127.0.0.1:9", HTTPS_PROXY="http://127.0.0.1:9")
        ask = 'put(rows(start([{"label": "a", "task": "t"}])))\ntext("ok")\n'
        for config in ({"provider": "openai-chat", "baseUrl": address, "apiKeyEnv": "GW"}, {"baseUrl": address}):
            self.mock(ask, {"default": ["anthropic/x"]}, **config)
            self.run_once()
            self.assertEqual(self.seen, [], config)
        self.mock(ask, {"default": ["openai-chat/x"]}, provider="openai-chat", baseUrl=address, apiKeyEnv="GW")
        self.run_once()
        self.assertEqual([h.get("Authorization") for h in self.seen], ["Bearer gateway-key"])
        self.seen.clear()
        self.extra["GAUSS_BASE_URL"] = address
        self.mock(ask, {"default": ["anthropic/x"]})
        self.run_once()
        self.assertEqual(self.seen, [])

    def talks(self) -> tuple:
        """A provider whose model starts one helper and then answers, and the keys it got: the helper asks it too."""
        seen = []
        class Talks(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args): pass
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
                seen.append(self.headers.get("Authorization"))
                starts = "usap_subagents" in json.dumps(body.get("tools")) and not any(m["role"] == "tool" for m in body["messages"])
                said = {"role": "assistant", "content": "all done"}
                if starts: said = {"role": "assistant", "content": "", "tool_calls": [{"id": "c", "type": "function", "function": {"name": "usap_subagents", "arguments": json.dumps({"goal": "g", "tasks": [{"label": "a", "task": "t"}]})}}]}
                out = json.dumps({"choices": [{"message": said, "finish_reason": "tool_calls" if starts else "stop"}]}).encode()
                self.send_response(200); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(out))); self.end_headers(); self.wfile.write(out)
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Talks)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return f"http://127.0.0.1:{srv.server_port}", seen

    def test_a_helper_on_the_same_provider_gets_the_key_of_the_run(self) -> None:
        for flags, key in ((["--api-key-env", "GW"], "gateway-key"), (["--api-key", "given"], "given")):
            address, seen = self.talks()
            self.mock("")
            env = {**self.env(), "OPENAI_API_KEY": "openai-key", "GW": "gateway-key"}
            proc = subprocess.run([str(v20.BIN), "--cwd", str(self.work), "-m", "openai-chat/x", "--base-url", address, *flags, "--json", "-p", "go"], env=env, capture_output=True, text=True, timeout=60)
            self.assertGreaterEqual(len(seen), 5, proc.stdout + proc.stderr)
            self.assertEqual(set(seen), {f"Bearer {key}"})

    def test_a_route_that_gave_up_halfway_is_counted(self) -> None:
        self.mock('put(rows(start([{"label": "a", "task": "t"}])))\ntext("ok")\n', {"default": ["claude-code/halfway", "claude-code/fine"]})
        self.run_once()
        usage = self.result()["a"]["usage"]
        self.assertEqual((usage["output"] >= 870, usage["costUsd"] >= 7.5), (True, True), usage)

    def test_a_named_provider_takes_its_model_from_the_list(self) -> None:
        self.mock('put([rows(start([{"label": "a", "task": "t", "kind": "review", "provider": "claude-code"}])), rows(start([{"label": "a", "task": "t", "provider": "agy", "model": "later"}]))])\ntext("ok")\n',
                  {"default": [{"provider": "antigravity", "model": "later", "effort": "low"}, "claude-code/fine"], "review": ["agy/later", "claude-code/judge@high"]})
        plain = self.env
        self.env = lambda: {**plain(), "GAUSS_AGY_BIN": "/nonexistent/agy"}
        self.run_once()
        kind, other = self.result()
        self.assertEqual((kind["a"]["model"], kind["a"]["effort"]), ("judge", "high"))
        self.assertEqual((other["a"]["model"], len(other["a"]["tried"])), ("fine", 1))

    def test_all_routes_out_names_each(self) -> None:
        self.mock('put(rows(start([{"label": "a", "task": "t"}, {"label": "b", "task": "t", "dependsOn": ["a"]}])))\ntext("ok")\n', {"default": ["claude-code/spent@low", "claude-code/spent@high"]})
        self.run_once()
        got = self.result()
        self.assertEqual((got["a"]["status"], len(got["a"]["tried"]), got["b"]["status"]), ("failed", 1, "cancelled"))

    def test_kind_and_named_models_find_their_route(self) -> None:
        self.mock('''
put([rows(start([{"label": "kind", "task": "t", "kind": "review"}, {"label": "bare", "task": "t", "model": "judge"}, {"label": "own", "task": "t", "effort": "max"},
                 {"label": "listed", "task": "t", "provider": "claude-code", "model": "spent"}, {"label": "outside", "task": "t", "model": "other"}])),
     start([{"label": "x", "task": "t", "kind": "nope"}]), start([{"label": "x", "task": "t", "provider": "claude-code", "model": "alone"}, {"label": "y", "task": "t", "kind": "nope"}])])
text("ok")
''', {"default": ["claude-code/fine@low"], "review": ["claude-code/judge@xhigh"], "hard": ["claude-code/spent", "claude-code/judge"]})
        self.run_once()
        got, refused, mixed = self.result()
        self.assertEqual({k: (v["model"], v["effort"], v["status"]) for k, v in got.items()},
                         {"kind": ("judge", "xhigh", "completed"), "bare": ("judge", "xhigh", "completed"), "own": ("fine", "max", "completed"), "listed": ("judge", "", "completed"), "outside": ("other", "", "completed")})
        self.assertTrue(refused["isError"])
        self.assertIn("there is no kind nope; use one of default, review, hard. No worker was started.", refused["content"][0]["text"])
        self.assertTrue(mixed["isError"])
        self.assertNotIn("alone", [r["model"] for r in self.ran()])

    def test_a_blocked_route_is_left_out_and_a_named_one_refused(self) -> None:
        blocked = [{"match": "*old*", "reason": "use the new one"}]
        self.mock('put([rows(start([{"label": "a", "task": "t"}])), start([{"label": "a", "task": "t", "model": "old-1"}]), start([{"label": "a", "task": "t", "kind": "gone"}])])\ntext("ok")\n',
                  {"default": ["claude-code/old-1", "claude-code/fine"], "gone": ["claude-code/old-2"]}, blockedModels=blocked)
        self.run_once()
        got, named, gone = self.result()
        self.assertEqual(got["a"]["model"], "fine")
        for res in (named, gone):
            self.assertTrue(res["isError"])
            self.assertIn("is blocked: use the new one", res["content"][0]["text"])
        self.assertEqual(len(self.ran()), 1)

    def test_a_list_that_cannot_be_read_is_named(self) -> None:
        for bad in ({"default": "claude-code/fine"}, {"default": []}, {"default": ["fine"]}, {"default": ["nobody/fine"]}, ["claude-code/fine"]):
            self.mock('put(start([{"label": "a", "task": "t"}]))\ntext("ok")\n', bad)
            self.run_once()
            res = self.result()
            self.assertTrue(res["isError"], bad)
            self.assertIn('"workers" in ', res["content"][0]["text"])
        self.mock('put(start([{"label": "a", "task": "t"}]))\ntext("ok")\n')
        (self.tmp / "config" / "config.json").write_text('{"workers": {"default": ["claude-code/fine"],}}')
        self.run_once()
        self.assertIn("is not valid JSON", self.result()["content"][0]["text"])
        self.assertFalse((self.work / "workers.jsonl").exists())

    def test_the_tool_offers_the_kinds_only_when_there_are_some(self) -> None:
        ask = 'put(json.loads(open_call("tools/list", {}, None).read().decode())["result"]["tools"])\ntext("ok")\n'
        for lists in (None, {"default": ["claude-code/fine@low", "agy/later"], "review": [{"provider": "claude-code", "model": "judge"}]}):
            self.mock(ask, lists)
            self.run_once()
            tool = {t["name"]: t for t in self.result()}["usap_subagents"]
            props = tool["inputSchema"]["properties"]["tasks"]["items"]["properties"]
            self.assertIn("two or more independent parts of real size", tool["description"])
            if lists is None:
                self.assertNotIn("kind", props)
                self.assertIn("default to this session's", tool["description"])
            else:
                self.assertEqual(props["kind"]["enum"], ["default", "review"])
                self.assertIn("The user chose the models: default claude-code/fine, review claude-code/judge.", tool["description"])
                self.assertIn("(default when left out)", tool["description"])

    def test_the_offer_leaves_out_blocked_models_and_stays_the_same(self) -> None:
        self.mock('''
def offer(): return next(t for t in json.loads(open_call("tools/list", {}, None).read().decode())["result"]["tools"] if t["name"] == "usap_subagents")
first = offer()
conf = Path(os.environ["GAUSS_CONFIG_DIR"]) / "config.json"
conf.write_text(json.dumps({"workers": {"later": ["claude-code/fine"]}}))
put([first, offer(), rows(start([{"label": "a", "task": "t", "kind": "later"}]))])
text("ok")
''', {"review": ["claude-code/old-1", "claude-code/judge"], "gone": ["claude-code/old-2"]}, blockedModels=[{"match": "*old*"}])
        self.run_once()
        first, second, got = self.result()
        self.assertEqual(first, second)
        self.assertIn("review claude-code/judge.", first["description"])
        self.assertNotIn("gone", json.dumps(first))
        self.assertIn("(this session's model when left out)", first["description"])
        self.assertEqual(got["a"]["model"], "fine")

    def test_a_worker_hears_nothing_of_workers(self) -> None:
        self.mock('put({"rows": rows(start([{"label": "a", "task": "t", "model": "tools"}], constraints="Touch no tests.")), "own": Path(argv[argv.index("--system-prompt-file") + 1]).read_text()})\ntext("ok")\n')
        self.run_once()
        got = self.result()
        self.assertEqual(got["rows"]["a"]["output"], "bash todo view_image")
        told = self.ran()[0]
        self.assertIn("Constraints: Touch no tests.", told["prompt"])
        self.assertNotIn("usap_", told["system"])
        self.assertIn("You are a worker yourself", told["system"])
        self.assertIn("start them together with usap_subagents in the background", got["own"])

    def test_fields_of_other_tools_are_named(self) -> None:
        self.mock('put(json.loads(start([{"label": "a", "task": "t", "mayEdit": False, "role": "reviewer"}, {"label": "b", "task": "t", "role": "x"}], requireImages=True)["content"][0]["text"]))\ntext("ok")\n')
        self.run_once()
        self.assertEqual(sorted(self.result()["ignoredFields"]), ["mayEdit", "requireImages", "role"])

    def test_a_run_does_not_end_before_its_workers(self) -> None:
        self.mock('''
with open("asked.jsonl", "a") as f: f.write(json.dumps(prompt) + "\\n")
if "[finish guard]" not in prompt: start([{"label": "a", "task": "t", "model": "slow"}], background=True); text("Started."); sys.exit(0)
text("It says: " + rows(raw("usap_hub", {"action": "wait"}))["a"]["output"])
''')
        self.assertEqual(self.run_once()["text"], "It says: slow did it")
        asked = [json.loads(r) for r in (self.work / "asked.jsonl").read_text().splitlines()]
        self.assertEqual(len(asked), 2)
        self.assertRegex(asked[1], r'Your workers are not finished with: usap-\S+ .{1,4}g.{1,4} still runs \(0 of 1 workers done\)\.')

    def test_the_next_message_brings_word_of_unread_results(self) -> None:
        self.mock('''
with open("asked.jsonl", "a") as f: f.write(json.dumps(prompt) + "\\n")
if "second" in prompt: hub = rows(raw("usap_hub", {"action": "wait"})); text(hub["a"]["output"]); sys.exit(0)
if "[finish guard]" not in prompt: start([{"label": "a", "task": "t", "model": "slow"}], background=True); time.sleep(2.5)
text("Started.")
''')
        env = self.env()
        proc = subprocess.run([str(v20.BIN), "--provider", "claude-code", "--model", "m", "--cwd", str(self.work), "--rpc"], env=env, capture_output=True, text=True, timeout=60,
                              input="".join(json.dumps({"jsonrpc": "2.0", "id": n, "method": "prompt", "params": {"prompt": p, "text": p}}) + "\n" for n, p in ((1, "first"), (2, "second"), (3, "third"))))
        asked = [json.loads(r) for r in (self.work / "asked.jsonl").read_text().splitlines()]
        second = next(a for a in asked if "second" in a)
        self.assertRegex(second.split("[finish guard]")[-1], r'\[workers\] usap-\S+ .{1,4}g.{1,4} has finished, not read yet: a\. usap_hub has their results\.', proc.stdout + proc.stderr)
        third = asked[-1]
        self.assertIn("third", third)
        self.assertEqual(third.count("[workers]"), 1)

    def test_each_run_draws_one_reminder_while_it_works_and_one_after(self) -> None:
        self.mock('''
with open("asked.jsonl", "a") as f: f.write(json.dumps(prompt) + "\\n")
if not Path("begun").exists(): Path("begun").touch(); start([{"label": "a", "task": "t", "model": "slow"}], background=True); text("Started."); sys.exit(0)
if "wait" in prompt and not Path("waited").exists(): Path("waited").touch(); time.sleep(3)
text("Answer.")
''')
        out = self.rpc("first", "second", "third", "wait", "fifth", "sixth")
        self.assertEqual(out.count("Answer."), 6, out)
        # Six messages, one reminder that the run works, and at most one that it has finished.
        self.assertLessEqual(len(self.asked()), 8)

    def test_a_wait_without_a_time_lasts_until_the_end(self) -> None:
        self.mock('start([{"label": "a", "task": "t", "model": "slow"}], background=True)\nput(rows(raw("usap_hub", {"action": "wait"})))\ntext("ok")\n')
        self.run_once()
        self.assertEqual(self.result()["a"]["status"], "completed")


def load_tests(loader, tests, pattern):
    return unittest.TestSuite(Workers(name) for name in vars(Workers) if name.startswith("test_"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin", required=True)
    args, rest = parser.parse_known_args()
    v20.BIN = Path(args.bin).resolve()
    unittest.main(argv=[sys.argv[0], *rest], verbosity=1)
