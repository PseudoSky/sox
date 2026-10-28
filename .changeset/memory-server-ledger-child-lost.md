---
'@adhd/sox-extension-memory-server': patch
---

The enrich tick now passes `onChildLost` to the isolated enrich child, so a full clustering pass whose child is killed on timeout or crashes records `cluster.last_full_pass` as `failed` (via `recordClusterPassKilled`) instead of leaving the previous attempt's `ok` in place. Ledger-write failures in the hook are traced at error level and never thrown.
