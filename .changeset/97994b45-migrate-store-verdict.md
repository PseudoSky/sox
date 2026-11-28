---
'@adhd/sox-store-adapter': patch
---

`migrateStore` now returns `ok` and `failedTables`: a table, FTS or vec_node copy that errors makes the run not ok, and a partial target is no longer stamped with `migrated_from`. `scripts/migrate-store-to-turso.mjs` exits non-zero and prints `failed_tables` when any table failed (97994b45).
