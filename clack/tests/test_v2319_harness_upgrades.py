#!/usr/bin/env python3
"""Regressions for Gauss 2.3.19 harness-leaderboard-derived upgrades."""
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

BIN = Path(os.environ.get('GAUSS_BIN', Path(__file__).resolve().parents[1] / '.clack-out/gauss')).resolve()


def chat_sse(chunks, finish='stop', usage=None):
    lines = [f'data: {json.dumps(c)}\n\n' for c in chunks]
    end = {'choices': [{'delta': {}, 'finish_reason': finish}]}
    if usage:
        end['usage'] = usage
    lines.append(f'data: {json.dumps(end)}\n\n')
    lines.append('data: [DONE]\n\n')
    return ''.join(lines)


def tool_call_sse(calls):
    chunks = []
    for idx, (cid, name, args) in enumerate(calls):
        chunks.append({'choices': [{'delta': {'tool_calls': [
            {'index': idx, 'id': cid, 'type': 'function',
             'function': {'name': name, 'arguments': json.dumps(args)}}
        ]}}]})
    return chat_sse(chunks, finish='tool_calls', usage={'prompt_tokens': 100, 'completion_tokens': 20})


def text_sse(text, reasoning=None):
    chunks = []
    if reasoning is not None:
        chunks.append({'choices': [{'delta': {'reasoning_content': reasoning}}]})
    if text:
        chunks.append({'choices': [{'delta': {'content': text}}]})
    return chat_sse(chunks, finish='stop', usage={'prompt_tokens': 100, 'completion_tokens': 20})


class MockServer:
    def __init__(self, handler):
        self.handler = handler
        self.requests = []
        parent = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                n = int(self.headers.get('Content-Length', '0'))
                body = json.loads(self.rfile.read(n).decode('utf-8', 'replace'))
                idx = len(parent.requests)
                parent.requests.append(body)
                status, payload, ctype, hdrs = parent.handler(idx, body)
                self.send_response(status)
                self.send_header('Content-Type', ctype)
                for k, v in (hdrs or {}).items():
                    self.send_header(k, v)
                data = payload.encode('utf-8')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), H)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


