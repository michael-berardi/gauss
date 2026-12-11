# Benchmarks

Measured **2026-12-11** on **Gauss 0.4.2** against **Steak Pi 0.50.2** (Pi 1.0.4), Claude Code login, one machine. Every comparison was executed as a **paired, interleaved A/B run** on identical fresh fixtures with hidden deterministic checkers (`scripts/bench-vs-pi.mjs`). Arm order alternated on every task to cancel temporal and API-latency drift. These replace the 2026-12-09 numbers, which were measured before Gauss 0.4.1.

Costs are list-price token estimates (for apples-to-apples harness comparison, not subscription billing):
- Claude Sonnet 5.5 rates: input `$2/M`, cache read `$0.10/M`, cache write `$2.50/M`, output `$10/M`.
- Claude Opus 5.5 rates: input `$15/M`, cache read `$1.50/M`, cache write `$18.75/M`, output `$75/M`.

Wall-clock time on a shared subscription route is noisy: the same suite measured 0.66× Steak Pi's time on 2026-12-09 and 1.03× on 2026-12-11. Treat time as indicative; the cost ratio (about 0.44×) reproduced both days.

---

## 1. Gauss vs Steak Pi, full 20-task suite (`t1..t8, h1..h12`)

Model: **Claude Sonnet 5.5**, effort `medium`.

| Harness | Correct | Mean time | Mean cost (list-price) | Cost vs Steak Pi | Time vs Steak Pi | Avg cache write |
|---|---:|---:|---:|---:|---:|---:|
| Steak Pi | 20/20 | 14.46 s | $0.02209 | 1.000× | 1.000× | 6,091 tok |
| **Gauss** | **20/20** | **14.91 s** | **$0.00964** | **0.436× (-56.4%)** | **1.031× (+3.1%)** | **1,329 tok** |

Cheaper on 19/20 tasks, faster on 9/20.

### Per-task breakdown (Sonnet 5.5)

| Task | Gauss | Gauss Time | Gauss Cost | Pi | Pi Time | Pi Cost |
|---|---|---:|---:|---|---:|---:|
| `t1` | PASS | 17.04 s | $0.00903 | PASS | 22.58 s | $0.02045 |
| `t2` | PASS | 18.65 s | $0.00746 | PASS | 7.64 s | $0.01414 |
| `t3` | PASS | 7.27 s | $0.00421 | PASS | 11.07 s | $0.01390 |
| `t4` | PASS | 13.00 s | $0.00897 | PASS | 13.59 s | $0.01947 |
| `t5` | PASS | 16.99 s | $0.01074 | PASS | 14.72 s | $0.01807 |
| `t6` | PASS | 6.61 s | $0.00300 | PASS | 8.83 s | $0.01213 |
| `t7` | PASS | 8.94 s | $0.00641 | PASS | 12.14 s | $0.01626 |
| `t8` | PASS | 19.39 s | $0.00968 | PASS | 16.01 s | $0.02720 |
| `h1` | PASS | 24.54 s | $0.01681 | PASS | 23.56 s | $0.04860 |
| `h2` | PASS | 19.39 s | $0.02085 | PASS | 27.12 s | $0.08422 |
| `h3` | PASS | 10.63 s | $0.00754 | PASS | 12.38 s | $0.01654 |
| `h4` | PASS | 10.92 s | $0.01015 | PASS | 9.67 s | $0.01605 |
| `h5` | PASS | 13.78 s | $0.00748 | PASS | 6.59 s | $0.01341 |
| `h6` | PASS | 18.32 s | $0.00805 | PASS | 15.11 s | $0.01783 |
| `h7` | PASS | 14.89 s | $0.01264 | PASS | 22.65 s | $0.00699 |
| `h8` | PASS | 18.17 s | $0.01065 | PASS | 17.70 s | $0.02219 |
| `h9` | PASS | 13.04 s | $0.00970 | PASS | 14.66 s | $0.01864 |
| `h10` | PASS | 14.65 s | $0.01188 | PASS | 11.71 s | $0.02087 |
| `h11` | PASS | 12.34 s | $0.00721 | PASS | 10.56 s | $0.01753 |
| `h12` | PASS | 19.63 s | $0.01034 | PASS | 10.95 s | $0.01732 |

