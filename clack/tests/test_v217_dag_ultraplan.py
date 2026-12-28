#!/usr/bin/env python3
"""E2E verification for Gauss v2.1.7:
1. Contract-verified USAP DAG (dependsOn) wave scheduling + upstream output handoff
2. Concurrent overlapping ownedPaths rejection & cycle rejection
3. Upstream failure cascading cancellation to dependent workers
4. UltraPlan todo ops (init/list, prefix match, block+reason, auto-promote, unblock, bulk done)
"""
import json, os, shutil, subprocess, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BIN = os.environ.get("GAUSS_BIN") or str(Path(__file__).resolve().parent.parent / ".clack-out" / "gauss")
# A worker of Gauss that runs these tests hands them its own variables, and a worker may not delegate.
for name in [n for n in os.environ if n.startswith("GAUSS_")]:
    del os.environ[name]
os.environ["GAUSS_CONFIG_DIR"] = "/nonexistent"  # nor may the lists and bans of whoever runs them count

def anthropic_sse(*items):
    events = [{"type": "message_start", "message": {"usage": {"input_tokens": 10, "output_tokens": 0}}}]
    has_tool = False
    for i, item in enumerate(items):
        if isinstance(item, str):
            events.append({"type": "content_block_start", "index": i, "content_block": {"type": "text", "text": ""}})
            events.append({"type": "content_block_delta", "index": i, "delta": {"type": "text_delta", "text": item}})
        else:
            name, inp = item
            has_tool = True
            tid = f"tu_{i}_{abs(hash(name+json.dumps(inp, sort_keys=True)))%100000}"
            events.append({"type": "content_block_start", "index": i, "content_block": {"type": "tool_use", "id": tid, "name": name, "input": {}}})
            events.append({"type": "content_block_delta", "index": i, "delta": {"type": "input_json_delta", "partial_json": json.dumps(inp)}})
        events.append({"type": "content_block_stop", "index": i})
    events.append({"type": "message_delta", "delta": {"stop_reason": "tool_use" if has_tool else "end_turn"}, "usage": {"output_tokens": 10}})
    events.append({"type": "message_stop"})
    return "".join(f"data: {json.dumps(ev)}\n\n" for ev in events).encode()

class MockAnthropic:
    def __init__(self, handler_fn):
        self.handler_fn = handler_fn
        self.lock = threading.Lock()
        self.calls = []
        parent = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode())
                with parent.lock:
                    idx = len(parent.calls)
                    parent.calls.append(body)
                res = parent.handler_fn(idx, body)
                if isinstance(res, tuple):
                    status, raw = res
                    self.send_response(status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                else:
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Content-Length", str(len(res)))
                    self.end_headers()
                    self.wfile.write(res)

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.port = self.srv.server_address[1]
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self): return f"http://127.0.0.1:{self.port}"
    def close(self): self.srv.shutdown()

def run_gauss(base_url, work, session, prompt, max_turns=12):
    env = dict(os.environ)
    env["ANTHROPIC_API_KEY"] = "test-key"
    env["GAUSS_SELF_BIN"] = BIN
    cmd = [
        BIN, "--json", "--provider", "anthropic", "--model", "claude-sonnet-4-6",
        "--base-url", base_url, "--cwd", str(work), "--session", str(session),
        "--max-turns", str(max_turns), "--prompt", prompt,
    ]
    return subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=60)

def test_usap_dag_and_conflicts():
    work = Path(tempfile.mkdtemp(prefix="gauss-v217-dag-"))
    session = work / "session.json"
    worker_order = []
    seen_upstream = {"b_saw_a": False}
    lock = threading.Lock()

    def handler(idx, body):
        msgs = body["messages"]
        first_txt = str(msgs[0]["content"])
        if "Worker label: worker-a" in first_txt:
            # It owns a file, so without any work of its own it would hold worker-b back.
            if len(msgs) == 1: return anthropic_sse(("bash", {"command": "echo alpha > shared.txt"}))
            with lock: worker_order.append("worker-a")
            return anthropic_sse("ALPHA_ARTIFACT_42")
        if "Worker label: worker-b" in first_txt:
            with lock:
                worker_order.append("worker-b")
                if "ALPHA_ARTIFACT_42" in first_txt:
                    seen_upstream["b_saw_a"] = True
            return anthropic_sse("BETA_INTEGRATED_99")
        user_turns = [m for m in msgs if m["role"] == "user"]
        turn = len(user_turns)
        if turn == 1:
            return anthropic_sse(
                ("usap_subagents", {
                    "goal": "overlap check",
                    "tasks": [
                        {"label": "x", "task": "edit", "ownedPaths": ["src/"]},
                        {"label": "y", "task": "edit", "ownedPaths": ["src/main.cl"]},
                    ],
                }),
                ("usap_subagents", {
                    "goal": "cycle check",
                    "tasks": [
                        {"label": "c1", "task": "a", "dependsOn": ["c2"]},
                        {"label": "c2", "task": "b", "dependsOn": ["c1"]},
                    ],
                }),
            )
        if turn == 2:
            results = user_turns[-1]["content"]
            assert results[0].get("is_error") is True and "overlapping ownedPaths" in results[0]["content"], results[0]
            assert results[1].get("is_error") is True and "cycle" in results[1]["content"], results[1]
            return anthropic_sse(
                ("usap_subagents", {
                    "goal": "2-wave DAG",
                    "tasks": [
                        {"label": "worker-a", "task": "produce alpha", "ownedPaths": ["shared.txt"]},
                        {"label": "worker-b", "task": "consume alpha", "dependsOn": ["worker-a"], "ownedPaths": ["shared.txt"]},
                    ],
                })
            )
        results = user_turns[-1]["content"]
        run = json.loads(results[0]["content"])
        assert run["state"] == "completed", run
        assert [w["status"] for w in run["workers"]] == ["completed", "completed"], run
        assert [w["wave"] for w in run["workers"]] == [0, 1], run
        return anthropic_sse("DAG_ALL_OK")

    srv = MockAnthropic(handler)
    try:
        p = run_gauss(srv.url, work, session, "run dag tests")
        assert p.returncode == 0, f"rc={p.returncode} stderr={p.stderr} stdout={p.stdout}"
        out = json.loads(p.stdout.strip().splitlines()[-1])
        assert out["text"] == "DAG_ALL_OK", out
        assert worker_order == ["worker-a", "worker-b"], f"wrong wave order: {worker_order}"
        assert seen_upstream["b_saw_a"], "worker-b did not receive worker-a upstream output"
        print("PASS 1/3: USAP 2-wave DAG execution, upstream handoff, overlap & cycle rejection")
    finally:
        srv.close()
        shutil.rmtree(work, ignore_errors=True)

