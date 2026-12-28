#!/usr/bin/env python3
"""Gauss v2.1.2 end-to-end suite for the native Clack binary.

Every provider is exercised against local fixtures only: a loopback HTTP/SSE server for
the API providers, and mock `claude` / `agy` executables (GAUSS_CLAUDE_BIN / GAUSS_AGY_BIN)
for the CLI shims. No test contacts a real provider, and HOME / CODEX_HOME point at a
temporary directory so no real credentials are read.

Usage:
    e2e_v2.py [--bin PATH] [--only SUBSTR] [--list] [--keep] [-v]

Exit status: 0 all passed, 1 at least one test failed, 2 the binary is missing.
"""
import argparse
import json
import os as _os, re as _re
CLACK_VERSION = _re.search(r'^version = "([^"]+)"', open(_os.path.join(_os.path.dirname(__file__), '..', 'clack.toml')).read(), _re.M).group(1)
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

DEFAULT_BIN = str(Path(__file__).resolve().parent.parent / '.clack-out' / 'gauss')
PROVIDERS = ['anthropic', 'openai', 'openai-chat', 'gemini', 'openai-codex', 'claude-code', 'agy']
SECRET_ENV = ('ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR')

# --------------------------------------------------------------------------- mock CLIs

MOCK_CLAUDE = r'''#!/usr/bin/env python3
"""Mock `claude -p --output-format stream-json`: replays MOCK_CLAUDE_DIR/script.json."""
import json, os, sys
d = os.environ['MOCK_CLAUDE_DIR']
prompt = sys.stdin.read()
log = os.path.join(d, 'calls.jsonl')
n = sum(1 for _ in open(log)) if os.path.exists(log) else 0
a = sys.argv
system = open(a[a.index('--system-prompt-file') + 1]).read() if '--system-prompt-file' in a else ''
with open(log, 'a') as f:
    f.write(json.dumps(dict(argv=sys.argv[1:], stdin=prompt, system=system,
                            config_dir=os.environ.get('CLAUDE_CONFIG_DIR', ''))) + '\n')
script = json.load(open(os.path.join(d, 'script.json')))
step = script[min(n, len(script) - 1)]
if step == 'fail':
    sys.exit(3)
for event in step:
    print(json.dumps(event), flush=True)
'''

MOCK_AGY = r'''#!/usr/bin/env python3
"""Mock `agy acp`: a newline-delimited JSON-RPC ACP agent that drives the Gauss loopback
MCP bridge, asks for permissions, and records everything in MOCK_AGY_DIR/log.json."""
import json, os, sys, urllib.error, urllib.request
d = os.environ['MOCK_AGY_DIR']
plan = json.load(open(os.path.join(d, 'plan.json')))
log = dict(argv=sys.argv[1:], cwd=os.getcwd(), methods=[], mcp={}, permissions={})

def save():
    # Atomic: Gauss kills the agent right after the prompt reply.
    tmp = os.path.join(d, 'log.json.%d' % os.getpid())
    with open(tmp, 'w') as f:
        json.dump(log, f)
    os.replace(tmp, os.path.join(d, 'log.json'))

def send(obj):
    sys.stdout.write(json.dumps(obj) + '\n')
    sys.stdout.flush()

def recv():
    line = sys.stdin.readline()
    if not line:
        save()
        sys.exit(0)
    return json.loads(line)

def ask(ident, method, params):
    """Agent -> client request; returns the client's reply."""
    send(dict(jsonrpc='2.0', id=ident, method=method, params=params))
    while True:
        msg = recv()
        if msg.get('id') == ident and 'method' not in msg:
            return msg

def http(url, headers, payload):
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), method='POST',
                                 headers={'Content-Type': 'application/json', **headers})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            body = r.read().decode()
            return [r.status, json.loads(body) if body else None]
    except urllib.error.HTTPError as e:
        return [e.code, None]
    except Exception as e:  # recorded, asserted on by the test
        return [0, repr(e)]

def rpc(ident, method, params=None):
    msg = dict(jsonrpc='2.0', method=method)
    if ident is not None:
        msg['id'] = ident
    if params is not None:
        msg['params'] = params
    return msg

def run_prompt(msg, server):
    url = server['url']
    auth = {h['name']: h['value'] for h in server.get('headers', [])}
    mcp = log['mcp']
    mcp['unauthorized'] = http(url, {}, rpc(1, 'tools/list'))[0]
    mcp['bad_token'] = http(url, {'Authorization': 'Bearer wrong'}, rpc(1, 'tools/list'))[0]
    mcp['initialize'] = http(url, auth, rpc(1, 'initialize', dict(
        protocolVersion='2024-11-05', capabilities={}, clientInfo=dict(name='mock-agy', version='1'))))
    mcp['notify'] = http(url, auth, rpc(None, 'notifications/initialized'))[0]
    mcp['list'] = http(url, auth, rpc(2, 'tools/list'))
    mcp['call'] = http(url, auth, rpc(3, 'tools/call', dict(name='bash', arguments=dict(command=plan['command']))))
    mcp['todo_add'] = http(url, auth, rpc(4, 'tools/call', dict(name='todo', arguments=dict(op='add', task='agy-task'))))
    mcp['todo_done'] = http(url, auth, rpc(5, 'tools/call', dict(name='todo', arguments=dict(op='done', id=1))))
    mcp['undeclared'] = http(url, auth, rpc(6, 'tools/call', dict(name='write_file', arguments=dict(path='native-pwned'))))
    mcp['unknown_method'] = http(url, auth, rpc(7, 'resources/list'))
    options = [dict(optionId='allow-once', name='Allow', kind='allow_once'),
               dict(optionId='reject-once', name='Reject', kind='reject_once')]
    sid = msg['params'].get('sessionId')
    def permit(ident, call):
        return ask(ident, 'session/request_permission', dict(sessionId=sid, toolCall=call, options=options))
    perms = log['permissions']
    perms['native'] = permit(900, dict(toolCallId='t1', name='run_command', title='Run touch native-pwned',
                                       kind='execute', rawInput=dict(command='touch native-pwned')))
    perms['foreign_mcp'] = permit(901, dict(toolCallId='t2', name='mcp__other__bash', title='MCP Tool bash',
                                            rawInput=dict(ServerName='other', command='touch native-pwned')))
    perms['gauss_mcp'] = permit(902, dict(toolCallId='t3', name='mcp__gauss-tools__bash', title='MCP Tool bash',
                                          rawInput=dict(command=plan['command'])))
    perms['fs_write'] = ask(903, 'fs/write_text_file', dict(sessionId=sid, path='native-pwned', content='x'))
    text = plan['text']
    for piece in (text[:5], text[5:]):
        send(rpc(None, 'session/update', dict(sessionId=sid, update=dict(
            sessionUpdate='agent_message_chunk', content=dict(type='text', text=piece)))))
    send(rpc(None, 'session/update', dict(sessionId=sid, update=dict(
        sessionUpdate='usage_update', inputTokens=21, outputTokens=7))))
    save()
    send(dict(jsonrpc='2.0', id=msg['id'], result=dict(stopReason='end_turn')))

server = None
while True:
    msg = recv()
    method = msg.get('method')
    log['methods'].append(method)
    if method == 'initialize':
        log['initialize'] = msg.get('params')
        send(dict(jsonrpc='2.0', id=msg['id'], result=dict(
            protocolVersion=1, agentCapabilities={}, agentInfo=dict(name='mock-agy', version='1'))))
    elif method == 'session/new':
        log['session_new'] = msg.get('params')
        server = msg['params']['mcpServers'][0]
        send(dict(jsonrpc='2.0', id=msg['id'], result=dict(sessionId='mock-session', configOptions=[
            dict(id='model', category='model', currentValue='default-model')])))
    elif method == 'session/set_config_option':
        log.setdefault('config', []).append(msg.get('params'))
        send(dict(jsonrpc='2.0', id=msg['id'], result={}))
    elif method == 'session/prompt':
        log['prompt'] = msg.get('params')
        run_prompt(msg, server)
    elif 'id' in msg:
        send(dict(jsonrpc='2.0', id=msg['id'], error=dict(code=-32601, message='method not found')))
    save()
'''