---

## 2. Gauss vs Steak Pi, frontier model (`h1, h2, h4, h7, h8, h10`)

Model: **Claude Opus 5.5**, effort `high`.

| Harness | Correct | Mean time | Mean cost (list-price) | Cost vs Steak Pi | Time vs Steak Pi | Avg cache write |
|---|---:|---:|---:|---:|---:|---:|
| Steak Pi | 6/6 | 15.14 s | $0.29627 | 1.000× | 1.000× | 11,194 tok |
| **Gauss** | **6/6** | **19.31 s** | **$0.16525** | **0.558× (-44.2%)** | **1.276× (+27.6%)** | **2,633 tok** |

Cheaper on 6/6 tasks, faster on 2/6.

| Task | Gauss | Gauss Time | Gauss Cost | Pi | Pi Time | Pi Cost |
|---|---|---:|---:|---|---:|---:|
| `h1` | PASS | 16.43 s | $0.14855 | PASS | 21.01 s | $0.48905 |
| `h2` | PASS | 37.91 s | $0.36427 | PASS | 17.93 s | $0.51876 |
| `h4` | PASS | 14.02 s | $0.08528 | PASS | 9.30 s | $0.13276 |
| `h7` | PASS | 17.86 s | $0.12612 | PASS | 18.26 s | $0.25034 |
| `h8` | PASS | 14.08 s | $0.11808 | PASS | 11.11 s | $0.17250 |
| `h10` | PASS | 15.58 s | $0.14919 | PASS | 13.23 s | $0.21422 |

On Opus Gauss cost less but was slower on average in this run: it took more turns (3.83 vs 3.17 mean) and wrote more output (1,401 vs 893 tokens mean).

---

## 3. Controlled ablation: Gauss vs a reimplementation of FreeHand's design (not stock FreeHand) (`h1, h2, h4, h7, h8, h10`)

Model: **Claude Sonnet 5.5**, effort `medium`. This is not stock FreeHand: no installable official release was available, so the ablation reimplements its published design. Both arms ran over the exact same Claude Code turn-relay (`scripts/run-freehand-ablation.mjs` implements FreeHand's ~200-word prompt, mandatory ~180-word `description` parameter on `bash`, sequential `bash -lc`, `$ command` output echo, and no Turn-1 workspace snapshot).

| Harness | Correct | Mean time | Mean cost (list-price) | Cost vs FreeHand design | Time vs FreeHand design | Avg cache write |
|---|---:|---:|---:|---:|---:|---:|
| FreeHand design | 6/6 | 17.51 s | $0.01724 | 1.000× | 1.000× | 2,779 tok |
| **Gauss** | **6/6** | **14.51 s** | **$0.01374** | **0.797× (-20.3%)** | **0.829× (-17.1%)** | **1,774 tok** |

Cheaper on 5/6 tasks, faster on 5/6.

| Task | Gauss | Gauss Time | Gauss Cost | FreeHand | FreeHand Time | FreeHand Cost |
|---|---|---:|---:|---|---:|---:|
| `h1` | PASS | 16.52 s | $0.01659 | PASS | 14.65 s | $0.01891 |
| `h2` | PASS | 18.66 s | $0.02043 | PASS | 21.22 s | $0.03183 |
| `h4` | PASS | 12.35 s | $0.01024 | PASS | 16.24 s | $0.00930 |
| `h7` | PASS | 12.42 s | $0.01264 | PASS | 18.68 s | $0.01341 |
| `h8` | PASS | 14.49 s | $0.01071 | PASS | 18.64 s | $0.01580 |
| `h10` | PASS | 12.64 s | $0.01185 | PASS | 15.64 s | $0.01417 |

---

## 4. ParetoBench harness runs (2026-12-11)

Gauss is also an arm in ParetoBench 0.9.0: on Claude Sonnet 5.5 it cost 0.49x Claude Code's list price (0.45 to 0.53), on Haiku 5.5 0.46x (0.40 to 0.52), and on DeepSeek V4.1 Flash 0.75x of stock DeepSeek Harness (0.57 to 0.95), every run correct. See [paretocybernetics.com/benchmarks](https://paretocybernetics.com/benchmarks/).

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
