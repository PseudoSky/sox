---
'@adhd/sox-host-runtime': patch
'@adhd/sox-cli': patch
---

On Linux, orphan and stray detection by `SOX_SERVICE_ID` now reads
`/proc/<pid>/environ`. The `ps` probe it used before matched nothing.
