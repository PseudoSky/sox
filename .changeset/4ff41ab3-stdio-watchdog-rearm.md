---
'@adhd/sox-service-proxy': patch
---

Fix the pure-stdio inactivity watchdog (BL-310, 4ff41ab3): it was a one-shot 30-minute timer that nothing reset, so every healthy stdio shim session was force-closed at exactly 30 minutes. It is now re-armed by every inbound client chunk and only fires after a genuine silence. New `inactivityTimeoutMs` option (default 30 min, `<= 0` disables; ignored in HTTP mode).
