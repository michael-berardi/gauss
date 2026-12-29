"""Local-only native UI tests. Exercise PTY control bytes and tmux's real scrollback."""
import fcntl
import http.server
import json
import os
from pathlib import Path
import pty
import re
import select
import shlex
import signal
import struct
import subprocess as sp
import sys
import tempfile
import termios
import threading
import time
os.environ["GAUSS_NO_UPDATE_CHECK"] = "1"  # the screens under test must not ask GitHub

BIN = str(Path(sys.argv[1] if len(sys.argv) > 1 else 'clack/.clack-out/gauss').resolve())


class SSE(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers['Content-Length']))
        turn = self.server.turn
        self.server.turn += 1
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()

        def hold(name, seconds):
            # tmux_check releases each state once it has seen it, however slow the machine is.
            if name in self.server.held: self.server.held[name].wait(30)
            else: time.sleep(seconds)

        def send(**event):
            self.wfile.write(('data: ' + json.dumps(event) + '\n\n').encode())
            self.wfile.flush()

        if turn == 0:
            hold('thinking', 2.5)
        send(type='message_start', message={'usage': {'input_tokens': 16000,
             'cache_read_input_tokens': 144000, 'cache_creation_input_tokens': 2000}})
        if turn in (1, 2):
            if turn == 2:
                hold('listed', 3.5)
            args = ({'op': 'add', 'task': 'Read ' + 'many words ' * 10} if turn == 1
                    else {'op': 'done', 'id': 1})
            block = dict(type='tool_use', name='todo', id=f'tool{turn}', input=args)
        else:
            block = dict(type='text', text='# Result\n**Clean** `answer`' if turn == 0 else 'Plan complete')
        send(type='content_block_start', index=0, content_block=block)
        if turn == 0:
            hold('responding', .4)
        send(type='message_delta', usage={'output_tokens': 1000})
        send(type='message_stop')


MOCK = '''#!/usr/bin/env python3
import sys, json, time, os
from pathlib import Path
def send(**payload): print(json.dumps(payload), flush=True)
if 'acp' not in sys.argv:
    sys.stdin.readline()
    time.sleep(1.6)
    send(type='result',result='Claude reply',total_cost_usd=1.234,usage={'input_tokens':40000,'output_tokens':3000})
    sys.exit()
sid = '12345678-1234-1234-abcd-123456789abc'
for line in sys.stdin:
    req = json.loads(line)
    result = {}
    if req['method'] == 'initialize': result = {'protocolVersion':1}
    if req['method'] == 'session/new': result = {'sessionId':sid}
    if req['method'] == 'session/prompt':
        path = Path.home()/'.gemini/antigravity-cli/brain'/sid/'.system_generated/logs/transcript.jsonl'
        fallback = 'fallback' in req['params']['prompt'][0]['text']
        if not fallback:
            path.parent.mkdir(parents=True,exist_ok=True)
            a = json.dumps(dict(type='PLANNER_RESPONSE',step_index=0,input_tokens=10000,cache_read_tokens=90000,output_tokens=500))+'\\n'
            b = json.dumps(dict(type='PLANNER_RESPONSE',step_index=1,input_tokens=20000,cache_read_tokens=140000,output_tokens=1500))+'\\n'
            path.write_text(a+a+b[:20])
        send(method='session/update',params={'sessionId':sid,'update':dict(sessionUpdate='usage_update',size=1048576,used=162000,usage=dict(inputTokens=40000,cachedTokens=120000,outputTokens=2000))})
        if not fallback:
            time.sleep(1.6)
            with path.open('a') as f: f.write(b[20:])
        result = {'text':'AGY reply','costUsd':2.712}
    send(id=req['id'],result=result)
'''


def read(fd, seconds):
    end = time.monotonic() + seconds
    data = bytearray()
    while time.monotonic() < end:
        if select.select([fd], [], [], .03)[0]:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            data.extend(chunk)
    return data.decode(errors='replace')


def plain(raw):
    return re.sub(r'\x1b\[[?;0-9]*[a-zA-Z]', '', raw).replace('\r', '')


