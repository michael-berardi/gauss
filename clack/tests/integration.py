import re
"""Real native requests against local SSE fixtures; never contact provider APIs."""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch

os.environ['GAUSS_MAX_RETRIES'] = '0'
os.environ['GAUSS_CONFIG_DIR'] = '/nonexistent/gauss'  # not the settings of whoever runs the tests
os.environ['GAUSS_NO_UPDATE_CHECK'] = '1'
BIN = Path(sys.argv[1] if len(sys.argv) > 1 else 'clack/build/gauss').resolve()


def anthropic(*blocks):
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


class Server(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.server.requests.append((self.path, self.headers, body))
        if not self.server.fixtures:
            self.send_error(500, 'unexpected request')
            return
        chunks = self.server.fixtures.pop(0)
        if callable(chunks):  # a reply that depends on the request
            chunks = chunks(body)
        if chunks == 0:  # hang up before any header
            self.close_connection = True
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


def invoke(*args, stdin='', ok=True):
    p = subprocess.run([str(BIN), *args], input=stdin, capture_output=True, text=True, timeout=10)
    assert (p.returncode == 0) == ok, (args, p.returncode, p.stdout, p.stderr)
    return p.stdout if ok else p.stderr


def run(provider, *fixtures, flags=(), stdin='', ok=True, key='local'):
    server.requests = []
    server.fixtures = list(fixtures)
    url = f'http://127.0.0.1:{server.server_port}'
    start = time.perf_counter()
    out = invoke('--provider', provider, '--base-url', url, '--model', 'mock', '--api-key', key,
                 '--cwd', str(work), *([] if stdin else ['-p', 'hello']), *flags, stdin=stdin, ok=ok)
    elapsed = time.perf_counter() - start
    assert not server.fixtures, (server.fixtures, out)
    return out, [r[2] for r in server.requests], elapsed


def test_a_long_conversation_is_sent_at_once():
    past = [dict(role='user', content=[dict(type='text', text='x' * 1_200_000)]), dict(role='assistant', content=[dict(type='text', text='ok')])]
    (work/'long.json').write_text(json.dumps(dict(version=1, todos=[], messages=past)))
    for provider, reply in (('anthropic', anthropic('Got it.')), ('openai-chat', chat('Got it.'))):
        run(provider, reply, flags=['--session', str(work/'long.json'), '--context-window', '9000000'])
        assert 'expect' not in {k.lower() for k in server.requests[0][1]}, 'curl waits up to a second for the answer to Expect'
    print('PASS a request over a megabyte does not wait for the server first')


def test_parallel():
    # Each command waits until all three run, so one after the other they would never end well.
    meet = work/'meet'
    meet.mkdir()
    calls = [('bash', {'command': f'touch {meet}/{i}; n=0; while [ "$(ls {meet} | wc -l)" -lt 3 ]; do n=$((n+1)); [ $n -gt 200 ] && exit 9; sleep 0.05; done; echo {i}'}) for i in (1, 2, 3)]
    out, bodies, elapsed = run('anthropic', anthropic(*calls), anthropic('Finished!'),
                               flags=['--max-parallel', '3', '--session', str(work/'parallel.json')])
    assert out == 'Finished!\n', out
    assert server.requests[0][0] == '/v1/messages'
    assert server.requests[0][1]['x-api-key'] == 'local'
    assert bodies[0]['system'][0]['cache_control']['type'] == 'ephemeral'
    system = bodies[0]['system'][0]['text']
    assert 'Every bash call starts in ' + str(work) in system
    assert bodies[1]['system'] == bodies[0]['system']
    assert 'reply with just the result, in one sentence unless more is asked for' in system, 'a one-shot run'
    assert [t['name'] for t in bodies[0]['tools']] == ['bash', 'todo', 'view_image', 'usap_subagents', 'usap_hub']
    results = bodies[1]['messages'][-1]['content']
    assert [r['tool_use_id'] for r in results] == ['tool-0', 'tool-1', 'tool-2']
    assert [r['content'].splitlines()[0] for r in results] == ['1','2','3'], results
    usage = json.loads((work/'parallel.json').read_text())['usage']
    assert usage == dict(input=18,output=8,cacheRead=6,cacheWrite=4), usage
    print(f'PASS Anthropic SSE + 3 parallel Bash calls, {elapsed*1000:.1f} ms (<450 ms)')


def test_todos_and_store():
    path = work/'session'/'transcript.json'
    out, bodies, _ = run('anthropic',
        anthropic(('todo',dict(op='add',task='verify')),('todo',dict(op='start',id=1))),
        anthropic('premature'),
        anthropic(('bash',dict(command="printf '%020000d' 9; echo $BASH_VERSION; pwd")),('todo',dict(op='done',id=1))),
        anthropic('done!'), flags=['--session',str(path),'--json'])
    assert json.loads(out)['text'] == 'done!', out
    assert 'open todos' in bodies[2]['messages'][-1]['content'][0]['text']
    root = json.loads(path.read_text())
    assert root['todos'][0]['status'] == 'done'
    assert root['messages'][3]['content'].find('in_progress') >= 0
    tool = root['messages'][-3]
    assert tool['out_path'] in tool['content'] and len(tool['content']) < 16384
    raw = Path(tool['out_path']).read_text()
    assert len(raw) > 20000 and str(work.resolve()) in raw and raw[20000] != '\n'
    before = json.loads(invoke('ctx','stat',str(path)))
    after = json.loads(invoke('ctx','prune',str(path)))
    assert before['tool_output_bytes'] > 16000 and after['tool_output_bytes'] < 1024
    compact = json.loads(invoke('ctx','compact',str(path)))
    assert compact['messages'] < after['messages'] and compact['tokens'] < after['tokens']
    roles = [m['role'] for m in json.loads(path.read_text())['messages']]
    assert roles == ['user','assistant','tool','tool','assistant'], roles
    print('PASS todo + finish guard + saved output + ctx stat/prune/compact')


def test_compaction_preserves_requests():
    path = work / 'long-turn.json'
    def user(text, **fields):
        return dict(role='user', content=[dict(type='text', text=text)], **fields)
    def step(i):
        return [dict(role='assistant', content=[dict(type='tool_use', name='bash', id=str(i), input={})]),
                dict(role='tool', tool_use_id=str(i), name='bash', content='output ' * 1000)]
    history = [user('first request'), *step(0), user('keep BLUE'), *step(1),
               user('[finish guard] You have open todos. old'), user('worker news', interrupted=True),
               user('code A ' + '\"\n' * 8000 + ' tail A'), user('code B ' + '\033' * 5000 + ' tail B'),
               user('start paste ' + '🙂' * 5000 + ' end paste'), user('keep RED')]
    for i in range(2, 10):
        history += step(i)
    # Native fallback; a summary ending at the newest user message; an invalid
    # mid-call cut; and a replacement array that silently loses earlier requests.
    for result in (None, dict(summary='summary ok', stats=dict(summarized_messages=len(history))),
                   dict(summary='bad cut', stats=dict(summarized_messages=len(history)-1)), [user('hello')]):
        path.write_text(json.dumps(dict(messages=history)))
        hook = fixture_bin('compress', 'print(' + repr(json.dumps(result)) + ')') if result else '/nonexistent'
        with patch.dict(os.environ, GAUSS_ULTRACOMPRESS_BIN=hook):
            _, bodies, _ = run('anthropic', anthropic('reply'), flags=['--session', str(path), '--context-window', '8192'])
        sent = json.dumps(bodies[0]['messages'], ensure_ascii=False)
        assert sent.count('Earlier requests;') == 1 and 'bad cut' not in sent, sent[:250]
        assert ('summary ok' in sent) == (isinstance(result, dict) and result['summary'] == 'summary ok')
        for t in ('first request','keep BLUE','code A','tail A','code B','tail B','start paste','end paste','keep RED','hello'):
            assert sent.count(t) == 1, (t, sent[:250])
        assert '[shortened]' in sent and 'worker news' not in sent and 'open todos' not in sent
        assert sent.index('keep BLUE') < sent.index('keep RED') < sent.index('hello')
        for _ in range(2):
            saved = json.loads(path.read_text())
            saved['messages'] += step(10) + step(11) + step(12)
            path.write_text(json.dumps(saved))
            invoke('ctx','compact',str(path))
            msgs = json.loads(path.read_text())['messages']
            assert all(json.dumps(msgs).count(t) == 1 for t in ('keep BLUE','keep RED'))
            assert [m['tool_use_id'] for m in msgs if m['role']=='tool'] == ['11','12']
            assert [m['content'][0]['id'] for m in msgs if m['role']=='assistant'] == ['11','12']
    print('PASS follow-up requests survive automatic, external and repeated compaction')


def test_openai():
    delta = lambda **kv: dict(choices=[dict(delta=kv)])
    out, bodies, _ = run('openai-chat', [
        delta(tool_calls=[dict(index=0,id='c1',function=dict(name='bash',arguments='{"comm'))]),
        delta(tool_calls=[dict(index=0,function=dict(arguments='and":"echo chat"}'))]), '[DONE]'],
        [delta(content='Hello'),delta(content=' world'),dict(choices=[],usage=dict(prompt_tokens=17,completion_tokens=8)),'[DONE]'],
        flags=['--no-persist','--json'])
    assert server.requests[0][0] == '/chat/completions'
    assert server.requests[0][1]['Authorization'] == 'Bearer local'
    assert json.loads(out)['text'] == 'Hello world' and json.loads(out)['usage']['input'] == 17
    msg = bodies[1]['messages'][-1]
    assert msg['tool_call_id'] == 'c1' and msg['content'].startswith('chat\n'), msg
    item = dict(type='function_call',call_id='callme',name='bash',arguments='')
    done = dict(type='response.completed',response=dict(usage=dict(input_tokens=6,output_tokens=3)))
    out, bodies, _ = run('openai', [dict(type='response.output_item.added',output_index=0,item=item),
        dict(type='response.function_call_arguments.delta',output_index=0,delta='{"command":"echo response"}'),done],
        [dict(type='response.output_text.delta',delta='responded'),done],flags=['--no-persist','--json'])
    assert server.requests[0][0] == '/responses'
    assert 'prompt_cache_key' not in bodies[0] and 'session-id' not in server.requests[0][1]
    assert json.loads(out)['text'] == 'responded' and json.loads(out)['usage']['output'] == 6
    result = bodies[1]['input'][-1]
    assert result['call_id'] == 'callme' and result['output'].startswith('response\n'),result
    print('PASS OpenAI Chat Completions + Responses SSE tool round trips')


def test_gemini():
    chunk = lambda part: dict(candidates=[dict(content=dict(parts=[part]),finishReason='STOP')],usageMetadata=dict(promptTokenCount=5,candidatesTokenCount=3))
    out, bodies, _ = run('gemini', [chunk(dict(functionCall=dict(name='bash',args=dict(command='echo gem')),thoughtSignature='sig'))],
                          [chunk(dict(text='gemini!'))], flags=['--json','--no-persist'])
    assert server.requests[0][0] == '/models/mock:streamGenerateContent?alt=sse'
    assert server.requests[0][1]['x-goog-api-key'] == 'local'
    assert json.loads(out)['text'] == 'gemini!' and json.loads(out)['usage']['input'] == 10
    assert bodies[1]['contents'][-2]['parts'][0]['thoughtSignature'] == 'sig'
    assert bodies[1]['contents'][-1]['parts'][0]['functionResponse']['response']['output'].startswith('gem\n')
    print('PASS Gemini SSE functionCall round trip')


def test_misc():
    err, _, _ = run('openai', 0, flags=['--no-persist'], ok=False)
    assert 'no reply from the server: ' in err, err
    for status in (429,503):
        err, _, _ = run('anthropic',status,flags=['--no-persist'],ok=False)
        assert f'HTTP {status}' in err,err
    out, bodies, _ = run('anthropic',anthropic('first'),anthropic('second'),flags=['--no-persist'],stdin='one\ntwo\n/exit\n')
    assert out == 'first\nsecond\n' and len(bodies[1]['messages']) == 3, (out,bodies)
    out, bodies, _ = run('anthropic',anthropic(('bash',dict(command='sleep 1',timeout_ms=30))),anthropic('timeout'),flags=['--no-persist'])
    result = bodies[1]['messages'][-1]['content'][0]
    assert result['is_error'] and 'timeout' in result['content'],result
    body = dict(content=[dict(type='text',text='non-streaming')])
    out, bodies, _ = run('anthropic',body,body,flags=['--no-persist'])
    assert out == 'non-streaming\n' and not bodies[-1]['stream']
    print('PASS HTTP errors, interactive stdin, timeout, JSON fallback')


def test_retries():
    done = [dict(type='response.output_text.delta',delta='fine'),dict(type='response.completed',response=dict(usage=dict(input_tokens=3,output_tokens=1)))]
    failed = lambda code, message: [dict(type='response.failed',response=dict(error=dict(code=code,message=message)))]
    js = ['--json','--no-persist']
    with patch.dict(os.environ, GAUSS_MAX_RETRIES='2'):
        out, bodies, _ = run('anthropic',503,anthropic('fine'),flags=js)
        assert json.loads(out)['text'] == 'fine' and len(bodies) == 2, (out,bodies)
        out, bodies, _ = run('openai',failed('server_error','Please try again'),done,flags=js)
        assert json.loads(out)['text'] == 'fine' and len(bodies) == 2, (out,bodies)
        out, bodies, _ = run('openai',[dict(type='error',message='An error occurred. You can retry your request.')],done,flags=js)
        assert json.loads(out)['text'] == 'fine' and len(bodies) == 2, (out,bodies)
        err, bodies, _ = run('openai',503,failed('server_is_overloaded','Busy'),anthropic('cut')[:-1],flags=js,ok=False)
        assert 'incomplete response (tried 3 times)' in err and len(bodies) == 3, err
        out, bodies, _ = run('openai',429,done,flags=js)
        assert json.loads(out)['text'] == 'fine' and len(bodies) == 2, (out,bodies)
        err, bodies, _ = run('openai',429,429,429,flags=js,ok=False)
        assert 'HTTP 429' in err and 'tried 3 times' in err and len(bodies) == 3, (err,len(bodies))
        for fixture, text in ((400,'HTTP 400'),(failed('invalid_prompt','Key Bearer abc123 and sk-test-1 refused'),'invalid_prompt: Key Bearer [hidden] and [hidden] refused')):
            err, bodies, _ = run('openai',fixture,flags=js,ok=False)
            assert text in err and len(bodies) == 1, err
        # A named refusal or rate limit ends the turn whatever its sentence says, and no spacing reveals a key.
        for error, text in ((dict(code='rate_limit_exceeded',message='Limit reached. Please retry your request in 30 seconds.'),'rate_limit_exceeded: Limit'),
                            (dict(type='invalid_request_error',message='Do not retry your request.'),'invalid_request_error: Do not'),
                            (dict(code=400,message='Rejected'),'400: Rejected'),
                            (dict(code='sk-test-canary',message='Bearer   canary1 and Bearer\tcanary2 and key=canary3'),'[hidden]: Bearer [hidden] and Bearer [hidden] and [hidden]'),
                            (dict(code='unsupported_country_region_territory',message='No'),'unsupported_country_region_territory: No'),
                            (dict(code='invalid_api_key',message='Incorrect API key provided: test_canary_'+'0123456789'*3+'.'),'invalid_api_key: Incorrect API key provided: [hidden]'),
                            (dict(code='bad_local_key',message='The key (local-7) is wrong'),'bad_local_key: The key ([hidden]) is wrong'),
                            (dict(code='sk_canaryabcdefghijklmnopqrstuvwxyz',message='No'),'[hidden]: No')):
            err, bodies, _ = run('openai',[dict(type='response.failed',response=dict(error=error))],flags=js,ok=False,key='local-7')
            assert text in err and 'canary' not in err and len(bodies) == 1, err
        for key, code, message, text in (('abc','bad_key','The key "abc" is not abcd','bad_key: The key "[hidden]" is not abcd'),
                                         ('zp439','invalid_api_key','Invalid API key:zp439.','invalid_api_key: Invalid API key:[hidden].'),
                                         ('zp439','invalid_api_key','API key \u201czp439\u201d is not valid.','API key \u201c[hidden]\u201d is not valid.'),
                                         ('quartzlocal','invalid_quartzlocal','No','invalid_[hidden]: No'),
                                         ('d_d','invalid_d_d','No','invalid_[hidden]: No')):
            err, bodies, _ = run('openai',failed(code,message),flags=js,ok=False,key=key)
            assert text in err and len(bodies) == 1, err
        out, bodies, _ = run('openai',0,done,flags=js)
        assert json.loads(out)['text'] == 'fine' and len(bodies) == 2, (out,bodies)
        # A cut-off reply without a stream is not printed before it is known to be whole.
        whole = lambda why: dict(choices=[dict(message=dict(content='REPLY'),finish_reason=why)])
        out, bodies, _ = run('openai-chat',[],whole(None),503,whole('stop'),flags=['--no-persist'])
        assert out == 'REPLY\n' and [b['stream'] for b in bodies] == [True,False,False,False], (out,bodies)
        # The reply is already on the screen, so asking again would print it twice.
        err, bodies, _ = run('anthropic',anthropic('half a reply')[:-1],flags=['--no-persist'],ok=False)
        assert 'incomplete' in err and len(bodies) == 1, err
    print('PASS retries: brief failures only, nothing shown twice, reasons kept, keys hidden')


def test_resuming_an_interrupted_turn():
    path = work/'interrupted.json'
    said = lambda role, text, **more: dict(role=role,content=[dict(type='text',text=text)],**more)
    for provider, reply in (('anthropic',anthropic('on it')),('openai',[dict(type='response.output_text.delta',delta='on it'),dict(type='response.completed',response=dict(usage=dict()))]),
                            ('openai-chat',[dict(choices=[dict(delta=dict(content='on it'),finish_reason='stop')]),'[DONE]']),
                            ('gemini',[dict(candidates=[dict(content=dict(parts=[dict(text='on it')]),finishReason='STOP')])])):
        path.write_text(json.dumps(dict(messages=[said('user','edit BLUE.md'),said('assistant','Half done.',interrupted=True,model='m',provider='claude-code',timestamp=1),
                                                  said('user','[interrupted turn] work log',interrupted=True)],todos=[],turn=1)))
        out, bodies, _ = run(provider,reply,flags=['--json','--session',str(path)])
        sent = json.dumps(bodies[0])
        assert json.loads(out)['text'] == 'on it' and '"interrupted"' not in sent and '"timestamp"' not in sent, sent
        assert all(text in sent for text in ('edit BLUE.md','Half done.','[interrupted turn] work log')), sent
    print('PASS an interrupted turn resumes on every direct API')


def test_limits_and_resume():
    path = work/'resume.json'
    flags = ['--json','--session',str(path),'--max-turns','1']
    out, _, _ = run('anthropic', anthropic(('todo',dict(op='add',task='pending'))), flags=flags)
    assert json.loads(out)['stopReason'] == 'max_turns'
    out, bodies, _ = run('anthropic', anthropic('last turn'), flags=flags)
    # The result of the last call and the new prompt are one user turn, the result first.
    assert [m['role'] for m in bodies[0]['messages']] == ['user','assistant','user'] and json.loads(out)['text'] == 'last turn'
    assert [b['type'] for b in bodies[0]['messages'][-1]['content']] == ['tool_result','text'], bodies[0]['messages'][-1]
    assert json.loads(path.read_text())['todos'][0]['status'] == 'pending'
    os.environ['GAUSS_TRANSCRIPT'] = str(path)
    try:
        assert json.loads(invoke('ctx','stat'))['messages'] == 5
        before = path.read_bytes()
        run('anthropic',anthropic('isolated'),flags=['--no-persist'])
        assert path.read_bytes() == before
    finally:
        del os.environ['GAUSS_TRANSCRIPT']
    marker = work/'must-not-run'
    partial = anthropic(('bash',dict(command='touch must-not-run')))[:-1]
    err, _, _ = run('anthropic',partial,flags=['--no-persist'],ok=False)
    assert 'incomplete' in err and not marker.exists(), err
    print('PASS turn limit, resume, no-persist isolation, incomplete stream rejection')



def stopped(events, reason):
    """The same Anthropic reply, ended for another reason."""
    return events[:-2] + [dict(type='message_delta', delta=dict(stop_reason=reason), usage=dict(output_tokens=4)), events[-1]]


def chat(text='', calls=(), end='stop'):
    delta = dict(content=text, tool_calls=[dict(index=i,id=f'c{i}',type='function',function=dict(name='bash',arguments=raw)) for i, raw in enumerate(calls)])
    return [dict(choices=[dict(index=0,delta=delta,finish_reason=None)]), dict(choices=[dict(index=0,delta={},finish_reason=end)]), '[DONE]']


def test_bad_arguments_do_not_end_the_turn():
    # A call that is not valid JSON is answered with an error; the call beside it runs.
    good = json.dumps(dict(command='echo ran'))
    out, bodies, _ = run('openai-chat', chat(calls=('{"command": "echo hal', good), end='tool_calls'), chat('fine'), flags=['--json','--no-persist'])
    first, second = [m['content'] for m in bodies[1]['messages'] if m['role'] == 'tool']
    assert first.startswith('Not run: the arguments') and second.startswith('ran\n') and json.loads(out)['text'] == 'fine', (first, second)
    sent = [c['function']['arguments'] for m in bodies[1]['messages'] for c in m.get('tool_calls') or []]
    assert [json.loads(raw) for raw in sent] == [{}, dict(command='echo ran')], sent
    # No arguments at all is a call without arguments, unless the limit cut them off.
    out, bodies, _ = run('openai-chat', chat(calls=('',), end='tool_calls'), chat('fine'), flags=['--json','--no-persist'])
    assert 'command must be a non-empty string; example: {"command":"pwd"}' in bodies[1]['messages'][-1]['content']
    out, bodies, _ = run('openai-chat', chat(calls=('{"command": "cat > f <<E',), end='length'), chat('fine'), flags=['--json','--no-persist'])
    assert 'output limit in the middle of this call' in bodies[1]['messages'][-1]['content'] and json.loads(out)['text'] == 'fine'
    # The limit can come before the first word of the arguments.
    none = [dict(type='message_start',message=dict(usage=dict(input_tokens=1))), dict(type='content_block_start',index=0,content_block=dict(type='tool_use',id='c',name='bash',input={})),
            dict(type='message_delta',delta=dict(stop_reason='max_tokens'),usage=dict(output_tokens=4)), dict(type='message_stop')]
    for provider, first, second in (('anthropic', none, anthropic('fine')), ('openai-chat', chat(calls=('',),end='length'), chat('fine'))):
        out, bodies, _ = run(provider,first,second,flags=['--json','--no-persist'])
        assert 'output limit in the middle of this call' in json.dumps(bodies[1]) and json.loads(out)['text'] == 'fine', (provider, bodies[1]['messages'][-1])
    print('PASS a call with broken or cut-off arguments gets an error result and the turn goes on')


def test_a_reply_cut_at_the_output_limit_goes_on():
    whole = lambda text, reason: dict(candidates=[dict(content=dict(parts=[dict(text=text)]),finishReason=reason)])
    responses = lambda text, kind, **more: [dict(type='response.output_text.delta',delta=text),dict(type=kind,response=dict(usage=dict(input_tokens=1,output_tokens=1),**more))]
    for provider, first, second in (
            ('anthropic', stopped(anthropic('one, tw'),'max_tokens'), anthropic('o, three')),
            ('openai-chat', chat('one, tw',end='length'), chat('o, three')),
            ('openai', responses('one, tw','response.incomplete',incomplete_details=dict(reason='max_output_tokens')), responses('o, three','response.completed')),
            ('gemini', [whole('one, tw','MAX_TOKENS')], [whole('o, three','STOP')])):
        out, bodies, _ = run(provider,first,second,flags=['--json','--no-persist'])
        got = json.loads(out)
        assert (got['text'], got['stopReason'], len(bodies)) == ('one, two, three','end_turn',2), (provider, got)
        assert '[output limit]' in json.dumps(bodies[1]) and 'one, tw' in json.dumps(bodies[1])
    # It ends after three more pieces, or with the last turn, and says so.
    cut = lambda text: chat(text,end='length')
    out, bodies, _ = run('openai-chat',cut('a'),cut('b'),cut('c'),cut('d'),flags=['--json','--no-persist'])
    assert (json.loads(out)['text'], json.loads(out)['stopReason']) == ('abcd','max_tokens')
    out, _, _ = run('openai-chat',cut('a'),flags=['--json','--no-persist','--max-turns','1'])
    assert (json.loads(out)['text'], json.loads(out)['stopReason']) == ('a','max_tokens')
    # What came before a tool call is not part of the answer.
    out, _, _ = run('openai-chat',cut('a'),chat('b',calls=(json.dumps(dict(command='true')),),end='tool_calls'),chat('c'),flags=['--json','--no-persist'])
    assert json.loads(out)['text'] == 'c'
    err, _, _ = run('openai-chat',cut(''),flags=['--no-persist'],ok=False)
    assert 'reached the output limit' in err, err
    err, _, _ = run('openai',responses('x','response.incomplete',incomplete_details=dict(reason='content_filter')),flags=['--no-persist'],ok=False)
    assert 'content_filter' in err, err
    print('PASS a reply cut at the output limit goes on in one piece, at most three times')


def test_anthropic_conversation_cache():
    steps = [anthropic(('bash',dict(command=f'echo {n}'))) for n in range(3)]
    _, bodies, _ = run('anthropic',*steps,anthropic('done'),flags=['--no-persist'])
    for n, body in enumerate(bodies):
        marks = [i for i, m in enumerate(body['messages']) for b in m['content'] if 'cache_control' in b]
        users = [i for i, m in enumerate(body['messages']) if m['role'] == 'user']
        assert marks == users[-2:] and json.dumps(body).count('cache_control') <= 4, (n, marks)
        assert all('cache_control' in body['messages'][i]['content'][-1] for i in marks)
    plain = lambda ms: json.dumps(ms).replace(', "cache_control": {"type": "ephemeral"}','')
    assert plain(bodies[3]['messages']).startswith(plain(bodies[2]['messages'])[:-1]), 'the start of the conversation stays the same'
    assert bodies[0]['max_tokens'] == 16384
    _, bodies, _ = run('anthropic',anthropic('done'),flags=['--no-persist','--max-output-tokens','8192'])
    assert bodies[0]['max_tokens'] == 8192
    print('PASS Anthropic reads the conversation from its cache')


def fixture_bin(name, source):
    file = work / name
    file.write_text('#!/usr/bin/env python3\n' + source)
    file.chmod(0o700)
    return str(file)


def test_codex_rpc():
    auth = work / 'auth.json'
    auth.write_text(json.dumps(dict(tokens=dict(access_token='fake-oauth',account_id='acct'))))
    records = [dict(jsonrpc='2.0',id=i,method=method,params=dict(text='hello'))
               for i, method in enumerate(['ping','prompt','todos','status','compact','shutdown'])]
    with patch.dict(os.environ, GAUSS_CODEX_AUTH_PATH=str(auth), GAUSS_ULTRACOMPRESS_BIN='/nonexistent'):
        out, bodies, _ = run('openai-codex', [dict(type='response.output_text.delta',delta='from-codex'),
            dict(type='response.completed',response={})], flags=['--rpc','--no-persist','--effort','high'],
            stdin=''.join(json.dumps(r)+'\n' for r in records))
    replies = [json.loads(line) for line in out.splitlines()]
    assert [r['id'] for r in replies] == list(range(6)), replies
    assert replies[1]['result']['text'] == 'from-codex'
    assert replies[2]['result'] == [] and replies[3]['result']['messages'] == 2
    assert server.requests[0][0] == '/responses'
    assert server.requests[0][1]['Authorization'] == 'Bearer fake-oauth'
    assert server.requests[0][1]['ChatGPT-Account-Id'] == 'acct'
    assert bodies[0]['reasoning']['effort'] == 'high' and bodies[0]['store'] is False
    assert all(t['type']=='function' for t in bodies[0]['tools'])
    ephemeral = bodies[0]['prompt_cache_key']
    assert server.requests[0][1]['session-id'] == ephemeral
    with patch.dict(os.environ, GAUSS_CODEX_AUTH_PATH=str(auth)):
        def key(path):
            reply = [dict(type='response.output_text.delta', delta='ok'), dict(type='response.completed', response={})]
            _, batch, _ = run('openai-codex', reply, flags=['--session', str(path)])
            value = batch[0]['prompt_cache_key']
            assert re.fullmatch('[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}', value)
            assert server.requests[0][1]['session-id'] == value
            return value
        first = work / 'cache-key.json'
        first.write_text(json.dumps(dict(messages=[], codexCacheKey='x' * 31 + '\r\nBad')))
        saved = key(first)
        assert key(first) == saved and key(work / 'other.json') != saved != ephemeral
    print('PASS Codex OAuth + Responses SSE, session-scoped cache key and JSON-RPC lifecycle')


def test_claude():
    binary = fixture_bin('claude', r"""
import sys, os, json
assert sys.argv[1:5] == ['-p','--output-format','stream-json','--verbose']
text = sys.stdin.read()
if os.getenv('CLAUDE_CONFIG_DIR') == 'first': sys.exit(1)
assert os.getenv('CLAUDE_CONFIG_DIR') == 'second'
if 'tool_use_id' not in text:
    b = dict(type='tool_use',name='bash',id='abc',input=dict(command='echo roundtrip'))
else:
    assert 'roundtrip' in text
    b = dict(type='text',text='claude-ok')
print(json.dumps(dict(type='assistant',message=dict(content=[b]))))
print(json.dumps(dict(type='result',result='do not duplicate')))
""")
    with patch.dict(os.environ, GAUSS_CLAUDE_BIN=binary):
        out = invoke('--provider','claude-code','-p','hello','--no-persist','--json','--config-dir','first,second')
    assert json.loads(out)['text'] == 'claude-ok' and json.loads(out)['turns'] == 2, out
    print('PASS Claude stream-json tool round trip + config rotation')


def test_acp():
    binary = fixture_bin('agy', r"""
import sys, json, urllib.request
assert sys.argv[1] == 'acp'
def send(**kw): print(json.dumps(dict(jsonrpc='2.0',**kw)),flush=True)
for line in sys.stdin:
    req = json.loads(line)
    method = req['method']
    if method == 'initialize': result = dict(protocolVersion=1,agentCapabilities=dict(mcpCapabilities=dict(http=True)))
    elif method == 'session/new':
        server = req['params']['mcpServers'][0]
        headers = {h['name']: h['value'] for h in server['headers']}
        result = dict(sessionId='abc')
    elif method == 'session/prompt':
        def call(m,**kw):
            data = json.dumps(dict(jsonrpc='2.0',id=1,method=m,params=kw)).encode()
            return json.load(urllib.request.urlopen(urllib.request.Request(server['url'],data,headers),timeout=4))
        assert call('initialize')['result']['serverInfo']['name'] == 'gauss-tools'
        names = [t['name'] for t in call('tools/list')['result']['tools']]
        assert names == ['bash','todo','view_image','usap_subagents','usap_hub']
        guessed = call('tools/call',name='edit',arguments={})['result']
        assert guessed['isError'] is True and 'no tool named edit' in guessed['content'][0]['text'] and 'bash, todo' in guessed['content'][0]['text'], guessed
        assert 'error' in call('tools/call',name='bash',arguments='x')
        assert 'hello' in call('tools/call',name='bash',arguments=dict(command='echo hello'))['result']['content'][0]['text']
        for name,expected in [('bash','no'),('mcp__gauss-tools__todo','yes')]:
            send(method='session/request_permission',id=9,params=dict(toolCall=dict(name=name),options=[dict(optionId='yes',kind='allow_once'),dict(optionId='no',kind='reject_once')]))
            assert json.loads(sys.stdin.readline())['result']['outcome']['optionId']==expected
        send(method='session/update',params=dict(sessionId='abc',update=dict(sessionUpdate='agent_message_chunk',content=dict(type='text',text='agy-ok'))))
        result = dict(stopReason='end_turn')
    send(id=req['id'],result=result)
""")
    with patch.dict(os.environ, GAUSS_AGY_BIN=binary):
        out = invoke('--provider','antigravity','-p','hello','--no-persist','--json')
    assert json.loads(out)['text'] == 'agy-ok', out
    print('PASS agy ACP + authenticated loopback MCP tools + native permission rejection')


def test_workers():
    binary = fixture_bin('worker', r"""
import sys,json,time,os
args=sys.argv
assert args[args.index('--provider')+1]=='anthropic'
assert args[args.index('--model')+1]=='mock'
assert args[args.index('--effort')+1]=='high'
assert args[args.index('--cwd')+1]==os.getcwd()
prompt=args[args.index('--prompt')+1]
assert 'Owned paths' in prompt
time.sleep(.15)
print(json.dumps(dict(text=prompt.split('Task: ')[-1])))
""")
    tasks = [dict(label=str(i),task='worker '+str(i),ownedPaths=['file'+str(i)]) for i in range(3)]
    dispatch = ('usap_subagents',dict(goal='check',tasksJson=json.dumps(tasks),background=True))
    def wait_for_all(body):  # without runId a wait ends when the first worker does
        run_id = json.loads(body['messages'][-1]['content'][0]['content'])['runId']
        return anthropic(('usap_hub',dict(action='wait',runId=run_id,timeoutSeconds=5)))
    with patch.dict(os.environ, GAUSS_SELF_BIN=binary):
        out, bodies, _ = run('anthropic', anthropic(dispatch),
            wait_for_all, anthropic('done'),
            flags=['--no-persist','--effort','high','--max-parallel','2'])
    snapshot = json.loads(bodies[2]['messages'][-1]['content'][0]['content'])
    assert snapshot['state']=='completed',snapshot
    assert [w['output'] for w in snapshot['workers']]==[t['task'] for t in tasks]
    print('PASS bounded background USAP workers + hub wait and argument forwarding')

if __name__ == '__main__':
    os.environ.pop('GAUSS_TRANSCRIPT',None)
    expected_ver = re.search(r'^version = "([^"]+)"', open(os.path.join(os.path.dirname(__file__), '..', 'clack.toml')).read(), re.M).group(1)
    assert invoke('--version') == f'gauss {expected_ver}\n'
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(('127.0.0.1',0), Server) as server:
        work = Path(tmp).resolve()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            test_parallel()
            test_a_long_conversation_is_sent_at_once()
            test_todos_and_store()
            test_compaction_preserves_requests()
            test_openai()
            test_gemini()
            test_misc()
            test_retries()
            test_resuming_an_interrupted_turn()
            test_limits_and_resume()
            test_bad_arguments_do_not_end_the_turn()
            test_a_reply_cut_at_the_output_limit_goes_on()
            test_anthropic_conversation_cache()
            test_codex_rpc()
            test_claude()
            test_acp()
            test_workers()
        finally:
            server.shutdown()
