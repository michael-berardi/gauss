# Benchmarks

## Gauss 0.6.0 · partial Sonnet 5.5 run

On 2026-12-12 the run stopped with **17 of 40 measurements**. Both tools finished `t1` through `t8`. Gauss also logged `h1`. The Pi answer for `h1` has no recorded time or usage, and `h2` through `h12` have no results. A separate `t1` smoke test and the unpaired `h1` are excluded from the means.

| Harness | Paired tasks | Mean time | Mean estimated cost | Mean cache write |
|---|---:|---:|---:|---:|
| Gauss | 8 | 9.68 s | $0.00755 | 1,165 tokens |
| Steak Pi | 8 | 11.98 s | $0.01848 | 4,985 tokens |

These eight tasks exclude the entire hard set. **Accuracy is unknown for seven of the eight pairs.**

The original driver accepted a zero exit code from ParetoBench's `check.py`, which prints either `true` or `false` on success. All 17 rows were logged as `PASS`. Only `t6` can be checked from the saved answer alone. Both answers returned `true` and a blank control returned `false`. The other completed fixtures were removed by the runner. The original labels cannot establish a pass rate or cost per correct answer.

The run directory belongs to the Gauss `v0.6.0` worktree (`3a2a32d`). The saved Pi configuration lists Steak Pi 0.50.8. The log identifies `claude-sonnet-5-5` at `medium` effort. It does not record the Pi or Claude Code binary versions. This run provides no Opus, FreeHand design or ParetoBench harness results for v0.6.0.

### Recorded rows

Rows follow execution order. The log rounds time to 0.01 seconds and cost to five decimals. The means above use those rounded times and the original token counts. Estimated dollars per million tokens were $2 for uncached input, $2.50 for cache writes, $0.10 for cache reads and $10 for output. These estimates describe token usage independently of subscription charges.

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

### Recalculate the eight pairs offline

Run this from the repository root. The command reads only the table above.

```sh
awk -F '|' '
  $2 ~ /^ t[1-8] $/ && $3 ~ /^ (gauss|pi) $/ {
    arm = $3
    if (seen[$2,arm]++) exit 1
    n[arm]++
    seconds[arm] += $4
    usd[arm] += (2*$6 + 2.5*$7 + 0.1*$8 + 10*$9) / 1000000
    writes[arm] += $7
  }
  END {
    if (n[" gauss "] != 8 || n[" pi "] != 8) exit 1
    for (arm in n) printf "%s%.5f s  $%.10f  %.2f cache-write tokens\n", arm, seconds[arm]/8, usd[arm]/8, writes[arm]/8
  }
' docs/benchmarks.md
```

### Run fresh comparisons

These commands use live providers. Run them only with available quota. Use Node.js 22 or later, Python 3, the ParetoBench 0.9.0 task directory and the same Claude Code login on both sides. Set `CLAUDE_CONFIG_DIR` for the shared login. The Pi arm uses `PB_PI_BIN` (default `pi`) and `PB_PI_AGENT_DIR` (default `~/.pi/agent`). Record the exact installed versions, model and effort with each run.

Use the corrected driver in this checkout with the v0.6.0 runtime. The driver alternates arm order on fresh fixtures. It requires the checker to exit successfully and print JSON `true` for a pass. Each `--out` path must be new. The adjacent `.jsonl` file holds metadata followed by each completed row at full precision. The final JSON includes the summary. Keep separate runs separate, including interrupted attempts.

```sh
tasks=/path/to/paretobench/tasks
out=$(mktemp -d) || exit 1
echo "$out"
hard=h1,h2,h4,h7,h8,h10
node scripts/bench-vs-pi.mjs --tasks-dir "$tasks" --model claude-sonnet-5-5 --effort medium \
  --arms gauss,pi --out "$out/sonnet-20.json"
node scripts/bench-vs-pi.mjs --tasks-dir "$tasks" --model claude-opus-5-5 --effort high \
  --arms gauss,pi --tasks "$hard" --rates '{"i":15e-6,"cr":1.5e-6,"cw":18.75e-6,"o":75e-6}' \
  --out "$out/opus-6.json"
node scripts/bench-vs-pi.mjs --tasks-dir "$tasks" --model claude-sonnet-5-5 --effort medium \
  --arms gauss,freehand-design --tasks "$hard" --timeout-ms 300000 --out "$out/freehand-6.json"
```

