# Benchmarks

## Gauss 2.1.32 · ParetoBench, 2026-12-23

Native binary, 20 tasks, hidden deterministic checkers, paired on task and repeat. Every harness solved every run. Costs are list prices applied to the tokens used. Full rows: [Sonnet 5.6](https://github.com/michael-berardi/paretobench/tree/main/benchmarks/2026-12-23-harness-sonnet-short), [Haiku 5.5](https://github.com/michael-berardi/paretobench/tree/main/benchmarks/2026-12-23-harness-haiku-short), [DeepSeek V4.1 Flash](https://github.com/michael-berardi/paretobench/tree/main/benchmarks/2026-12-23-harness-deepseek-short).

| Model | Repeats | Compared with | Gauss per run | Other per run | Cost ratio (95%) | Cheaper in |
|---|---:|---|---:|---:|---|---:|
| Claude Sonnet 5.6 | 3 | Claude Code 2.1.357 | $0.0120 | $0.0256 | 0.47 (0.39 to 0.56) | 58/60 |
| Claude Haiku 5.5 | 3 | Claude Code 2.1.357 | $0.0012 | $0.0026 | 0.45 (0.37 to 0.53) | 58/60 |
| DeepSeek V4.1 Flash (Gauss 2.1.27) | 2 | DeepSeek Harness 0.3.0-rc.4 | $0.00042 | $0.00099 | 0.42 (0.34 to 0.53) | 40/40 |

Both Claude Code and Gauss ran without the user's own settings, `CLAUDE.md`, hooks and plugins. In normal use with `--provider claude-code` those are loaded and can add tokens. Median times are in the full rows; they are rough, because the three models ran at the same time.

The intervals are from ParetoBench 0.10.0, which does not count repeats of one task as independent evidence.

**Hard tasks.** The 15 tasks of ParetoBench's hard set (programs that hang, long builds, huge output, long specifications, broken merges), twice each, with Gauss 2.1.31. On Sonnet 5.6 Gauss solved 29 of 30 and Claude Code 30 of 30; Gauss cost 0.63 (0.51 to 0.74) times as much. On Haiku 5.5 Gauss solved 26 of 30 and Claude Code 29 of 30, at 0.72 (0.54 to 0.88) times the cost. Two repeats are too few to rank them on ability. [Every miss is explained](https://github.com/michael-berardi/paretobench/blob/main/docs/RESULTS.md#hard-tasks).

## Native binary footprint and startup (2.3.21)

Measured on 2027-01-02 on macOS (Apple Silicon) against the signed release binary (`2,204,912` bytes, built with Clack 0.12.0; byte-identical on Clack 0.12.1):

| Metric | Gauss 2.3.21 |
|---|---:|
| Executable on disk | 2.2 MB (2.10 MiB) |
| Idle physical footprint (median of 3 cold starts) | 2.7 MB |
| Idle resident memory (RSS, median of 3 cold starts) | 7.4 MB |
| `--version`, fastest of 100 | 3.9 ms |
| Peak memory (`--version`) | 6.4 MB |
| Peak memory (tool turn) | 9.9 MB |

## Historical comparison: Node.js vs. native program (2.1.27)

| Metric | Node.js version | Native program | Difference |
|---|---:|---:|---:|
| Size on disk | 1.0 MB JS + 41.7 MB Node | 1.2 MB | 35× smaller with its runtime |
| `--version`, fastest of 450 | 50.4 ms | 3.1 ms | 16× faster |
| Tool turn, fastest of 120 | 93.7 ms | 12.2 ms | 7.7× faster |
| Peak memory (`--version`) | 38.6 MB | 6.0 MB | 6.4× smaller |
| Peak memory (tool turn) | 54.2 MB | 9.1 MB | 6.0× smaller |

Both sides are release 2.1.27 (the last comparison; the Node.js version is gone since 2.2.0) with default settings, measured on macOS (Apple Silicon) against a local mock provider with `clack/tests/bench_v2.py --fastest --reps-startup 150 --reps-turn 40`, three times in a row. The Mac was doing other work, so the times are the fastest runs, not medians; memory is the median of the three. The native program is the signed release build (`1,198,624` bytes).
