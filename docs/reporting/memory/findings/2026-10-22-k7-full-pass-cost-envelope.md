# K7 — full-pass cost envelope and the K6 enable verdict

Backlog 13dfb827 (K7), gating 9c0475a5 (K6) and b1d2c713. Measured 2026-10-21/22 with
`tools/measure-full-pass-envelope.mjs` on a COPY of the live store. No production code changed.

## Verdict (AC-MEAS.2): **NO-ENABLE**

K6 (automatic signal-gated full pass) must not be enabled on the current path. Both ticket criteria fail:

1. **Wall criterion (full-pass wall < 60% of the 600 s child timeout = 360 s at the live N under measured load): FAIL.**
   At the live N (11,809 eligible episodes) under measured mean host load 96-205, the full pass took
   452, 591, 607, 707 and 958 s. Every run is above 360 s; three of five are above the 600 s `SIGTERM`
   (607, 707, 958 s), so a production child would have been killed with the pass unwritten. The 540 s
   budget cannot help: a single in-flight all-pairs run is not interruptible.
2. **Write-stall criterion: FAIL.** `materializeClusters` runs inside one `adapter.transaction`
   (`libs/memory-core/src/cluster.ts:1435`). At N=11,809 that transaction held the write lock for
   **152-330 s**. A concurrent writer process saw p99 **5.1-5.5 s** (the adapter busy timeout) and
   **"database is locked"** on 26 of 27, 29 of 30, 57 of 58, 42 of 43 and 47 of 48 writes inside the
   window (baseline p99 5-67 ms). No "agreed bound" exists in the ticket; any bound below the 5 s busy timeout
   fails, and a bound above it still means near-total write failure for minutes.