ParetoBench's separate harness series uses two repetitions on the short set. Run its `pb` binary with the intended harness versions on `PATH`. Keep these results separate from the [published series](https://paretocybernetics.com/benchmarks/).

```sh
out=$(mktemp -d) || exit 1
echo "$out"
./pb harness --model sonnet --harnesses claude-code,steak-pi,gauss,steak-dsh --reps 2 --par 4 --out "$out/pb-sonnet"
./pb harness --model haiku --harnesses claude-code,steak-pi,gauss --reps 2 --par 4 --out "$out/pb-haiku"
./pb harness --model deepseek --harnesses dsh,pi,steak-dsh,steak-pi,gauss --reps 2 --par 4 --out "$out/pb-deepseek"
```

---

## Historical results from 2026-12-11

The earlier runs compared **Gauss 0.5.0** with **Steak Pi 0.50.8** (Pi 1.0.4) using **Claude Code 2.1.346** on one machine. The same checker bug affects all three tables. **Logged passes and `PASS` cells reflect the original driver output. Correctness remains unverified.** Each run alternated the order of the two arms on fresh fixtures.

The original estimates used these list prices per million tokens.

- Claude Sonnet 5.5 rates: input `$2/M`, cache read `$0.10/M`, cache write `$2.50/M`, output `$10/M`.
- Claude Opus 5.5 rates: input `$15/M`, cache read `$1.50/M`, cache write `$18.75/M`, output `$75/M`.

Elapsed time varied across runs on the shared subscription. Earlier reports put Gauss at 0.66× Steak Pi's time on December 9 and 1.03× earlier on December 11. The December 11 Sonnet table below gives 0.82× the time and 0.44× the estimated cost.

### Historical setup

The Gauss and Steak Pi arms used their released packages. The FreeHand arm was a reimplementation.

- **Gauss 0.5.0**: `bin/gauss` from the `v0.5.0` tag, invoked as `--provider claude-code --model <model> --effort <effort> --mode json --no-session --bare --cwd <fixture> -p <prompt>`. No config file, plugin or source patch; `--bare` and `--no-session` only drop extras and session persistence.
- **Steak Pi 0.50.8 on Pi 1.0.4**: the stock release package (`~/.local/share/steak-pi/releases/0.50.8/package`) loaded by the stock `pi` 1.0.4 binary, invoked as `pi -p --mode json --no-session --model claude-code/<model> --thinking <effort> <prompt>`, in a temporary agent directory holding only `auth.json`, `models.json`, a `settings.json` with `quietStartup` and that package, and a symlink to `local/`.
- **FreeHand design** used the script described in section 3.
- Each arm used the same Claude Code subscription login through `CLAUDE_CONFIG_DIR`.

---

### 1. Gauss vs Steak Pi, full 20-task suite (`t1..t8, h1..h12`)

Model: **Claude Sonnet 5.5**, effort `medium`.

| Harness | Logged passes | Mean time | Mean cost (list-price) | Cost vs Steak Pi | Time vs Steak Pi | Avg cache write |
|---|---:|---:|---:|---:|---:|---:|
| Steak Pi | 20/20 | 11.94 s | $0.02193 | 1.000× | 1.000× | 5,831 tok |
| **Gauss** | **20/20** | **9.82 s** | **$0.00971** | **0.443× (-55.7%)** | **0.823× (-17.7%)** | **1,375 tok** |

Cheaper on 19/20 tasks, faster on 15/20.

#### Per-task breakdown (Sonnet 5.5)

| Task | Gauss log | Gauss Time | Gauss Cost | Steak Pi log | Steak Pi Time | Steak Pi Cost |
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

