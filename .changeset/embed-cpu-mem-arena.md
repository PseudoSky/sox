---
"@adhd/sox-embedding-provider": patch
---

The fastembed host now creates its ONNX session with the CPU memory arena off. The arena kept the memory of the largest request for the life of the process (bge-base: about 900 MB after one long input, 3 GB after a 64-text batch).
