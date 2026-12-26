#!/usr/bin/env python3
"""Benchmark of the native `gauss` with local fixtures only (no provider is contacted, HOME is a temp directory):
binary size, --version startup, peak RSS, and the latency of a full mock tool turn.

Usage:
    bench_v2.py [--bin PATH] [--reps-startup 15] [--reps-turn 10] [--fastest] [--json OUT.json]

Exit status: 0 measured, 1 the tool turn failed, 2 the binary is missing.
"""
import argparse
import json
import os
import platform
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

DEFAULT_BIN = str(Path(__file__).resolve().parent.parent / '.clack-out' / 'gauss')
SECRET_ENV = ('ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR')
ANSWER = 'bench-done'


def anthropic(*blocks):
    events = [dict(type='message_start', message=dict(usage=dict(input_tokens=9, output_tokens=1)))]
    for i, b in enumerate(blocks):
        if isinstance(b, str):
            start, kind, key, value = dict(type='text', text=''), 'text_delta', 'text', b
        else:
            start = dict(type='tool_use', name=b[0], id=f'toolu_{i}', input={})
            kind, key, value = 'input_json_delta', 'partial_json', json.dumps(b[1])
        events.append(dict(type='content_block_start', index=i, content_block=start))
        events.append(dict(type='content_block_delta', index=i, delta={'type': kind, key: value}))
        events.append(dict(type='content_block_stop', index=i))
    stop = 'end_turn' if all(isinstance(b, str) for b in blocks) else 'tool_use'
    return events + [dict(type='message_delta', delta=dict(stop_reason=stop), usage=dict(output_tokens=4)),
                     dict(type='message_stop')]


class Handler(BaseHTTPRequestHandler):
    """Stateless Anthropic Messages mock: a transcript with a tool result gets the final text."""

    def log_message(self, *_):
        pass

    def do_GET(self):
        self.send_error(404)

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get('Content-Length') or 0))
        try:
            body = json.loads(raw)
        except ValueError:
            body = {}
        with self.server.lock:
            self.server.requests.append(self.path)
        answered = 'tool_result' in json.dumps(body.get('messages', []))
        events = anthropic(ANSWER) if answered else anthropic(('bash', dict(command='echo bench-tool')))
        if body.get('stream') is False:
            content = [dict(type='text', text=ANSWER)] if answered else [
                dict(type='tool_use', id='toolu_0', name='bash', input=dict(command='echo bench-tool'))]
            payload = json.dumps(dict(id='msg_bench', type='message', role='assistant', model='mock', content=content,
                                      stop_reason='end_turn' if answered else 'tool_use',
                                      usage=dict(input_tokens=9, output_tokens=4))).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for event in events:
            self.wfile.write(f'event: {event["type"]}\ndata: {json.dumps(event)}\n\n'.encode())
        self.wfile.flush()


def clean_env(home):
    env = {k: v for k, v in os.environ.items() if not k.startswith('GAUSS_') and k not in SECRET_ENV}
    env.update(HOME=str(home), NO_COLOR='1', TERM='dumb', ANTHROPIC_API_KEY='local-bench-key',
               GAUSS_NO_UPDATE_CHECK='1', GAUSS_FINISH_GUARD='0')
    return env


def timed(cmd, env, cwd, timeout=120):
    start = time.perf_counter()
    p = subprocess.run(cmd, capture_output=True, text=True, env=env, cwd=cwd, timeout=timeout, stdin=subprocess.DEVNULL)
    return (time.perf_counter() - start) * 1000.0, p


def peak_rss_bytes(cmd, env, cwd):
    """Peak resident set size of one run, or (None, reason)."""
    tool = '/usr/bin/time'
    if not os.path.exists(tool):
        return None, f'{tool} not found'
    mac = platform.system() == 'Darwin'
    p = subprocess.run([tool, '-l' if mac else '-v', *cmd], capture_output=True, text=True, env=env, cwd=cwd,
                       timeout=120, stdin=subprocess.DEVNULL)
    if mac:
        m = re.search(r'^\s*(\d+)\s+maximum resident set size', p.stderr, re.M)
        return (int(m.group(1)), '') if m else (None, 'no "maximum resident set size" line')
    m = re.search(r'Maximum resident set size \(kbytes\):\s*(\d+)', p.stderr)
    return (int(m.group(1)) * 1024, '') if m else (None, 'no "Maximum resident set size" line')


def tree_size(root, suffixes):
    return sum(f.stat().st_size for f in root.rglob('*') if f.is_file() and f.suffix in suffixes)


def summarize(samples):
    return dict(median_ms=round(statistics.median(samples), 2), min_ms=round(min(samples), 2),
                max_ms=round(max(samples), 2), reps=len(samples))


def bench_startup(cmd, env, cwd, reps, expect):
    warm, p = timed(cmd + ['--version'], env, cwd)
    if p.returncode != 0 or expect not in p.stdout:
        return dict(error=f'--version rc={p.returncode} stdout={p.stdout.strip()[:120]!r} stderr={p.stderr.strip()[-200:]!r}')
    samples = [timed(cmd + ['--version'], env, cwd)[0] for _ in range(reps)]
    out = summarize(samples)
    out['version'] = p.stdout.strip()
    return out


