---
'@adhd/sox-extension-memory-server': patch
'@adhd/sox-extension-memory-cli': patch
'@adhd/sox-extension-memory-flush': patch
---

Carry the `sox-memory-core` fix for `Database snapshot is stale` while writing communities. These packages bundle
`sox-memory-core`, so they need their own release to ship it.
