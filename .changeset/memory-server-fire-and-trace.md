---
'@adhd/sox-extension-memory-server': patch
---

The recluster request watcher now starts its enrichment tick through a small `fireAndTrace` helper, so a tick that rejects is always traced and can never surface as an unhandled rejection. Behavior is unchanged.
