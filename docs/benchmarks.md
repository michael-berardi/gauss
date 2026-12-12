# Benchmarks

Measured **2026-12-11** on **Gauss 0.5.0** against **Steak Pi 0.50.8** (Pi 1.0.4) over the **Claude Code 2.1.346** subscription login, one machine. Every comparison was executed as a **paired, interleaved A/B run** on identical fresh fixtures with hidden deterministic checkers (`scripts/bench-vs-pi.mjs`). Arm order alternated on every task to cancel temporal and API-latency drift. These replace the previous run's numbers.

Costs are list-price token estimates (for apples-to-apples harness comparison, not subscription billing):
- Claude Sonnet 5.5 rates: input `$2/M`, cache read `$0.10/M`, cache write `$2.50/M`, output `$10/M`.
- Claude Opus 5.5 rates: input `$15/M`, cache read `$1.50/M`, cache write `$18.75/M`, output `$75/M`.

Wall-clock time on a shared subscription route is noisy: the same suite measured 0.66× Steak Pi's time on 2026-12-09, 1.03× on an earlier run on 2026-12-11, and 0.82× in this run. Treat time as indicative; the cost ratio (about 0.44×) reproduced every day.

## What ran, and what changed from stock

Every arm ran a stock upstream release with its default configuration. The only changes were model, reasoning effort, working directory and credentials:

- **Gauss 0.5.0**: `bin/gauss` from the `v0.5.0` tag, invoked as `--provider claude-code --model <model> --effort <effort> --mode json --no-session --bare --cwd <fixture> -p <prompt>`. No config file, plugin or source patch; `--bare` and `--no-session` only drop extras and session persistence.
- **Steak Pi 0.50.8 on Pi 1.0.4**: the stock release package (`~/.local/share/steak-pi/releases/0.50.8/package`) loaded by the stock `pi` 1.0.4 binary, invoked as `pi -p --mode json --no-session --model claude-code/<model> --thinking <effort> <prompt>`, in a temporary agent directory holding only `auth.json`, `models.json`, a `settings.json` with `quietStartup` and that package, and a symlink to `local/`.
- **FreeHand design** (ablation only): not stock FreeHand, see section 3.
- **Credentials**: every Claude arm used the same Claude Code subscription login through `CLAUDE_CONFIG_DIR`; on a subscription nothing is billed per token, so cost is an estimate for comparison.

---

## 1. Gauss vs Steak Pi, full 20-task suite (`t1..t8, h1..h12`)

Model: **Claude Sonnet 5.5**, effort `medium`.

| Harness | Correct | Mean time | Mean cost (list-price) | Cost vs Steak Pi | Time vs Steak Pi | Avg cache write |
|---|---:|---:|---:|---:|---:|---:|
| Steak Pi | 20/20 | 11.94 s | $0.02193 | 1.000× | 1.000× | 5,831 tok |
| **Gauss** | **20/20** | **9.82 s** | **$0.00971** | **0.443× (-55.7%)** | **0.823× (-17.7%)** | **1,375 tok** |

Cheaper on 19/20 tasks, faster on 15/20.

### Per-task breakdown (Sonnet 5.5)

| Task | Gauss | Gauss Time | Gauss Cost | Steak Pi | Steak Pi Time | Steak Pi Cost |
|---|---|---:|---:|---|---:|---:|
| `t1` | PASS | 9.08 s | $0.01042 | PASS | 15.60 s | $0.02096 |
| `t2` | PASS | 9.75 s | $0.00725 | PASS | 8.87 s | $0.01426 |
| `t3` | PASS | 7.36 s | $0.00500 | PASS | 8.87 s | $0.01497 |
| `t4` | PASS | 10.21 s | $0.00907 | PASS | 11.56 s | $0.01990 |
| `t5` | PASS | 11.66 s | $0.01059 | PASS | 10.81 s | $0.01907 |
| `t6` | PASS | 4.47 s | $0.00301 | PASS | 5.46 s | $0.01215 |
| `t7` | PASS | 8.23 s | $0.00706 | PASS | 9.37 s | $0.01701 |
| `t8` | PASS | 11.65 s | $0.01027 | PASS | 22.05 s | $0.03838 |
| `h1` | PASS | 11.69 s | $0.01269 | PASS | 27.29 s | $0.04393 |
| `h2` | PASS | 15.01 s | $0.02099 | PASS | 18.95 s | $0.07246 |
| `h3` | PASS | 8.36 s | $0.00821 | PASS | 9.64 s | $0.01657 |
| `h4` | PASS | 10.12 s | $0.01021 | PASS | 8.64 s | $0.01606 |
| `h5` | PASS | 9.17 s | $0.00823 | PASS | 6.90 s | $0.01331 |
| `h6` | PASS | 5.94 s | $0.00566 | PASS | 7.51 s | $0.01470 |
| `h7` | PASS | 15.11 s | $0.01594 | PASS | 15.85 s | $0.00807 |
| `h8` | PASS | 10.66 s | $0.01162 | PASS | 12.48 s | $0.02394 |
| `h9` | PASS | 10.85 s | $0.01128 | PASS | 10.18 s | $0.01859 |
| `h10` | PASS | 9.54 s | $0.01179 | PASS | 9.77 s | $0.02068 |
| `h11` | PASS | 7.49 s | $0.00717 | PASS | 7.55 s | $0.01522 |
| `h12` | PASS | 10.11 s | $0.00769 | PASS | 11.36 s | $0.01842 |

