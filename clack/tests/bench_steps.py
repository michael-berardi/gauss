#!/usr/bin/env python3
"""What one step of a long claude-code turn costs Gauss itself: CPU time, bytes written, peak memory and wall time.

A mock Claude Code makes N tool calls through the real bridge; nothing is contacted and HOME is a temp folder. The
UI log of a long session (--log-mb) is already there, as it is in a terminal that has been open for a while.

Usage: bench_steps.py --bin PATH [--bin PATH ...] [--steps 300] [--log-mb 2] [--rounds 5] [--json OUT]
Binaries take turns in every round, so a busy machine slows both alike.
"""
import argparse
import ctypes
import json
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
CLIENT = re.search(r"CLIENT = '''(.*?)'''", (HERE / 'test_v2120_bridge.py').read_text(), re.S).group(1).replace('\\\\n', '\\n')
BODY = '''
for n in range(%d):
    text(f"Step {n}: reading the next file before the change.")
    use("todo", {"op": "add", "task": "x" * 600} if n == 0 else {"op": "list"}, ident=n + 1)
use("todo", {"op": "clear"}, ident=9999)  # an open task would send the run back to work
text("All done.")
emit({"type": "result", "subtype": "success", "is_error": False, "result": "All done.", "usage": {"input_tokens": 5, "output_tokens": 5}})
'''


class Usage(ctypes.Structure):
    _fields_ = [('uuid', ctypes.c_uint8 * 16)] + [(n, ctypes.c_uint64) for n in (
        'user', 'system', 'pkg_wakeups', 'int_wakeups', 'pageins', 'wired', 'resident', 'footprint', 'start', 'exit',
        'c_user', 'c_system', 'c_pkg', 'c_int', 'c_pageins', 'c_elapsed', 'disk_read', 'disk_written', 'q0', 'q1', 'q2',
        'q3', 'q4', 'q5', 'q6', 'billed', 'serviced', 'logical_writes', 'peak_footprint', 'instructions', 'cycles',
        'billed_energy', 'serviced_energy', 'interval_peak', 'runnable')]


class Timebase(ctypes.Structure):
    _fields_ = [('numer', ctypes.c_uint32), ('denom', ctypes.c_uint32)]


def run(binary, steps, log_mb):
    lib = ctypes.CDLL('/usr/lib/libSystem.dylib')
    tb = Timebase()
    lib.mach_timebase_info(ctypes.byref(tb))
    root = Path(tempfile.mkdtemp(prefix='gauss-steps-')).resolve()
    try:
        work, ui = root / 'work', root / 'ui'
        work.mkdir()
        ui.mkdir(mode=0o700)
        cli = root / 'claude'
        cli.write_text(CLIENT + BODY % steps)
        cli.chmod(0o755)
        ident = '12345678-1234-4234-8234-123456789abc'
        log = ui / f'{ident}.jsonl'
        if log_mb:
            row = json.dumps(dict(type='message', id='old', parentId=None, message=dict(role='user', content='y' * 1000)))
            with open(log, 'w') as f:
                f.write(json.dumps(dict(type='session', version=3, id=ident, cwd=str(work), conversationId='bench')) + '\n')
                f.write((row + '\n') * int(log_mb * 1024 * 1024 / (len(row) + 1)))
            log.chmod(0o600)
        env = {k: v for k, v in os.environ.items() if not k.startswith(('GAUSS_', 'ULTRATERM_', 'CLAUDE_'))}
        env.update(HOME=str(root), GAUSS_SESSIONS_DIR=str(root / 'sessions'), GAUSS_CLAUDE_BIN=str(cli), GAUSS_NO_UPDATE_CHECK='1',
                   GAUSS_CLAUDE_ACCOUNT_ROUTER='off', ULTRATERM_UI_TRANSCRIPT_FILE=str(log), ULTRATERM_UI_SESSION_ID=ident)
        began = time.perf_counter()
        p = subprocess.Popen([binary, '--provider', 'claude-code', '--model', 'm', '--cwd', str(work), '--session-id', 'bench', '--json',
                              '-p', 'go'], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        last = Usage()
        while p.poll() is None:
            now = Usage()
            if lib.proc_pid_rusage(p.pid, 4, ctypes.byref(now)) == 0 and now.user:
                last = now
            time.sleep(0.004)
        wall = time.perf_counter() - began
        out, err = p.communicate()
        if p.returncode or 'All done.' not in out:
            raise SystemExit(f'{binary}: rc={p.returncode} {out[-300:]} {err[-600:]}')
        rows = log.read_text().count('"toolResult"')
        if rows != steps + 1:
            raise SystemExit(f'{binary}: {rows} results in the UI log, expected {steps + 1}')
        ns = tb.numer / tb.denom
        return dict(cpu_ms=(last.user + last.system) * ns / 1e6 / steps, wall_ms=wall * 1000 / steps,
                    written_kb=last.logical_writes / 1024 / steps, peak_mb=last.peak_footprint / 1048576)
    finally:
        shutil.rmtree(root, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--bin', action='append', required=True)
    ap.add_argument('--steps', type=int, default=300)
    ap.add_argument('--log-mb', type=float, default=2)
    ap.add_argument('--rounds', type=int, default=5)
    ap.add_argument('--json', dest='out')
    o = ap.parse_args()
    if sys.platform != 'darwin':
        ap.error('uses the macOS process counters')
    got = {b: [] for b in o.bin}
    for _ in range(o.rounds):
        for b in o.bin:
            got[b].append(run(str(Path(b).resolve()), o.steps, o.log_mb))
    keys = ('cpu_ms', 'wall_ms', 'written_kb', 'peak_mb')
    table = {b: {k: round(statistics.median(r[k] for r in rows), 3) for k in keys} for b, rows in got.items()}
    print(f'{o.steps} steps, UI log {o.log_mb} MB, median of {o.rounds}\n{"":44s}{"CPU/step":>10s}{"wall/step":>11s}{"written/step":>14s}{"peak":>10s}')
    for b, r in table.items():
        print(f'{b[-44:]:44s}{r["cpu_ms"]:>7.2f} ms{r["wall_ms"]:>8.2f} ms{r["written_kb"]:>11.1f} KB{r["peak_mb"]:>7.1f} MB')
    if o.out:
        Path(o.out).write_text(json.dumps(dict(steps=o.steps, log_mb=o.log_mb, runs=got, median=table), indent=2) + '\n')


if __name__ == '__main__':
    main()
