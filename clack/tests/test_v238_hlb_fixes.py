#!/usr/bin/env python3
"""Regressions for Gauss 2.3.8: ATIF-v1.7 subagent trajectories, compiler-gated Clack, 429 & --print retries, worker limits, effort default, reply-room compaction."""
import http.server
import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BIN = Path(os.environ.get('GAUSS_BIN', Path(__file__).resolve().parents[1] / '.clack-out/gauss')).resolve()


def chat_sse(chunks, finish='stop', usage=None):
    lines = []
    for c in chunks:
        lines.append(f'data: {json.dumps(c)}\n\n')
    if finish is not None:
        end = {'choices': [{'delta': {}, 'finish_reason': finish}]}
        if usage is not None:
            end['usage'] = usage
        lines.append(f'data: {json.dumps(end)}\n\n')
    lines.append('data: [DONE]\n\n')
    return ''.join(lines)


class ScriptedChatServer:
    def __init__(self, handler_fn):
        self.handler_fn = handler_fn
        self.requests = []
        self.lock = threading.Lock()
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get('Content-Length', '0'))
                raw = self.rfile.read(n).decode('utf-8', 'replace')
                body = json.loads(raw)
                with parent.lock:
                    idx = len(parent.requests)
                    parent.requests.append(body)
                status, payload, content_type, cut_mid = parent.handler_fn(idx, body)
                self.send_response(status)
                self.send_header('Content-Type', content_type)
                data = payload.encode('utf-8')
                if not cut_mid:
                    self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                self.wfile.flush()

            def log_message(self, fmt, *args):
                pass

        self.srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.port = self.srv.server_address[1]
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()

    @property
    def base(self):
        return f'http://127.0.0.1:{self.port}/v1'

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


