---
'@adhd/sox-store-adapter': patch
---

Turso's "Database snapshot is stale" is now classified as a concurrent conflict,
so retry loops absorb it. A `memory_write` under parallel load could fail with a
non-retryable `E_IO`.
