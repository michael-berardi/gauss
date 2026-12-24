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

The run below used 0.11.3, the Node.js version. It charged cache writes at the five-minute price, so its costs cannot be compared with the table above.

## Size, start and memory of the native program (2.1.27)

| Metric | Node.js version | Native program | Difference |
|---|---:|---:|---:|
| Size on disk | 1.0 MB JS + 41.7 MB Node | 1.2 MB | 35× smaller with its runtime |
| `--version`, fastest of 450 | 50.4 ms | 3.1 ms | 16× faster |
| Tool turn, fastest of 120 | 93.7 ms | 12.2 ms | 7.7× faster |
| Peak memory (`--version`) | 38.6 MB | 6.0 MB | 6.4× smaller |
| Peak memory (tool turn) | 54.2 MB | 9.1 MB | 6.0× smaller |

Both sides are release 2.1.27 with default settings, measured on macOS arm64 against a local mock provider with `clack/tests/bench_v2.py --fastest --reps-startup 150 --reps-turn 40`, three times in a row. The Mac was doing other work, so the times are the fastest runs, not medians; memory is the median of the three. The native program is the signed release build (`1,198,624` bytes).

The Node.js package replaced 117 packages (118.1 MB) in [Carl](https://github.com/michael-berardi/carl) with one of 0.29 MB.

## Gauss 0.11.3 · verified 20-task Sonnet 5.5 run (2026-12-14)

Paired, interleaved A/B comparison across all 20 ParetoBench tasks (`t1`–`t8`, `h1`–`h12`) on fresh fixtures, alternating arm order per task to cancel temporal drift. Every answer was verified by ParetoBench's deterministic `checks/check.py` requiring exit status `0` and JSON literal `true`.

### Setup & exact versions

- **Gauss**: `0.11.3` (checkout `339d78d`)
- **Steak Pi**: `0.54.1` on **Pi** `1.0.4`
- **Claude Code CLI**: `2.1.346` (shared subscription login via `CLAUDE_CONFIG_DIR`, no credentials recorded)
- **Model & effort**: `claude-sonnet-5-5` at `medium` effort
- **Task suite**: `../paretobench/tasks` (20 tasks: `t1`–`t8`, `h1`–`h12`)
- **Runner**: `scripts/bench-vs-pi.mjs` (`--timeout-ms 180000`, `--arms gauss,pi`)
- **Estimated list rates** (per million tokens, independent of subscription): `$2.00` uncached input, `$2.50` cache write, `$0.10` cache read, `$10.00` output

### Summary

| Harness | Pass rate | Errors | Mean time | Mean est. cost | Total est. cost | Mean turns | Mean cache write | Mean cache read | Mean output |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Gauss 0.11.3** | **20/20** | 0 | 10.22 s | **$0.00936** | **$0.1871** | 3.50 | **1,309** | **4,995** | 557 |
| Steak Pi 0.54.1 | 20/20 | 0 | 9.85 s | $0.01909 | $0.3818 | 3.40 | 5,000 | 14,959 | 508 |

- **Cost**: Gauss is **0.490×** Steak Pi's estimated token cost (**51.0% cheaper**).
- **Prompt cache**: Gauss writes **73.8% fewer** cache-write tokens (`1,309` vs `5,000`) and reads **66.6% fewer** cache-read tokens (`4,995` vs `14,959`).
- **Time**: Gauss is **1.038×** Steak Pi's mean elapsed time (`10.22 s` vs `9.85 s`) on the shared subscription.

### Recorded rows (0.11.3)

Rows follow execution order. Time is rounded to 0.01 s and estimated USD to 5 decimals.

| Task | Arm | Verdict | Seconds | Turns | Input | Cache write | Cache read | Output | Est. USD |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| t1 | gauss | PASS | 8.78 | 3 | 8 | 1191 | 3948 | 507 | 0.00846 |
| t1 | pi | PASS | 15.64 | 4 | 8 | 5013 | 17811 | 650 | 0.02083 |
| t2 | pi | PASS | 6.74 | 3 | 6 | 4247 | 11774 | 229 | 0.01410 |
| t2 | gauss | PASS | 9.05 | 4 | 10 | 994 | 5258 | 328 | 0.00631 |
| t3 | gauss | PASS | 6.09 | 2 | 6 | 683 | 2158 | 253 | 0.00447 |
| t3 | pi | PASS | 7.42 | 3 | 6 | 4304 | 11760 | 284 | 0.01479 |
| t4 | pi | PASS | 7.22 | 3 | 6 | 4826 | 11812 | 302 | 0.01628 |
| t4 | gauss | PASS | 10.52 | 4 | 10 | 1459 | 5728 | 535 | 0.00959 |
| t5 | gauss | PASS | 10.60 | 4 | 10 | 1298 | 5822 | 650 | 0.01035 |
| t5 | pi | PASS | 10.62 | 4 | 8 | 5027 | 17826 | 600 | 0.02037 |
| t6 | pi | PASS | 4.86 | 2 | 4 | 4069 | 6552 | 109 | 0.01193 |
| t6 | gauss | PASS | 4.31 | 2 | 6 | 674 | 2182 | 109 | 0.00301 |
| t7 | gauss | PASS | 7.50 | 3 | 8 | 912 | 3744 | 355 | 0.00622 |
| t7 | pi | PASS | 7.29 | 3 | 6 | 4395 | 11856 | 330 | 0.01549 |
| t8 | pi | PASS | 12.66 | 6 | 12 | 7323 | 30064 | 540 | 0.02674 |
| t8 | gauss | PASS | 12.00 | 5 | 12 | 1611 | 7859 | 472 | 0.00956 |
| h1 | gauss | PASS | 11.35 | 4 | 10 | 1653 | 6395 | 828 | 0.01307 |
| h1 | pi | PASS | 18.39 | 6 | 12 | 8798 | 33768 | 1411 | 0.03951 |
| h2 | pi | PASS | 14.85 | 4 | 8 | 7694 | 19057 | 1476 | 0.03592 |
| h2 | gauss | PASS | 15.45 | 4 | 10 | 2404 | 6713 | 1483 | 0.02153 |
| h3 | gauss | PASS | 7.56 | 3 | 8 | 1244 | 4093 | 445 | 0.00799 |
| h3 | pi | PASS | 7.67 | 3 | 6 | 4511 | 11964 | 423 | 0.01672 |
| h4 | pi | PASS | 9.18 | 4 | 8 | 4811 | 17586 | 484 | 0.01864 |
| h4 | gauss | PASS | 10.56 | 4 | 10 | 1761 | 6768 | 501 | 0.01011 |
| h5 | gauss | PASS | 8.47 | 3 | 8 | 1077 | 3885 | 414 | 0.00724 |
| h5 | pi | PASS | 6.00 | 2 | 4 | 4238 | 6581 | 212 | 0.01338 |
| h6 | pi | PASS | 8.38 | 3 | 6 | 4671 | 11874 | 464 | 0.01752 |
| h6 | gauss | PASS | 6.35 | 2 | 6 | 836 | 2214 | 333 | 0.00565 |
| h7 | gauss | PASS | 10.59 | 3 | 8 | 1290 | 4033 | 732 | 0.01096 |
| h7 | pi | PASS | 16.96 | 2 | 6 | 1406 | 13618 | 383 | 0.00872 |
| h8 | pi | PASS | 9.72 | 4 | 8 | 5917 | 17541 | 510 | 0.02166 |
| h8 | gauss | PASS | 12.37 | 4 | 10 | 1657 | 6053 | 603 | 0.01080 |
| h9 | gauss | PASS | 11.13 | 4 | 10 | 1314 | 5887 | 559 | 0.00948 |
| h9 | pi | PASS | 8.44 | 3 | 6 | 4674 | 11938 | 377 | 0.01666 |
| h10 | pi | PASS | 9.70 | 3 | 6 | 5028 | 12078 | 722 | 0.02101 |
| h10 | gauss | PASS | 12.88 | 3 | 8 | 1428 | 4089 | 749 | 0.01148 |
| h11 | gauss | PASS | 13.01 | 4 | 10 | 1296 | 5695 | 550 | 0.00933 |
| h11 | pi | PASS | 7.47 | 3 | 6 | 4661 | 11862 | 320 | 0.01605 |
| h12 | pi | PASS | 7.74 | 3 | 6 | 4388 | 11866 | 333 | 0.01550 |
| h12 | gauss | PASS | 15.86 | 5 | 12 | 1402 | 7374 | 728 | 0.01155 |

---

## Archived observations only: 0.6.0 (withdrawn)

Previous 0.6.0/0.6.1 observations were withdrawn because the interrupted run recorded only 17 of 40 measurements (no paired hard tasks) and the old runner treated exit status zero as success even when the checker printed `false`. Do not use those archived observations to estimate accuracy, cost per correct answer, or performance of any release.

The archived run directory belonged to the Gauss `v0.6.0` worktree (`3a2a32d`) with Steak Pi `0.50.8` and `claude-sonnet-5-5` at `medium` effort.

| Task | Arm | Seconds | Turns | Input | Cache write | Cache read | Output | Logged USD |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| t1 | gauss | 10.21 | 3 | 8 | 1688 | 4450 | 559 | 0.01027 |
| t1 | pi | 19.84 | 4 | 8 | 5061 | 17820 | 682 | 0.02127 |
| t2 | pi | 9.09 | 3 | 6 | 4248 | 11776 | 233 | 0.01414 |
| t2 | gauss | 12.51 | 4 | 10 | 1015 | 5264 | 408 | 0.00716 |
| t3 | gauss | 7.33 | 2 | 6 | 685 | 2160 | 273 | 0.00467 |
| t3 | pi | 9.55 | 3 | 6 | 4305 | 11762 | 324 | 0.01519 |
| t4 | pi | 10.81 | 4 | 8 | 4995 | 17496 | 449 | 0.01874 |
| t4 | gauss | 10.00 | 4 | 10 | 1401 | 5731 | 495 | 0.00905 |
| t5 | gauss | 13.77 | 4 | 10 | 1280 | 5810 | 637 | 0.01017 |
| t5 | pi | 13.37 | 3 | 6 | 4797 | 11904 | 509 | 0.01828 |
| t6 | pi | 6.56 | 2 | 4 | 4160 | 6553 | 108 | 0.01214 |
| t6 | gauss | 4.53 | 2 | 6 | 677 | 2185 | 109 | 0.00301 |
| t7 | gauss | 7.66 | 3 | 8 | 937 | 3750 | 362 | 0.00635 |
| t7 | pi | 9.55 | 3 | 6 | 4614 | 11858 | 374 | 0.01647 |
| t8 | pi | 17.05 | 6 | 12 | 7698 | 31556 | 915 | 0.03157 |
| t8 | gauss | 11.46 | 5 | 12 | 1637 | 7963 | 477 | 0.00968 |
| h1 | gauss | 12.39 | 4 | 10 | 1786 | 6404 | 895 | 0.01408 |

## Collecting new evidence

Use released, stock tools and record the exact versions, model, working directory, port and credential setup without recording credentials. Document any required changes to defaults. Run the whole paired suite and retain each checker verdict. Pass the native binary with `--gauss-bin`; without it the runner tests the Node.js version. For a stock comparison, use a Claude Code login folder without personal settings. With a fresh `--out` path, `scripts/bench-vs-pi.mjs` journals each result to `<out>.jsonl` and writes the summary only at completion. Only a successful checker printing JSON `true` counts as a pass.