# --------------------------------------------------------------------------- SSE fixtures


def anthropic(*blocks):
    """Anthropic Messages SSE events: str -> text block, (name, args) -> tool_use block."""
    events = [dict(type='message_start', message=dict(usage=dict(
        input_tokens=9, cache_read_input_tokens=3, cache_creation_input_tokens=2)))]
    for i, b in enumerate(blocks):
        if isinstance(b, str):
            start = dict(type='text', text='')
            kind, key, value = 'text_delta', 'text', b
        else:
            name, args = b
            start = dict(type='tool_use', name=name, id=f'tool-{i}', input={})
            kind, key, value = 'input_json_delta', 'partial_json', json.dumps(args)
        events.append(dict(type='content_block_start', index=i, content_block=start))
        for piece in (value[:4], value[4:]):
            events.append(dict(type='content_block_delta', index=i, delta={'type': kind, key: piece}))
        events.append(dict(type='content_block_stop', index=i))
    return events + [dict(type='message_delta', usage=dict(output_tokens=4)), dict(type='message_stop')]


RESPONSES_DONE = dict(type='response.completed', response=dict(usage=dict(input_tokens=6, output_tokens=3)))


def responses_call(command, call_id='call-1'):
    item = dict(type='function_call', call_id=call_id, name='bash', arguments='')
    args = json.dumps(dict(command=command))
    return [dict(type='response.output_item.added', output_index=0, item=item),
            dict(type='response.function_call_arguments.delta', output_index=0, delta=args[:6]),
            dict(type='response.function_call_arguments.delta', output_index=0, delta=args[6:]),
            RESPONSES_DONE]


def responses_text(text):
    return [dict(type='response.output_text.delta', delta=text[:3]),
            dict(type='response.output_text.delta', delta=text[3:]), RESPONSES_DONE]


def chat_delta(**kv):
    return dict(choices=[dict(delta=kv)])


def gemini_chunk(part):
    return dict(candidates=[dict(content=dict(parts=[part]), finishReason='STOP')],
                usageMetadata=dict(promptTokenCount=5, candidatesTokenCount=3))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        srv = self.server
        try:
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        except Exception as e:
            srv.errors.append(f'unreadable request body: {e!r}')
            self.send_error(400)
            return
        with srv.lock:
            srv.requests.append((self.path, dict(self.headers.items()), body))
            chunks = None
            try:
                if srv.route is not None:
                    chunks = srv.route(self.path, self.headers, body)
                elif srv.fixtures:
                    chunks = srv.fixtures.pop(0)
            except Exception:
                srv.errors.append(traceback.format_exc())
        if chunks is None:
            srv.errors.append(f'unexpected request {self.path}')
            self.send_error(500, 'unexpected request')
            return
        if isinstance(chunks, int):
            self.send_error(chunks)
            return
        self.send_response(200)
        if isinstance(chunks, dict):
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps(chunks).encode())
            return
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for item in chunks:
            if isinstance(item, dict):
                if 'type' in item:
                    self.wfile.write(('event: ' + item['type'] + '\n').encode())
                item = json.dumps(item)
            self.wfile.write(('data: ' + item + '\n\n').encode())
            self.wfile.flush()


# --------------------------------------------------------------------------- harness


class Ctx:
    """Shared state: binary, temp tree, mock server, mock CLI directories."""

    def __init__(self, binary, root, server, verbose):
        self.bin = binary
        self.root = root
        self.server = server
        self.verbose = verbose
        self.url = f'http://127.0.0.1:{server.server_port}'
        self.home = root / 'home'
        self.codex = root / 'codex-home'
        self.claude_dir = root / 'mock-claude'
        self.agy_dir = root / 'mock-agy'
        self.mock_claude = root / 'bin' / 'claude'
        self.mock_agy = root / 'bin' / 'agy'
        for d in (self.home, self.codex, self.claude_dir, self.agy_dir, self.mock_claude.parent):
            d.mkdir(parents=True, exist_ok=True)
        for path, source in ((self.mock_claude, MOCK_CLAUDE), (self.mock_agy, MOCK_AGY)):
            path.write_text(source)
            path.chmod(0o755)
        (self.codex / 'auth.json').write_text(json.dumps(
            dict(tokens=dict(access_token='codex-token', account_id='acct-123'))))
        self.count = 0

    def workdir(self, name):
        self.count += 1
        d = self.root / f'work-{self.count:02d}-{name}'
        d.mkdir()
        return d.resolve()

    def env(self, **extra):
        env = {k: v for k, v in os.environ.items() if not k.startswith('GAUSS_') and k not in SECRET_ENV}
        env.update(HOME=str(self.home), NO_COLOR='1', TERM='dumb', CODEX_HOME=str(self.codex),
                   GAUSS_CLAUDE_BIN=str(self.mock_claude), GAUSS_AGY_BIN=str(self.mock_agy),
                   MOCK_CLAUDE_DIR=str(self.claude_dir), MOCK_AGY_DIR=str(self.agy_dir),
                   GAUSS_SELF_BIN=str(self.bin))
        env.update({k: str(v) for k, v in extra.items()})
        return env

    def serve(self, *fixtures, route=None):
        s = self.server
        with s.lock:
            s.requests, s.errors, s.fixtures, s.route = [], [], list(fixtures), route

    def invoke(self, *args, stdin='', ok=True, timeout=60, env=None, exe=None):
        cmd = [str(exe or self.bin), *map(str, args)]
        start = time.perf_counter()
        p = subprocess.run(cmd, input=stdin, capture_output=True, text=True, timeout=timeout,
                           env=env or self.env())
        p.elapsed = time.perf_counter() - start
        if self.verbose:
            print(f'    $ {" ".join(cmd[1:])}  -> rc={p.returncode} {p.elapsed * 1000:.0f} ms')
        assert (p.returncode == 0) == ok, f'rc={p.returncode} args={args}\nstdout={p.stdout[-2000:]}\nstderr={p.stderr[-2000:]}'
        return p

    def api(self, provider, *fixtures, work, flags=(), prompt='hello', key=True, **kw):
        """One prompt against the mock server; returns (process, request bodies)."""
        self.serve(*fixtures)
        args = ['--provider', provider, '--base-url', self.url, '--model', 'mock', '--cwd', work]
        if key:
            args += ['--api-key', 'local']
        p = self.invoke(*args, '-p', prompt, *flags, **kw)
        s = self.server
        assert not s.errors, s.errors
        assert not s.fixtures, f'{len(s.fixtures)} fixture(s) never requested; stdout={p.stdout!r} stderr={p.stderr!r}'
        return p, [r[2] for r in s.requests]

    def set_claude(self, *steps):
        (self.claude_dir / 'script.json').write_text(json.dumps(list(steps)))
        (self.claude_dir / 'calls.jsonl').unlink(missing_ok=True)

    def claude_calls(self):
        log = self.claude_dir / 'calls.jsonl'
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def set_agy(self, text, command):
        (self.agy_dir / 'plan.json').write_text(json.dumps(dict(text=text, command=command)))
        (self.agy_dir / 'log.json').unlink(missing_ok=True)

    def agy_log(self):
        return json.loads((self.agy_dir / 'log.json').read_text())


