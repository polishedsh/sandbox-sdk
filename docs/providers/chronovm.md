# ChronoVM

Managed Linux KVM microVM sandboxes at [https://chronovm.com](https://chronovm.com).

ChronoVM provides a simple HTTP REST API for creating, executing commands in, and destroying
microVM sandboxes. It's designed for agents that need secure, isolated code execution.

## Features

- **MicroVM sandboxes** — KVM-based virtualization with hardware isolation
- **Pause/snapshot** — Save sandboxes and resume them later
- **File transfers** — Read, write, list, and delete files via REST
- **Preview URLs** — Expose sandbox ports to the internet
- **Command execution** — Run arbitrary commands with timeouts and output capture

## Quick start

```ts
import { chronovm } from "@opencoredev/sandbox-sdk/chronovm";

const provider = chronovm({
  apiKey: process.env.CHRONOVM_API_KEY,
});

const { id: sandboxId } = await provider.create({ labels: {} });

await provider.exec(sandboxId, {
  command: "echo 'Hello from ChronoVM'",
  cwd: "/workspace",
  env: {},
  timeoutMs: 30_000,
  onChunk: (chunk) => console.log(chunk.text),
});

// `close()` releases local handle state only (labels, key, native API handle).
// Use `destroy()` to stop the remote VM and stop billing.
await provider.destroy(sandboxId);
```

## Configuration

```ts
chronovm(options?: ChronoVMOptions)
```

### Options

- **`apiKey`** (optional) — ChronoVM API key. Defaults to `CHRONOVM_API_KEY`.
- **`baseUrl`** (optional) — API base URL. Defaults to `CHRONOVM_BASE_URL`, then `https://chronovm.com`.
- **`template`** (optional) — Default template for new sandboxes (`base`, `smp-4vcpu`, `smp-8vcpu`).
- **`requestTimeoutMs`** (optional) — Deadline for each HTTP request. Default: 60 seconds.
- **`previousApiKeys`** (optional) — Previous API keys accepted when verifying signed in-VM metadata during API key rotation.
- **`fetch`** (optional) — Custom fetch implementation for testing.

### Environment variables

- **`CHRONOVM_API_KEY`** — Your API key from [chronovm.com](https://chronovm.com)
- **`CHRONOVM_BASE_URL`** — Custom API endpoint (defaults to `https://chronovm.com`)

## Capabilities

ChronoVM supports the following optional capabilities:

- **`pause`** — Sleep a sandbox (POST `/edge/v1/sandboxes/:id/sleep`)
- **`resume`** — Wake a sleeping sandbox (POST `/edge/v1/sandboxes/:id/wake`)
- **`snapshot`** — Create a snapshot/checkpoint (POST `/edge/v1/sandboxes/:id/checkpoint`)
- **`snapshot-delete`** — Delete a snapshot (DELETE `/edge/v1/snapshots/:id`)
- **`size`** — Specify CPU and memory for a sandbox during creation

## API

### `create(input: CreateInput): Promise<SandboxInfo>`

Creates a new sandbox. `input` includes:

- **`labels`** — Required; metadata tags for the sandbox
- **`size`** (optional) — `"small"`, `"medium"`, `"large"`, or `{ cpu, memoryMb }` (`1–8` vCPUs, `512–16384` MiB; `diskGb` is unsupported)
- **`env`** (optional) — Environment variables for the sandbox
- **`from`** (optional) — Template or snapshot ID to start from

`idleTimeoutMs` and `timeoutMs` are not supported and reject with `SandboxError` code `unsupported`.

Example sizes:
- `base` — 1 vCPU, 2 GiB memory
- `smp-4vcpu` — 4 vCPUs, 4 GiB memory
- `smp-8vcpu` — 8 vCPUs, 8 GiB memory

### `exec(sandboxId: string, input: ExecInput): Promise<ExecResult>`

Executes a command in the sandbox. `input` includes:

- **`command`** — Shell command to run
- **`cwd`** — Working directory (absolute POSIX path)
- **`env`** — Environment variables
- **`timeoutMs`** — Deadline for command execution (up to `600_000 ms` / 10 minutes; larger values reject with `unsupported`)
- **`onChunk`** — Callback for stdout/stderr output

Returns `{ exitCode: number, timedOut: boolean }`.

### `files.read/write/list/stat/remove/mkdir`

File operations on the sandbox's filesystem. Paths are absolute POSIX paths.

```ts
await provider.files.write(sandboxId, "/workspace/script.py", data);
const content = await provider.files.read(sandboxId, "/workspace/script.py");
const entries = await provider.files.list(sandboxId, "/workspace");
```

### `previewUrl(sandboxId: string, port: number): Promise<Preview>`

Returns a public URL for a sandbox port. The URL follows the pattern:

```
https://<base-url>/edge/app/<port>-<sandbox-id>/
```

### `pause/resume(sandboxId: string): Promise<void>`

Pauses or resumes a sandbox. Paused sandboxes stop billing until resumed.

### `snapshot(sandboxId: string): Promise<SnapshotInfo>`

Creates a checkpoint of the sandbox and returns `{ id, createdAt }`. Snapshots capture the VM state.

### `deleteSnapshot(snapshotId: string): Promise<boolean>`

Deletes a snapshot. Returns `false` if already deleted.

### `close(sandboxId: string): Promise<void>`

Releases local handle state (native API handle, cached metadata) without stopping the remote VM.
After `close()`, `connect(id)`, `find(key)`, and `list(labels)` on the same provider instance still
see the sandbox's key and labels. Use `destroy()` to actually stop the VM.

### `destroy(sandboxId: string): Promise<void>`

Stops the remote VM and removes all local state. The sandbox is gone from ChronoVM's listing.

### `find(key: string): Promise<SandboxInfo | undefined>`

Finds a sandbox by reuse key. Returns its `SandboxInfo` if found.

### `list(): Promise<SandboxInfo[]>`

Lists all running and paused sandboxes.

## Errors

ChronoVM errors are mapped to the SDK's error codes:

- **`auth`** — Missing or invalid API key (401/403)
- **`not_found`** — Sandbox or snapshot not found (404)
- **`quota`** — Resource limit reached (429)
- **`unavailable`** — Transient service error (5xx)
- **`provider`** — Other API error (4xx)
- **`unsupported`** — Feature not supported (e.g., size mismatch)

## Examples

### Basic sandbox execution

```ts
import { chronovm } from "@opencoredev/sandbox-sdk/chronovm";

const provider = chronovm();
const { id: sandboxId } = await provider.create({ labels: {} });

await provider.exec(sandboxId, {
  command: "python3 script.py",
  cwd: "/workspace",
  env: { DEBUG: "1" },
  timeoutMs: 60_000,
  onChunk: ({ text }) => process.stdout.write(text),
});

// `close()` releases local handle state only. Use `destroy()` to stop the billable VM.
await provider.destroy(sandboxId);
```

### Pause and resume

```ts
const { id: sandboxId } = await provider.create({ labels: {} });

// ... do work ...

await provider.pause(sandboxId);
// Sandbox sleeps, no billing

await provider.resume(sandboxId);
// Sandbox wakes up, work resumes
```

### File transfer

```ts
// Upload a script
await provider.files.write(
  sandboxId,
  "/workspace/main.py",
  new TextEncoder().encode("print('hello')"),
);

// Read output
const output = await provider.files.read(sandboxId, "/workspace/output.txt");
console.log(new TextDecoder().decode(output));
```

### Preview a web server

```ts
const { id: sandboxId } = await provider.create({ labels: {} });

// Start a server
await provider.exec(sandboxId, {
  command: "python3 -m http.server 8000 &",
  cwd: "/workspace",
  env: {},
  timeoutMs: 5_000,
  onChunk: () => {},
});

// Get the preview URL
const { url } = await provider.previewUrl(sandboxId, 8000);
console.log(`Open ${url} in a browser`);
```

## References

- [ChronoVM API docs](https://chronovm.com/docs)
- [E2B reference](https://e2b.dev) — Similar HTTP-based microVM platform
- [Daytona docs](https://daytona.io/docs) — Another cloud sandbox option