---
'@adhd/sox-service-proxy': patch
---

Closing a backend no longer deletes a successor's socket on Linux, where the freed inode is reused.
