---
'@adhd/sox-embedding-provider': patch
---

Embedding now works on a Linux x64 host without CUDA libraries: when the
preferred ONNX execution provider cannot load, the model loads on cpu.
