"""Interleaved warm --version process startup and independent peak RSS runs."""
import os
from pathlib import Path
import platform
import re
import shutil
import statistics
import subprocess
import time

commands = {'Clack': ['clack/build/gauss-clack','--version'],
            'Node': ['node','bin/gauss','--version']}
mac = platform.system() == 'Darwin'


def elapsed(cmd):
    t0 = time.perf_counter_ns()
    subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    return (time.perf_counter_ns() - t0) / 1e6


def rss(cmd):
    p = subprocess.run(['/usr/bin/time','-l' if mac else '-v',*cmd], stdout=subprocess.DEVNULL,
                       stderr=subprocess.PIPE, text=True, env=dict(os.environ,LC_ALL='C'),check=True)
    if mac:
        return int(re.search(r'(\d+)\s+maximum resident set size', p.stderr)[1])
    return int(re.search(r'Maximum resident set size \(kbytes\):\s*(\d+)',p.stderr)[1])*1024


samples = {name: [] for name in commands}
for cmd in commands.values():
    elapsed(cmd)
for i in range(15):
    for name in list(commands)[::1 if i % 2 == 0 else -1]:
        samples[name].append(elapsed(commands[name]))
print('Benchmark: --version (median of 15 warm launches; RSS from /usr/bin/time)')
for name,cmd in commands.items():
    binary = Path(shutil.which(cmd[0])).resolve()
    print(f'{name:5}  {statistics.median(samples[name]):7.2f} ms  peak RSS {rss(cmd)/2**20:6.2f} MiB  '
          f'executable {binary.stat().st_size:,} bytes  ({" ".join(cmd)})')
print(f'Executable sizes exclude shared libraries (including dynamic libnode) and JS sources (bin/gauss launcher: {Path("bin/gauss").stat().st_size:,} bytes).')