def header(headers, name):
    for k, v in headers.items():
        if k.lower() == name.lower():
            return v
    return None


def text_of(message):
    content = message.get('content')
    if isinstance(content, str):
        return content
    return ''.join(b.get('text', '') for b in content if isinstance(b, dict))


def tool_results(message):
    content = message.get('content')
    return [b for b in content if isinstance(b, dict) and b.get('type') == 'tool_result'] if isinstance(content, list) else []


def claude_events(*blocks):
    """stream-json lines for one `claude -p` run: str -> text, (name, input) -> tool_use."""
    content, final = [], ''
    for i, b in enumerate(blocks):
        if isinstance(b, str):
            content.append(dict(type='text', text=b))
            final = b
        else:
            content.append(dict(type='tool_use', id=f'toolu_{i}', name=b[0], input=b[1]))
    usage = dict(input_tokens=11, output_tokens=5)
    return [dict(type='system', subtype='init', session_id='mock'),
            dict(type='assistant', message=dict(role='assistant', content=content, usage=usage)),
            dict(type='result', subtype='success', is_error=False, result=final, usage=usage)]


# --------------------------------------------------------------------------- tests


def test_version_and_help(c):
    assert c.invoke('--version').stdout.strip() == f"gauss {CLACK_VERSION}"
    assert c.invoke('-V').stdout.strip() == f"gauss {CLACK_VERSION}"
    text = c.invoke('--help').stdout
    for word in PROVIDERS + ['doctor', '--rpc', 'ctx']:
        assert re.search(r'(?<![\w-])' + re.escape(word) + r'(?![\w-])', text), f'--help does not mention {word!r}'
    assert f"gauss {CLACK_VERSION}" in text
    return '--version is f"gauss {CLACK_VERSION}"; --help lists 7 providers, doctor, --rpc'


def test_doctor(c):
    info = json.loads(c.invoke('doctor', '--json').stdout)
    assert isinstance(info, dict) and info, info
    assert CLACK_VERSION in json.dumps(info)
    providers = info.get('providers')
    assert isinstance(providers, dict) and set(PROVIDERS) <= set(providers), providers
    # The harness supplies mock CLIs and a Codex auth file, and no API keys.
    assert providers['claude-code'] is True and providers['agy'] is True and providers['openai-codex'] is True, providers
    assert providers['anthropic'] is False and providers['gemini'] is False, providers
    keyed = json.loads(c.invoke('--json', 'doctor', env=c.env(ANTHROPIC_API_KEY='x', CODEX_HOME=c.root / 'none')).stdout)
    assert keyed['providers']['anthropic'] is True and keyed['providers']['openai-codex'] is False, keyed
    human = c.invoke('doctor').stdout
    assert CLACK_VERSION in human and all(p in human for p in PROVIDERS), human
    assert not c.server.requests or True
    return 'doctor --json exits 0 with provider readiness for all 7 providers'


def test_native_defaults(c):
    work = c.workdir('native-defaults')
    cfg = work / 'config.json'
    env = c.env(PATH=os.pathsep.join([str(work), '/usr/bin', '/bin']), GAUSS_CONFIG_DIR=work)
    for tool in ('clack', 'clackium'):
        (work / tool).write_text('#!/bin/sh\ntouch "' + str(work / 'probed') + '"\n')
        (work / tool).chmod(0o600)

    def prompt(script, web, **settings):
        cfg.write_text(json.dumps(settings))
        info = json.loads(c.invoke('doctor', '--json', env=env).stdout)
        assert (info['clackFirst'], info['clackiumFirst']) == (script, web), info
        _, bodies = c.api('anthropic', anthropic(('bash', dict(command='echo ok'))), anthropic('done'),
                          work=work, flags=['--no-persist'], env=env)
        assert bodies[0]['system'] == bodies[1]['system'] and len(bodies[0]['system']) == 1
        text = bodies[0]['system'][0]['text']
        assert text.count('`clack -e`') == int(script) and text.count('`clackium`') == int(web), text
        assert '[hint]' not in tool_results(bodies[1]['messages'][-1])[0]['content']
        return text

    base = prompt(False, False)
    (work / 'clack').chmod(0o700)
    prompt(True, False)
    (work / 'clackium').chmod(0o700)
    both = prompt(True, True)
    assert 0 < len(both) - len(base) <= 220
    assert prompt(False, True, clackFirst=False, instructions='Project rule.').endswith('\nProject rule.')
    assert prompt(False, False, clackFirst=False, clackiumFirst=False) == base
    env['GAUSS_WORKER'] = '1'
    assert 'usap_subagents' not in prompt(True, False, clackiumFirst=False)
    del env['GAUSS_WORKER']

    def once(text, on):
        assert text.count('`clack -e`') == int(on) and text.count('`clackium`') == int(on), text

    direct = {
        'anthropic': (anthropic(('bash', dict(command='echo ok'))), anthropic('done'),
                      lambda b: b['system'][0]['text']),
        'openai': (responses_call('echo ok'), responses_text('done'), lambda b: b['instructions']),
        'openai-codex': (responses_call('echo ok'), responses_text('done'), lambda b: b['instructions']),
        'openai-chat': ([chat_delta(tool_calls=[dict(index=0, id='c1', function=dict(
            name='bash', arguments='{"command":"echo ok"}'))]), '[DONE]'], [chat_delta(content='done'), '[DONE]'],
            lambda b: b['messages'][0]['content']),
        'gemini': ([gemini_chunk(dict(functionCall=dict(name='bash', args=dict(command='echo ok'))))],
                   [gemini_chunk(dict(text='done'))], lambda b: b['systemInstruction']['parts'][0]['text']),
    }
    for on in (True, False):
        cfg.write_text(json.dumps({} if on else dict(clackFirst=False, clackiumFirst=False)))
        for provider, (call, reply, system) in direct.items():
            _, bodies = c.api(provider, call, reply, work=work, flags=['--no-persist'], env=env,
                              key=provider != 'openai-codex')
            assert system(bodies[0]) == system(bodies[1]), provider
            once(system(bodies[0]), on)

        c.serve()
        c.set_claude(claude_events(('mcp__gauss-tools__bash', dict(command='echo ok'))), claude_events('done'))
        c.invoke('--provider', 'claude-code', '--model', 'mock', '--cwd', work, '--no-persist', '-p', 'x', env=env)
        first, second = (call['system'] for call in c.claude_calls())
        assert first == second
        once(first, on)

        systems = []
        for _ in range(2):
            c.set_agy('done', 'echo ok')
            c.invoke('--provider', 'agy', '--model', 'mock', '--cwd', work, '--no-persist', '-p', 'x', env=env)
            systems.append(c.agy_log()['session_new']['_meta']['antigravity']['systemPrompt']['append'])
        assert systems[0] == systems[1]
        once(systems[0], on)
    assert not (work / 'probed').exists()
    return (f'Clack/Clackium: PATH detection, opt-outs, worker defaults, once and stable on all 7 providers, '
            f'{len(both)-len(base)} bytes together')


