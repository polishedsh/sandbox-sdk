---
"@opencoredev/sandbox-sdk": minor
---

Add two Modal options. `modal({ burst: true })` makes a `size` the sandbox's limit and requests only Modal's minimum (0.125 CPU, 128 MiB), so Modal bills what the sandbox uses instead of the whole size. `modal({ persistent: true })` creates Modal's Persistent Sandboxes and is the only Modal provider typed with `pause()` and `resume()`: files survive a pause, processes don't, and these sandboxes take no `timeoutMs` or `idleTimeoutMs`. Each session start marks the previous session's background processes as ended, a command's cleanup after a pause no longer wakes the sandbox, and an unkeyed create whose response is lost adopts the sandbox Modal made. The `modal` peer range is now `>=0.11.1 <0.13.0`; `persistent` needs 0.12.1 or later and refuses an older peer before creating anything. Concurrent destroys of one Modal sandbox now share one terminate request, and `close()` waits for an in-flight destroy.
