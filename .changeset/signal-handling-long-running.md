---
'@adhd/sox-memory-core': patch
'@adhd/sox-mcp-runtime': patch
'@adhd/sox-embedding-provider': patch
'@adhd/sox-extension-memory-server': patch
'@adhd/sox-extension-memory-cli': patch
'@adhd/sox-extension-memory-flush': patch
'@adhd/sox-extension-sox-memory-bundle': patch
---

SIGHUP now shuts long-running processes down the way SIGTERM does, and an
enrich child is killed when its parent dies from an unhandled TERM, INT or HUP.
