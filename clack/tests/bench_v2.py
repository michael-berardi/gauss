#!/usr/bin/env python3
"""Gauss v2.0.0 benchmark: native Clack `gauss` vs the Node `gauss`.

Measures, with local fixtures only (no provider is contacted, HOME is a temp directory):
  * binary size        native executable vs Node entry + JS sources, Node runtime listed apart
  * --version startup  median wall time of a fresh process, 15 repetitions
  * peak RSS           /usr/bin/time -l (macOS) or -v (Linux), for --version and for one tool turn
  * tool turn latency  median wall time of a full mock-SSE turn, 10 repetitions:
                       request 1 -> tool_use bash `echo bench-tool`, request 2 -> final text

Usage:
    bench_v2.py [--bin PATH] [--node-bin PATH] [--reps-startup 15] [--reps-turn 10]
                [--fastest] [--skip-node] [--json OUT.json]

Exit status: 0 measured, 1 the native tool turn failed, 2 the native binary is missing.
A Node measurement that cannot run is reported as n/a with the reason, never guessed.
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

REPO = Path(__file__).resolve().parents[2]
DEFAULT_BIN = str(Path(__file__).resolve().parent.parent / '.clack-out' / 'gauss')
DEFAULT_NODE_BIN = str(REPO / 'bin' / 'gauss')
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


def node_runtime_bytes(node_exe):
    """Size of the Node runtime: the executable plus a shared libnode when it is split out
    (Homebrew ships a small launcher linked against libnode)."""
    exe = Path(node_exe).resolve()
    total = exe.stat().st_size
    seen = set()
    for lib_dir in (exe.parent.parent / 'lib', exe.parent):
        if not lib_dir.is_dir():
            continue
        for lib in lib_dir.glob('libnode*'):
            real = lib.resolve()
            if real.is_file() and real not in seen:
                seen.add(real)
                total += real.stat().st_size
    return total


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--bin', default=DEFAULT_BIN, help=f'native gauss (default {DEFAULT_BIN})')
    ap.add_argument('--node-bin', default=DEFAULT_NODE_BIN, help=f'Node gauss entry script (default {DEFAULT_NODE_BIN})')
    ap.add_argument('--reps-startup', type=int, default=15)
    ap.add_argument('--reps-turn', type=int, default=10)
    ap.add_argument('--fastest', action='store_true',
                    help='show the fastest run of each side instead of the median, for a computer that is doing other work')
    ap.add_argument('--skip-node', action='store_true', help='measure the native binary only')
    ap.add_argument('--json', dest='json_out', help='also write the results to this JSON file')
    opts = ap.parse_args()
    if opts.reps_startup < 1 or opts.reps_turn < 1:
        ap.error('repetitions must be >= 1')

    native = Path(opts.bin).expanduser().resolve()
    if not native.is_file() or not os.access(native, os.X_OK):
        print(f'bench_v2: native binary not found or not executable: {native}', file=sys.stderr)
        return 2
    node_entry = Path(opts.node_bin).expanduser().resolve()
    node_exe = shutil.which('node')
    node_skip = ''
    if opts.skip_node:
        node_skip = 'skipped (--skip-node)'
    elif not node_entry.is_file():
        node_skip = f'Node entry not found: {node_entry}'
    elif not node_exe:
        node_skip = '`node` is not on PATH'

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
                   native=dict(path=str(native)), node=dict(path=str(node_entry)))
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

        # ---- node ----
        d = results['node']
        if node_skip:
            d['skipped'] = node_skip
        else:
            repo = node_entry.parent.parent
            d['node'] = subprocess.run([node_exe, '--version'], capture_output=True, text=True).stdout.strip()
            d['entry_bytes'] = node_entry.stat().st_size
            d['source_bytes'] = d['entry_bytes'] + (tree_size(repo / 'src', {'.js', '.mjs', '.cjs', '.json'}) if (repo / 'src').is_dir() else 0)
            d['node_modules_bytes'] = tree_size(repo / 'node_modules', {'.js', '.mjs', '.cjs', '.json', '.node'}) if (repo / 'node_modules').is_dir() else 0
            d['size_bytes'] = d['source_bytes'] + d['node_modules_bytes']
            d['runtime_bytes'] = node_runtime_bytes(node_exe)
            d_cmd = [node_exe, str(node_entry)]
            d_turn = ['--provider', 'anthropic', '--base-url', url, '--model', 'mock', '--no-session', '--bare',
                      '--no-snapshot', '--no-meter', '--no-finish-guard', '-p', 'run the benchmark tool']
            d['startup'] = bench_startup(d_cmd, env, work, opts.reps_startup, '.')
            d['rss_version_bytes'], d['rss_version_note'] = peak_rss_bytes(d_cmd + ['--version'], env, work)
            d['turn'] = bench_turn(d_cmd, d_turn, env, work, opts.reps_turn, server)
            if 'error' in d['turn']:
                d['rss_turn_bytes'], d['rss_turn_note'] = None, 'tool turn did not complete'
            else:
                d['rss_turn_bytes'], d['rss_turn_note'] = peak_rss_bytes(d_cmd + d_turn, env, work)
    finally:
        server.shutdown()
        server.server_close()
        shutil.rmtree(root, ignore_errors=True)

    n, d = results['native'], results['node']
    have_node = 'skipped' not in d

    stat, word = ('min_ms', 'fastest') if opts.fastest else ('median_ms', 'median')

    def speed(key):
        a, b = n.get(key, {}), d.get(key, {}) if have_node else {}
        if stat in a and stat in b and a[stat] > 0:
            return f'{b[stat] / a[stat]:.1f}x faster'
        return ''

    def smaller(a, b):
        return f'{b / a:.1f}x smaller' if a and b else ''

    both = lambda key: (n.get(key), d.get(key) if have_node else None)
    with_runtime = (d.get('size_bytes') or 0) + (d.get('runtime_bytes') or 0) if have_node else None
    rows = [('size, runtime included', fmt_bytes(n['size_bytes'], 1000), fmt_bytes(with_runtime, 1000), smaller(n['size_bytes'], with_runtime))]
    for key, label, reps in (('startup', 'startup', opts.reps_startup), ('turn', 'tool turn', opts.reps_turn)):
        rows.append((f'{label} ({word} of {reps})', fmt_ms(n[key], stat), fmt_ms(d.get(key), stat) if have_node else 'n/a', speed(key)))
    for key, label in (('rss_version_bytes', 'peak memory, startup'), ('rss_turn_bytes', 'peak memory, tool turn')):
        a, b = both(key)
        rows.append((label, fmt_bytes(a), fmt_bytes(b), smaller(a, b)))
    head = ('', 'native', 'Node', 'native is')
    widths = [max(len(r[i]) for r in rows + [head]) for i in range(4)]
    line = lambda r: '  '.join(str(c).ljust(w) for c, w in zip(r, widths)).rstrip()
    print(f'gauss bench v2 · {results["host"]["system"]} {results["host"]["machine"]}')
    # A shared table names no home folder.
    short = lambda path: str(path).replace(str(Path.home()), '~', 1)
    print(f'  native: {short(native)} ({n["startup"].get("version", "?")})')
    print(f'  node:   {short(node_entry)} ({d.get("startup", {}).get("version", "?")}, node {d.get("node", "?")})' if have_node else f'  node:   {d["skipped"]}')
    print()
    print(line(head))
    print(line(tuple('-' * w for w in widths)))
    for r in rows:
        print(line(r))
    notes = []
    for side, data in (('native', n), ('node', d if have_node else {})):
        for key in ('startup', 'turn'):
            if 'error' in data.get(key, {}):
                notes.append(f'{side} {key}: {data[key]["error"]}')
        for key in ('rss_version_note', 'rss_turn_note'):
            if data.get(key):
                notes.append(f'{side} {key[:-5]}: {data[key]}')
    for note in notes:
        print(f'note: {note}')
    if opts.json_out:
        Path(opts.json_out).write_text(json.dumps(results, indent=2) + '\n')
        print(f'wrote {opts.json_out}')
    return 1 if 'error' in n['startup'] or 'error' in n['turn'] else 0


if __name__ == '__main__':
    sys.exit(main())
