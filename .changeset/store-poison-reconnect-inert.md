---
'@adhd/sox-store-adapter': patch
'@adhd/sox-extension-memory-server': patch
'@adhd/sox-extension-memory-cli': patch
'@adhd/sox-extension-memory-flush': patch
---

Fix connection poisoning after a reconnect. A reconnect opens a throwaway adapter and adopts its connection; that adapter stayed referenced (the deep verifier writes through it), so its idle flush re-armed and, one idle window later, closed the connection the long-lived adapter was still serving from. The next operation then failed with `connection N is closed` and logged `store_adapter.turso.connection.poisoned`, which forced another reconnect. The discarded adapter is now inert after adoption, on both the reconnect and the repair-reopen paths: it arms no idle flush or heartbeat and cannot release or checkpoint the shared connection.

The repair reopen also keeps the survivor's WAL-ownership heartbeat running and hands the discarded adapter's deep-verify run to the survivor. Operations still issued on a discarded adapter (the deep verifier holds one) now run through the survivor instead of on a possibly released handle or a second connection, and closing it never closes the shared connection. The discarded adapter's driver handle is a live view of the survivor's current handle (also for `unwrap()`), not a copy, so an operation spanning a survivor reconnect keeps using the live connection.

A poison reconnect also no longer leaves the discarded adapter's open marker behind. That stray marker became a dead-pid marker at the next clean exit, so the following open reported an unclean shutdown and ran a full deep verify.

`warnIfStaleSidecar` now traces a failed sidecar probe instead of swallowing it.