class V238HlbFixesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.work = self.root / 'work'
        self.work.mkdir()
        base_env = {k: v for k, v in os.environ.items() if k not in ('GAUSS_WORKER', 'GAUSS_ATIF_PATH', 'GAUSS_ATIF_TRAJECTORY_ID', 'GAUSS_CONTEXT_WINDOW', 'GAUSS_MAX_OUTPUT_TOKENS')}
        self.env = {
            **base_env,
            'HOME': str(self.root / 'home'),
            'GAUSS_CONFIG_DIR': str(self.root / 'cfg'),
            'GAUSS_SESSIONS_DIR': str(self.root / 'sessions'),
            'GAUSS_NO_UPDATE_CHECK': '1',
            'GAUSS_MAX_RETRIES': '2',
            'GAUSS_RETRY_MS': '20',
            'GAUSS_ULTRACOMPRESS_BIN': '/nonexistent',
            'OPENAI_API_KEY': 'test-key',
        }
        (self.root / 'home').mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def test_1_atif_v17_subagent_trajectories_sync_and_background_and_env_isolation(self):
        """Both sync and background subagents embed into subagent_trajectories with valid SubagentTrajectoryRef; GAUSS_ATIF_PATH never clobbers parent."""
        calls_seen = {'parent': 0, 'worker': 0}

        def respond(idx, body):
            msgs = body['messages']
            sys_txt = msgs[0]['content']
            is_worker = 'bounded parallel worker' in json.dumps(msgs)
            if is_worker:
                calls_seen['worker'] += 1
                if len(msgs) == 2:
                    tc = {'id': f'wcall_{idx}', 'type': 'function', 'function': {'name': 'bash', 'arguments': json.dumps({'command': 'echo worker-ran'})}}
                    sse = chat_sse([
                        {'choices': [{'delta': {'reasoning_content': 'worker thinking', 'tool_calls': [{'index': 0, **tc}]}}]},
                    ], finish='tool_calls', usage={'prompt_tokens': 50, 'completion_tokens': 10})
                    return 200, sse, 'text/event-stream', False
                sse = chat_sse([
                    {'choices': [{'delta': {'content': 'worker finished cleanly'}}]},
                ], finish='stop', usage={'prompt_tokens': 70, 'completion_tokens': 12})
                return 200, sse, 'text/event-stream', False
            calls_seen['parent'] += 1
            if calls_seen['parent'] == 1:
                # Sync subagent call
                tc = {'id': 'p_sync', 'type': 'function', 'function': {'name': 'usap_subagents', 'arguments': json.dumps({
                    'goal': 'sync check',
                    'tasks': [{'label': 'alpha', 'task': 'run echo worker-ran'}],
                })}}
                sse = chat_sse([
                    {'choices': [{'delta': {'tool_calls': [{'index': 0, **tc}]}}]},
                ], finish='tool_calls', usage={'prompt_tokens': 100, 'completion_tokens': 20})
                return 200, sse, 'text/event-stream', False
            if calls_seen['parent'] == 2:
                # Background subagent call
                tc = {'id': 'p_bg', 'type': 'function', 'function': {'name': 'usap_subagents', 'arguments': json.dumps({
                    'goal': 'bg check',
                    'background': True,
                    'tasks': [{'label': 'beta', 'task': 'run echo worker-ran'}],
                })}}
                sse = chat_sse([
                    {'choices': [{'delta': {'tool_calls': [{'index': 0, **tc}]}}]},
                ], finish='tool_calls', usage={'prompt_tokens': 120, 'completion_tokens': 20})
                return 200, sse, 'text/event-stream', False
            if calls_seen['parent'] == 3:
                tc = {'id': 'p_wait', 'type': 'function', 'function': {'name': 'usap_hub', 'arguments': json.dumps({
                    'action': 'wait',
                })}}
                sse = chat_sse([
                    {'choices': [{'delta': {'tool_calls': [{'index': 0, **tc}]}}]},
                ], finish='tool_calls', usage={'prompt_tokens': 140, 'completion_tokens': 15})
                return 200, sse, 'text/event-stream', False
            sse = chat_sse([
                {'choices': [{'delta': {'content': 'all workers done'}}]},
            ], finish='stop', usage={'prompt_tokens': 160, 'completion_tokens': 10})
            return 200, sse, 'text/event-stream', False

        srv = ScriptedChatServer(respond)
        try:
            trace = self.root / 'trajectory.json'
            env = {**self.env, 'GAUSS_ATIF_PATH': str(trace)}
            proc = subprocess.run(
                [str(BIN), '--provider', 'openai-chat', '--model', 'mock-sub', '--base-url', srv.base,
                 '--api-key-env', 'OPENAI_API_KEY', '--context-window', '65536', '--max-output-tokens', '2048',
                 '--no-persist', '--json', '--print'],
                input='delegate twice', cwd=self.work, env=env, text=True, capture_output=True, timeout=30,
            )
            self.assertEqual(proc.returncode, 0, (proc.stderr, proc.stdout))
            self.assertEqual(json.loads(proc.stdout)['text'], 'all workers done')
            # Verify workers inherited --max-output-tokens (sent as max_tokens=2048)
            worker_reqs = [r for r in srv.requests if 'bounded parallel worker' in json.dumps(r['messages'])]
            self.assertGreaterEqual(len(worker_reqs), 4)
            for wr in worker_reqs:
                self.assertEqual(wr.get('max_tokens'), 2048)

            doc = json.loads(trace.read_text())
            self.assertEqual(doc['schema_version'], 'ATIF-v1.7')
            subs = doc.get('subagent_trajectories') or []
            self.assertEqual(len(subs), 2, json.dumps(doc, indent=2))
            tids = [s['trajectory_id'] for s in subs]
            self.assertEqual(len(set(tids)), 2)
            for sub in subs:
                self.assertEqual(sub['schema_version'], 'ATIF-v1.7')
                self.assertEqual(sub['agent']['model_name'], 'mock-sub')
                self.assertGreaterEqual(len(sub['steps']), 4)
                self.assertEqual([st['step_id'] for st in sub['steps']], list(range(1, len(sub['steps']) + 1)))
                self.assertEqual(sub['final_metrics']['total_prompt_tokens'], 120)
                self.assertEqual(sub['final_metrics']['total_completion_tokens'], 22)
                self.assertNotIn('subagent_trajectories', sub)

            # Verify EVERY subagent observation (sync dispatch, backfilled background dispatch, AND usap_hub wait) links valid trajectory_ids
            by_call = {}
            for st in doc['steps']:
                obs = st.get('observation') or {}
                for r in obs.get('results') or []:
                    by_call[r['source_call_id']] = [ref['trajectory_id'] for ref in (r.get('subagent_trajectory_ref') or [])]
            self.assertEqual(len(by_call.get('p_sync', [])), 1, by_call)
            self.assertEqual(len(by_call.get('p_bg', [])), 1, by_call)
            self.assertEqual(by_call.get('p_bg'), by_call.get('p_wait'), by_call)
            self.assertEqual(set(by_call['p_sync'] + by_call['p_bg']), set(tids), (by_call, tids))
            # Parent final_metrics covers parent steps only (100+120+140+160 = 520)
            self.assertEqual(doc['final_metrics']['total_prompt_tokens'], 520)
        finally:
            srv.close()

    def test_2_worker_inherits_context_window_flag_without_env(self):
        """Workers inherit --context-window even when GAUSS_CONTEXT_WINDOW env is unset."""
        # Pass a small --context-window 8192 and have worker run 4 big bash outputs so worker compacts!
        def respond(idx, body):
            msgs = body['messages']
            is_worker = 'bounded parallel worker' in json.dumps(msgs)
            if is_worker:
                tool_count = sum(1 for m in msgs if m.get('role') == 'tool')
                # Worker requests keep incrementing via idx; stop after 4 tool turns in worker
                w_reqs = [r for r in srv.requests if 'bounded parallel worker' in json.dumps(r['messages'])]
                if len(w_reqs) <= 4:
                    tc = {'id': f'w_{len(w_reqs)}', 'type': 'function', 'function': {'name': 'bash', 'arguments': json.dumps({'command': 'printf "%09000d" 1'})}}
                    return 200, chat_sse([{'choices': [{'delta': {'tool_calls': [{'index': 0, **tc}]}}]}], finish='tool_calls'), 'text/event-stream', False
                return 200, chat_sse([{'choices': [{'delta': {'content': 'worker-compacted-ok'}}]}]), 'text/event-stream', False
            if len(msgs) == 2:
                tc = {'id': 'p1', 'type': 'function', 'function': {'name': 'usap_subagents', 'arguments': json.dumps({
                    'goal': 'compact test',
                    'tasks': [{'label': 'c1', 'task': 'emit output'}],
                })}}
                return 200, chat_sse([{'choices': [{'delta': {'tool_calls': [{'index': 0, **tc}]}}]}], finish='tool_calls'), 'text/event-stream', False
            return 200, chat_sse([{'choices': [{'delta': {'content': 'parent-ok'}}]}]), 'text/event-stream', False

        srv = ScriptedChatServer(respond)
        try:
            env = {k: v for k, v in self.env.items() if k != 'GAUSS_CONTEXT_WINDOW'}
            proc = subprocess.run(
                [str(BIN), '--provider', 'openai-chat', '--model', 'mock-cw', '--base-url', srv.base,
                 '--api-key-env', 'OPENAI_API_KEY', '--context-window', '8192', '--no-persist', '--json', '-p', 'go'],
                cwd=self.work, env=env, text=True, capture_output=True, timeout=30,
            )
            self.assertEqual(proc.returncode, 0, (proc.stderr, proc.stdout))
            w_reqs = [r for r in srv.requests if 'bounded parallel worker' in json.dumps(r['messages'])]
            self.assertEqual(len(w_reqs), 5)
            # Without --context-window forwarded, 200K heuristic would NOT compact 36KB of output!
            last_tool_ids = [m.get('tool_call_id') for m in w_reqs[-1]['messages'] if m.get('role') == 'tool']
            self.assertNotIn('w_1', last_tool_ids, 'expected worker to compact under inherited 8192 context window')
        finally:
            srv.close()

        # Different-model worker must NOT inherit parent --max-output-tokens or GAUSS_MAX_OUTPUT_TOKENS
        def respond_other_model(idx, body):
            is_worker = 'bounded parallel worker' in json.dumps(body['messages'])
            if is_worker:
                return 200, chat_sse([{'choices': [{'delta': {'content': 'other-model-ok'}}]}]), 'text/event-stream', False
            if idx == 0:
                tc = {'id': 'p_diff', 'type': 'function', 'function': {'name': 'usap_subagents', 'arguments': json.dumps({
                    'goal': 'diff model',
                    'tasks': [{'label': 'm2', 'model': 'other-model', 'task': 'say ok'}],
                })}}
                return 200, chat_sse([{'choices': [{'delta': {'tool_calls': [{'index': 0, **tc}]}}]}], finish='tool_calls'), 'text/event-stream', False
            return 200, chat_sse([{'choices': [{'delta': {'content': 'done-diff'}}]}]), 'text/event-stream', False

        srv_diff = ScriptedChatServer(respond_other_model)
        try:
            proc2 = subprocess.run(
                [str(BIN), '--provider', 'openai-chat', '--model', 'parent-model', '--base-url', srv_diff.base,
                 '--api-key-env', 'OPENAI_API_KEY', '--context-window', '16384', '--max-output-tokens', '2048',
                 '--no-persist', '--json', '-p', 'go'],
                cwd=self.work, env={**self.env, 'GAUSS_MAX_OUTPUT_TOKENS': '2048'}, text=True, capture_output=True, timeout=25,
            )
            self.assertEqual(proc2.returncode, 0, (proc2.stderr, proc2.stdout))
            w_reqs2 = [r for r in srv_diff.requests if 'bounded parallel worker' in json.dumps(r['messages'])]
            self.assertEqual(len(w_reqs2), 1)
            self.assertEqual(w_reqs2[0]['model'], 'other-model')
            self.assertNotIn('max_tokens', w_reqs2[0], 'different-model worker must not inherit parent max_tokens')
        finally:
            srv_diff.close()

    def test_3_clack_first_gated_on_c_compiler(self):
        """Auto clackFirst is false when no C compiler is on PATH, true when CC/compiler is present, and explicit config overrides."""
        fake_bin = self.root / 'fake-bin'
        fake_bin.mkdir()
        (fake_bin / 'clack').write_text('#!/bin/sh\necho "clack 0.10.9"\n')
        (fake_bin / 'clack').chmod(0o755)

        # PATH with clack ONLY (no cc/clang/gcc)
        env_no_cc = {**self.env, 'PATH': str(fake_bin)}
        env_no_cc.pop('CC', None)
        res = subprocess.run([str(BIN), 'doctor', '--json'], env=env_no_cc, text=True, capture_output=True, check=True)
        info = json.loads(res.stdout)
        self.assertFalse(info['clackFirst'], info)
        self.assertEqual(info['clackCompiler'], '')
        self.assertEqual(os.path.realpath(info['clackBin']), os.path.realpath(fake_bin / 'clack'))

        # Adding a fake cc enables clackFirst automatically
        (fake_bin / 'cc').write_text('#!/bin/sh\nexit 0\n')
        (fake_bin / 'cc').chmod(0o755)
        res2 = subprocess.run([str(BIN), 'doctor', '--json'], env=env_no_cc, text=True, capture_output=True, check=True)
        info2 = json.loads(res2.stdout)
        self.assertTrue(info2['clackFirst'], info2)
        self.assertEqual(os.path.realpath(info2['clackCompiler']), os.path.realpath(fake_bin / 'cc'))

        # Explicit CC pointing to nonexistent binary disables auto clackFirst
        res3 = subprocess.run([str(BIN), 'doctor', '--json'], env={**env_no_cc, 'CC': '/nonexistent/cc'}, text=True, capture_output=True, check=True)
        info3 = json.loads(res3.stdout)
        self.assertFalse(info3['clackFirst'], info3)

        # Explicit config clackFirst: true overrides missing compiler when clack binary exists
        cfg_dir = self.root / 'cfg-override'
        cfg_dir.mkdir()
        (cfg_dir / 'config.json').write_text('{"clackFirst": true}\n')
        res4 = subprocess.run([str(BIN), 'doctor', '--json'], env={**env_no_cc, 'CC': '/nonexistent/cc', 'GAUSS_CONFIG_DIR': str(cfg_dir)}, text=True, capture_output=True, check=True)
        info4 = json.loads(res4.stdout)
        self.assertTrue(info4['clackFirst'], info4)

    def test_4_retry_429_and_print_midstream_drop_and_effort_default(self):
        """HTTP 429 retries and recovers; plain --print retries mid-stream drop without duplicating partial text; --effort default omits reasoning_effort."""
        # Case A: 429 then success, with --effort default
        def respond_429(idx, body):
            if idx == 0:
                return 429, '{"error":{"message":"rate limited"}}', 'application/json', False
            return 200, chat_sse([{'choices': [{'delta': {'content': 'recovered-429'}}]}]), 'text/event-stream', False

        srv = ScriptedChatServer(respond_429)
        try:
            proc = subprocess.run(
                [str(BIN), '--provider', 'openai-chat', '--model', 'mock', '--base-url', srv.base,
                 '--api-key-env', 'OPENAI_API_KEY', '--effort', 'default', '--no-persist', '--json', '--print'],
                input='hi', cwd=self.work, env=self.env, text=True, capture_output=True, timeout=20,
            )
            self.assertEqual(proc.returncode, 0, (proc.stderr, proc.stdout))
            self.assertEqual(json.loads(proc.stdout)['text'], 'recovered-429')
            self.assertEqual(len(srv.requests), 2)
            self.assertNotIn('reasoning_effort', srv.requests[0])
        finally:
            srv.close()

        # Case B: plain --print (no --json) drops mid-stream after partial text, retries cleanly and prints final answer once
        def respond_drop(idx, body):
            if idx == 0:
                partial = f'data: {json.dumps({"choices": [{"delta": {"content": "HALF"}}]})}\n\n'
                return 200, partial, 'text/event-stream', True
            return 200, chat_sse([{'choices': [{'delta': {'content': 'WHOLE ANSWER'}}]}]), 'text/event-stream', False

        for extra_flags, inp in ((['--print'], 'hi'), (['--print', 'hi'], '')):
            srv2 = ScriptedChatServer(respond_drop)
            try:
                proc2 = subprocess.run(
                    [str(BIN), '--provider', 'openai-chat', '--model', 'mock', '--base-url', srv2.base,
                     '--api-key-env', 'OPENAI_API_KEY', '--no-persist', *extra_flags],
                    input=inp, cwd=self.work, env=self.env, text=True, capture_output=True, timeout=20,
                )
                self.assertEqual(proc2.returncode, 0, (extra_flags, proc2.stderr, proc2.stdout))
                self.assertEqual(proc2.stdout, 'WHOLE ANSWER\n')
                self.assertEqual(len(srv2.requests), 2)
            finally:
                srv2.close()

    def test_5_compaction_reserves_max_output_tokens(self):
        """Compaction triggers earlier when --max-output-tokens reserves reply room."""
        # Context 32768, max-output 12000 -> reserve 16096 -> prompt budget 16672 tokens (~66KB).
        # 5 tool outputs of 16KB = 80KB (~20K tokens): exceeds 16672 budget, so earlier tool output gets compacted!
        def respond(idx, body):
            if idx < 5:
                tc = {'id': f'c{idx+1}', 'type': 'function', 'function': {'name': 'bash', 'arguments': json.dumps({'command': 'printf "%016000d" 1'})}}
                return 200, chat_sse([{'choices': [{'delta': {'tool_calls': [{'index': 0, **tc}]}}]}], finish='tool_calls'), 'text/event-stream', False
            return 200, chat_sse([{'choices': [{'delta': {'content': 'done'}}]}]), 'text/event-stream', False

        srv = ScriptedChatServer(respond)
        try:
            proc = subprocess.run(
                [str(BIN), '--provider', 'openai-chat', '--model', 'mock', '--base-url', srv.base,
                 '--api-key-env', 'OPENAI_API_KEY', '--context-window', '32768', '--max-output-tokens', '12000',
                 '--no-persist', '--json', '-p', 'go'],
                cwd=self.work, env=self.env, text=True, capture_output=True, timeout=25,
            )
            self.assertEqual(proc.returncode, 0, (proc.stderr, proc.stdout))
            last_ids = [m.get('tool_call_id') for m in srv.requests[-1]['messages'] if m.get('role') == 'tool']
            self.assertNotIn('c1', last_ids, 'expected compaction under reply-room reserve')
        finally:
            srv.close()


if __name__ == '__main__':
    unittest.main()
