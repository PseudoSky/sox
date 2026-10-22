---
'@adhd/sox-memory-core': minor
---

Full clustering passes now persist `cluster.last_full_pass` in `sox_store_meta` (latest attempt time, duration and outcome; last good pass tau, n, calibration reason and largest-cluster ratio), readable from any process via `readClusterPassLedger`. The incremental join admits at the ledger tau, never below the 0.87 floor, instead of the floor constant; degraded and failed passes record their outcome and keep the last good tau. Invalidating an episode (`memory_invalidate`, near-duplicate supersession, merge_duplicates, restore reversal) now recomputes the stored `meta.member_count` of every live community it belonged to from live MEMBER_OF edges, so `memory_get_community` no longer reports a stale count.
