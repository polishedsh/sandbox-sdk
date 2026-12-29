---
"@opencoredev/sandbox-sdk": minor
---

Save workspace files before a sandbox expires, compare changes against a checkpoint and step through recorded SDK events offline. Memory supports conflict-checked undo. Other compatible providers recover files in a new sandbox. Use the new `/workspaces` and `/replay` imports or inspect local records with `sandbox-sdk workspaces` and `sandbox-sdk replay`. Recordings contain only operation metadata and outcomes. They omit commands and output.
