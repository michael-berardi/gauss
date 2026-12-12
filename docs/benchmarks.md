# Benchmarks

No comparison is available for 0.6.1. Previous speed, cost and accuracy comparisons are withdrawn. The old runner treated exit status zero as success even when the checker printed `false`.

## Archived observations only: 0.6.0

The interrupted run recorded 17 of 40 measurements: both arms of `t1`–`t8`, plus only the Gauss arm of `h1`. There are no paired hard tasks. Only the two `t6` answers could be checked again. Do not use these observations to estimate accuracy, cost per correct answer or performance of a later release.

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

## Collecting new evidence

Use released, stock tools and record the exact versions, model, working directory, port and credential setup without recording credentials. Document any required changes to defaults. Run the whole paired suite and retain each checker verdict. With a fresh `--out` path, `scripts/bench-vs-pi.mjs` journals each result to `<out>.jsonl` and writes the summary only at completion. Only a successful checker printing JSON `true` counts as a pass.
