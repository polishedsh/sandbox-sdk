/**
 * Quiet Robot Sandboxes over the public REST API (`https://api.quietrobot.ai/api/v1`), with no SDK
 * dependency. One plane, authenticated with `Authorization: Bearer <QR_API_KEY>`.
 *
 * Every sandbox is asked for one CPU class (`cpuClass`, else QR_CPU_CLASS, else `standard`). Create,
 * connect and resume check the class the API reports and fail with {@link CpuClassMismatch} rather than
 * hand back a sandbox of another class.
 */
import type { JsonValue } from "../../shared/json.js";
import type { ExecInput, ExecResult, Preview, Provider, SandboxInfo } from "../../provider.js";
import { SandboxError } from "../../errors.js";
import { createDeadline, createHttpClient, httpStatus, sleep } from "../../http.js";
import { createNativeApi, type NativeApi } from "../../native.js";
import { files, python, type Guest } from "../../shared/guest.js";
import { resolveConfig, resolveCpuClass, type CpuClass } from "./config.js";
import { classMismatch, failure, provider as name } from "./errors.js";
import {
  createBody,
  createdId,
  execBody,
  execMode,
  parseExecution,
  parseOutput,
  parsePorts,
  parseSandbox,
  parseSandboxList,
  parseSnapshot,
  portsBody,
  refusal,
  sandboxInfo,
  setupFailure,
  stateOf,
  taggedExecution,
  workspaceSetup,
  type ExecBody,
  type Execution,
  type NativeSandbox,
} from "./wire.js";

export { resolveConfig, resolveCpuClass, cpuClasses } from "./config.js";

export type { CpuClass, QuietRobotConfig } from "./config.js";

export { CpuClassMismatch } from "./errors.js";

export { sizePresets } from "./wire.js";

export interface QuietRobotOptions {
  /** Defaults to QR_API_KEY; required on first use. */
  apiKey?: string;
  /** The API host. Defaults to QR_BASE_URL, then https://api.quietrobot.ai. */
  baseUrl?: string;
  /** `standard` or `performance`. Defaults to QR_CPU_CLASS, then `standard`. */
  cpuClass?: string;
  /** Template name or id. Default: `base`, which has git, node, npm and python3. */
  template?: string;
  /** Deadline for one control-plane request. Default: 60 s. */
  requestTimeoutMs?: number;
}

export type QuietRobotNative = NativeApi;

export type QuietRobotProvider = Provider<
  QuietRobotNative,
  "pause" | "snapshot" | "snapshot-delete" | "size"
> & {
  /** The class every sandbox is asked for, and must run on to be returned. */
  readonly cpuClass: CpuClass;
  /** Account-level calls: `provider.api.request("GET", "/sandboxes")`. */
  readonly api: QuietRobotNative;
};

const lifecycleTimeoutMs = 180_000;
const snapshotTimeoutMs = 600_000;
const pollMs = 250;
const outputWaitMs = 25_000;

// Large enough for any file the API writes (50 MB), with room for files made inside the sandbox.
const readLimit = 1024 * 1024 * 1024;

/** Waits `ms`; rejects at once when `signal` fires. */
function delay(ms: number, signal: AbortSignal | undefined) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);

    const done = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", done);
      resolve();
    }, ms);

    signal?.addEventListener("abort", done, { once: true });
  });
}

