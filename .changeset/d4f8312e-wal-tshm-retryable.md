---
'@adhd/sox-store-adapter': patch
'@adhd/sox-memory-core': patch
---

A mandated `-tshm` coordinator that did not appear after open no longer surfaces as a permanent `retryable:false` refusal (d4f8312e). `EWalModeUnverified` now carries `retryable: true` / `retry_after_ms: 250`; the open performs one bounded recovery (extra wait + re-poll) before refusing, and a refused open closes its driver handle, timers and open marker so the next operation re-attempts a clean open. memory-core's `wrapDbError` maps `E_WAL_MODE_UNVERIFIED` to a retryable `E_IO` (`retry_after_ms: 250`) ahead of the StorageError pass-through.
