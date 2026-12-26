---
"@adhd/sox-extension-memory-server": patch
"@adhd/sox-extension-memory-cli": patch
"@adhd/sox-cli": patch
---

Rebuilt with the fixed `@adhd/sox-embedding-provider` bundled: embed requests settle when the fastembed child dies by signal or never answers, and the ONNX session runs without the CPU memory arena.
