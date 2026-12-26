#!/usr/bin/env python3
"""Stands in for a model: writes down every request, answers "ok". AGENT=<name> server.py <folder> [port]"""
import json, os, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

if len(sys.argv) < 2: sys.exit("usage: AGENT=<name> server.py <folder> [port]")
folder = Path(sys.argv[1]); folder.mkdir(parents=True, exist_ok=True)
seen = 0


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args): pass

    def reply(self, value):
        data = json.dumps(value).encode()
        self.send_response(200); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(data))); self.end_headers()
        self.wfile.write(data)

    def events(self, items):
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.end_headers()
        for kind, data in items:
            text = data if isinstance(data, str) else json.dumps(data)
            self.wfile.write(((f"event: {kind}\n" if kind else "") + f"data: {text}\n\n").encode())

    def do_GET(self):
        self.reply({"object": "list", "data": [{"id": "claude-sonnet-5-6", "object": "model", "type": "model", "display_name": "s"}]})

    def do_POST(self):
        global seen
        body = self.rfile.read(int(self.headers.get("content-length") or 0)).decode()
        seen += 1
        (folder / f"{os.environ.get('AGENT', 'agent')}-{seen:03}.json").write_text(json.dumps({"url": self.path, "body": body}))
        try: asked = json.loads(body)
        except ValueError: asked = {}
        model = asked.get("model")
        if "count_tokens" in self.path: return self.reply({"input_tokens": 10})
        if "/messages" in self.path:
            m = {"id": "msg_1", "type": "message", "role": "assistant", "model": model, "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 10, "output_tokens": 1}}
            if not asked.get("stream"): return self.reply({**m, "content": [{"type": "text", "text": "ok"}], "stop_reason": "end_turn"})
            parts = [("message_start", {"message": m}), ("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}}),
                     ("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": "ok"}}), ("content_block_stop", {"index": 0}),
                     ("message_delta", {"delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 1}}), ("message_stop", {})]
            return self.events([(k, {"type": k, **d}) for k, d in parts])
        if "/responses" in self.path:
            item = {"type": "message", "id": "m1", "role": "assistant", "status": "completed", "content": [{"type": "output_text", "text": "ok", "annotations": []}]}
            r = {"id": "r1", "object": "response", "model": model, "output": [item], "status": "completed",
                 "usage": {"input_tokens": 10, "output_tokens": 1, "total_tokens": 11, "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}}}
            return self.events([("response.created", {"type": "response.created", "response": {**r, "output": [], "status": "in_progress"}}),
                                ("response.output_item.done", {"type": "response.output_item.done", "output_index": 0, "item": item}),
                                ("response.completed", {"type": "response.completed", "response": r})])
        usage = {"prompt_tokens": 10, "completion_tokens": 1, "total_tokens": 11}
        c = {"id": "c1", "object": "chat.completion", "model": model, "created": 1}
        if not asked.get("stream"):
            return self.reply({**c, "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}], "usage": usage})
        c["object"] = "chat.completion.chunk"
        self.events([("", {**c, "choices": [{"index": 0, "delta": {"role": "assistant", "content": "ok"}, "finish_reason": None}]}),
                     ("", {**c, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}], "usage": usage}), ("", "[DONE]")])


ThreadingHTTPServer(("127.0.0.1", int(sys.argv[2]) if len(sys.argv) > 2 else 8911), Model).serve_forever()
