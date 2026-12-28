#!/usr/bin/env python3
"""Local Chat Completions fixtures for the native harness interface."""
import datetime
import http.server
import json
import os
import re
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[2]
BIN = Path(os.environ.get('GAUSS_BIN', Path(__file__).resolve().parents[1] / '.clack-out/gauss')).resolve()


def choice(**delta):
    return {'choices': [{'delta': delta}]}


def call(ident, command):
    return dict(id=ident, type='function', function=dict(name='bash', arguments=json.dumps(dict(command=command))))


def usage(n):
    return dict(prompt_tokens=10*n, completion_tokens=2*n, prompt_tokens_details=dict(cached_tokens=n))


def step(n, **delta):
    return [choice(**delta), dict(choices=[], usage=usage(n)), '[DONE]']


class Chat(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        server = self.server
        server.requests.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
        if server.trace.exists():
            server.snapshots.append((server.trace.stat().st_ino, json.loads(server.trace.read_text())))
        if not server.replies:
            self.send_error(400, 'unexpected request')
            return
        reply = server.replies.pop(0)
        self.send_response(200)
        stream = isinstance(reply, list)
        self.send_header('Content-Type', 'text/event-stream' if stream else 'application/json')
        self.end_headers()
        if not stream:
            self.wfile.write(json.dumps(reply).encode())
            return
        for event in reply:
            data = event if isinstance(event, str) else json.dumps(event)
            self.wfile.write(f'data: {data}\n\n'.encode())
            self.wfile.flush()


class Leaderboard(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name).resolve()
        self.trace = self.work / 'logs' / 'nested' / 'trajectory.json'
        self.config = self.work / 'config.json'
        self.env = dict(PATH=os.environ['PATH'], HOME=str(self.work), GAUSS_CONFIG_DIR=str(self.work),
                        GAUSS_NO_UPDATE_CHECK='1', GAUSS_MAX_RETRIES='0', GAUSS_ULTRACOMPRESS_BIN='/nonexistent')
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Chat)
        self.server.trace = self.trace
        self.server.replies, self.server.requests, self.server.snapshots = [], [], []
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        threading.Thread(target=self.server.serve_forever, args=(.02,), daemon=True).start()

    def invoke(self, *flags, stdin='', ok=True):
        args = [BIN, '--provider', 'openai-chat', '--model', 'mock', '--api-key', 'local', '--base-url',
                f'http://127.0.0.1:{self.server.server_port}/v1', *flags]
        proc = subprocess.run(args + (['--rpc'] if stdin else ['--json', '-p', 'hello']), cwd=self.work,
                              env=self.env, text=True, input=stdin, capture_output=True, timeout=25)
        self.assertEqual(proc.returncode == 0, ok, (proc.stderr, proc.stdout))
        if not ok:
            return proc.stderr
        self.assertFalse(self.server.replies, self.server.replies)
        return [json.loads(line) for line in proc.stdout.splitlines()] if stdin else json.loads(proc.stdout)

    def check_schema(self, doc):
        self.assertEqual(doc['schema_version'], 'ATIF-v1.6')
        self.assertTrue(doc['session_id'])
        ver = re.search(r'^version = "([^"]+)"', (ROOT / 'clack.toml').read_text(), re.M).group(1)
        self.assertEqual(doc['agent'], dict(name='gauss', version=ver, model_name='mock'))
        totals = dict(total_steps=len(doc['steps']), total_prompt_tokens=0, total_completion_tokens=0, total_cached_tokens=0)
        for index, row in enumerate(doc['steps'], 1):
            self.assertEqual(row['step_id'], index)
            self.assertIsInstance(row['message'], str)
            self.assertIn(row['source'], ('system', 'user', 'agent'))
            at = datetime.datetime.strptime(row['timestamp'], '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=datetime.timezone.utc)
            self.assertLess(abs((datetime.datetime.now(datetime.timezone.utc) - at).total_seconds()), 60)
            for key in ('tool_calls', 'observation', 'reasoning_content', 'metrics'):
                if key in row:
                    self.assertEqual(row['source'], 'agent')
                    self.assertTrue(row[key])
            if 'tool_calls' in row:
                self.assertEqual([c['tool_call_id'] for c in row['tool_calls']],
                                 [r['source_call_id'] for r in row['observation']['results']])
                for c in row['tool_calls']:
                    self.assertIsInstance(c['arguments'], dict)
            for name, count in row.get('metrics', {}).items():
                self.assertIs(type(count), int)
                totals['total_' + name] += count
        self.assertEqual(doc['final_metrics'], totals)

    def test_stream_reasoning_multi_tool_and_turn_boundary_export(self):
        other = self.work / 'override.json'
        self.env['GAUSS_ATIF_PATH'] = str(other)
        self.config.write_text(json.dumps(dict(maxTurns=1, maxOutputTokens=9, effort='low')))
        self.server.replies = [
            [choice(reasoning_content='first '), choice(reasoning_content='part ✓'), choice(reasoning_content=''),
             *step(1, content='checking', tool_calls=[call('a', 'echo a'), call('b', 'echo b')])],
            step(2, reasoning_content='second', tool_calls=[call('c', 'echo c')]),
            step(3, content='done')]
        out = self.invoke('--atif', self.trace, '--max-turns', '0', '--max-output-tokens', '99', '--effort', 'high', '--session-id', 'run')
        self.assertEqual((out['turns'], out['text'], out['toolCalls'], out['stopReason']), (3, 'done', 3, 'end_turn'))
        self.assertNotIn('reasoning_content', out)
        self.assertFalse(other.exists())
        for req in self.server.requests:
            self.assertEqual((req['max_tokens'], req['reasoning_effort']), (99, 'high'))
        for history in (self.server.requests[-1]['messages'], json.loads(Path(out['session']).read_text())['messages']):
            self.assertEqual([m['reasoning_content'] for m in history if 'reasoning_content' in m], ['first part ✓', 'second'])
            self.assertTrue(all(m['role'] == 'assistant' for m in history if 'reasoning_content' in m))
        self.assertEqual([len(d['steps']) for _, d in self.server.snapshots], [2, 3, 4])
        for _, snap in self.server.snapshots:
            self.check_schema(snap)
        doc = json.loads(self.trace.read_text())
        self.check_schema(doc)
        self.assertEqual(doc['session_id'], 'run')
        system, user, first, second, last = doc['steps']
        self.assertEqual(system['message'], self.server.requests[0]['messages'][0]['content'])
        self.assertEqual(user['message'], 'hello')
        self.assertEqual(first['reasoning_content'], 'first part ✓')
        self.assertEqual(first['tool_calls'][0], dict(tool_call_id='a', function_name='bash', arguments=dict(command='echo a')))
        self.assertEqual(first['observation']['results'][1], dict(source_call_id='b', content='b\n\n[exit 0]'))
        self.assertEqual(second['metrics'], dict(prompt_tokens=20, completion_tokens=4, cached_tokens=2))
        self.assertEqual(last['message'], 'done')
        self.assertFalse({'tool_calls', 'observation', 'reasoning_content'} & last.keys())
        self.assertEqual(doc['final_metrics'], dict(total_steps=5, total_prompt_tokens=60, total_completion_tokens=12, total_cached_tokens=6))

    def test_env_json_fallback_and_config_unlimited(self):
        self.env['GAUSS_ATIF_PATH'] = str(self.trace)
        self.config.write_text(json.dumps(dict(maxTurns=0, maxOutputTokens=61, effort='medium')))
        response = dict(choices=[dict(finish_reason='tool_calls', message=dict(content=None, reasoning_content='json reasoning',
                                                                               tool_calls=[call('q', 'echo ${GAUSS_ATIF_PATH:-empty}')]))])
        self.server.replies = [response, response, step(1, tool_calls=[call('z', 'true')]), step(2, content='done')]
        out = self.invoke('--no-persist')
        self.assertEqual(out['turns'], 3)
        self.assertFalse(self.server.requests[1]['stream'])
        for req in self.server.requests:
            self.assertEqual((req['max_tokens'], req['reasoning_effort']), (61, 'medium'))
        self.assertEqual(self.server.requests[2]['messages'][-2]['reasoning_content'], 'json reasoning')
        doc = json.loads(self.trace.read_text())
        self.check_schema(doc)
        agent = doc['steps'][2]
        self.assertEqual(agent['reasoning_content'], 'json reasoning')
        self.assertNotIn('metrics', agent)
        self.assertIn('empty', agent['observation']['results'][0]['content'])

    def test_defaults_omit_and_explicit_cap_still_stops(self):
        self.server.replies = [step(1, reasoning_content='', tool_calls=[call('a', 'true')]), step(2, content='done')]
        self.invoke('--no-persist')
        for req in self.server.requests:
            self.assertFalse({'max_tokens', 'reasoning_effort'} & req.keys())
            self.assertNotIn('reasoning_content', json.dumps(req))
        self.assertFalse(self.trace.exists())
        self.assertFalse(list(self.work.rglob('*.json')))
        self.server.replies = [step(1, tool_calls=[call('cap', 'true')])]
        self.assertEqual(self.invoke('--max-turns', '1', '--no-persist')['stopReason'], 'max_turns')
        for bad in ('0', '-2', '1.2', 'bad'):
            self.assertIn('positive integer', self.invoke('--max-output-tokens', bad, ok=False))
        self.assertIn('path', self.invoke('--atif', '', ok=False))

    def test_compaction_keeps_early_calls_and_failed_request_keeps_snapshot(self):
        self.server.replies = [step(i, tool_calls=[call(str(i), 'printf "%09000d" 1')]) for i in range(1, 6)]
        self.invoke('--max-turns', '0', '--no-persist', '--atif', self.trace, '--context-window', '8192', ok=False)
        self.assertNotIn('1', [m.get('tool_call_id') for m in self.server.requests[-1]['messages']])
        doc = json.loads(self.trace.read_text())
        self.check_schema(doc)
        self.assertEqual(len(doc['steps']), 7)
        self.assertEqual(doc['steps'][2]['tool_calls'][0]['tool_call_id'], '1')
        self.assertGreater(len(doc['steps'][2]['observation']['results'][0]['content']), 9000)
        self.assertEqual(doc, self.server.snapshots[-1][1])

    def test_rpc_turns_and_saved_reasoning_resume(self):
        self.server.replies = [step(1, content='one', reasoning_content='A'), step(2, content='two', reasoning_content='B')]
        lines = ''.join(json.dumps(dict(jsonrpc='2.0', id=i, method='prompt', params={'text': str(i)})) + '\n' for i in (1, 2))
        replies = self.invoke('--session-id', 'test', '--atif', self.trace, stdin=lines)
        self.assertEqual([x['result']['text'] for x in replies], ['one', 'two'])
        self.server.replies = [step(3, content='three')]
        self.invoke('--resume', 'test', '--atif', self.trace)
        self.assertEqual([x['reasoning_content'] for x in self.server.requests[-1]['messages'] if x['role'] == 'assistant'], ['A', 'B'])
        doc = json.loads(self.trace.read_text())
        self.check_schema(doc)
        self.assertEqual([s['message'] for s in doc['steps'][1:]], ['1', 'one', '2', 'two', 'hello', 'three'])
        self.assertEqual(doc['final_metrics']['total_prompt_tokens'], 60)


if __name__ == '__main__':
    unittest.main()