def pty_check(env, provider):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 20, 50, 0, 0))
    proc = sp.Popen([BIN, '--provider', provider, '--model', 'gemini-helium', '--no-persist'],
                    env=env, stdin=slave, stdout=slave, stderr=slave)
    os.close(slave)
    try:
        raw = read(master, .45)
        assert '● ready' in plain(raw) and '1.05M' in raw and '╰─   Message' in plain(raw), repr(raw)
        assert '\x1b[3C\x1b[?25h\x1b[?2026l' in raw
        os.write(master, b'hello\r')
        live = read(master, 1.23)
        assert 'thinking 1s' in plain(live) and '◆ thinking' not in plain(live), repr(live)
        assert '\x1b[?2026h\x1b[?25l' in live and '\x1b[3C\x1b[?25h' in live
        os.write(master, b'guide')
        echo = read(master, .19)
        assert '╰─ guide' in plain(echo) and '\x1b[8C\x1b[?25h' in echo, repr(echo)
        done = read(master, 2.1 if provider == 'anthropic' else 1.1)
        assert '✓ complete' in plain(done) and ('╰─ guide' in plain(done) or '\x1b[8C\x1b[?25h' in done), repr(done)
        assert '\x1b[2J' not in raw + live + echo + done
        for expected in {'agy': ['15%/1.05M','262k tok','88% cache','$2.712'],
                         'claude-code':['43k tok','$1.234'],
                         'anthropic':['163k tok','89% cache','$0.163']}[provider]:
            assert expected in plain(done), (expected, plain(done))
        print('PTY',provider,repr(plain(echo).strip()),repr(plain(done).strip().split('✓ complete')[-1]))
        os.write(master,b'\x15/quit\r')
        read(master, .25)
        assert proc.wait(timeout=2) == 0
    finally:
        os.close(master)
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=3)


def watch_socket(sock):
    # Only the parent holds the write end, even if it dies without running finally.
    # A normal shutdown sends a byte; EOF alone may race new-session startup.
    normal = sys.stdin.buffer.read(1)
    if not normal:
        time.sleep(.5)
    if os.path.exists(sock):
        # tmux can leave the socket file behind even on a clean server exit.
        command = ['tmux', '-S', sock]
        sp.run([*command, 'kill-server'], capture_output=True, timeout=2)
        deadline = time.monotonic() + 2
        while sp.run([*command, 'has-session'], capture_output=True, timeout=1).returncode == 0:
            if time.monotonic() > deadline:
                raise RuntimeError(f'tmux is still running on {sock}')
            time.sleep(.05)
        Path(sock).unlink(missing_ok=True)
    if not normal:
        os.rmdir(os.path.dirname(sock))


def tmux_check(env, size, model, server):
    with tempfile.TemporaryDirectory(prefix='gauss-chrome-', dir='/tmp') as folder:
        sock = os.path.join(folder, 'server')
        guard = sp.Popen([sys.executable, __file__, '--watch-socket', sock],
                         stdin=sp.PIPE, start_new_session=True)
        try:
            exercise_tmux(env, size, model, server, sock)
        finally:
            for event in server.held.values():
                event.set()
            guard.stdin.write(b'1')
            guard.stdin.close()
            if guard.wait(timeout=6):
                raise RuntimeError('tmux cleanup failed')


def exercise_tmux(env, size, model, server, sock):
    held = server.held = {name: threading.Event() for name in ('thinking','responding','listed')} if size==80 else {}

    def tm(*args):
        return sp.check_output(['tmux','-S',sock,'-f','/dev/null', *args], text=True, timeout=5)

    def look(expected):
        screen = tm('capture-pane','-p','-S','-')
        assert expected in screen, (expected,screen)
        assert screen.count('GAUSS') == screen.count('╰─ ') == screen.count('◫') == 1 and '◆ GAUSS' not in screen, screen
        assert ' · ◫' not in screen and ' ·  · ' not in screen, screen
        x,y,w = map(int,tm('display-message','-p','#{cursor_x} #{cursor_y} #{pane_width}').split())
        visible = tm('capture-pane','-p').splitlines()
        assert visible[y].startswith('╰─ ') and x == (8 if 'guide' in visible[y] else 3), (x,y,visible)
        assert all(len(row)<=w for row in screen.splitlines()), screen
        return screen

    def snap(expected, timeout=4):
        # The three reads are not one moment: while an answer is being drawn they can disagree, so a bad look is taken again.
        end = time.monotonic()+timeout
        while True:
            try: return look(expected)
            except (AssertionError, IndexError):
                if time.monotonic()>=end: raise
            time.sleep(.04)

    def resize(width, expected):
        tm('resize-window','-x',str(width),'-y','20')
        time.sleep(.23)
        return snap(expected)

    command = shlex.join(['env','-i', *[f'{k}={v}' for k,v in env.items()], BIN,'--provider','anthropic','--model',model,'--no-persist'])
    tm('new-session','-d','-x',str(size),'-y','24' if size==80 else '20',command)
    fresh = snap('● ready')
    assert ('0%/1M' if size==50 else '0%/1.05M') in fresh, fresh
    print('tmux fresh',size, fresh.rstrip(),sep='\n')
    if size==50:
        return
    for width in (50,100,60,80):
        assert resize(width,'● ready').count('Message')==1
    tm('send-keys','first test','Enter')
    snap('thinking 1s',10)
    tm('send-keys','guide')
    mid = snap('╰─ guide',4)
    print('tmux working:',mid.rstrip(),sep='\n')
    resize(50,'╰─ guide')
    tm('send-keys','C-u')
    held['thinking'].set()
    snap('responding',10)
    held['responding'].set()
    done = snap('✓ complete',10)
    for expected in ('15%/1.05M','163k tok','89% cache','$0.163','Clean answer'):
        assert expected in done, (expected,done)
    print('tmux complete:',done.rstrip(),sep='\n')
    tm('send-keys','second test','Enter')
    snap('TODO 0/1 done',10)
    for width in (40,50,60,80,120):
        pane = resize(width,'TODO 0/1 done')
        for expected in ('first test','Clean answer','second test','TODO 0/1 done','[ ] Read'):
            assert pane.count(expected)==1, pane
        assert '│' in pane and '╯' in pane
    held['listed'].set()
    snap('Plan complete',10)
    for width in (40,50,100,60,120):
        pane = resize(width,'✓ complete')
        assert '[ ] Read' not in pane and pane.count('TODO 1/1 done')==1, pane
        for expected in ('first test','Clean answer','second test','Plan complete','652k','0.652'):
            assert pane.count(expected)==1, pane
    print('tmux replay:',pane.rstrip(),sep='\n')