export function quietrobot(options: QuietRobotOptions = {}): QuietRobotProvider {
  const cpuClass = resolveCpuClass(options);
  const config = () => resolveConfig(options);
  const timeout = options.requestTimeoutMs ?? 60_000;
  const template = options.template ?? "base";

  const http = createHttpClient<"api">({
    provider: name,
    label: "Quiet Robot",
    defaultPlane: "api",
    timeoutMs: timeout,
    secrets: () => [options.apiKey, process.env.QR_API_KEY],
    credentialPatterns: [/qr_(?:live|test)_[A-Za-z0-9_-]+/g],
    authHint: "Set QR_API_KEY to a valid Quiet Robot API key.",
    mapError: (failed, request) => {
      if (failed.kind !== "status") return undefined;

      // A file read's 404 is a missing file; the sandbox's own 404 says not_found.
      if (
        failed.status === 404 &&
        request.operation.startsWith("GET /sandboxes/{id}/files") &&
        failed.body.code !== "not_found"
      )
        return "file_not_found";

      // A sandbox mid-transition (starting, pausing) refuses calls that need it running.
      if (failed.status === 409 && failed.body.code === "not_running") return "unavailable";

      return undefined;
    },
    planes: {
      api: {
        baseUrl: () => `${config().baseUrl}/api/v1`,
        auth: () => ({ authorization: `Bearer ${config().apiKey}` }),
        crossOriginRedirects: false,
      },
    },
  });

  const at = (id: string) => ({ params: { id }, sandboxId: id });

  const read = async (id: string) =>
    parseSandbox(await http.json({ method: "GET", path: "/sandboxes/{id}", ...at(id) }), id);

  /** Sends a command. A plain one answers when it ends, or after 90 s as `running`; a background one at once. */
  async function start(id: string, body: ExecBody, signal?: AbortSignal): Promise<Execution> {
    const execution = parseExecution(
      await http.json({
        method: "POST",
        path: "/sandboxes/{id}/exec",
        ...at(id),
        body,
        signal,
        timeoutMs: body.background === true ? timeout : body.timeoutMs + 60_000,
      }),
      id,
    );

    const refused = refusal(execution);

    if (refused) throw failure(refused, "unsupported", id);

    return execution;
  }

  /** Runs a plain command to completion, polling past the API's 90 s answer. */
  async function run(
    id: string,
    body: ExecBody,
    signal?: AbortSignal,
    onStarted?: (execution: string) => void,
  ): Promise<Execution> {
    let execution = await start(id, body, signal);

    onStarted?.(execution.id);

    for (let wait = 100; execution.status === "running"; wait = Math.min(wait * 1.5, 1000)) {
      await delay(wait, signal);
      execution = parseExecution(
        await http.json({
          method: "GET",
          path: "/executions/{execution}",
          params: { execution: execution.id },
          sandboxId: id,
          signal,
        }),
        id,
      );
    }

    return execution;
  }

  /** A short command for the adapter's own use (file metadata, the workspace link): its stdout. */
  async function guestRun(id: string, command: string) {
    const execution = await run(id, { cmd: command, cwd: "/", timeoutMs: timeout });

    if (execution.exitCode !== 0) throw failure("Guest operation failed", "provider", id);

    return execution.stdout;
  }

  /**
   * Kills a command whose caller gave up, best effort: by its execution ID, or when its answer never
   * came back, by the tag in its environment. A command the API had not registered yet runs until its
   * own timeoutMs.
   */
  async function kill(id: string, execution: string | undefined, tag: string) {
    try {
      const target =
        execution ??
        taggedExecution(
          (
            await http.cleanup({
              method: "GET",
              path: "/sandboxes/{id}/executions",
              ...at(id),
              query: { status: "running" },
            })
          ).json(),
          tag,
        );

      if (target)
        await http.cleanup({
          method: "POST",
          path: "/executions/{execution}/kill",
          params: { execution: target },
          sandboxId: id,
          body: { signal: "KILL" },
        });
    } catch {
      // The command's own timeoutMs still ends it.
    }
  }

  /** Follows a background command's output until it ends. */
  async function follow(id: string, execution: string, input: ExecInput): Promise<ExecResult> {
    let offsets = { out: 0, err: 0 };

    for (;;) {
      const chunk = parseOutput(
        await http.json({
          method: "GET",
          path: "/executions/{execution}/output",
          params: { execution },
          sandboxId: id,
          query: { ...offsets, wait: outputWaitMs },
          signal: input.signal,
          timeoutMs: outputWaitMs + timeout,
        }),
        id,
      );

      if (chunk.stdout) input.onChunk({ stream: "stdout", text: chunk.stdout });

      if (chunk.stderr) input.onChunk({ stream: "stderr", text: chunk.stderr });
      offsets = { out: chunk.out, err: chunk.err };

      if (chunk.done)
        return { exitCode: chunk.timedOut ? null : chunk.exitCode, timedOut: chunk.timedOut };
    }
  }

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    if (input.signal?.aborted) return { exitCode: null, timedOut: true };
    const tag = `SANDBOX_SDK_EXEC_${crypto.randomUUID().replaceAll("-", "")}`;
    const body = execBody(input, tag);
    let execution: string | undefined;

    try {
      if (execMode(input) === "background") {
        const started = await start(id, body, input.signal);
        execution = started.id;

        return await follow(id, started.id, input);
      }

      const done = await run(id, body, input.signal, (started) => {
        execution = started;
      });

      if (done.stdout) input.onChunk({ stream: "stdout", text: done.stdout });

      if (done.stderr) input.onChunk({ stream: "stderr", text: done.stderr });

      return { exitCode: done.timedOut ? null : done.exitCode, timedOut: done.timedOut };
    } catch (error) {
      if (!input.signal?.aborted) throw error;
      await kill(id, execution, tag);

      return { exitCode: null, timedOut: true };
    }
  }

  async function guest(id: string): Promise<Guest> {
    return {
      name,
      raw: (command) => guestRun(id, command),
      upload: async (path, bytes) => {
        await http.request({
          method: "PUT",
          path: "/sandboxes/{id}/files",
          ...at(id),
          query: { path },
          body: bytes,
          headers: { "content-type": "application/octet-stream" },
        });
      },
      read: async (path, range) => {
        if (range) {
          const text = await guestRun(
            id,
            python(
              "import sys,base64; f=open(sys.argv[1],'rb'); f.seek(int(sys.argv[2])); print(base64.b64encode(f.read(int(sys.argv[3]))).decode())",
              path,
              String(range.offset),
              String(range.length),
            ),
          );

          return new Uint8Array(Buffer.from(text.trim(), "base64"));
        }

        return (
          await http.request({
            method: "GET",
            path: "/sandboxes/{id}/files",
            ...at(id),
            query: { path },
            maxBytes: readLimit,
          })
        ).body;
      },
    };
  }

  async function safe<T>(id: string | undefined, action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof SandboxError) throw error;
      throw failure(`Quiet Robot request failed: ${String(error)}`.slice(0, 300), "provider", id);
    }
  }

  /** Throws when a running sandbox is on another class than the adapter asks for. */
  function checkClass(sandbox: NativeSandbox) {
    const mismatch = classMismatch(cpuClass, sandbox.cpuClass, sandbox.id);

    if (mismatch) throw mismatch;
  }

  async function destroy(id: string) {
    try {
      await http.request({
        method: "DELETE",
        path: "/sandboxes/{id}",
        ...at(id),
        timeoutMs: lifecycleTimeoutMs,
      });
    } catch (error) {
      // Deleting is idempotent: a sandbox that is already gone is done.
      if (httpStatus(error)?.status !== 404) throw error;
    }
  }

  /** Reads a create answer. One that cannot be read but names a sandbox is deleted, not left billing. */
  async function parseCreated(raw: JsonValue | undefined) {
    try {
      return parseSandbox(raw);
    } catch (error) {
      const id = createdId(raw);

      if (id) await destroy(id).catch(() => {});
      throw error;
    }
  }

  async function list(labels: Record<string, string>): Promise<SandboxInfo[]> {
    // The newest 500, the most one call returns; the API has no cursor or metadata filter.
    const sandboxes = parseSandboxList(
      await http.json({ method: "GET", path: "/sandboxes", query: { limit: 500 } }),
    );

    return (
      sandboxes
        // `stopped` and `error` are ended sandboxes the API keeps readable.
        .filter((s) => stateOf(s.status) !== "stopped" && s.metadata["sandbox-sdk"] === "1")
        .map(sandboxInfo)
        .filter((info) => Object.entries(labels).every(([k, v]) => info.labels[k] === v))
    );
  }

  async function connect(id: string): Promise<SandboxInfo> {
    const sandbox = await read(id);

    if (sandbox.status === "running") checkClass(sandbox);

    return sandboxInfo(sandbox);
  }

  const provider: QuietRobotProvider = {
    name,
    cpuClass,
    keyMode: "best-effort",
    capabilities: new Set(["pause", "snapshot", "snapshot-delete", "size"]),
    api: createNativeApi({ http, placeholder: "id" }),
    create: (input) =>
      safe(undefined, async () => {
        const body = createBody(input, { template, cpuClass });

        if (input.signal?.aborted) throw failure("Creation aborted", "aborted");
        // Read credentials first: a missing key allocated nothing, so it is not an unknown outcome.
        config();
        let raw: JsonValue | undefined;

        try {
          // The caller's signal is checked after the answer: aborting mid-request would leave a
          // sandbox nobody deletes.
          raw = await http.json({
            method: "POST",
            path: "/sandboxes",
            body,
            timeoutMs: lifecycleTimeoutMs,
            detail: "message",
          });
        } catch (error) {
          if (
            error instanceof SandboxError &&
            ["timeout", "unavailable", "aborted", "outcome_unknown"].includes(error.code)
          )
            throw failure(
              "Creation outcome unknown; inspect SDK-labelled sandboxes before retrying",
              "outcome_unknown",
            );
          throw error;
        }

        const created = await parseCreated(raw);

        try {
          if (input.signal?.aborted) throw failure("Creation aborted", "aborted", created.id);

          if (created.status !== "running")
            throw failure(`Sandbox started in status ${created.status}`, "provider", created.id);
          checkClass(created);
          const setup = setupFailure(raw);

          if (setup) throw failure(`Sandbox unusable: ${setup}`, "provider", created.id);

          return {
            id: created.id,
            key: input.key,
            labels: { ...input.labels },
            createdAt: created.createdAt,
            state: "running",
          };
        } catch (error) {
          await destroy(created.id).catch(() => {});
          throw error;
        }
      }),
    list: (labels) => safe(undefined, () => list(labels)),
    async find(key) {
      const found = (await provider.list({})).find((info) => info.key === key);

      return found ? provider.connect(found.id) : undefined;
    },
    connect: (id) => safe(id, () => connect(id)),
    destroy: (id) => safe(id, () => destroy(id)),
    exec: (id, input) => safe(id, () => exec(id, input)),
    files: files(guest, safe),
    previewUrl: (id, port) =>
      safe(id, async (): Promise<Preview> => {
        if (!Number.isInteger(port) || port < 1 || port > 65535)
          throw failure("Preview ports must be integers from 1 to 65535", "invalid_argument", id);

        const listed = parsePorts(
          await http.json({ method: "GET", path: "/sandboxes/{id}/ports", ...at(id) }),
        );

        let entry = listed.find((p) => p.port === port && p.url);

        if (!entry)
          entry = parsePorts(
            await http.json({
              method: "PUT",
              path: "/sandboxes/{id}/ports",
              ...at(id),
              body: portsBody(listed, port),
            }),
          ).find((p) => p.port === port);

        if (!entry?.url) throw failure("Quiet Robot returned no preview URL", "provider", id);

        return entry.token
          ? { url: entry.url, headers: { "X-QR-Preview-Token": entry.token } }
          : { url: entry.url };
      }),
    pause: (id) =>
      safe(id, async () => {
        const deadline = createDeadline(lifecycleTimeoutMs);

        let sandbox = parseSandbox(
          await http.json({ method: "POST", path: "/sandboxes/{id}/pause", ...at(id), deadline }),
          id,
        );

        // A saved sandbox keeps its files first (pausing), then pauses.
        while (sandbox.status === "pausing") {
          await sleep(pollMs, deadline, name);
          sandbox = parseSandbox(
            await http.json({ method: "GET", path: "/sandboxes/{id}", ...at(id), deadline }),
            id,
          );
        }

        if (sandbox.status !== "paused")
          throw failure(`Sandbox did not pause: its status is ${sandbox.status}`, "provider", id);
      }),
    resume: (id) =>
      safe(id, async () => {
        const sandbox = parseSandbox(
          await http.json({
            method: "POST",
            path: "/sandboxes/{id}/resume",
            ...at(id),
            timeoutMs: lifecycleTimeoutMs,
          }),
          id,
        );

        if (sandbox.status !== "running")
          throw failure(`Sandbox did not resume: its status is ${sandbox.status}`, "provider", id);
        // A cold wake is a new VM, which may land on another class.
        checkClass(sandbox);

        // A cold wake keeps only the home folder, so the /workspace link is made again.
        if (sandbox.resumedFrom === "cold") await guestRun(id, workspaceSetup);
      }),
    snapshot: (id, snapshotOptions) =>
      safe(id, async () => {
        if (snapshotOptions?.expiresInMs)
          throw failure(
            "Quiet Robot keeps snapshots until they are deleted; omit expiresInMs",
            "unsupported",
            id,
          );
        const snapshotName = `sbxsdk-${crypto.randomUUID()}`;
        const deadline = createDeadline(snapshotTimeoutMs);
        let snapshot: JsonValue | undefined;

        try {
          snapshot = await http.json({
            method: "POST",
            path: "/sandboxes/{id}/snapshots",
            ...at(id),
            body: { name: snapshotName },
            deadline,
          });
        } catch (error) {
          if (
            error instanceof SandboxError &&
            ["timeout", "unavailable", "aborted", "outcome_unknown"].includes(error.code)
          )
            throw failure(
              `Snapshot outcome unknown; recover snapshot named ${snapshotName} from source ${id}`,
              "outcome_unknown",
              id,
            );
          throw error;
        }

        for (;;) {
          const parsed = parseSnapshot(snapshot, id);

          if (parsed.status === "ready") return { id: parsed.id };
          await sleep(pollMs, deadline, name);
          snapshot = await http.json({
            method: "GET",
            path: "/snapshots/{snapshot}",
            params: { snapshot: parsed.id },
            sandboxId: id,
            deadline,
          });
        }
      }),
    deleteSnapshot: (snapshotId) =>
      safe(undefined, async () => {
        try {
          await http.request({
            method: "DELETE",
            path: "/snapshots/{snapshot}",
            params: { snapshot: snapshotId },
          });

          return true;
        } catch (error) {
          if (httpStatus(error)?.status === 404) return false;
          throw error;
        }
      }),
    native: (id) => createNativeApi({ http, placeholder: "id", sandboxId: id }),
  };

  return provider;
}
