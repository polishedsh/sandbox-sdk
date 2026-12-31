/**
 * Request bodies and response readers for Quiet Robot's public API (`/api/v1`), free of I/O so the
 * adapter's rules can be tested on their own.
 */
import { type JsonValue, isJsonObject } from "../../shared/json.js";
import { isNumber, isString, isStringRecord } from "../../shared/narrow.js";
import type { CreateInput, ExecInput, SandboxInfo } from "../../provider.js";
import type { CpuClass } from "./config.js";
import { failure } from "./errors.js";

/**
 * The harness and the core work in /workspace. Quiet Robot keeps files in /home/sandbox (snapshots and
 * saved sandboxes keep that folder) and allows no mounts, so /workspace is a link into it, made by the
 * create request's first command and again after a cold wake, which keeps only the home folder.
 */
export const workspaceSetup =
  "mkdir -p /home/sandbox/workspace && { [ -e /workspace ] || sudo ln -sfn /home/sandbox/workspace /workspace; }";

/** The `size` presets, the bench's standard ones: 1 vCPU / 1 GiB, 2 vCPU / 4 GiB, 4 vCPU / 8 GiB. */
export const sizePresets = {
  small: { cpus: 1, memoryMb: 1024 },
  medium: { cpus: 2, memoryMb: 4096 },
  large: { cpus: 4, memoryMb: 8192 },
} as const;

/** A plain command may run at most 5 minutes; a longer or streamed one runs in the background. */
export const plainRunLimitMs = 300_000;

/** The largest stdin the exec request takes. */
export const stdinLimitBytes = 1024 * 1024;

/** The API's CPU and memory for a `size`, or undefined for the template's own size. */
export function sizeOf(size: CreateInput["size"]): { cpus: number; memoryMb: number } | undefined {
  if (size === undefined) return undefined;

  if (isString(size)) return sizePresets[size];

  if (size.diskGb !== undefined)
    throw failure("Quiet Robot sandboxes have no disk size option", "unsupported");

  return { cpus: size.cpu, memoryMb: size.memoryMb };
}

const ceilSeconds = (ms: number | undefined) =>
  ms === undefined ? undefined : Math.ceil(ms / 1000);

/** The `POST /sandboxes` body this adapter sends. */
export interface CreateBody {
  template: string;
  cpuClass: CpuClass;
  cpus?: number;
  memoryMb?: number;
  snapshotId?: string;
  timeoutSec?: number;
  autoPauseSec?: number;
  env?: Readonly<Record<string, string>>;
  metadata: Readonly<Record<string, string>>;
  run: { cmd: string; timeoutMs: number };
}

/** `POST /sandboxes`: labels and key ride in metadata, and the first command makes /workspace. */
export function createBody(
  input: CreateInput,
  settings: { template: string; cpuClass: CpuClass },
): CreateBody {
  if (input.network !== undefined)
    throw failure("This adapter does not set network rules", "unsupported");

  const metadata = new Map([["sandbox-sdk", "1"]]);

  if (input.key !== undefined) metadata.set("sdk-key", input.key);

  for (const [key, value] of Object.entries(input.labels)) metadata.set(`label:${key}`, value);

  const body: CreateBody = {
    template: settings.template,
    cpuClass: settings.cpuClass,
    ...sizeOf(input.size),
    timeoutSec: ceilSeconds(input.timeoutMs),
    autoPauseSec: ceilSeconds(input.idleTimeoutMs),
    env: input.env,
    metadata: Object.fromEntries(metadata),
    run: { cmd: workspaceSetup, timeoutMs: 30_000 },
  };

  if (input.from !== undefined) body.snapshotId = input.from;

  return body;
}

/** The fields of a Quiet Robot sandbox the adapter reads. */
export interface NativeSandbox {
  id: string;
  status: string;
  /** What it runs on; null when the API reported no class. */
  cpuClass: string | null;
  metadata: Record<string, string>;
  createdAt: number;
  /** How it last woke from a pause: `cold` is a new VM with only the home folder kept. */
  resumedFrom: "warm" | "cold" | null;
}

const field = (raw: JsonValue | undefined, key: string): JsonValue | undefined =>
  isJsonObject(raw) ? raw[key] : undefined;

