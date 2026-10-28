---
'@adhd/sox-memory-core': minor
---

Every incremental join batch now logs one `cluster.join.batch` event (episodes joined, communities touched, duration_ms), and the enrich parent re-emits it through the telemetry substrate so it reaches the live-service log; the child's `cluster.*` lines only ever reached memory-core's own log file. Community labels now come from the members' dominant topic (held by at least 60% of members), else from the terms they share, instead of the centroid-nearest member's topic alone, so one stray tag no longer names a community. Labels are a pure function of the member set: a revived community keeps its label and an incremental join never renames one. Topic votes ignore case and whitespace, and content terms are read as Unicode letters so non-ASCII text labels correctly.
