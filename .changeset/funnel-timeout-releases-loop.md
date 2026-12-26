---
"@adhd/sox-service-proxy": patch
"@adhd/sox-embedding-provider": patch
"@adhd/sox-cli": patch
"@adhd/sox-extension-memory-server": patch
"@adhd/sox-extension-memory-cli": patch
"@adhd/sox-extension-memory-flush": patch
---

An embedding request that times out is now dropped by the dial layer, so it no longer keeps the process alive: memory-server exits when its client closes stdin even if the model warm-up never answered.