/** The sandbox ID in an answer, if it names one, even when the rest of the answer cannot be read. */
export function createdId(raw: JsonValue | undefined) {
  const id = field(raw, "id");

  return isString(id) && id ? id : undefined;
}

/** Reads a sandbox object, as every lifecycle call returns it. */
export function parseSandbox(raw: JsonValue | undefined, sandboxId?: string): NativeSandbox {
  const id = field(raw, "id"),
    status = field(raw, "status"),
    created = field(raw, "createdAt"),
    cpuClass = field(raw, "cpuClass"),
    metadata = field(raw, "metadata"),
    resumedFrom = field(raw, "resumedFrom");

  if (!isString(id) || !id || !isString(status) || !status || !isString(created))
    throw failure(
      "Quiet Robot returned a sandbox without id, status or createdAt",
      "provider",
      sandboxId,
    );

  return {
    id,
    status,
    cpuClass: isString(cpuClass) ? cpuClass : null,
    metadata: isStringRecord(metadata) ? metadata : {},
    createdAt: Date.parse(created),
    resumedFrom: resumedFrom === "warm" || resumedFrom === "cold" ? resumedFrom : null,
  };
}

/** The portable state of a sandbox status. `archived` is a saved sandbox any call wakes. */
export function stateOf(status: string): SandboxInfo["state"] {
  if (status === "running" || status === "starting") return "running";

  if (["pausing", "paused", "archived"].includes(status)) return "paused";

  return "stopped";
}

/** The SDK's view of a sandbox this adapter made; `not_found` for any other. */
export function sandboxInfo(sandbox: NativeSandbox): SandboxInfo {
  if (sandbox.metadata["sandbox-sdk"] !== "1")
    throw failure("Not an SDK sandbox", "not_found", sandbox.id);

  const labels: Record<string, string> = {};

  for (const [key, value] of Object.entries(sandbox.metadata))
    if (key.startsWith("label:")) labels[key.slice(6)] = value;

  return {
    id: sandbox.id,
    key: sandbox.metadata["sdk-key"],
    labels,
    createdAt: sandbox.createdAt,
    state: stateOf(sandbox.status),
  };
}

/** Why the create request's first command left the sandbox unusable, or undefined when it ran. */
export function setupFailure(raw: JsonValue | undefined): string | undefined {
  const run = field(raw, "run");

  if (run === undefined) return "the create answer has no result for the workspace setup";
  const error = field(run, "error");

  if (error !== undefined) return "the workspace setup could not run";
  const exitCode = field(run, "exitCode");

  return exitCode === 0 ? undefined : `the workspace setup exited ${String(exitCode)}`;
}

/**
 * How a command runs: `run` answers when it finishes (or after 90 s with `running`, then polled), and
 * `background` answers at once and is followed through its output. Streaming and anything longer than
 * a plain run's 5 minutes go to the background.
 */
export function execMode(input: Pick<ExecInput, "streaming" | "timeoutMs">): "run" | "background" {
  return input.streaming === true || input.timeoutMs > plainRunLimitMs ? "background" : "run";
}

/** The `POST /sandboxes/{id}/exec` body this adapter sends. */
export interface ExecBody {
  cmd: string;
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  stdin?: string;
  timeoutMs: number;
  background?: true;
}

/**
 * `POST /sandboxes/{id}/exec`. `tag` names an extra environment variable, so a command whose answer
 * never came back (its request aborted) can be found among the sandbox's executions and killed.
 */
export function execBody(
  input: Pick<ExecInput, "command" | "cwd" | "env" | "stdin" | "timeoutMs" | "streaming">,
  tag: string,
): ExecBody {
  if (input.stdin !== undefined && Buffer.byteLength(input.stdin) > stdinLimitBytes)
    throw failure("Quiet Robot takes at most 1 MB of stdin per command", "unsupported");

  const body: ExecBody = {
    cmd: input.command,
    cwd: input.cwd,
    env: { ...input.env, [tag]: "1" },
    stdin: input.stdin,
    timeoutMs: input.timeoutMs,
  };

  if (execMode(input) === "background") body.background = true;

  return body;
}