def test_usap_failure_cascade():
    work = Path(tempfile.mkdtemp(prefix="gauss-v217-fail-"))
    session = work / "session.json"
    downstream_ran = {"flag": False}

    def handler(idx, body):
        msgs = body["messages"]
        first_txt = str(msgs[0]["content"])
        if "Worker label: bad-root" in first_txt:
            return (400, json.dumps({"error": {"message": "synthetic worker failure"}}).encode())
        if "Worker label: downstream" in first_txt:
            downstream_ran["flag"] = True
            return anthropic_sse("SHOULD_NOT_RUN")
        user_turns = [m for m in msgs if m["role"] == "user"]
        if len(user_turns) == 1:
            return anthropic_sse(("usap_subagents", {
                "goal": "cascade check",
                "tasks": [
                    {"label": "bad-root", "task": "fail"},
                    {"label": "downstream", "task": "should cancel", "dependsOn": ["bad-root"]},
                ],
            }))
        run = json.loads(user_turns[-1]["content"][0]["content"])
        assert run["state"] == "failed", run
        assert run["workers"][0]["status"] == "failed", run
        assert run["workers"][1]["status"] == "cancelled", run
        assert "upstream dependency 'bad-root'" in run["workers"][1]["output"], run
        return anthropic_sse("CASCADE_OK")

    srv = MockAnthropic(handler)
    try:
        p = run_gauss(srv.url, work, session, "run failure cascade test")
        assert p.returncode == 0, f"rc={p.returncode} stderr={p.stderr}"
        assert not downstream_ran["flag"], "downstream worker executed despite upstream failure!"
        print("PASS 2/3: USAP upstream failure cascades cancellation to dependent workers")
    finally:
        srv.close()
        shutil.rmtree(work, ignore_errors=True)

def test_ultraplan_todo_ops():
    work = Path(tempfile.mkdtemp(prefix="gauss-v217-todo-"))
    session = work / "session.json"

    def handler(idx, body):
        msgs = body["messages"]
        turn = len([m for m in msgs if m["role"] == "user"])
        if turn == 1:
            return anthropic_sse(
                ("todo", {"op": "init", "list": [
                    {"phase": "Inspect", "items": ["read code", "review tests"]},
                    {"phase": "Build", "items": ["ship binary"]},
                ]}),
                ("todo", {"op": "block", "task": "read", "reason": "awaiting spec"}),
            )
        if turn == 2:
            t1 = json.loads(msgs[-1]["content"][1]["content"])
            assert t1["changed"][0]["status"] == "blocked" and t1["changed"][0]["reason"] == "awaiting spec", t1
            assert t1["active"] == {"id": 2, "task": "review tests"}, t1
            return anthropic_sse(
                ("todo", {"op": "unblock", "task": "read code"}),
                ("todo", {"op": "done", "items": ["read code", "review tests", "ship binary"]}),
            )
        t2 = json.loads(msgs[-1]["content"][1]["content"])
        assert (t2["open"], t2["done"]) == (0, 3), t2
        return anthropic_sse("ULTRAPLAN_TODO_OK")

    srv = MockAnthropic(handler)
    try:
        p = run_gauss(srv.url, work, session, "run ultraplan todo ops")
        assert p.returncode == 0, f"rc={p.returncode} stderr={p.stderr}"
        out = json.loads(p.stdout.strip().splitlines()[-1])
        assert out["text"] == "ULTRAPLAN_TODO_OK", out
        print("PASS 3/3: UltraPlan phased todo ops (init/list, prefix match, block+reason, auto-promote, unblock, bulk done)")
    finally:
        srv.close()
        shutil.rmtree(work, ignore_errors=True)

if __name__ == "__main__":
    test_usap_dag_and_conflicts()
    test_usap_failure_cascade()
    test_ultraplan_todo_ops()
    print("ALL V2.1.7 E2E TESTS PASSED!")