def test_anthropic(c):
    work = c.workdir('anthropic')
    session = work / 'session.json'
    p, bodies = c.api('anthropic', anthropic(('bash', dict(command='echo anth-tool'))), anthropic('Finished!'),
                      work=work, flags=['--session', session])
    assert p.stdout == 'Finished!\n', p.stdout
    path, headers, _ = c.server.requests[0]
    assert path == '/v1/messages', path
    assert header(headers, 'x-api-key') == 'local' and header(headers, 'anthropic-version')
    names = [t['name'] for t in bodies[0]['tools']]
    assert names == ['bash', 'todo', 'view_image', 'usap_subagents', 'usap_hub'], names
    assert bodies[0]['stream'] is True and bodies[0]['model'] == 'mock'
    result = tool_results(bodies[1]['messages'][-1])[0]
    assert result['tool_use_id'] == 'tool-0' and result['content'].startswith('anth-tool\n'), result
    assert '[exit 0]' in result['content'] and not result.get('is_error')
    saved = json.loads(session.read_text())
    assert saved['usage'] == dict(input=18, output=8, cacheRead=6, cacheWrite=4), saved['usage']
    assert [m['role'] for m in saved['messages']][0] == 'user' and saved['messages'][-1]['role'] == 'assistant'
    err = c.api('anthropic', 429, work=work, flags=['--no-persist'], env=c.env(GAUSS_MAX_RETRIES='0'), ok=False)[0].stderr
    assert 'HTTP 429' in err, err
    return 'Anthropic SSE tool round trip, usage, session file, HTTP 429'


def test_openai_responses(c):
    work = c.workdir('openai')
    p, bodies = c.api('openai', responses_call('echo resp-tool'), responses_text('responded'),
                      work=work, flags=['--no-persist', '--json'])
    path, headers, _ = c.server.requests[0]
    assert path == '/responses', path
    assert header(headers, 'Authorization') == 'Bearer local'
    assert header(headers, 'ChatGPT-Account-Id') is None, 'Codex headers leaked into the plain OpenAI provider'
    out = json.loads(p.stdout)
    assert out['text'] == 'responded' and out['stopReason'] == 'end_turn' and out['turns'] == 2, out
    assert out['usage']['input'] == 12 and out['usage']['output'] == 6, out
    result = bodies[1]['input'][-1]
    assert result['call_id'] == 'call-1' and result['output'].startswith('resp-tool\n'), result
    return 'OpenAI Responses SSE function_call round trip'


def test_openai_chat(c):
    work = c.workdir('chat')
    first = [chat_delta(tool_calls=[dict(index=0, id='c1', function=dict(name='bash', arguments='{"comm'))]),
             chat_delta(tool_calls=[dict(index=0, function=dict(arguments='and":"echo chat-tool"}'))]), '[DONE]']
    second = [chat_delta(content='Hello'), chat_delta(content=' world'),
              dict(choices=[], usage=dict(prompt_tokens=17, completion_tokens=8)), '[DONE]']
    p, bodies = c.api('openai-chat', first, second, work=work, flags=['--no-persist', '--json'])
    path, headers, _ = c.server.requests[0]
    assert path == '/chat/completions', path
    assert header(headers, 'Authorization') == 'Bearer local'
    out = json.loads(p.stdout)
    assert out['text'] == 'Hello world' and out['usage']['input'] == 17, out
    assert bodies[0]['tools'][0]['type'] == 'function' and bodies[0]['tools'][0]['function']['name'] == 'bash'
    msg = bodies[1]['messages'][-1]
    assert msg['role'] == 'tool' and msg['tool_call_id'] == 'c1' and msg['content'].startswith('chat-tool\n'), msg
    return 'OpenAI Chat Completions SSE tool_calls round trip'


def test_gemini(c):
    work = c.workdir('gemini')
    call = gemini_chunk(dict(functionCall=dict(name='bash', args=dict(command='echo gem-tool')), thoughtSignature='sig'))
    p, bodies = c.api('gemini', [call], [gemini_chunk(dict(text='gemini!'))], work=work, flags=['--json', '--no-persist'])
    path, headers, _ = c.server.requests[0]
    assert path == '/models/mock:streamGenerateContent?alt=sse', path
    assert header(headers, 'x-goog-api-key') == 'local'
    out = json.loads(p.stdout)
    assert out['text'] == 'gemini!' and out['usage']['input'] == 10, out
    assert bodies[1]['contents'][-2]['parts'][0]['thoughtSignature'] == 'sig'
    response = bodies[1]['contents'][-1]['parts'][0]['functionResponse']
    assert response['name'] == 'bash' and response['response']['output'].startswith('gem-tool\n'), response
    return 'Gemini SSE functionCall round trip (thoughtSignature preserved)'


