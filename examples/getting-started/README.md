# Getting started

Three small scripts that run with no account.

- `src/quickstart.ts` uses the in-process `memory` provider: files, a command, streamed output, a timeout, a background process with log readiness, and a `SandboxError`.
- `src/multi-provider.ts` picks the provider from `SANDBOX_PROVIDER` and runs the same code on it. It defaults to `memory`, and pauses and resumes only when the provider supports it.

## Run them

From the repository root:

```sh
bun install
bun run --cwd packages/sdk build
cd examples/getting-started
bun run quickstart
bun run multi-provider
SANDBOX_PROVIDER=local bun run multi-provider   # needs Docker; pulls node:22-bookworm the first time
SANDBOX_PROVIDER=e2b E2B_API_KEY=... bun run multi-provider
```

Cloud providers need credentials, and some also need a peer package. The [package README](../../packages/sdk/README.md#providers) lists both for each provider.

## Save, roll back and replay

After building the SDK, run `bun src/workspaces.ts` from this directory. The Memory example checks a three-file edit, undoes it and recovers the saved files after destruction. The script prints two private paths. Pass the recording to `sandbox-sdk replay <file> --step 1` and the save directory to `sandbox-sdk workspaces list --dir <directory>`.

On Linux with Bubblewrap, Python 3 and unprivileged namespaces, run `bun src/workspaces.ts --linux`. This variant executes five tests and opens the earlier files in a separate sandbox. It shares the host kernel and read-only `/usr`, has no resource limits or automatic expiry and disables networking. Use disposable, trusted files. Remove the example directory under your home directory when finished.
