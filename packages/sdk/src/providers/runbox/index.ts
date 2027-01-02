import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { SandboxError, type ErrorCode } from "../../errors.js";
import { createHttpClient, httpStatus, type Fetch } from "../../http.js";
import type { ExecInput, ExecResult, FileInfo, Provider, SandboxInfo } from "../../provider.js";
import { isJsonObject, type JsonValue } from "../../shared/json.js";
import { isNumber, isString, isBoolean } from "../../shared/narrow.js";
import { quote } from "../../shared/shell.js";
import { ndjson } from "../../streams.js";

export interface RunboxOptions {
  /** HTTPS origin of the Runbox service. Local development can use loopback HTTP. */
  baseUrl?: string;
  /** Group runner token. Defaults to RUNBOX_TOKEN. */
  token?: string;
  group?: string;
  namespace?: string;
  fetch?: Fetch;
}

export interface RunboxWorkspace {
  identity: string;
  group: string;
  namespace: string;
}

export type RunboxProvider = Provider<RunboxWorkspace, never>;

const name = "runbox";
const marks = "/tmp/.sandbox-sdk/marks/";
const runs = "/tmp/.sandbox-sdk/runs";

const invalid = (code: ErrorCode, message: string) =>
  new SandboxError(message, { provider: name, code });

function relative(path: string): string {
  if (path === "/workspace") return "";

  if (
    !path.startsWith("/workspace/") ||
    path
      .slice(11)
      .split("/")
      .some((part) => !part || part === "." || part === ".." || /[\\\0]/.test(part))
  )
    throw invalid("invalid_argument", "Runbox paths must be inside /workspace.");

  return path.slice(11);
}

function origin(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : undefined;

  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  ) {
    throw invalid("invalid_argument", "Set RUNBOX_URL to an HTTPS origin or loopback HTTP.");
  }

  return url.origin;
}

function command(input: ExecInput): string {
  const cwd = relative(input.cwd);
  const lines = cwd ? ["cd -- " + quote(cwd) + " || exit 1"] : [];

  if (input.stdin === undefined) lines.push(input.command);
  else {
    if (input.stdin.includes("\0"))
      throw invalid("unsupported", "Runbox shell stdin cannot contain NUL.");
    lines.push("printf %s " + quote(input.stdin) + " | sh -c " + quote(input.command));
  }

  return lines.join("\n");
}

function exit(value: JsonValue | undefined): ExecResult {
  if (!isJsonObject(value) || !isNumber(value.exit_code))
    throw invalid("provider", "Missing Runbox exit status.");

  if (value.output_truncated)
    throw invalid(
      "provider",
      "Runbox truncated the command output. Reduce output or adjust the group limit.",
    );
  const timedOut = value.timed_out === true;

  return { exitCode: timedOut ? null : value.exit_code, timedOut };
}

