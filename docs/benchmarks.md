# Benchmarks

Every comparison below was executed as a **paired, interleaved A/B run** on identical fresh fixtures with hidden deterministic checkers (`scripts/bench-vs-pi.mjs`). Arm order alternated on every task (`A -> B`, then `B -> A`) to cancel temporal and API-latency drift.

Costs are list-price token estimates (for apples-to-apples harness comparison, not subscription billing):
- Claude Sonnet 5.5 rates: input `$2/M`, cache read `$0.10/M`, cache write `$2.50/M`, output `$10/M`.
- Claude Opus 5.5 rates: input `$15/M`, cache read `$1.50/M`, cache write `$18.75/M`, output `$75/M`.

---

## 1. Gauss vs Pi (Steak Pi) — Full 20-Task Suite (`t1..t8, h1..h12`)

Model: **Claude Sonnet 5.5**, effort `medium`, 2026-12-09.

| Harness | Pass | Mean time | Mean cost | Total cost | Mean turns | Avg cache write | Avg cache read | Avg output |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Pi (Steak Pi) | 20/20 | 14.70 s | $0.02082 | $0.4163 | 3.50 | 5,667 | 16,125 | 502 |
| **Gauss** | **20/20** | **9.70 s** | **$0.00929** | **$0.1857** | **3.45** | **1,359** | **5,010** | **537** |

**Summary**: Gauss achieved **100% correctness (20/20)** at **0.446× cost (−55.4% cheaper)** and **0.660× wall-clock time (−34.0% faster)** than Steak Pi, winning 19/20 tasks on cost and 17/20 tasks on time.

### Per-task breakdown (Sonnet 5.5)

| Task | Gauss | Gauss Time | Gauss Cost | Pi | Pi Time | Pi Cost |
|---|---|---:|---:|---|---:|---:|
| `t1` | PASS | 8.01 s | $0.00830 | PASS | 19.18 s | $0.01963 |
| `t2` | PASS | 8.74 s | $0.00627 | PASS | 11.94 s | $0.01432 |
| `t3` | PASS | 5.00 s | $0.00400 | PASS | 14.66 s | $0.01526 |
| `t4` | PASS | 11.07 s | $0.00846 | PASS | 13.84 s | $0.01583 |
| `t5` | PASS | 11.10 s | $0.01108 | PASS | 12.66 s | $0.01823 |
| `t6` | PASS | 6.69 s | $0.00301 | PASS | 8.55 s | $0.01231 |
| `t7` | PASS | 6.64 s | $0.00599 | PASS | 13.90 s | $0.01632 |
| `t8` | PASS | 13.20 s | $0.01013 | PASS | 21.51 s | $0.02547 |
| `h1` | PASS | 11.59 s | $0.01395 | PASS | 31.62 s | $0.04442 |
| `h2` | PASS | 13.54 s | $0.01887 | PASS | 22.65 s | $0.06725 |
| `h3` | PASS | 7.60 s | $0.00808 | PASS | 13.21 s | $0.01645 |
| `h4` | PASS | 11.01 s | $0.00977 | PASS | 15.52 s | $0.01852 |
| `h5` | PASS | 7.77 s | $0.00695 | PASS | 7.88 s | $0.01352 |
| `h6` | PASS | 5.84 s | $0.00584 | PASS | 11.31 s | $0.01809 |
| `h7` | PASS | 9.96 s | $0.01238 | PASS | 19.68 s | $0.00705 |
| `h8` | PASS | 10.03 s | $0.01143 | PASS | 13.11 s | $0.02098 |
| `h9` | PASS | 16.52 s | $0.01100 | PASS | 10.32 s | $0.01869 |
| `h10` | PASS | 11.74 s | $0.01206 | PASS | 11.57 s | $0.02116 |
| `h11` | PASS | 8.73 s | $0.00842 | PASS | 8.66 s | $0.01542 |
| `h12` | PASS | 9.14 s | $0.00977 | PASS | 12.20 s | $0.01739 |

---

## 2. Gauss vs Pi (Steak Pi) — Frontier Model (`h1, h2, h4, h7, h8, h10`)

Model: **Claude Opus 5.5**, effort `high`, 2026-12-09.

| Task | Gauss | Gauss Time | Gauss Cost | Pi | Pi Time | Pi Cost |
|---|---|---:|---:|---|---:|---:|
| `h1` | PASS | 17.15 s | $0.15840 | PASS | 25.50 s | $0.52555 |
| `h2` | PASS | 21.08 s | $0.21043 | PASS | 21.68 s | $0.52207 |
| `h4` | PASS | 9.39 s | $0.08445 | PASS | 11.62 s | $0.13288 |
| `h7` | PASS | 14.16 s | $0.12445 | PASS | 21.98 s | $0.23851 |
| `h8` | PASS | 15.66 s | $0.11230 | PASS | 19.30 s | $0.24029 |
| `h10` | PASS | 20.62 s | $0.14994 | PASS | 37.08 s | $0.19500 |
| **Mean / Total** | **6/6** | **16.34 s** | **$0.14000 ($0.8400)** | **6/6** | **22.86 s** | **$0.30905 ($1.8543)** |

**Summary**: Gauss won **6/6 tasks on both cost and time** — **0.453× cost (−54.7% cheaper)** and **0.715× time (−28.5% faster)** than Steak Pi.

---

## 3. Controlled Ablation: Gauss vs Microsoft FreeHand Design (`h1, h2, h4, h7, h8, h10`)

Model: **Claude Sonnet 5.5**, effort `medium`, 2026-12-09. Both arms ran over the exact same Claude Code turn-relay (`scripts/run-freehand-ablation.mjs` implements FreeHand's ~200-word prompt, mandatory ~180-word `description` parameter on `bash`, sequential `bash -lc`, `$ command` output echo, and no Turn-1 workspace snapshot).

| Task | Gauss | Gauss Time | Gauss Cost | FreeHand Design | FH Time | FH Cost |
|---|---|---:|---:|---|---:|---:|
| `h1` | PASS | 10.88 s | $0.01303 | PASS | 12.42 s | $0.01710 |
| `h2` | PASS | 14.09 s | $0.01895 | PASS | 17.28 s | $0.02313 |
| `h4` | PASS | 8.89 s | $0.00849 | PASS | 10.02 s | $0.00969 |
| `h7` | PASS | 9.02 s | $0.01032 | PASS | 13.07 s | $0.01389 |
| `h8` | PASS | 9.68 s | $0.01080 | PASS | 10.26 s | $0.01209 |
| `h10` | PASS | 9.52 s | $0.01185 | PASS | 8.84 s | $0.01266 |
| **Mean / Total** | **6/6** | **10.35 s** | **$0.01224 ($0.0734)** | **6/6** | **11.98 s** | **$0.01476 ($0.0886)** |

**Summary**: Gauss beat the FreeHand design on **6/6 tasks in cost (−17.1%)** and **5/6 tasks in wall-clock time (−13.6%)**, with **33.6% fewer cache-write tokens** (1,579 vs 2,378).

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