class V2319HarnessUpgrades(unittest.TestCase):
    def run_gauss(self, handler, extra_args=None, extra_env=None, provider='openai-chat', timeout=25):
        srv = MockServer(handler)
        self.addCleanup(srv.close)
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        env = dict(os.environ)
        for k in list(env):
            if k.startswith('GAUSS_'):
                env.pop(k, None)
        env.update({
            'HOME': td.name,
            'GAUSS_CONFIG_DIR': td.name,
            'GAUSS_NO_UPDATE_CHECK': '1',
            'GAUSS_ULTRACOMPRESS_BIN': '/nonexistent',
            'GAUSS_RETRY_MS': '40',
        })
        if extra_env:
            env.update(extra_env)
        cmd = [str(BIN), '--provider', provider, '--model', 'mock', '--api-key', 'local',
               '--base-url', f'http://127.0.0.1:{srv.port}/v1', '--json', '-p', 'go']
        if extra_args:
            cmd.extend(extra_args)
        t0 = time.monotonic()
        p = subprocess.run(cmd, cwd=td.name, env=env, capture_output=True, text=True, timeout=timeout)
        dt_ms = int((time.monotonic() - t0) * 1000)
        return p, dt_ms, srv.requests, Path(td.name)

    def test_bg_daemon_returns_immediately_and_survives(self):
        def h(idx, body):
            if idx == 0:
                return 200, tool_call_sse([('c1', 'bash', {'command': 'sleep 4 & echo $! > bg.pid; echo BG_OK'})]), 'text/event-stream', None
            if idx == 1:
                return 200, tool_call_sse([('c2', 'bash', {'command': 'pid=$(cat bg.pid); kill -0 "$pid" && echo ALIVE; kill "$pid" 2>/dev/null || true'})]), 'text/event-stream', None
            return 200, text_sse('done'), 'text/event-stream', None
        p, dt, reqs, _ = self.run_gauss(h)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertLess(dt, 2000)
        self.assertIn('BG_OK', reqs[1]['messages'][-1]['content'])
        self.assertIn('ALIVE', reqs[2]['messages'][-1]['content'])

    def test_progress_cr_collapse_preserves_crlf_short_cr_and_raw_file(self):
        def h(idx, body):
            if idx == 0:
                cmd = (
                    "python3 -c 'import sys; cr=chr(13); nl=chr(10); "
                    "[sys.stdout.write(f\"DL {i:04d}/2000{cr}\") for i in range(2000)]; "
                    "sys.stdout.write(f\"DONE_BAR{nl}\"); "
                    "sys.stdout.write(f\"KEEP_THIS{cr}AND_THIS{nl}\"); "
                    "sys.stdout.write(f\"WIN_CRLF{cr}{nl}\")'"
                )
                return 200, tool_call_sse([('c1', 'bash', {'command': cmd})]), 'text/event-stream', None
            return 200, text_sse('done'), 'text/event-stream', None
        p, _, reqs, _ = self.run_gauss(h)
        self.assertEqual(p.returncode, 0, p.stderr)
        out = reqs[1]['messages'][-1]['content']
        self.assertIn('[progress: 2000 frames collapsed] DONE_BAR', out)
        self.assertIn('KEEP_THIS\rAND_THIS', out)
        self.assertIn('WIN_CRLF\r\n', out)

    def test_head13_tail23_line_boundary_and_sed_hint(self):
        def h(idx, body):
            if idx == 0:
                cmd = "python3 -c 'print(\"HEAD_0\"); [print(f\"LINE_{i:04d}_\" + \"x\"*80) for i in range(1, 350)]; print(\"TAIL_ERR_999\")'"
                return 200, tool_call_sse([('c1', 'bash', {'command': cmd})]), 'text/event-stream', None
            return 200, text_sse('done'), 'text/event-stream', None
        p, _, reqs, _ = self.run_gauss(h)
        self.assertEqual(p.returncode, 0, p.stderr)
        out = reqs[1]['messages'][-1]['content']
        m = out.find('[... ')
        self.assertGreater(m, 0)
        self.assertGreater(len(out) - m, m * 1.5)
        self.assertIn('lines ', out)
        self.assertIn("sed -n '", out)
        self.assertIn('TAIL_ERR_999', out)

    def test_quiet_env_defaults_respect_user_override(self):
        def h(idx, body):
            if idx == 0:
                return 200, tool_call_sse([('c1', 'bash', {'command': 'printf "%s|%s|%s|%s|%s" "$PAGER" "$GIT_PAGER" "$MANPAGER" "$PIP_PROGRESS_BAR" "$TQDM_DISABLE"'})]), 'text/event-stream', None
            return 200, text_sse('done'), 'text/event-stream', None
        p, _, reqs, _ = self.run_gauss(h, extra_env={'PAGER': 'custom-pager', 'GIT_PAGER': '', 'MANPAGER': '', 'PIP_PROGRESS_BAR': '', 'TQDM_DISABLE': ''})
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn('custom-pager|cat|cat|off|1', reqs[1]['messages'][-1]['content'])

    def test_overflow_400_recovery_preserves_atif_and_ignores_rate_limit(self):
        # 1) Real overflow recovers cleanly and records post-recovery steps in ATIF without stacking preambles
        def h_ov(idx, body):
            if idx == 0:
                return 200, tool_call_sse([('c1', 'bash', {'command': 'python3 -c "print(\'A\'*6000)"'})]), 'text/event-stream', None
            if idx == 1:
                return 200, tool_call_sse([('c2', 'bash', {'command': 'python3 -c "print(\'B\'*6000)"'})]), 'text/event-stream', None
            if idx == 2:
                return 400, json.dumps({'error': {'message': 'maximum context length exceeded: prompt is too long'}}), 'application/json', None
            if idx == 3:
                return 200, tool_call_sse([('c3', 'bash', {'command': 'echo AFTER_OVERFLOW'})]), 'text/event-stream', None
            return 200, text_sse('RECOVERED'), 'text/event-stream', None
        with tempfile.TemporaryDirectory() as td:
            atif_path = Path(td) / 'traj.json'
            sess_path = Path(td) / 'sess.json'
            p, _, reqs, _ = self.run_gauss(h_ov, extra_args=['--context-window', '16384', '--atif', str(atif_path), '--session', str(sess_path)])
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertIn('RECOVERED', p.stdout)
            traj = json.loads(atif_path.read_text())
            self.assertIn('AFTER_OVERFLOW', json.dumps(traj))
            saved = sess_path.read_text()
            self.assertNotIn('[Earlier requests;', saved)

        # 2) Rate-limit "Too many tokens per minute" must NOT trigger compaction
        def h_rl(idx, body):
            if idx == 0:
                return 200, tool_call_sse([('c1', 'bash', {'command': 'echo KEEP_ME'})]), 'text/event-stream', None
            return 400, json.dumps({'error': {'code': 'rate_limit_exceeded', 'message': 'Too many tokens per minute'}}), 'application/json', None
        with tempfile.TemporaryDirectory() as td:
            sess_path = Path(td) / 'sess.json'
            p, _, reqs, _ = self.run_gauss(h_rl, extra_args=['--session', str(sess_path)])
            self.assertNotEqual(p.returncode, 0)
            self.assertEqual(len(reqs), 2)
            self.assertIn('KEEP_ME', sess_path.read_text())

    def test_transient_503_retries_up_to_4_times(self):
        def h(idx, body):
            if idx < 4:
                return 503, json.dumps({'error': {'message': 'temporarily overloaded'}}), 'application/json', None
            return 200, text_sse('OK_AFTER_4'), 'text/event-stream', None
        p, _, reqs, _ = self.run_gauss(h)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(len(reqs), 5)
        self.assertIn('OK_AFTER_4', p.stdout)

    def test_thinking_only_recovery_resets_and_records_atif(self):
        def h(idx, body):
            if idx == 0:
                return 200, text_sse('', reasoning='thinking step 1'), 'text/event-stream', None
            if idx == 1:
                return 200, tool_call_sse([('c1', 'bash', {'command': 'echo MID_STEP'})]), 'text/event-stream', None
            if idx in (2, 3):
                # Counter reset after MID_STEP so 2 more consecutive thinking-only replies still recover
                return 200, text_sse('', reasoning=f'thinking step {idx}'), 'text/event-stream', None
            return 200, text_sse('FINAL_OK'), 'text/event-stream', None
        with tempfile.TemporaryDirectory() as td:
            atif_path = Path(td) / 'traj.json'
            p, _, reqs, _ = self.run_gauss(h, extra_args=['--atif', str(atif_path)])
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertIn('FINAL_OK', p.stdout)
            traj_txt = atif_path.read_text()
            self.assertIn('thinking step 1', traj_txt)
            self.assertIn('[thinking only]', json.dumps(reqs[1]['messages']))

    def test_aliases_timeout_script_and_view_image(self):
        def h(idx, body):
            if idx == 0:
                return 200, tool_call_sse([('c1', 'bash', {'script': 'sleep 2', 'timeout': 1})]), 'text/event-stream', None
            if idx == 1:
                return 200, tool_call_sse([('c2', 'bash', {'command': 'sleep 1 && echo BIG_SEC_OK', 'timeout': 1200})]), 'text/event-stream', None
            return 200, text_sse('done'), 'text/event-stream', None
        p, _, reqs, _ = self.run_gauss(h)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn('[timeout 1s', reqs[1]['messages'][-1]['content'])
        self.assertIn('BIG_SEC_OK', reqs[2]['messages'][-1]['content'])

    def test_doom_loop_triggers_on_failing_repeats_only(self):
        def h(idx, body):
            if idx < 3:
                return 200, tool_call_sse([(f'c{idx}', 'bash', {'command': 'echo fail_same && exit 1'})]), 'text/event-stream', None
            if idx < 6:
                # Polling (exit 0, non-empty output) must NOT trigger loop warning
                return 200, tool_call_sse([(f'p{idx}', 'bash', {'command': 'echo running'})]), 'text/event-stream', None
            if idx == 6:
                # Parallel identical calls in one step must NOT trigger loop warning
                return 200, tool_call_sse([
                    ('x1', 'bash', {'command': 'exit 1'}),
                    ('x2', 'bash', {'command': 'exit 1'}),
                    ('x3', 'bash', {'command': 'exit 1'}),
                ]), 'text/event-stream', None
            return 200, text_sse('done'), 'text/event-stream', None
        p, _, reqs, _ = self.run_gauss(h)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn('[loop warning]', reqs[3]['messages'][-1]['content'])
        self.assertNotIn('[loop warning]', reqs[6]['messages'][-1]['content'])
        self.assertNotIn('[loop warning]', reqs[7]['messages'][-1]['content'])

    def test_max_tokens_clamp_only_when_tight(self):
        def h(idx, body):
            if idx == 0:
                return 200, tool_call_sse([('c1', 'bash', {'command': 'python3 -c "print(\'X\'*12000)"'})]), 'text/event-stream', None
            return 200, text_sse('done'), 'text/event-stream', None
        # Tight 8192 window: 6000 must clamp below 6000
        p, _, reqs, _ = self.run_gauss(h, extra_args=['--context-window', '8192', '--max-output-tokens', '6000'])
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertLess(reqs[1]['max_tokens'], 6000)
        self.assertGreaterEqual(reqs[1]['max_tokens'], 1024)
        # Generous 200k window: 16384 must stay 16384
        p2, _, reqs2, _ = self.run_gauss(h, extra_args=['--context-window', '200000', '--max-output-tokens', '16384'])
        self.assertEqual(p2.returncode, 0, p2.stderr)
        self.assertEqual(reqs2[1]['max_tokens'], 16384)


    def test_view_image_aliases_and_raw_saved_cr_file(self):
        with tempfile.TemporaryDirectory() as td:
            img = Path(td) / 'tiny.gif'
            img.write_bytes(b'GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;')
            sess = Path(td) / 'sess.json'
            def h(idx, body):
                if idx == 0:
                    return 200, tool_call_sse([('v1', 'view_image', {'file_path': str(img)})]), 'text/event-stream', None
                if idx == 1:
                    cmd = (
                        "python3 -c 'import sys; cr=chr(13); nl=chr(10); "
                        "[sys.stdout.write(f\"FRAME_{i:04d}_\" + \"x\"*40 + cr) for i in range(600)]; "
                        "sys.stdout.write(\"LAST_FRAME\" + nl); "
                        "[sys.stdout.write(f\"BODY_{i:04d}_\" + \"y\"*80 + nl) for i in range(300)]'"
                    )
                    return 200, tool_call_sse([('c1', 'bash', {'command': cmd})]), 'text/event-stream', None
                return 200, text_sse('done'), 'text/event-stream', None
            p, _, reqs, _ = self.run_gauss(h, extra_args=['--session', str(sess)])
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertIn('image', reqs[1]['messages'][-2]['content'].lower())
            out = reqs[2]['messages'][-1]['content']
            self.assertIn('[progress: 600 frames collapsed] LAST_FRAME', out)
            saved_path = out.split('full output saved to ')[1].split(']')[0]
            raw_saved = Path(saved_path).read_bytes()
            self.assertIn(b'FRAME_0001_', raw_saved)
            self.assertIn(b'\r', raw_saved)

    def test_anthropic_190k_compacts_before_clamping_max_tokens(self):
        with tempfile.TemporaryDirectory() as td:
            sess = Path(td) / 'big.json'
            # Pre-seed ~190k estimated tokens (~760k chars) in session history
            big_msgs = [
                {'role': 'user', 'content': [{'type': 'text', 'text': 'first task'}]},
                {'role': 'assistant', 'content': [{'type': 'tool_use', 'id': 't1', 'name': 'bash', 'input': {'command': 'echo 1'}}]},
                {'role': 'tool', 'tool_use_id': 't1', 'name': 'bash', 'content': 'A' * 380000},
                {'role': 'assistant', 'content': [{'type': 'tool_use', 'id': 't2', 'name': 'bash', 'input': {'command': 'echo 2'}}]},
                {'role': 'tool', 'tool_use_id': 't2', 'name': 'bash', 'content': 'B' * 380000},
                {'role': 'assistant', 'content': [{'type': 'text', 'text': 'mid'}]},
            ]
            sess.write_text(json.dumps({'version': 1, 'turn': 2, 'todos': [], 'messages': big_msgs}))
            def h_ant(idx, body):
                payload = (
                    'event: content_block_delta\n'
                    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n'
                    'event: message_stop\n'
                    'data: {"type":"message_stop"}\n\n'
                )
                return 200, payload, 'text/event-stream', None
            p, _, reqs, _ = self.run_gauss(
                h_ant, provider='anthropic',
                extra_args=['--session', str(sess), '--context-window', '200000'],
            )
            self.assertEqual(p.returncode, 0, p.stderr)
            # Compaction should have fired before max_tokens could collapse below 16384
            self.assertEqual(reqs[0]['max_tokens'], 16384)


if __name__ == '__main__':
    unittest.main()