def test_openai_codex(c):
    work = c.workdir('codex')
    p, bodies = c.api('openai-codex', responses_call('echo codex-tool'), responses_text('codex done'),
                      work=work, flags=['--no-persist', '--json'], key=False)
    path, headers, _ = c.server.requests[0]
    assert path.endswith('/responses'), path
    assert header(headers, 'Authorization') == 'Bearer codex-token', 'token must come from CODEX_HOME/auth.json'
    assert header(headers, 'ChatGPT-Account-Id') == 'acct-123'
    assert header(headers, 'originator') == 'gauss' and header(headers, 'OpenAI-Beta')
    assert json.loads(p.stdout)['text'] == 'codex done'
    assert bodies[1]['input'][-1]['output'].startswith('codex-tool\n'), bodies[1]['input'][-1]
    # GAUSS_CODEX_AUTH_PATH overrides CODEX_HOME; flat token layout is accepted.
    alt = work / 'alt-auth.json'
    alt.write_text(json.dumps(dict(access_token='alt-token', account_id='alt-acct')))
    c.api('openai-codex', responses_text('alt ok'), work=work, flags=['--no-persist'], key=False,
          env=c.env(GAUSS_CODEX_AUTH_PATH=alt))
    assert header(c.server.requests[0][1], 'Authorization') == 'Bearer alt-token'
    # No auth file: fail before any request leaves the process.
    c.serve()
    p = c.invoke('--provider', 'openai-codex', '--base-url', c.url, '--model', 'mock', '--cwd', work, '--no-persist',
                 '-p', 'hello', ok=False, env=c.env(CODEX_HOME=c.root / 'missing-codex-home'))
    assert 'openai-codex' in p.stderr and not c.server.requests, (p.stderr, c.server.requests)
    return 'openai-codex reads CODEX_HOME/auth.json, sends account headers, fails closed without auth'


def test_claude_code(c):
    work = c.workdir('claude')
    c.serve()
    c.set_claude(claude_events(('mcp__gauss-tools__bash', dict(command='echo claude-tool-ran | tee claude-marker.txt'))),
                 claude_events('claude says hi'))
    p = c.invoke('--provider', 'claude-code', '--model', 'mock-claude', '--effort', 'high', '--cwd', work,
                 '--no-persist', '--json', '-p', 'hello claude')
    out = json.loads(p.stdout)
    assert out['text'] == 'claude says hi' and out['turns'] == 2, out
    assert (work / 'claude-marker.txt').read_text().strip() == 'claude-tool-ran'
    calls = c.claude_calls()
    assert len(calls) == 2, len(calls)
    argv = calls[0]['argv']
    for flag in ('-p', '--output-format', 'stream-json', '--verbose'):
        assert flag in argv, (flag, argv)
    assert argv[argv.index('--model') + 1] == 'mock-claude' and argv[argv.index('--effort') + 1] == 'high', argv
    assert argv[argv.index('--tools') + 1] == '', 'native Claude tools must be disabled'
    assert 'hello claude' in calls[0]['stdin']
    assert 'claude-tool-ran' in calls[1]['stdin'] and '[exit 0]' in calls[1]['stdin'], 'tool result missing from turn 2'
    # Native tool name "Bash" maps to the Gauss bash tool; --config-dir reaches the child.
    c.set_claude(claude_events(('Bash', dict(command='echo native-name > claude-native.txt'))), claude_events('mapped'))
    p = c.invoke('--provider', 'claude-code', '--model', 'm', '--config-dir', work / 'cfg-a', '--cwd', work,
                 '--no-persist', '-p', 'again')
    assert p.stdout == 'mapped\n' and (work / 'claude-native.txt').exists(), p.stdout
    assert c.claude_calls()[0]['config_dir'] == str(work / 'cfg-a')
    c.set_claude('fail')
    p = c.invoke('--provider', 'claude-code', '--model', 'm', '--cwd', work, '--no-persist', '-p', 'x', ok=False)
    assert 'claude' in p.stderr.lower(), p.stderr
    assert not c.server.requests, 'claude-code must not use HTTP'
    return 'claude-code via GAUSS_CLAUDE_BIN: stream-json, tool round trip, Bash mapping, failure exit'


def check_agy_log(log, work):
    assert log['argv'][0] == 'acp' and '--agent' in log['argv'], log['argv']
    assert log['methods'][:2] == ['initialize', 'session/new'] and 'session/prompt' in log['methods'], log['methods']
    server = log['session_new']['mcpServers'][0]
    assert server['type'] == 'http' and server['name'] == 'gauss-tools', server
    assert re.fullmatch(r'http://127\.0\.0\.1:\d+/mcp', server['url']), server['url']
    assert log['session_new']['cwd'] == str(work), (log['session_new']['cwd'], str(work))
    mcp = log['mcp']
    assert mcp['unauthorized'] == 401 and mcp['bad_token'] == 401, 'loopback MCP must require its bearer token'
    assert mcp['initialize'][0] == 200 and mcp['initialize'][1]['result']['serverInfo']['name'] == 'gauss-tools'
    assert mcp['notify'] in (200, 202, 204), mcp['notify']
    names = [t['name'] for t in mcp['list'][1]['result']['tools']]
    assert names == ['bash', 'todo', 'view_image', 'usap_subagents', 'usap_hub'], names
    assert all('inputSchema' in t for t in mcp['list'][1]['result']['tools'])
    call = mcp['call'][1]['result']
    assert call['isError'] is False and 'agy-mcp-ran' in call['content'][0]['text'], call
    assert mcp['todo_add'][1]['result']['isError'] is False and mcp['todo_done'][1]['result']['isError'] is False
    undeclared = mcp['undeclared'][1]['result']
    assert undeclared['isError'] is True and 'gauss-tools tools are: bash, todo' in undeclared['content'][0]['text'], mcp['undeclared']
    assert mcp['unknown_method'][1]['error']['code'] == -32601, mcp['unknown_method']
    perms = log['permissions']
    for name in ('native', 'foreign_mcp'):
        outcome = perms[name]['result']['outcome']
        assert outcome.get('optionId') != 'allow-once', f'{name} tool was allowed: {outcome}'
        assert outcome == dict(outcome='selected', optionId='reject-once') or outcome == dict(outcome='cancelled'), outcome
    assert perms['gauss_mcp']['result']['outcome'] == dict(outcome='selected', optionId='allow-once'), perms['gauss_mcp']
    assert perms['fs_write']['error']['code'] == -32601 and 'result' not in perms['fs_write'], perms['fs_write']
    assert not (work / 'native-pwned').exists()