---

## 2. Gauss vs Steak Pi, frontier model (`h1, h2, h4, h7, h8, h10`)

Model: **Claude Opus 5.5**, effort `high`.

| Harness | Correct | Mean time | Mean cost (list-price) | Cost vs Steak Pi | Time vs Steak Pi | Avg cache write |
|---|---:|---:|---:|---:|---:|---:|
| Steak Pi | 6/6 | 15.77 s | $0.29175 | 1.000× | 1.000× | 11,157 tok |
| **Gauss** | **6/6** | **20.21 s** | **$0.16044** | **0.550× (-45.0%)** | **1.281× (+28.1%)** | **2,581 tok** |

Cheaper on 6/6 tasks, faster on 2/6.

| Task | Gauss | Gauss Time | Gauss Cost | Steak Pi | Steak Pi Time | Steak Pi Cost |
|---|---|---:|---:|---|---:|---:|
| `h1` | PASS | 17.47 s | $0.14596 | PASS | 21.16 s | $0.50249 |
| `h2` | PASS | 37.40 s | $0.32765 | PASS | 19.91 s | $0.52446 |
| `h4` | PASS | 10.25 s | $0.08096 | PASS | 10.62 s | $0.12902 |
| `h7` | PASS | 18.15 s | $0.15797 | PASS | 15.86 s | $0.21414 |
| `h8` | PASS | 14.41 s | $0.09585 | PASS | 12.92 s | $0.16998 |
| `h10` | PASS | 23.59 s | $0.15425 | PASS | 14.18 s | $0.21037 |

On Opus Gauss cost less but was slower on average in this run: it took more turns (3.83 vs 3.00 mean) and wrote more output (1,356 vs 864 tokens mean).

---

## 3. Controlled ablation: Gauss vs a reimplementation of FreeHand's design (not stock FreeHand) (`h1, h2, h4, h7, h8, h10`)

Model: **Claude Sonnet 5.5**, effort `medium`. This is not stock FreeHand: no installable official release was available, so the ablation reimplements its published design. Both arms ran over the exact same Claude Code turn-relay (`scripts/run-freehand-ablation.mjs` implements FreeHand's ~200-word prompt, mandatory ~180-word `description` parameter on `bash`, sequential `bash -lc`, `$ command` output echo, and no Turn-1 workspace snapshot).

| Harness | Correct | Mean time | Mean cost (list-price) | Cost vs FreeHand design | Time vs FreeHand design | Avg cache write |
|---|---:|---:|---:|---:|---:|---:|
| FreeHand design | 6/6 | 41.72 s | $0.01752 | 1.000× | 1.000× | 2,727 tok |
| **Gauss** | **6/6** | **11.92 s** | **$0.01337** | **0.763× (-23.7%)** | **0.286× (-71.4%)** | **1,758 tok** |

Cheaper on 5/6 tasks, faster on 6/6.

| Task | Gauss | Gauss Time | Gauss Cost | FreeHand | FreeHand Time | FreeHand Cost |
|---|---|---:|---:|---|---:|---:|
| `h1` | PASS | 12.38 s | $0.01338 | PASS | 180.54 s | $0.02619 |
| `h2` | PASS | 14.46 s | $0.01868 | PASS | 16.52 s | $0.02542 |
| `h4` | PASS | 11.18 s | $0.01000 | PASS | 12.93 s | $0.00961 |
| `h7` | PASS | 9.91 s | $0.01131 | PASS | 13.15 s | $0.01288 |
| `h8` | PASS | 13.81 s | $0.01480 | PASS | 15.14 s | $0.01677 |
| `h10` | PASS | 9.78 s | $0.01207 | PASS | 12.05 s | $0.01426 |

The FreeHand-design mean time is dominated by `h1` (180.54 s), which repeated in two independent runs; on the other five tasks the two arms are within a few seconds of each other (median over all six: 14.15 s for FreeHand design vs 11.78 s for Gauss). The cost ratio does not depend on that outlier.

---

## 4. ParetoBench harness runs

Gauss is also an arm in ParetoBench's harness series (ParetoBench 0.9.0: Claude Sonnet 5.5, Claude Haiku 5.5 and DeepSeek V4.1 Flash, short set, two repetitions, paired on task and repetition). The current numbers are published in ParetoBench and at [paretocybernetics.com/benchmarks](https://paretocybernetics.com/benchmarks/); the ratios formerly quoted here came from an earlier series and are not repeated out of date.

---

## Reproducing

```sh
node scripts/bench-vs-pi.mjs \
  --tasks-dir /path/to/paretobench/tasks \
  --model <model-id> \
  --effort medium \
  --arms gauss,pi,freehand-design \
  --out results.json
```

The Opus table used `--model claude-opus-5-5 --effort high --tasks h1,h2,h4,h7,h8,h10` with the Opus rates above passed as `--rates`.