def bench_turn(cmd, args, env, cwd, reps, server):
    def one():
        with server.lock:
            server.requests.clear()
        ms, p = timed(cmd + args, env, cwd)
        ok = p.returncode == 0 and ANSWER in p.stdout and len(server.requests) == 2
        why = '' if ok else f'rc={p.returncode} requests={len(server.requests)} stdout={p.stdout.strip()[-160:]!r} stderr={p.stderr.strip()[-300:]!r}'
        return ms, ok, why
    _, ok, why = one()  # warm-up, also validates the turn end to end
    if not ok:
        return dict(error=why)
    samples = []
    for _ in range(reps):
        ms, ok, why = one()
        if not ok:
            return dict(error=why)
        samples.append(ms)
    return summarize(samples)


def fmt_bytes(n, k=1024):
    """Memory counts 1,024 bytes to a KB; pass k=1000 for a file, as Finder shows it."""
    if n is None:
        return 'n/a'
    for unit, size in (('GB', k ** 3), ('MB', k ** 2), ('KB', k)):
        if n >= size:
            return f'{n / size:.1f} {unit}'
    return f'{n} B'


def fmt_ms(row, key='median_ms'):
    return f'{row[key]:.1f} ms' if row and key in row else 'n/a'


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--bin', default=DEFAULT_BIN, help=f'native gauss (default {DEFAULT_BIN})')
    ap.add_argument('--reps-startup', type=int, default=15)
    ap.add_argument('--reps-turn', type=int, default=10)
    ap.add_argument('--fastest', action='store_true',
                    help='show the fastest run of each side instead of the median, for a computer that is doing other work')
    ap.add_argument('--json', dest='json_out', help='also write the results to this JSON file')
    opts = ap.parse_args()
    if opts.reps_startup < 1 or opts.reps_turn < 1:
        ap.error('repetitions must be >= 1')

    native = Path(opts.bin).expanduser().resolve()
    if not native.is_file() or not os.access(native, os.X_OK):
        print(f'bench_v2: native binary not found or not executable: {native}', file=sys.stderr)
        return 2
    root = Path(tempfile.mkdtemp(prefix='gauss-bench-v2-')).resolve()
    work = root / 'work'
    home = root / 'home'
    work.mkdir()
    home.mkdir()
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.daemon_threads = True
    server.lock = threading.Lock()
    server.requests = []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{server.server_port}'
    env = clean_env(home)
    results = dict(host=dict(system=platform.system(), machine=platform.machine(), python=platform.python_version()),
                   native=dict(path=str(native)))
    try:
        # ---- native ----
        n = results['native']
        n_cmd = [str(native)]
        n_turn = ['--provider', 'anthropic', '--base-url', url, '--model', 'mock', '--api-key', 'local',
                  '--cwd', str(work), '--no-persist', '-p', 'run the benchmark tool']
        n['size_bytes'] = native.stat().st_size
        n['startup'] = bench_startup(n_cmd, env, work, opts.reps_startup, 'gauss')
        n['rss_version_bytes'], n['rss_version_note'] = peak_rss_bytes(n_cmd + ['--version'], env, work)
        n['turn'] = bench_turn(n_cmd, n_turn, env, work, opts.reps_turn, server)
        n['rss_turn_bytes'], n['rss_turn_note'] = peak_rss_bytes(n_cmd + n_turn, env, work)

    finally:
        server.shutdown()
        server.server_close()
        shutil.rmtree(root, ignore_errors=True)

    n = results['native']
    stat, word = ('min_ms', 'fastest') if opts.fastest else ('median_ms', 'median')
    # A shared table names no home folder.
    print(f'gauss bench v2 · {results["host"]["system"]} {results["host"]["machine"]}')
    print(f'  binary: {str(native).replace(str(Path.home()), "~", 1)} ({n["startup"].get("version", "?")})')
    print(f'  size: {fmt_bytes(n["size_bytes"], 1000)}')
    print(f'  startup ({word} of {opts.reps_startup}): {fmt_ms(n["startup"], stat)}')
    print(f'  tool turn ({word} of {opts.reps_turn}): {fmt_ms(n["turn"], stat)}')
    print(f'  peak memory, startup: {fmt_bytes(n["rss_version_bytes"])}')
    print(f'  peak memory, tool turn: {fmt_bytes(n["rss_turn_bytes"])}')
    for key in ('startup', 'turn'):
        if 'error' in n[key]:
            print(f'note: {key}: {n[key]["error"]}')
    for key in ('rss_version_note', 'rss_turn_note'):
        if n.get(key):
            print(f'note: {key[:-5]}: {n[key]}')
    if opts.json_out:
        Path(opts.json_out).write_text(json.dumps(results, indent=2) + '\n')
        print(f'wrote {opts.json_out}')
    return 1 if 'error' in n['startup'] or 'error' in n['turn'] else 0


if __name__ == '__main__':
    sys.exit(main())
