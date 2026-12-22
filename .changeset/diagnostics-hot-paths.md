---
"@adonis-agora/diagnostics": patch
---

Trim hot-path allocations: memoize the last channel pair in `emit`/`trace`, avoid temporary
spread objects in envelopes and recent-buffer entries, guard `trace` phase allocations and
`performance.now()` reads on actual phase subscribers, replace the string-keyed listener match
cache with a nested map, subscribe exact-event listeners only to their own channel, and skip
redundant `JSON.stringify`/`Buffer.byteLength` work for small recent-buffer payloads.
