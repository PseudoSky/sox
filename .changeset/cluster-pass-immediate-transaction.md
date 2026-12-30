---
'@adhd/sox-memory-core': patch
---

A clustering pass no longer fails with "Database snapshot is stale" when another
connection commits while the pass writes its communities.