def escape_cancel_check(env):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 20, 60, 0, 0))
    proc = sp.Popen([BIN, '--provider', 'agy', '--model', 'gemini-helium', '--no-persist'],
                    env=env, stdin=slave, stdout=slave, stderr=slave)
    os.close(slave)
    try:
        raw = read(master, .45)
        assert '● ready' in plain(raw), repr(raw)
        os.write(master, b'hello\r')
        _ = read(master, .35)
        t0 = time.monotonic()
        os.write(master, b'\x1b')
        stopped = read(master, .7)
        dt = time.monotonic() - t0
        txt = plain(stopped)
        assert 'Interrupt requested' in txt and 'stopped' in txt and 'failed' not in txt, (dt, repr(txt))
        assert '╰─   Message' in txt, repr(txt)
        print(f'PTY escape-cancel: ok ({dt:.2f}s)')
        os.write(master, b'/quit\r')
        read(master, .25)
        assert proc.wait(timeout=2) == 0
    finally:
        os.close(master)
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=3)

def main():
    with tempfile.TemporaryDirectory() as scratch:
        home = Path(scratch)
        mock = home/'mock'
        mock.write_text(MOCK)
        mock.chmod(0o700)
        server = http.server.ThreadingHTTPServer(('127.0.0.1',0),SSE)
        server.turn, server.held = 0, {}
        threading.Thread(target=server.serve_forever,daemon=True).start()
        (home/'config.json').write_text(json.dumps({'rates':dict(i=1e-6, cr=1e-6,cacheWrite=1e-6,output=1e-6)}))
        env = dict(GAUSS_NO_UPDATE_CHECK='1',HOME=scratch,PATH=os.environ['PATH'],LANG='en_US.UTF-8',GAUSS_CONFIG_DIR=scratch,
                   GAUSS_AGY_BIN=str(mock),GAUSS_CLAUDE_BIN=str(mock),GAUSS_EFFORT='high',
                   TERM='xterm-256color',COLORTERM='truecolor',GAUSS_BASE_URL=f'http://127.0.0.1:{server.server_port}')
        try:
            fallback = sp.check_output([BIN,'--provider','agy','--model','gemini-helium','--no-persist','--json','-p','fallback'],env=env,timeout=15)
            usage = json.loads(fallback)['usage']
            assert usage['cacheRead']==120000 and usage['contextTokens']==162000, usage
            print('ACP fallback:',usage)
            for provider in ('agy','claude-code','anthropic'):
                pty_check(env,provider)
            escape_cancel_check(env)
            server.turn=0
            tmux_check(env,50,'claude-sonnet-5-5',server)
            tmux_check(env,80,'gemini-helium',server)
            print('PASS live chrome')
        finally:
            server.shutdown()
            server.server_close()

def interrupted(signum, frame):
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, signal.SIG_IGN)
    raise SystemExit(128 + signum)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--watch-socket']:
        watch_socket(sys.argv[2])
    else:
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, interrupted)
        main()