/** One disposable Runbox identity per sandbox. Handles and keys belong to this provider instance. */
export function runbox(options: RunboxOptions = {}): RunboxProvider {
  const baseUrl = origin(options.baseUrl ?? process.env.RUNBOX_URL ?? "http://127.0.0.1:8099");
  const token = options.token ?? process.env.RUNBOX_TOKEN;

  if (!token?.trim()) throw invalid("auth", "Set RUNBOX_TOKEN to a Runbox group runner token.");
  const group = options.group ?? process.env.RUNBOX_GROUP ?? "default";
  const namespace = options.namespace ?? "sandbox-sdk";

  const prefix = "sdk-" + randomUUID().slice(0, 12) + "-";

  const live = new Map<
    string,
    {
      info: SandboxInfo;
      env: Record<string, string>;
      activity: Set<string>;
      marks: Map<string, Uint8Array>;
    }
  >();

  function owned(id: string) {
    const handle = live.get(id);

    if (!handle) throw invalid("not_found", "Unknown Runbox workspace in this provider instance.");

    return handle;
  }

  const api = createHttpClient({
    provider: name,
    label: "Runbox",
    defaultPlane: "api",
    fetch: options.fetch,
    retries: 0,
    planes: {
      api: {
        baseUrl,
        auth: ({ sandboxId }) => ({
          Authorization: "Bearer " + token,
          "X-Runbox-Group": group,
          "X-Runbox-Namespace": namespace,
          "X-Runbox-Identity": sandboxId ?? "",
        }),
      },
    },
    secrets: () => [token],
    mapError(failure, request) {
      if (
        failure.kind === "status" &&
        failure.status === 404 &&
        (request.operation === "GET /v1/path" || request.operation === "GET /v1/list")
      )
        return "file_not_found";

      return undefined;
    },
  });

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    const handle = owned(id);

    const request = {
      method: "POST" as const,
      sandboxId: id,
      signal: input.signal,
      timeoutMs: input.timeoutMs + 5000,
      detail: "status" as const,
      body: {
        command: command(input),
        timeout_seconds: Math.ceil(input.timeoutMs / 1000),
        skip_outputs: true,
        secrets: { ...handle.env, ...input.env },
      },
    };

    // /tmp is shared by multiple workspace UIDs. Keep the core's activity
    // records next to the handles instead of writing to a global directory.
    if (input.activityPath) handle.activity.add(input.activityPath);

    try {
      if (!input.streaming) {
        const value = await api.json({ ...request, path: "/v1/exec" });

        if (!isJsonObject(value) || !isString(value.stdout))
          throw invalid("provider", "Missing Runbox command output.");

        if (value.stdout) input.onChunk({ stream: "stdout", text: value.stdout });

        return exit(value);
      }

      const response = await api.stream({ ...request, path: "/v1/exec/stream" });

      if (!response.body) throw invalid("provider", "Missing Runbox command stream.");

      for await (const event of ndjson(response.body, {
        provider: name,
        sandboxId: id,
        signal: input.signal,
      })) {
        if (!isJsonObject(event) || !isString(event.type)) break;

        if (event.type === "exit") return exit(event.result);

        if (
          (event.type !== "output" && event.type !== "stdout" && event.type !== "stderr") ||
          !isString(event.data)
        )
          break;
        input.onChunk({ stream: event.type === "stderr" ? "stderr" : "stdout", text: event.data });
      }

      throw invalid("outcome_unknown", "Runbox stream ended without an exit status.");
    } catch (error) {
      if (input.signal?.aborted && error instanceof SandboxError && error.code === "aborted")
        return { exitCode: null, timedOut: true };

      throw error;
    } finally {
      if (input.activityPath) handle.activity.delete(input.activityPath);
    }
  }

  async function shell(id: string, script: string): Promise<void> {
    const result = await exec(id, {
      command: script,
      cwd: "/workspace",
      env: {},
      timeoutMs: 30000,
      onChunk() {},
    });

    if (result.exitCode !== 0) throw invalid("provider", "Runbox file operation failed.");
  }

  async function chmod(id: string, path: string, mode: number) {
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777)
      throw invalid("invalid_argument", "Invalid file mode.");
    await shell(id, "chmod 0" + mode.toString(8).padStart(4, "0") + " -- " + quote(relative(path)));
  }

  async function list(id: string, path: string): Promise<FileInfo[]> {
    const handle = owned(id);

    if (path === runs)
      return Array.from(handle.activity, (active) => ({
        path: active,
        type: "file",
        size: 0,
        modifiedAt: Date.now(),
      }));

    const value = await api
      .json({
        method: "GET",
        path: "/v1/list",
        sandboxId: id,
        query: { path: relative(path) || undefined },
        detail: "status",
      })
      .catch((error: Error) => {
        // A lazy identity has no directory until its first command or write.
        if (
          path === "/workspace" &&
          error instanceof SandboxError &&
          error.code === "file_not_found"
        )
          return { entries: [] };

        throw error;
      });

    if (!isJsonObject(value) || !Array.isArray(value.entries))
      throw invalid("provider", "Invalid Runbox directory listing.");

    return value.entries.map((item) => {
      if (
        !isJsonObject(item) ||
        !isString(item.name) ||
        item.name.includes("/") ||
        !isNumber(item.size) ||
        !isString(item.modified) ||
        !isBoolean(item.is_dir)
      )
        throw invalid("provider", "Invalid Runbox directory entry.");
      const entry = path + "/" + item.name;
      relative(entry);

      return {
        path: entry,
        type: item.is_link ? "symlink" : item.is_dir ? "directory" : "file",
        size: item.size,
        modifiedAt: Date.parse(item.modified),
      };
    });
  }

  return {
    name,
    keyMode: "best-effort",
    processMode: "unsupported",
    inlineActivity: true,
    capabilities: new Set<never>(),
    async create(input) {
      // Ports are hints, as on agentOS. Runbox never exposes a preview URL.
      input.signal?.throwIfAborted();

      if (
        input.size ||
        input.from ||
        input.network ||
        input.idleTimeoutMs !== undefined ||
        input.timeoutMs !== undefined ||
        input.secretNames?.length
      )
        throw invalid(
          "unsupported",
          "Runbox uses the group's installed image, resources and network policy. Lifetime settings and persistent secrets are unavailable.",
        );
      const id = prefix + randomUUID();

      const info: SandboxInfo = {
        id,
        key: input.key,
        labels: { ...input.labels },
        state: "running",
        createdAt: Date.now(),
      };

      live.set(id, { info, env: { ...input.env }, activity: new Set(), marks: new Map() });

      return info;
    },
    async find(key) {
      return Array.from(live.values()).find(({ info }) => info.key === key)?.info;
    },
    async connect(id) {
      return owned(id).info;
    },
    async list(labels) {
      return Array.from(live.values(), ({ info }) => info).filter((info) =>
        Object.entries(labels).every(([k, v]) => info.labels[k] === v),
      );
    },
    async destroy(id) {
      if (!live.has(id) && id.startsWith(prefix)) return;
      owned(id);

      // A stopped watch may still be releasing its last request. Only retry
      // an explicit busy refusal, never an ambiguous transport failure.
      for (let attempt = 0; ; attempt++) {
        try {
          await api.request({
            method: "DELETE",
            path: "/v1/workspace",
            sandboxId: id,
            detail: "status",
          });
          live.delete(id);

          return;
        } catch (error) {
          const status = httpStatus(error);

          if (status?.status !== 409 || status.code !== "busy" || attempt >= 4) throw error;
          await delay(50 * 2 ** attempt);
        }
      }
    },
    native(id) {
      owned(id);

      return { identity: id, group, namespace };
    },
    exec,
    files: {
      transfer: "files",
      checkpoints: "files",
      writeCreatesParents: true,
      writeSupportsMode: true,
      list,
      async stat(id, path) {
        const handle = owned(id);

        if (path.startsWith(marks)) {
          const data = handle.marks.get(path);

          if (!data) throw invalid("file_not_found", "Runbox checkpoint not found.");

          return { path, type: "file", size: data.length, modifiedAt: handle.info.createdAt };
        }

        if (!relative(path))
          return { path, type: "directory", size: 0, modifiedAt: handle.info.createdAt };
        const parent = path.slice(0, path.lastIndexOf("/"));
        const found = (await list(id, parent)).find((item) => item.path === path);

        if (!found) throw invalid("file_not_found", "Runbox file not found.");

        return found;
      },
      async read(id, path) {
        const handle = owned(id);

        if (path.startsWith(marks)) {
          const mark = handle.marks.get(path);

          if (!mark) throw invalid("file_not_found", "Runbox checkpoint not found.");

          return mark.slice();
        }

        return (
          await api.request({
            method: "GET",
            path: "/v1/path",
            sandboxId: id,
            query: { path: relative(path) },
            detail: "status",
          })
        ).body;
      },
      async write(id, path, data, options) {
        const handle = owned(id);

        if (path.startsWith(marks)) {
          handle.marks.set(path, data.slice());

          return;
        }

        await api.request({
          method: "PUT",
          path: "/v1/path",
          sandboxId: id,
          query: { path: relative(path) },
          body: data,
          headers: { "Content-Type": "application/octet-stream" },
          detail: "status",
        });

        if (options?.mode !== undefined) await chmod(id, path, options.mode);
      },
      async mkdir(id, path) {
        owned(id);
        const dir = relative(path);

        if (dir) await shell(id, "mkdir -p -- " + quote(dir));
      },
      async remove(id, path, { recursive }) {
        const dest = relative(path);

        if (!dest) throw invalid("invalid_argument", "Cannot remove the Runbox workspace root.");
        await shell(id, (recursive ? "rm -rf -- " : "rm -f -- ") + quote(dest));
      },
      chmod,
    },
    async previewUrl() {
      throw invalid("unsupported", "Runbox does not publish preview ports.");
    },
  };
}
