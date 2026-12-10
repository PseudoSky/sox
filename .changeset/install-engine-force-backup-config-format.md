---
"@adhd/sox-install-engine": patch
---

`--force` now copies an unowned destination into `<data root>/backups/<UTC stamp>/` before it replaces or adopts it, and the warning names that copy. Uninstall and update edit a shared config in its own format: a TOML target is no longer read as JSON and rewritten as `{}` when it is reversed, and an unparseable target aborts the reversal instead of being overwritten. The ledger keeps one record per file-drop or config-merge target, so reinstalls no longer leave stale hashes behind, and `compactActions()` clears records written before that.
