---
"@adhd/sox-service-proxy": patch
"@adhd/sox-cli": patch
"@adhd/sox-mcp-runtime": patch
"@adhd/sox-embedding-provider": patch
"@adhd/sox-extension-memory-server": patch
"@adhd/sox-extension-memory-cli": patch
"@adhd/sox-extension-memory-flush": patch
---

Clients sharing one backend connection no longer collide on JSON-RPC request ids: a request whose id is already in flight goes to the backend under a unique alias, and the client's id is restored on the reply and in `notifications/cancelled`. Idle SSE streams now receive a comment heartbeat every 30s, so clients no longer drop them.