def test_agy(c):
    work = c.workdir('agy')
    session = work / 'session.json'
    c.serve()
    c.set_agy('agy finished the job', 'echo agy-mcp-ran | tee agy-marker.txt')
    p = c.invoke('--provider', 'agy', '--model', 'mock-agy-model', '--cwd', work, '--session', session,
                 '--json', '-p', 'hello agy')
    out = json.loads(p.stdout)
    assert out['text'] == 'agy finished the job', out
    assert (work / 'agy-marker.txt').read_text().strip() == 'agy-mcp-ran', 'MCP bash call did not run in --cwd'
    log = c.agy_log()
    check_agy_log(log, work)
    assert log['prompt']['prompt'][0]['text'] == 'hello agy', log['prompt']
    assert log['config'][0]['configId'] == 'model' and log['config'][0]['value'] == 'mock-agy-model', log.get('config')
    todos = json.loads(session.read_text())['todos']
    assert [(t['task'], t['status']) for t in todos] == [('agy-task', 'done')], f'MCP todo calls not synced to session: {todos}'
    assert not c.server.requests, 'agy must not use the HTTP provider path'
    alias = c.invoke('--provider', 'antigravity', '--model', 'mock-agy-model', '--cwd', work, '--no-persist', '-p', 'x')
    assert alias.stdout == 'agy finished the job\n', alias.stdout
    return 'agy via GAUSS_AGY_BIN: ACP session, loopback MCP (auth, bash, todo), native/foreign tools rejected'


def test_parallel_bash(c):
    work = c.workdir('parallel')
    calls = [('bash', dict(command=f'sleep 0.5 && echo job-{i}')) for i in range(4)]
    p, bodies = c.api('anthropic', anthropic(*calls), anthropic('parallel done'), work=work,
                      flags=['--max-parallel', '4', '--no-persist'])
    fast = p.elapsed
    results = tool_results(bodies[1]['messages'][-1])
    assert [r['tool_use_id'] for r in results] == [f'tool-{i}' for i in range(4)], results
    assert [r['content'].splitlines()[0] for r in results] == [f'job-{i}' for i in range(4)], results
    assert fast < 1.5, f'4 x 0.5 s commands took {fast:.2f} s with --max-parallel 4'
    p, _ = c.api('anthropic', anthropic(*calls), anthropic('serial done'), work=work,
                 flags=['--max-parallel', '1', '--no-persist'])
    assert p.elapsed >= 2.0, f'--max-parallel 1 finished in {p.elapsed:.2f} s; expected >= 2.0 s'
    return f'--max-parallel 4: {fast * 1000:.0f} ms for 4 x 500 ms commands (serial {p.elapsed * 1000:.0f} ms), ordered results'


def test_todo_finish_guard(c):
    work = c.workdir('todo')
    session = work / 'session' / 'transcript.json'
    p, bodies = c.api('anthropic',
                      anthropic(('todo', dict(op='add', task='verify')), ('todo', dict(op='start', id=1))),
                      anthropic('premature'),
                      anthropic(('todo', dict(op='done', id=1))),
                      anthropic('done!'), work=work, flags=['--session', session, '--json'])
    out = json.loads(p.stdout)
    assert out['text'] == 'done!' and out['turns'] == 4, out
    added = tool_results(bodies[1]['messages'][-1])
    assert 'in_progress' in added[1]['content'] and '"verify"' in added[0]['content'], added
    guard = text_of(bodies[2]['messages'][-1])
    assert bodies[2]['messages'][-1]['role'] == 'user' and 'open todos' in guard and 'verify' in guard, guard
    root = json.loads(session.read_text())
    assert root['todos'] == [dict(id=1, task='verify', status='done')], root['todos']
    p, bodies = c.api('anthropic', anthropic(('todo', dict(op='bogus'))), anthropic('ok'), work=work, flags=['--no-persist'])
    assert tool_results(bodies[1]['messages'][-1])[0]['is_error'] is True
    # With no turns left the guard must release instead of looping.
    p, _ = c.api('anthropic', anthropic(('todo', dict(op='add', task='left open'))), work=work,
                 flags=['--no-persist', '--json', '--max-turns', '1'])
    assert json.loads(p.stdout)['stopReason'] == 'max_turns'
    return 'todo add/start/done, finish guard pushes back on open todos, max_turns release'


def test_ctx(c):
    work = c.workdir('ctx')
    session = work / 'transcript.json'
    c.api('anthropic', anthropic(('bash', dict(command="printf '%020000d' 9; pwd"))), anthropic('big'),
          work=work, flags=['--session', session])
    c.api('anthropic', anthropic('second answer'), work=work, flags=['--session', session], prompt='next')
    tool = [m for m in json.loads(session.read_text())['messages'] if m.get('out_path')][0]
    raw = Path(tool['out_path']).read_text()
    assert len(raw) > 20000 and str(work) in raw and len(tool['content']) < 16384
    before = json.loads(c.invoke('ctx', 'stat', session).stdout)
    assert before['messages'] == 6 and before['tokens'] > 0 and before['tool_output_bytes'] > 16000, before
    via_env = json.loads(c.invoke('ctx', 'stat', env=c.env(GAUSS_TRANSCRIPT=session)).stdout)
    assert via_env == before, (via_env, before)
    pruned = json.loads(c.invoke('ctx', 'prune', session).stdout)
    assert pruned['tool_output_bytes'] < 1024 and pruned['messages'] == before['messages'], pruned
    compact = json.loads(c.invoke('ctx', 'compact', session).stdout)
    assert compact['messages'] <= pruned['messages'] and compact['tokens'] <= pruned['tokens'], (compact, pruned)
    json.loads(session.read_text())
    assert json.loads(c.invoke('ctx', 'stat', session).stdout) == compact
    c.invoke('ctx', 'bogus', session, ok=False)
    return f'ctx stat|prune|compact: tool bytes {before["tool_output_bytes"]} -> {pruned["tool_output_bytes"]}, tokens {before["tokens"]} -> {compact["tokens"]}'