### 2. Gauss vs Steak Pi, frontier model (`h1, h2, h4, h7, h8, h10`)

Model: **Claude Opus 5.5**, effort `high`.

| Harness | Logged passes | Mean time | Mean cost (list-price) | Cost vs Steak Pi | Time vs Steak Pi | Avg cache write |
|---|---:|---:|---:|---:|---:|---:|
| Steak Pi | 6/6 | 15.77 s | $0.29175 | 1.000× | 1.000× | 11,157 tok |
| **Gauss** | **6/6** | **20.21 s** | **$0.16044** | **0.550× (-45.0%)** | **1.281× (+28.1%)** | **2,581 tok** |

Cheaper on 6/6 tasks, faster on 2/6.

| Task | Gauss log | Gauss Time | Gauss Cost | Steak Pi log | Steak Pi Time | Steak Pi Cost |
|---|---|---:|---:|---|---:|---:|
| `h1` | PASS | 17.47 s | $0.14596 | PASS | 21.16 s | $0.50249 |
| `h2` | PASS | 37.40 s | $0.32765 | PASS | 19.91 s | $0.52446 |
| `h4` | PASS | 10.25 s | $0.08096 | PASS | 10.62 s | $0.12902 |
| `h7` | PASS | 18.15 s | $0.15797 | PASS | 15.86 s | $0.21414 |
| `h8` | PASS | 14.41 s | $0.09585 | PASS | 12.92 s | $0.16998 |
| `h10` | PASS | 23.59 s | $0.15425 | PASS | 14.18 s | $0.21037 |

On Opus Gauss cost less but was slower on average in this run: it took more turns (3.83 vs 3.00 mean) and wrote more output (1,356 vs 864 tokens mean).

---

### 3. Controlled ablation: Gauss vs a reimplementation of FreeHand's design (not stock FreeHand) (`h1, h2, h4, h7, h8, h10`)

Model: **Claude Sonnet 5.5**, effort `medium`. This is not stock FreeHand: no installable official release was available, so the ablation reimplements its published design. Both arms ran over the exact same Claude Code turn-relay (`scripts/run-freehand-ablation.mjs` implements FreeHand's ~200-word prompt, mandatory ~180-word `description` parameter on `bash`, sequential `bash -lc`, `$ command` output echo, and no Turn-1 workspace snapshot).

| Harness | Logged passes | Mean time | Mean cost (list-price) | Cost vs FreeHand design | Time vs FreeHand design | Avg cache write |
|---|---:|---:|---:|---:|---:|---:|
| FreeHand design | 6/6 | 41.72 s | $0.01752 | 1.000× | 1.000× | 2,727 tok |
| **Gauss** | **6/6** | **11.92 s** | **$0.01337** | **0.763× (-23.7%)** | **0.286× (-71.4%)** | **1,758 tok** |

Cheaper on 5/6 tasks, faster on 6/6.

| Task | Gauss log | Gauss Time | Gauss Cost | FreeHand log | FreeHand Time | FreeHand Cost |
|---|---|---:|---:|---|---:|---:|
| `h1` | PASS | 12.38 s | $0.01338 | PASS | 180.54 s | $0.02619 |
| `h2` | PASS | 14.46 s | $0.01868 | PASS | 16.52 s | $0.02542 |
| `h4` | PASS | 11.18 s | $0.01000 | PASS | 12.93 s | $0.00961 |
| `h7` | PASS | 9.91 s | $0.01131 | PASS | 13.15 s | $0.01288 |
| `h8` | PASS | 13.81 s | $0.01480 | PASS | 15.14 s | $0.01677 |
| `h10` | PASS | 9.78 s | $0.01207 | PASS | 12.05 s | $0.01426 |

The FreeHand-design arm took 180.54 s on `h1` in the completed run and 161.41 s in the earlier attempt, which timed out on `h2`. The completed run's medians from full-precision durations were 14.14 s for the FreeHand design and 11.78 s for Gauss. The earlier summary reported 14.15 s for the FreeHand design.
