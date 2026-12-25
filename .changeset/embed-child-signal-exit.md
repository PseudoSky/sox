---
"@adhd/sox-embedding-provider": patch
---

A fastembed child that is killed by a signal (or exits with code 0) now rejects its pending requests instead of leaving them unsettled, so the adaptive pool can shrink and the embed host can retire. The embed host also bounds every request it forwards to its pool (5 minutes).