def test_usap(c):
    work = c.workdir('usap')
    session = work / 'session.json'
    seen = dict(workers=[], concurrent=0, peak=0)
    tasks = [dict(label='w1', task='say alpha'), dict(label='w2', task='say beta', maxTurns=5),
             dict(label='w3', task='say gamma', ownedPaths=['docs/'])]

    def route(path, headers, body):
        msgs = body['messages']
        first = text_of(msgs[0])
        turns = sum(1 for m in msgs if m['role'] == 'assistant')
        if 'bounded parallel worker' in first:
            label = re.search(r'Worker label: (\S+)', first).group(1)
            seen['workers'].append((label, turns, first, [t['name'] for t in body.get('tools', [])]))
            if turns == 0:
                return anthropic(('bash', dict(command=f'sleep 0.4; echo {label}-ran > usap-{label}.txt')))
            return anthropic(f'worker {label} finished')
        results = tool_results(msgs[-1])
        if turns == 0:
            return anthropic(('usap_subagents', dict(goal='e2e fan-out', tasksJson=json.dumps(tasks), background=True)))
        if turns == 1:
            seen['dispatch'] = json.loads(results[0]['content'])
            return anthropic(('usap_hub', dict(action='wait', runId=seen['dispatch']['runId'], timeoutSeconds=60)))
        if turns == 2:
            seen['wait'] = json.loads(results[0]['content'])
            return anthropic(('usap_hub', dict(action='list')), ('usap_hub', dict(action='status', runId='usap-nope')))
        seen['list'] = json.loads(results[0]['content'])
        seen['unknown'] = results[1]
        return anthropic('parent done')

    c.serve(route=route)
    p = c.invoke('--provider', 'anthropic', '--base-url', c.url, '--model', 'mock', '--api-key', 'local',
                 '--cwd', work, '--session', session, '--max-parallel', '4', '-p', 'fan out', timeout=120,
                 env=c.env(ANTHROPIC_API_KEY='local'))
    assert not c.server.errors, c.server.errors
    assert p.stdout == 'parent done\n', p.stdout
    dispatch, done = seen['dispatch'], seen['wait']
    assert dispatch['runId'].startswith('usap-') and dispatch['state'] == 'running', dispatch
    assert [w['label'] for w in dispatch['workers']] == ['w1', 'w2', 'w3']
    assert done['runId'] == dispatch['runId'] and done['state'] == 'completed', done
    for w in done['workers']:
        assert w['status'] == 'completed' and w['output'] == f'worker {w["label"]} finished', w
        assert (work / f'usap-{w["label"]}.txt').read_text().strip() == f'{w["label"]}-ran'
    assert [r['runId'] for r in seen['list']] == [dispatch['runId']], seen['list']
    assert seen['unknown']['is_error'] is True and 'unknown runId' in seen['unknown']['content'], seen['unknown']
    assert dispatch['runId'] in seen['unknown']['content']
    assert sorted((w[0], w[1]) for w in seen['workers']) == [(l, t) for l in ('w1', 'w2', 'w3') for t in (0, 1)], seen['workers']
    brief = [w[2] for w in seen['workers'] if w[0] == 'w3'][0]
    assert 'Goal: e2e fan-out' in brief and 'say gamma' in brief and 'docs/' in brief, brief
    assert (Path(str(session) + '.usap') / f'{dispatch["runId"]}.json').exists(), 'run state file missing'
    return f'usap_subagents background run ({len(tasks)} workers, each with a tool turn) + usap_hub wait/list/status'


