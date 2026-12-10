---
"@adhd/sox-install-engine": patch
"@adhd/sox-host-runtime": patch
---

A sandboxed run (`SOX_SANDBOX_ROOT`) now keeps its ledger and ownership index under the sandbox when `SOX_ECOSYSTEM_HOME` is unset, so sandbox placements are never recorded in the real user ledger. `array-merge` on a TOML target uses the same format-aware reader and writer as `config-merge`, which keeps comments and foreign keys; the hand-rolled TOML serializer is removed. The host-runtime data-root resolver matches the install-engine copy, as ADR-0004 requires.