The timeout/path therefore has to change before K6 can pass (the ticket's OR clause): the materialize
transaction must be chunked (short write holds) and the full pass must not depend on a 600 s wall under
shared-host load. CPU is the stable number: **190-233 s CPU at N=11.8k** (the code comment's 149 s CPU
covers the all-pairs compute alone; materialisation, vector load and calibration add the rest), so even
a perfectly idle host needs ~210 s, i.e. 58% of the 600 s timeout, leaving no margin.

### Additional hazards found while measuring (filed for the caller to log)

- **Stale-snapshot crash.** With a writer process committing every 25 ms from before the pass began, the
  pass died at its materialize transaction with `Database snapshot is stale. You must rollback and retry
  the whole transaction.` (raw error in the "Reproduction" section below). The pass does not retry; in
  production the enrich child would report `child_failed`. Any concurrent write landing between the
  transaction's snapshot and its first write is enough.
- **Incremental seed phase is not cheap.** The incremental join re-considers every unassigned episode
  each time: M=500 harness-unassigned episodes -> 3,462 considered, 43.7 s CPU, 435 s wall under load;
  M=2,000 -> 4,962 considered, 53.9 s CPU, 393 s wall. The ~3k standing unassigned (rejected-below-tau)
  episodes are re-compared against all 8.8k member vectors on every pass.
- **N=16k (the nodeCap) is out of reach in practice.** 1,500 s wall (hit the 1,500 s harness limit as it
  finished; the figure is a floor), 426 s CPU, 675 s write-lock hold; calibration moved tau to 0.90.

## Results table (AC-MEAS.1)

Host load is the 1-minute load average on a 10-core, 32 GB shared box: "before" at start, "during" is the
mean (min-max) sampled every 15 s, "after" at end. Burners = CPU busy-loop processes started by the harness
(killed and `pgrep`-verified gone after every run; 0 left in all runs). **The host was never quiet during
the controlled runs, so there is no measured idle-host wall figure; CPU seconds are the load-independent
number.** N = eligible episodes (`CLUSTER_ELIGIBLE_SQL`).

| run | N | wall s | CPU s (user+sys) | peak RSS MB | load before | load during mean (min-max) | load after | burners | write-lock hold s | writer p99 ms in tx window (n, errors) | tau / guard retries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| n6k_natural | 6,000 (synthetic subsample) | 141.1 | 67.7 | 434.7 | 83.3 | 97.2 (88.9-107.1) | 111.2 | 0 | 65.3 | 5,178 (11, 10) | 0.87 / 0 |
| q6k | 6,000 (synthetic subsample) | 120.7 | 64.8 | 415.7 | 8.8 | 49.4 (10.5-80.1) | 60.2 | 0 | 49.0 | 5,110 (8, 7) | 0.87 / 0 |
| n12k_natural | 11,809 (live) | 452.0 | 209.0 | 501.7 | 118.2 | 95.6 (55.3-129.1) | 60.6 | 0 | 163.3 | 5,401 (30, 29) | 0.87 / 0 |
| q12k | 11,809 (live) | 606.8 | 212.8 | 537.6 | 60.2 | 98.2 (57.6-134.1) | 98.3 | 0 | 152.4 | 5,324 (27, 26) | 0.87 / 0 |
| l50_12k (target 50; host already above, none added) | 11,809 | 958.0 | 232.7 | 350.2 | 103.6 | 177.0 (76.0-259.2) | 162.5 | 0 | 330.7 | 5,538 (58, 57) | 0.87 / 0 |
| l100_12k (target 100; host already above, none added) | 11,809 | 707.2 | 220.0 | 347.5 | 158.0 | 111.0 (53.0-155.4) | 58.4 | 0 | 232.6 | 5,297 (43, 42) | 0.87 / 0 |
| l150_12k (target 150; 85 burners from load 64.8) | 11,809 | 591.1 | 213.0 | 396.9 | 64.8 | 205.2 (95.2-269.6) | 175.8 | 85 | 272.2 | 5,499 (48, 47) | 0.87 / 0 |
| q16k (synthetic) | 16,000 | >=1,500.2 (stopped at harness limit) | 426.5 | n/a (killed) | 100.7 | 115.5 (69.8-159.0) | 108.3 | 0 | 674.8 | 5,520 (126, 125) | 0.90 / 0 |

Writer baseline (idle copy, before the pass): p99 3.99-66.9 ms across runs (probe row `baseline_ms` in the raw output).
Peak RSS varies 348-588 MB at N=11.8k across runs (time -l, child process only); no run exceeded 600 MB.

Reading the load axis: the requested 50/100/150 levels could not be produced as controlled levels because
the shared host sat at 60-260 by itself throughout. Rows are therefore labelled by what was measured.
Wall at N=11.8k correlates with measured load (452 s at ~96, 958 s at ~177) while CPU stays flat at
209-233 s. The `l150_12k` row (591 s at mean load 205) is faster than `l50_12k` (958 s at 177): scheduler
share is not a function of the load average alone, so treat wall as a 450-960 s band, not a curve.

Reference points: the live full recluster of 2026-10-21 took 3.5 min (18:39:36-18:43:03Z) at N=11,816;
an uncontrolled run during the network-outage recovery (host load fell as low as 19, mean 104.6, burners
0) took 193 s wall / 190.6 CPU s / 49.4 s write-lock hold at N=11,809. Both are consistent with ~190-210 s on a
lightly loaded host, and neither is a controlled row (the outage window distorted the load sampling; that
run's raw record is included at the end).

### Seed phase (incremental join) — operational definition

"Seed phase" has no code definition. Measured as: on the post-full-pass 12k copy, harness-unassign M
random assigned episodes (set `MEMBER_OF` edge `t_invalid`, seed 7), then run
`clusterStore({incrementalOnly: true})`. This is a lower bound on a real arrival burst (a re-joining
episode always has a near neighbour; join cost is independent of the outcome).

| M | considered | joined | wall s | CPU s | peak RSS MB | load before -> after |
|---|---|---|---|---|---|---|
| 500 | 3,462 | 495 | 434.9 | 43.7 | 239.8 | 137.2 -> 63.2 |
| 2,000 | 4,962 | 1,835 | 393.0 | 53.9 | 361.0 | 63.2 -> 75.3 |

### K6 signal firing rates (replay on the snapshot)

- **S1 (never run):** fires once on an empty ledger (no ledger exists yet: K2 is not built).
- **S2 (N_now/N_ledger >= 1.25), hourly evaluation replayed over the 121.9-day episode timeline:**
  10 firings with a 6 h cooldown (0.57/week; at N = 823, 1,242, 1,889, 2,495, 3,169, 3,966, 5,010, 6,300, 7,882, 9,864),
  9 with a 24 h cooldown (0.52/week). Replay approximation: counts live eligible episodes by `t_created`,
  ignores deletions, assumes each firing completes. Cost of each firing at the current N is the table above.
  Growth is geometric, so firings per unit time stay ~0.5/week while each gets more expensive.
- **S4 (largest/total > 0.5):** snapshot ratio 2,361/8,847 = 0.267, does not fire.
- **S3 (coverage gap / near-miss share / seeding exhausted): UNMEASURABLE** — it needs per-pass admission
  history persisted by the K2 cluster-pass-ledger, which does not exist yet. The single-pass admission
  figures above (3,127 rejected below tau, 601 near-miss at M=2,000) are the only evidence available.

## Copy method (AC-MEAS.3)

- The live store `~/.memory/memory.db` was never opened by this work. The snapshot used is
  `.../scratchpad/cm/snap.db` (taken 2026-10-21 18:49Z by the earlier measurement through the repo store
  adapter: `createStoreAdapter({dbPath: ~/.memory/memory.db, readonly: true})` then
  `backupTo(dest, {skipIntegrityCheck: true})`, script `scratchpad/cm/snap.mjs`; 218,800,128 bytes, 11,816 live
  episodes). `backupTo` is a consistent online backup that folds the WAL into the file, so the
  companion `snap.db-wal` is 0 bytes by construction.
- Every run used a fresh copy made by `tools/measure-full-pass-envelope.mjs copy`, which copies the `.db`
  together with its `-wal` (`wal_copied: true, wal_bytes: 0` in the copy record) and refuses any path under
  a `.memory` directory (self-checked). Integrity evidence: 11,809 eligible (>= min content length) live
  episodes in the copy against 11,816 live episodes in the snapshot (7 below the content-length floor).
- N shaping, seed 7 (mulberry32): 6k = invalidate a seeded 5,809 of the live episodes in the copy;
  16k = clone a seeded 4,191 episodes (new `node` + `vec_node` rows, embedding = parent + Gaussian noise of norm
  0.3 then renormalised, cosine to parent ~0.96). **6k and 16k are synthetic**; the 16k clones are
  near-duplicates, which densify the graph and moved calibrated tau from 0.87 to 0.90.
- Code under test: the built `libs/memory-core/dist` of the main checkout (`cluster.js` sha256 prefix
  `72fb6f99cbe073ff`, built 2026-10-19; no source diff in `libs/memory-core/src` or the store-adapter
  between 73766855 and the main checkout's HEAD be683c1c), calling the real `clusterStore` with the default
  `nodeCap` 16,000 and no explicit threshold, in an isolated child under `/usr/bin/time -l`.
- One measuring process tree at a time (child + one writer probe process, which is part of the
  measurement). Writer probe: separate process, own adapter, `INSERT` every 25 ms into a scratch table of
  the copy; spawned when the pass's first in-transaction write lands (so the probe cannot cause the
  stale-snapshot failure below); latency in the table is for probe writes whose start falls
  inside the materialize transaction window.

## Reproduction of the stale-snapshot failure (first 6k attempt, probe running before the pass)

```
Error: step failed: Database snapshot is stale. You must rollback and retry the whole transaction.
    at Statement.run (@tursodatabase/database-common/dist/promise.js:1056:58)
    at async callConnection (store-adapter/dist/turso-driver-worker.js:112:20)
  code: 'GenericFailure'     -> child exited non-zero after 51.8 s, 0 pass_end events
```

Control: `txprobe` (a 20 s long transaction that writes first, plus a 25 ms writer process) completes with
`ok: true` and the writer sees p99 5,198 ms with errors — i.e. the stall hazard exists even when the
long transaction survives.

## Discarded / invalid runs (disclosed)

- A first `n16k_natural`, `n12k_load100` and `n12k_load150` batch ran across a network outage and host sleep:
  the 16k run reported 2,592 s wall with load samples down to 4.9, and `n12k_load100` started 96 burners
  from a transient load1 of 4.5, saw host load climb to 377 and was killed by the 3,000 s harness limit.
  Those rows are not used. The burner count is computed from load1 at start and load1 can jump; the repeat
  batch added no burners when the host was already above target and capped them.
- The 96-burner overshoot (load up to 377) was a harness hazard; a future run should re-sample load and
  shed burners continuously. Not fixed here.

## Raw output

Self-check (`node tools/measure-full-pass-envelope.mjs --self-check`, exit 0):

```
PASS 13dfb827 AC-MEAS.3 refuses ~/.memory/memory.db
PASS 13dfb827 AC-MEAS.3 refuses ~/.memory/memory.db-wal
PASS 13dfb827 AC-MEAS.3 accepts a scratch path
PASS 13dfb827 AC-MEAS.3 copyStore carries the -wal
PASS 13dfb827 AC-MEAS.1 seeded sample is deterministic
PASS 13dfb827 AC-MEAS.1 different seed differs
PASS 13dfb827 AC-MEAS.1 sample is distinct and the right size
PASS 13dfb827 AC-MEAS.1 percentile nearest-rank p99/p50
PASS 13dfb827 AC-MEAS.1 time -l parser
PASS 13dfb827 AC-MEAS.2 359s passes, 360s fails the 60% bound
PASS 13dfb827 AC-MEAS.2 timeout change satisfies the OR clause
PASS 13dfb827 AC-MEAS.2 write bound is enforced
SELF-CHECK OK
```

Per-run records (JSON, `child_stderr_tail` and scratch paths removed). Rows: `pass` output per run, then seed, signals, and the uncontrolled outage-recovery run.

```
## n6k_natural
{"label":"n6k_natural","requested_load_target":null,"burners_started":0,"exit":{"code":0,"sig":null},"load_before":{"uptime":"22:54  up 1 day, 21:33, 17 users, load averages: 83.33 75.04 61.06","load1":83.33},"load_after":{"uptime":"22:56  up 1 day, 21:35, 17 users, load averages: 111.15 88.27 68.69","load1":111.15},"load_during":{"n":10,"min":88.85,"mean":97.2,"max":107.07},"eligible_n":6000,"wall_s":141.1,"cpu_s":67.7,"time_l":{"max_rss_mb":434.7,"real_s":143.82,"user_s":55.87,"sys_s":13.13},"peak_rss_mb":434.7,"exceeds_600s_child_timeout":false,"result":{"full_pass":true,"degraded":null,"guard_retries":0,"effective_threshold":0.87,"clusters":779,"largest":379,"largest_over_total":0.1092,"unclustered":2528,"calibration":{"metric":"pairwise","target_mean_degree":2,"sample_size":400,"pair_count":79800,"target_n":6000,"threshold":0.87,"edge_probability":0.00017543859649122806,"projected_mean_degree":1.0524561403508772,"reason":"floor"}},"materialize_tx":{"start_ms":1792637736359,"end_ms":1792637801698,"dur_ms":65337.8},"write_lock_hold_s":65.34,"child_exit_epoch_ms":1792637807607,"probe_total_samples":137,"probe_slowest":[[1792637746088,5177.78,"database is locked"],[1792637756457,5163.83,"database is locked"],[1792637782271,5151.93,"database is locked"]],"probe":{"writer_process_separate":true,"baseline_errors":0,"errors":10,"errors_sample":[[1792637746088,5177.78,"database is locked"],[1792637751293,5137.94,"database is locked"],[1792637756457,5163.83,"database is locked"]],"inflight_at_stop_ms":0,"baseline_ms":{"n":213,"min":0.38,"p50":1.04,"p90":4.55,"p99":19.58,"max":20.67,"mean":2.06},"during_tx_probe_all_ms":{"n":137,"min":0.43,"p50":3.67,"p90":27.62,"p99":5163.83,"max":5177.78,"mean":409.82},"during_materialize_tx_ms":{"n":11,"min":3947.6,"p50":5136.22,"p90":5163.83,"p99":5177.78,"max":5177.78,"mean":5032.14}},"burners_left_after":0}
## q6k
{"label":"q6k","requested_load_target":null,"burners_started":0,"exit":{"code":0,"sig":null},"load_before":{"uptime":"16:44  up 2 days, 15:23, 17 users, load averages: 8.81 5.68 7.35","load1":8.81},"load_after":{"uptime":"16:47  up 2 days, 15:25, 18 users, load averages: 60.19 29.17 16.58","load1":60.19},"load_during":{"n":8,"min":10.53,"mean":49.4,"max":80.13},"eligible_n":6000,"wall_s":120.7,"cpu_s":64.8,"time_l":{"max_rss_mb":415.7,"real_s":122.16,"user_s":53.86,"sys_s":12.2},"peak_rss_mb":415.7,"exceeds_600s_child_timeout":false,"result":{"full_pass":true,"degraded":null,"guard_retries":0,"effective_threshold":0.87,"clusters":779,"largest":379,"largest_over_total":0.1092,"unclustered":2528,"calibration":{"metric":"pairwise","target_mean_degree":2,"sample_size":400,"pair_count":79800,"target_n":6000,"threshold":0.87,"edge_probability":0.00017543859649122806,"projected_mean_degree":1.0524561403508772,"reason":"floor"}},"materialize_tx":{"start_ms":1792701971046,"end_ms":1792702020076,"dur_ms":49028.5},"write_lock_hold_s":49.03,"child_exit_epoch_ms":1792702025395,"probe_total_samples":138,"probe_slowest":[[1792701991781,5110.09,"database is locked"],[1792701981527,5100.98,"database is locked"],[1792701986655,5099.29,"database is locked"]],"probe":{"writer_process_separate":true,"baseline_errors":0,"errors":7,"errors_sample":[[1792701981527,5100.98,"database is locked"],[1792701986655,5099.29,"database is locked"],[1792701991781,5110.09,"database is locked"]],"inflight_at_stop_ms":0,"baseline_ms":{"n":228,"min":0.3,"p50":0.42,"p90":1.1,"p99":5.33,"max":9.53,"mean":0.7},"during_tx_probe_all_ms":{"n":138,"min":0.38,"p50":0.81,"p90":9.73,"p99":5100.98,"max":5110.09,"mean":280.39},"during_materialize_tx_ms":{"n":8,"min":2779.68,"p50":5083.92,"p90":5110.09,"p99":5110.09,"max":5110.09,"mean":4803.29}},"burners_left_after":0}
## n12k_natural
{"label":"n12k_natural","requested_load_target":null,"burners_started":0,"exit":{"code":0,"sig":null},"load_before":{"uptime":"22:57  up 1 day, 21:36, 17 users, load averages: 118.24 92.31 70.84","load1":118.24},"load_after":{"uptime":"23:05  up 1 day, 21:43, 17 users, load averages: 60.58 81.72 76.99","load1":60.58},"load_during":{"n":31,"min":55.28,"mean":95.6,"max":129.07},"eligible_n":11809,"wall_s":452,"cpu_s":209,"time_l":{"max_rss_mb":501.7,"real_s":456.39,"user_s":180.52,"sys_s":29.82},"peak_rss_mb":501.7,"exceeds_600s_child_timeout":false,"result":{"full_pass":true,"degraded":null,"guard_retries":0,"effective_threshold":0.87,"clusters":1267,"largest":2361,"largest_over_total":0.2669,"unclustered":2962,"calibration":{"metric":"pairwise","target_mean_degree":2,"sample_size":400,"pair_count":79800,"target_n":11809,"threshold":0.87,"edge_probability":0.00013784461152882205,"projected_mean_degree":1.6276691729323307,"reason":"floor"}},"materialize_tx":{"start_ms":1792638130867,"end_ms":1792638294160,"dur_ms":163291.6},"write_lock_hold_s":163.29,"child_exit_epoch_ms":1792638307273,"probe_total_samples":403,"probe_slowest":[[1792638170814,5400.53,"database is locked"],[1792638223254,5316.62,"database is locked"],[1792638244474,5313.75,"database is locked"]],"probe":{"writer_process_separate":true,"baseline_errors":0,"errors":29,"errors_sample":[[1792638139723,5181.16,"database is locked"],[1792638144931,5135.14,"database is locked"],[1792638150093,5125.54,"database is locked"]],"inflight_at_stop_ms":0,"baseline_ms":{"n":188,"min":0.39,"p50":3.33,"p90":9.93,"p99":25.05,"max":51.87,"mean":4.76},"during_tx_probe_all_ms":{"n":403,"min":0.39,"p50":1.45,"p90":13.53,"p99":5274.17,"max":5400.53,"mean":384.11},"during_materialize_tx_ms":{"n":30,"min":2231.81,"p50":5210.36,"p90":5279.34,"p99":5400.53,"max":5400.53,"mean":5123.28}},"burners_left_after":0}
## q12k
{"label":"q12k","requested_load_target":null,"burners_started":0,"exit":{"code":0,"sig":null},"load_before":{"uptime":"16:47  up 2 days, 15:26, 18 users, load averages: 60.19 29.17 16.58","load1":60.19},"load_after":{"uptime":"16:57  up 2 days, 15:36, 18 users, load averages: 98.33 95.01 61.19","load1":98.33},"load_during":{"n":41,"min":57.58,"mean":98.2,"max":134.12},"eligible_n":11809,"wall_s":606.8,"cpu_s":212.8,"time_l":{"max_rss_mb":537.6,"real_s":608.9,"user_s":183.4,"sys_s":30.7},"peak_rss_mb":537.6,"exceeds_600s_child_timeout":true,"result":{"full_pass":true,"degraded":null,"guard_retries":0,"effective_threshold":0.87,"clusters":1267,"largest":2361,"largest_over_total":0.2669,"unclustered":2962,"calibration":{"metric":"pairwise","target_mean_degree":2,"sample_size":400,"pair_count":79800,"target_n":11809,"threshold":0.87,"edge_probability":0.00013784461152882205,"projected_mean_degree":1.6276691729323307,"reason":"floor"}},"materialize_tx":{"start_ms":1792702465788,"end_ms":1792702618166,"dur_ms":152374.7},"write_lock_hold_s":152.37,"child_exit_epoch_ms":1792702649131,"probe_total_samples":941,"probe_slowest":[[1792702592515,5324.07,"database is locked"],[1792702529718,5320.49,"database is locked"],[1792702535066,5282.43,"database is locked"]],"probe":{"writer_process_separate":true,"baseline_errors":0,"errors":26,"errors_sample":[[1792702477622,5127.04,"database is locked"],[1792702482775,5147.56,"database is locked"],[1792702487949,5172.12,"database is locked"]],"inflight_at_stop_ms":0,"baseline_ms":{"n":217,"min":0.39,"p50":0.93,"p90":2.93,"p99":11.58,"max":21.4,"mean":1.59},"during_tx_probe_all_ms":{"n":941,"min":0.41,"p50":2.6,"p90":12.5,"p99":5225.03,"max":5324.07,"mean":153.15},"during_materialize_tx_ms":{"n":27,"min":4597.07,"p50":5188.13,"p90":5282.43,"p99":5324.07,"max":5324.07,"mean":5179.23}},"burners_left_after":0}
## l50_12k
{"label":"l50_12k","requested_load_target":50,"burners_started":0,"exit":{"code":0,"sig":null},"load_before":{"uptime":"17:25  up 2 days, 16:04, 18 users, load averages: 103.57 109.65 106.53","load1":103.57},"load_after":{"uptime":"17:42  up 2 days, 16:21, 19 users, load averages: 162.49 184.41 160.72","load1":162.49},"load_during":{"n":65,"min":76,"mean":177,"max":259.18},"eligible_n":11809,"wall_s":958,"cpu_s":232.7,"time_l":{"max_rss_mb":350.2,"real_s":969.68,"user_s":189.47,"sys_s":44.83},"peak_rss_mb":350.2,"exceeds_600s_child_timeout":true,"result":{"full_pass":true,"degraded":null,"guard_retries":0,"effective_threshold":0.87,"clusters":1267,"largest":2361,"largest_over_total":0.2669,"unclustered":2962,"calibration":{"metric":"pairwise","target_mean_degree":2,"sample_size":400,"pair_count":79800,"target_n":11809,"threshold":0.87,"edge_probability":0.00013784461152882205,"projected_mean_degree":1.6276691729323307,"reason":"floor"}},"materialize_tx":{"start_ms":1792704997861,"end_ms":1792705328509,"dur_ms":330653.2},"write_lock_hold_s":330.65,"child_exit_epoch_ms":1792705339553,"probe_total_samples":289,"probe_slowest":[[1792705255564,5538.25,"database is locked"],[1792705133557,5462.59,"database is locked"],[1792705021695,5433.82,"database is locked"]],"probe":{"writer_process_separate":true,"baseline_errors":0,"errors":57,"errors_sample":[[1792705021695,5433.82,"database is locked"],[1792705027153,5321.14,"database is locked"],[1792705032501,5180.72,"database is locked"]],"inflight_at_stop_ms":0,"baseline_ms":{"n":177,"min":0.48,"p50":2.69,"p90":13.5,"p99":66.88,"max":76.81,"mean":5.95},"during_tx_probe_all_ms":{"n":289,"min":0.53,"p50":6.78,"p90":5263.02,"p99":5433.82,"max":5538.25,"mean":1063.93},"during_materialize_tx_ms":{"n":58,"min":4316.47,"p50":5262.28,"p90":5364.67,"p99":5538.25,"max":5538.25,"mean":5267.9}},"burners_left_after":0}
## l100_12k
{"label":"l100_12k","requested_load_target":100,"burners_started":0,"exit":{"code":0,"sig":null},"load_before":{"uptime":"17:42  up 2 days, 16:21, 19 users, load averages: 158.04 182.13 160.46","load1":158.04},"load_after":{"uptime":"17:55  up 2 days, 16:34, 20 users, load averages: 58.42 91.39 122.94","load1":58.42},"load_during":{"n":49,"min":53.02,"mean":111,"max":155.35},"eligible_n":11809,"wall_s":707.2,"cpu_s":220,"time_l":{"max_rss_mb":347.5,"real_s":721.09,"user_s":183.52,"sys_s":38.1},"peak_rss_mb":347.5,"exceeds_600s_child_timeout":true,"result":{"full_pass":true,"degraded":null,"guard_retries":0,"effective_threshold":0.87,"clusters":1267,"largest":2361,"largest_over_total":0.2669,"unclustered":2962,"calibration":{"metric":"pairwise","target_mean_degree":2,"sample_size":400,"pair_count":79800,"target_n":11809,"threshold":0.87,"edge_probability":0.00013784461152882205,"projected_mean_degree":1.6276691729323307,"reason":"floor"}},"materialize_tx":{"start_ms":1792705864811,"end_ms":1792706097395,"dur_ms":232585.8},"write_lock_hold_s":232.59,"child_exit_epoch_ms":1792706109344,"probe_total_samples":401,"probe_slowest":[[1792705895492,5296.6,"database is locked"],[1792706081485,5259.85,"database is locked"],[1792705967664,5227.84,"database is locked"]],"probe":{"writer_process_separate":true,"baseline_errors":0,"errors":42,"errors_sample":[[1792705879865,5158.77,"database is locked"],[1792705885050,5170.64,"database is locked"],[1792705890247,5214.59,"database is locked"]],"inflight_at_stop_ms":0,"baseline_ms":{"n":164,"min":0.47,"p50":4.28,"p90":16.21,"p99":48.66,"max":94.93,"mean":7.82},"during_tx_probe_all_ms":{"n":401,"min":0.42,"p50":1.43,"p90":5079.72,"p99":5197.82,"max":5296.6,"mean":541.71},"during_materialize_tx_ms":{"n":43,"min":285.25,"p50":5137.4,"p90":5197.82,"p99":5296.6,"max":5296.6,"mean":5032.63}},"burners_left_after":0}
## l150_12k
{"label":"l150_12k","requested_load_target":150,"burners_started":85,"exit":{"code":0,"sig":null},"load_before":{"uptime":"17:55  up 2 days, 16:34, 20 users, load averages: 64.84 91.66 122.66","load1":64.84},"load_after":{"uptime":"18:05  up 2 days, 16:44, 20 users, load averages: 175.82 191.59 169.56","load1":175.82},"load_during":{"n":42,"min":95.15,"mean":205.2,"max":269.6},"eligible_n":11809,"wall_s":591.1,"cpu_s":213,"time_l":{"max_rss_mb":396.9,"real_s":611.67,"user_s":180.02,"sys_s":34.58},"peak_rss_mb":396.9,"exceeds_600s_child_timeout":false,"result":{"full_pass":true,"degraded":null,"guard_retries":0,"effective_threshold":0.87,"clusters":1267,"largest":2361,"largest_over_total":0.2669,"unclustered":2962,"calibration":{"metric":"pairwise","target_mean_degree":2,"sample_size":400,"pair_count":79800,"target_n":11809,"threshold":0.87,"edge_probability":0.00013784461152882205,"projected_mean_degree":1.6276691729323307,"reason":"floor"}},"materialize_tx":{"start_ms":1792706471411,"end_ms":1792706743603,"dur_ms":272194.2},"write_lock_hold_s":272.19,"child_exit_epoch_ms":1792706756808,"probe_total_samples":260,"probe_slowest":[[1792706687059,5499.02,"database is locked"],[1792706724048,5365.68,"database is locked"],[1792706734761,5325.8,"database is locked"]],"probe":{"writer_process_separate":true,"baseline_errors":0,"errors":47,"errors_sample":[[1792706494763,5171.67,"database is locked"],[1792706499961,5134.29,"database is locked"],[1792706505123,5137.05,"database is locked"]],"inflight_at_stop_ms":0,"baseline_ms":{"n":192,"min":0.4,"p50":1.55,"p90":8.44,"p99":57.84,"max":61.67,"mean":4.43},"during_tx_probe_all_ms":{"n":260,"min":0.45,"p50":12.89,"p90":5159.49,"p99":5325.8,"max":5499.02,"mean":967.42},"during_materialize_tx_ms":{"n":48,"min":3654.44,"p50":5165.42,"p90":5289.8,"p99":5499.02,"max":5499.02,"mean":5160.79}},"burners_left_after":0}
## q16k
{"label":"q16k","requested_load_target":null,"burners_started":0,"exit":{"code":null,"sig":"SIGKILL"},"load_before":{"uptime":"17:00  up 2 days, 15:38, 18 users, load averages: 100.65 95.67 66.98","load1":100.65},"load_after":{"uptime":"17:25  up 2 days, 16:04, 18 users, load averages: 108.32 110.81 106.87","load1":108.32},"load_during":{"n":101,"min":69.83,"mean":115.5,"max":159},"eligible_n":16000,"wall_s":1500.2,"cpu_s":426.5,"time_l":{"max_rss_mb":null,"real_s":null,"user_s":null,"sys_s":null},"peak_rss_mb":null,"exceeds_600s_child_timeout":true,"result":{"full_pass":true,"degraded":null,"guard_retries":0,"effective_threshold":0.9,"clusters":3164,"largest":350,"largest_over_total":0.0275,"unclustered":3261,"calibration":{"metric":"pairwise","target_mean_degree":2,"sample_size":400,"pair_count":79800,"target_n":16000,"threshold":0.9,"edge_probability":0.00010025062656641604,"projected_mean_degree":1.6039097744360904,"reason":"target-degree"}},"materialize_tx":{"start_ms":1792703591471,"end_ms":1792704266133,"dur_ms":674817.8},"write_lock_hold_s":674.82,"child_exit_epoch_ms":1792704330049,"probe_total_samples":1675,"probe_slowest":[[1792703975738,5544.67,"database is locked"],[1792703997638,5520.44,"database is locked"],[1792704003187,5509.43,"database is locked"]],"probe":{"writer_process_separate":true,"baseline_errors":0,"errors":125,"errors_sample":[[1792703606363,5160.42,"database is locked"],[1792703611549,5113.66,"database is locked"],[1792703616690,5123.89,"database is locked"]],"inflight_at_stop_ms":16,"baseline_ms":{"n":183,"min":0.35,"p50":2.89,"p90":13.02,"p99":51.3,"max":52.43,"mean":5.62},"during_tx_probe_all_ms":{"n":1675,"min":0.41,"p50":5.87,"p90":47.47,"p99":5370.47,"max":5544.67,"mean":400.82},"during_materialize_tx_ms":{"n":126,"min":985.99,"p50":5226.65,"p90":5377.85,"p99":5520.44,"max":5544.67,"mean":5207.99}},"burners_left_after":0}
## seed500
{"epoch_ms":1792707255391,"ev":"seed_done","m":500,"unassigned_by_harness":500,"wall_ms":434926,"cpu_s":43.67,"incremental_joined":495,"admission":{"threshold":0.87,"considered":3462,"joined":495,"rejected_degenerate_guard":0,"rejected_below_threshold":2967,"rejected_near_miss":625,"rejected_best_sim":{"p50":0.8144159562437848,"p90":0.8617370687272738,"max":0.8699900336936774},"community_targets":1266},"exit":{"code":0,"sig":null},"load_before":137.16,"load_after":63.2,"time_l":{"max_rss_mb":239.8,"real_s":465.27,"user_s":42.39,"sys_s":3.12}}
## seed2000
{"epoch_ms":1792707658521,"ev":"seed_done","m":2000,"unassigned_by_harness":2000,"wall_ms":392989,"cpu_s":53.92,"incremental_joined":1835,"admission":{"threshold":0.87,"considered":4962,"joined":1835,"rejected_degenerate_guard":0,"rejected_below_threshold":3127,"rejected_near_miss":601,"rejected_best_sim":{"p50":0.813469203305554,"p90":0.8604127031092231,"max":0.8699900336936774},"community_targets":1243},"exit":{"code":0,"sig":null},"load_before":63.2,"load_after":75.33,"time_l":{"max_rss_mb":361,"real_s":402.06,"user_s":51.95,"sys_s":3.61}}
## signals
{"epoch_ms":1792707660479,"ev":"signals_done","episodes":11809,"first":"2026-06-21T21:38:44.580Z","last":"2026-10-21T18:39:29.412Z","span_days":121.9,"s4_now":{"largest":2361,"total_clustered":8847,"ratio":0.2669,"fires":false},"live_global_partition_stamped":"2026-10-21T18:41:49.254Z","s2_replay_cooldown_6h":{"s1_fires":1,"s2_fires":10,"s2_per_week":0.57,"first_s2":"2026-06-22T03:38:44.580Z","last_s2":"2026-09-30T02:38:44.580Z","s2_at_n":[823,1242,1889,2495,3169,3966,5010,6300,7882,9864]},"s2_replay_cooldown_24h":{"s1_fires":1,"s2_fires":9,"s2_per_week":0.52,"first_s2":"2026-06-22T21:38:44.580Z","last_s2":"2026-10-03T04:38:44.580Z","s2_at_n":[963,2101,2739,3425,4297,5373,6728,8474,10623]},"s3":"UNMEASURABLE: needs per-pass admission history (rejected_near_miss share, seeding-exhausted) persisted by the K2 cluster-pass-ledger, which does not exist yet","exit":{"code":0,"sig":null},"load_before":75.33,"load_after":75.33}
## uncontrolled_outage_recovery_12k (INVALID as controlled row)
{"label":"n12k_load150","requested_load_target":150,"burners_started":0,"exit":{"code":0,"sig":null},"load_before":{"uptime":"13:53  up 2 days, 12:32, 17 users, load averages: 358.08 336.92 272.46","load1":358.08},"load_after":{"uptime":"13:57  up 2 days, 12:36, 17 users, load averages: 16.44 174.70 216.65","load1":16.44},"load_during":{"n":13,"min":19.06,"mean":104.6,"max":296.07},"eligible_n":11809,"wall_s":193,"cpu_s":190.6,"time_l":{"max_rss_mb":588.3,"real_s":194.09,"user_s":171.89,"sys_s":19.87},"peak_rss_mb":588.3,"exceeds_600s_child_timeout":false,"result":{"full_pass":true,"degraded":null,"guard_retries":0,"effective_threshold":0.87,"clusters":1267,"largest":2361,"largest_over_total":0.2669,"unclustered":2962,"calibration":{"metric":"pairwise","target_mean_degree":2,"sample_size":400,"pair_count":79800,"target_n":11809,"threshold":0.87,"edge_probability":0.00013784461152882205,"projected_mean_degree":1.6276691729323307,"reason":"floor"}},"materialize_tx":{"start_ms":1792691777865,"end_ms":1792691827288,"dur_ms":49424},"write_lock_hold_s":49.42,"child_exit_epoch_ms":1792691833599,"probe_total_samples":184,"probe_slowest":[[1792691789171,5061.52,"database is locked"],[1792691804429,5060.1,"database is locked"],[1792691799344,5059.53,"database is locked"]],"probe":{"writer_process_separate":true,"baseline_errors":0,"errors":8,"errors_sample":[[1792691784087,5058.31,"database is locked"],[1792691789171,5061.52,"database is locked"],[1792691794259,5059.05,"database is locked"]],"inflight_at_stop_ms":0,"baseline_ms":{"n":225,"min":0.25,"p50":0.85,"p90":1.75,"p99":5.03,"max":13.47,"mean":1.08},"during_tx_probe_all_ms":{"n":184,"min":0.31,"p50":0.56,"p90":2.75,"p99":5060.1,"max":5061.52,"mean":234.8},"during_materialize_tx_ms":{"n":9,"min":2564.24,"p50":5059.05,"p90":5061.52,"p99":5061.52,"max":5061.52,"mean":4781.77}},"burners_left_after":0}
```