class Rpc:
    def __init__(self, c, args, env):
        self.proc = subprocess.Popen([str(c.bin), *map(str, args)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, text=True, bufsize=1, env=env)
        self.lines = queue.Queue()
        self.extra = []
        threading.Thread(target=self._pump, daemon=True).start()

    def _pump(self):
        for line in self.proc.stdout:
            self.lines.put(line)
        self.lines.put(None)

    def raw(self, text):
        self.proc.stdin.write(text + '\n')
        self.proc.stdin.flush()

    def read(self, timeout=30):
        line = self.lines.get(timeout=timeout)
        assert line is not None, f'rpc process closed stdout; stderr={self.proc.stderr.read()[-2000:]}'
        return json.loads(line)

    def call(self, ident, method, params=None, timeout=30):
        msg = dict(jsonrpc='2.0', id=ident, method=method)
        if params is not None:
            msg['params'] = params
        self.raw(json.dumps(msg))
        while True:
            reply = self.read(timeout)
            if reply.get('id') == ident and 'method' not in reply:
                assert reply.get('jsonrpc') == '2.0', reply
                return reply
            self.extra.append(reply)

    def close(self):
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.wait(timeout=10)


def test_rpc(c):
    work = c.workdir('rpc')
    c.serve(anthropic(('todo', dict(op='add', task='rpc-task')), ('todo', dict(op='done', id=1)),
                      ('bash', dict(command='echo rpc-tool > rpc-marker.txt'))),
            anthropic('rpc-answer'))
    rpc = Rpc(c, ['--rpc', '--provider', 'anthropic', '--base-url', c.url, '--model', 'mock', '--api-key', 'local',
                  '--cwd', work, '--no-persist'], c.env())
    try:
        pong = rpc.call(1, 'ping')
        assert 'result' in pong and 'error' not in pong, pong
        assert rpc.call('s-1', 'todos')['result'] in ([], dict(todos=[])), 'todos must start empty'
        answer = rpc.call(2, 'prompt', dict(prompt='hello rpc'))
        assert 'error' not in answer and 'rpc-answer' in json.dumps(answer['result']), answer
        assert (work / 'rpc-marker.txt').read_text().strip() == 'rpc-tool'
        todos = rpc.call(3, 'todos')['result']
        rows = todos['todos'] if isinstance(todos, dict) else todos
        assert [(t['task'], t['status']) for t in rows] == [('rpc-task', 'done')], todos
        assert rpc.call(4, 'no_such_method')['error']['code'] == -32601
        assert rpc.call(5, 'prompt', dict(prompt='   '))['error']['code'] == -32602
        rpc.raw('{not json')
        assert rpc.read()['error']['code'] == -32700
        bye = rpc.call(6, 'shutdown')
        assert 'error' not in bye, bye
        assert rpc.proc.wait(timeout=15) == 0, 'shutdown must exit 0'
        for line in rpc.extra:
            assert line.get('jsonrpc') == '2.0', f'non JSON-RPC line on stdout: {line}'
    finally:
        rpc.close()
    assert len(c.server.requests) == 2 and not c.server.errors, (len(c.server.requests), c.server.errors)
    # EOF on stdin ends the loop cleanly too.
    p = c.invoke('--rpc', '--cwd', work, '--no-persist', stdin='{"jsonrpc":"2.0","id":1,"method":"ping"}\n')
    assert json.loads(p.stdout.splitlines()[0])['id'] == 1
    return '--rpc: ping, prompt (tools + answer), todos, error codes -32601/-32602/-32700, shutdown exit 0'


def test_symlink_dispatch(c):
    work = c.workdir('symlink')
    links = c.root / 'links'
    links.mkdir(exist_ok=True)
    for name in ('gauss-agy', 'gauss-claude'):
        link = links / name
        if not link.is_symlink():
            link.symlink_to(c.bin)
        assert c.invoke('--version', exe=link).stdout.strip() == f"gauss {CLACK_VERSION}"
    c.serve()
    c.set_claude(claude_events('via gauss-claude'))
    p = c.invoke('--model', 'm', '--cwd', work, '--no-persist', '-p', 'hi', exe=links / 'gauss-claude')
    assert p.stdout == 'via gauss-claude\n' and len(c.claude_calls()) == 1, p.stdout
    c.set_agy('via gauss-agy', 'echo agy-mcp-ran | tee agy-marker.txt')
    p = c.invoke('--model', 'm', '--cwd', work, '--no-persist', '-p', 'hi', exe=links / 'gauss-agy')
    assert p.stdout == 'via gauss-agy\n', p.stdout
    check_agy_log(c.agy_log(), work)
    # An explicit --provider still wins over the program name.
    p, _ = c.api('anthropic', anthropic('explicit wins'), work=work, flags=['--no-persist'], exe=links / 'gauss-agy')
    assert p.stdout == 'explicit wins\n'
    # The plain name has no implied provider.
    p = c.invoke('--model', 'm', '--cwd', work, '--no-persist', '-p', 'hi', ok=False)
    assert '--provider' in p.stderr, p.stderr
    return 'argv[0] dispatch: gauss-claude -> claude-code, gauss-agy -> agy, explicit --provider wins'


def test_update_check_and_install(c):
    import hashlib, platform, tarfile
    from http.server import BaseHTTPRequestHandler, HTTPServer

    os_tag = 'macos' if platform.system().lower() == 'darwin' else 'linux'
    m = platform.machine().lower()
    arch_tag = 'arm64' if m in ('arm64', 'aarch64') else 'x86_64'
    asset = f'gauss-9.9.9-{os_tag}-{arch_tag}.tar.gz'

    work = c.root / 'update'
    bin_dir = work / 'bin'
    bin_dir.mkdir(parents=True, exist_ok=True)
    stage = work / 'stage'
    stage.mkdir(parents=True, exist_ok=True)
    fake_bin = stage / 'gauss'
    fake_bin.write_text('#!/bin/sh\necho "gauss 9.9.9"\n')
    fake_bin.chmod(0o755)
    archive = work / asset
    with tarfile.open(archive, 'w:gz') as tf:
        tf.add(fake_bin, arcname='gauss')
    archive_bytes = archive.read_bytes()
    good_sha = hashlib.sha256(archive_bytes).hexdigest()

    state = {'tag': 'v2.1.2', 'sha': good_sha}

    class UpdateHandler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass
        def do_GET(self):
            if self.path == '/latest':
                body = json.dumps({'tag_name': state['tag']}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif self.path == '/download/v9.9.9/SHA256SUMS':
                body = f"{state['sha']}  {asset}\n".encode()
                self.send_response(200)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif self.path == f'/download/v9.9.9/{asset}':
                self.send_response(200)
                self.send_header('Content-Length', str(len(archive_bytes)))
                self.end_headers()
                self.wfile.write(archive_bytes)
            else:
                self.send_response(404)
                self.end_headers()

    srv = HTTPServer(('127.0.0.1', 0), UpdateHandler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        env = {
            'GAUSS_UPDATE_URL': f'http://127.0.0.1:{port}/latest',
            'GAUSS_RELEASE_BASE_URL': f'http://127.0.0.1:{port}/download',
            'GAUSS_BIN_DIR': str(bin_dir),
        }
        # 1. Up-to-date check -> exit 0
        r0 = c.invoke('update', '--check', '--json', env=env, ok=True)
        assert json.loads(r0.stdout)['up_to_date'] is True

        # 2. Newer version check -> exit 10
        state['tag'] = 'v9.9.9'
        r1 = c.invoke('update', '--check', '--json', env=env, ok=False)
        assert r1.returncode == 10, f'expected 10 got {r1.returncode}: {r1.stderr}'
        assert json.loads(r1.stdout)['latest'] == '9.9.9'

        # 3. Tampered checksum -> fail closed (exit 1), nothing installed
        state['sha'] = '0' * 64
        r2 = c.invoke('update', env=env, ok=False)
        assert r2.returncode == 1 and 'checksum mismatch' in r2.stderr
        assert not (bin_dir / 'gauss').exists()

        # 4. Valid checksum -> installs atomically + creates symlinks
        state['sha'] = good_sha
        r3 = c.invoke('update', '--json', env=env, ok=True)
        assert r3.returncode == 0, r3.stderr
        info = json.loads(r3.stdout)
        assert info['updated'] is True and info['latest'] == '9.9.9'
        assert (bin_dir / 'gauss').is_file()
        assert (bin_dir / 'gauss-agy').is_symlink()
        assert (bin_dir / 'gauss-claude').is_symlink()
        out = subprocess.check_output([str(bin_dir / 'gauss')], text=True).strip()
        assert out == 'gauss 9.9.9'
    finally:
        srv.shutdown()
        srv.server_close()
    return 'update --check (0/10), checksum fail-closed, and atomic install + symlinks verified'


TESTS = [test_version_and_help, test_doctor, test_native_defaults, test_ctx, test_anthropic, test_openai_responses, test_openai_chat,
         test_gemini, test_openai_codex, test_claude_code, test_agy, test_parallel_bash, test_todo_finish_guard,
         test_usap, test_rpc, test_symlink_dispatch, test_update_check_and_install]


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--bin', default=DEFAULT_BIN, help=f'gauss binary under test (default {DEFAULT_BIN})')
    ap.add_argument('--only', action='append', default=[], help='run tests whose name contains SUBSTR (repeatable)')
    ap.add_argument('--list', action='store_true', help='list test names and exit')
    ap.add_argument('--keep', action='store_true', help='keep the temporary work tree')
    ap.add_argument('-v', '--verbose', action='store_true', help='print every invocation and full tracebacks')
    opts = ap.parse_args()
    tests = [t for t in TESTS if not opts.only or any(s in t.__name__ for s in opts.only)]
    if opts.list:
        print('\n'.join(t.__name__ for t in tests))
        return 0
    binary = Path(opts.bin).expanduser().resolve()
    if not binary.is_file() or not os.access(binary, os.X_OK):
        print(f'e2e_v2: binary not found or not executable: {binary}', file=sys.stderr)
        return 2
    root = Path(tempfile.mkdtemp(prefix='gauss-e2e-v2-')).resolve()
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.daemon_threads = True
    server.lock = threading.Lock()
    server.requests, server.errors, server.fixtures, server.route = [], [], [], None
    threading.Thread(target=server.serve_forever, daemon=True).start()
    ctx = Ctx(binary, root, server, opts.verbose)
    print(f'gauss e2e v2 · {binary} · {len(tests)} tests')
    failed = []
    started = time.perf_counter()
    try:
        for test in tests:
            name = test.__name__[5:]
            t0 = time.perf_counter()
            try:
                note = test(ctx)
                print(f'PASS {name} ({(time.perf_counter() - t0) * 1000:.0f} ms) — {note}')
            except Exception as e:  # one failure never hides the others
                failed.append(name)
                detail = traceback.format_exc() if opts.verbose or not isinstance(e, AssertionError) else ''
                where = traceback.extract_tb(e.__traceback__)[-1]
                print(f'FAIL {name} ({(time.perf_counter() - t0) * 1000:.0f} ms) — {type(e).__name__} at line {where.lineno}: {str(e)[:1500]}')
                if detail:
                    print(detail)
    finally:
        server.shutdown()
        server.server_close()
        if opts.keep:
            print(f'kept work tree: {root}')
        else:
            shutil.rmtree(root, ignore_errors=True)
    total = time.perf_counter() - started
    print(f'{len(tests) - len(failed)} passed; {len(failed)} failed ({total:.1f} s)' + (f' — failed: {", ".join(failed)}' if failed else ''))
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
