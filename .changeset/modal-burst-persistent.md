---
"@opencoredev/sandbox-sdk": minor
---

Add two Modal options. `modal({ burst: true })` makes a `size` the sandbox's limit and requests only Modal's minimum (0.125 CPU, 128 MiB), so Modal bills what the sandbox uses instead of the whole size. `modal({ persistent: true })` creates Modal's Persistent Sandboxes, which add `pause()` and `resume()`: files survive a pause, processes don't, and these sandboxes take no `timeoutMs` or `idleTimeoutMs`. The `modal` peer range is now `>=0.11.1 <0.13.0`; `persistent` needs 0.12.1 or later. Concurrent destroys of one Modal sandbox now share one terminate request.