/** A finished or running execution, as `exec` and `GET /executions/{id}` return it. */
export interface Execution {
  id: string;
  status: string;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

export function parseExecution(raw: JsonValue | undefined, sandboxId: string): Execution {
  const id = field(raw, "id"),
    status = field(raw, "status"),
    exitCode = field(raw, "exitCode"),
    stdout = field(raw, "stdout"),
    stderr = field(raw, "stderr");

  if (!isString(id) || !isString(status))
    throw failure("Quiet Robot returned an execution without id or status", "provider", sandboxId);

  return {
    id,
    status,
    exitCode: isNumber(exitCode) ? exitCode : null,
    timedOut: field(raw, "timedOut") === true,
    stdout: isString(stdout) ? stdout : "",
    stderr: isString(stderr) ? stderr : "",
  };
}

/** Why an execution produced no result, for the statuses that end without running the command. */
export function refusal(execution: Execution): string | undefined {
  if (execution.status === "pending_approval")
    return "The command is held for a person's approval; turn the organization's approval rules off for benchmarks";

  if (execution.status === "denied" || execution.status === "failed")
    return `The command ${execution.status}`;

  return undefined;
}

/** The ID of the running execution that carries `tag`, from `GET /sandboxes/{id}/executions`. */
export function taggedExecution(raw: JsonValue | undefined, tag: string): string | undefined {
  const executions = field(raw, "executions");

  if (!Array.isArray(executions)) return undefined;

  for (const execution of executions) {
    const id = field(execution, "id"),
      keys = field(execution, "envKeys");

    if (isString(id) && Array.isArray(keys) && keys.includes(tag)) return id;
  }

  return undefined;
}

/** One `GET /executions/{id}/output` answer. */
export interface OutputChunk {
  stdout: string;
  stderr: string;
  out: number;
  err: number;
  done: boolean;
  exitCode: number | null;
  timedOut: boolean;
}

export function parseOutput(raw: JsonValue | undefined, sandboxId: string): OutputChunk {
  const out = field(raw, "out"),
    err = field(raw, "err"),
    stdout = field(raw, "stdout"),
    stderr = field(raw, "stderr"),
    exitCode = field(raw, "exitCode");

  if (!isNumber(out) || !isNumber(err))
    throw failure("Quiet Robot returned command output without offsets", "provider", sandboxId);

  return {
    stdout: isString(stdout) ? stdout : "",
    stderr: isString(stderr) ? stderr : "",
    out,
    err,
    done: field(raw, "done") === true,
    exitCode: isNumber(exitCode) ? exitCode : null,
    timedOut: field(raw, "timedOut") === true,
  };
}

/** A preview port as `GET` and `PUT /sandboxes/{id}/ports` list it. */
export interface Port {
  port: number;
  access: "private" | "public";
  url: string | null;
  token: string | null;
}

export function parsePorts(raw: JsonValue | undefined): Port[] {
  const ports = field(raw, "ports");

  if (!Array.isArray(ports)) return [];

  return ports.flatMap((entry) => {
    const port = field(entry, "port"),
      access = field(entry, "access"),
      url = field(entry, "url"),
      token = field(entry, "token");

    if (!isNumber(port) || (access !== "private" && access !== "public")) return [];

    return [
      { port, access, url: isString(url) ? url : null, token: isString(token) ? token : null },
    ];
  });
}

/** `PUT /sandboxes/{id}/ports` replaces the list, so it sends the ports already shared plus `port`. */
export function portsBody(existing: readonly Port[], port: number) {
  return {
    ports: [
      ...existing.flatMap((p) => (p.port === port ? [] : [{ port: p.port, access: p.access }])),
      { port, access: "private" },
    ],
  };
}

/** A snapshot's id and status, from `POST /sandboxes/{id}/snapshots` and `GET /snapshots/{id}`. */
export function parseSnapshot(raw: JsonValue | undefined, sandboxId: string) {
  const id = field(raw, "id"),
    status = field(raw, "status");

  if (!isString(id) || !id || !isString(status))
    throw failure("Quiet Robot returned a snapshot without id or status", "provider", sandboxId);

  return { id, status };
}

/** `GET /sandboxes` answers `{ sandboxes: [...] }`. */
export function parseSandboxList(raw: JsonValue | undefined): NativeSandbox[] {
  const sandboxes = field(raw, "sandboxes");

  if (!Array.isArray(sandboxes))
    throw failure("Quiet Robot returned a sandbox list that is not an array");

  return sandboxes.map((sandbox) => parseSandbox(sandbox));
}
