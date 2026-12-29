import { createHash } from "node:crypto";
import { mkdir, open, readFile, stat, type FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { SandboxError, invalid } from "./errors.js";
import type { FileOperation, SandboxEvent, SandboxEventBase } from "./events.js";
import type { ErrorCode } from "./errors.js";
import { isJsonObject, type JsonValue } from "./shared/json.js";
import { isBoolean, isNumber, isString } from "./shared/narrow.js";

type ReplayEventBase = Pick<SandboxEventBase, "timestamp" | "durationMs" | "outcome" | "errorCode">;

/**
 * What a recording keeps of a {@link SandboxEvent}: what happened, when and how it ended. Commands, output,
 * paths, names, keys, IDs and error messages are never recorded, because any of them can hold a secret.
 */
export type ReplayEvent = ReplayEventBase &
  (
    | { readonly type: "sandbox.create"; readonly created?: boolean }
    | {
        readonly type: "sandbox.run";
        readonly ok?: boolean;
        readonly exitCode?: number | null;
        readonly timedOut?: boolean;
        readonly truncated?: boolean;
      }
    | { readonly type: "sandbox.start"; readonly ready?: boolean }
    | { readonly type: "sandbox.file"; readonly operation: FileOperation }
    | { readonly type: "sandbox.preview"; readonly port: number }
    | {
        readonly type:
          | "sandbox.connect"
          | "sandbox.pause"
          | "sandbox.resume"
          | "sandbox.snapshot"
          | "sandbox.close"
          | "sandbox.destroy";
      }
  );

/** One recorded event. `seq` starts at 1 and follows the order operations finished in. */
export interface Frame {
  readonly seq: number;
  readonly event: ReplayEvent;
}

export interface RecorderOptions {
  /** Record to this file, which must not exist yet. */
  file: string;
}

/**
 * Create it before the sandbox and pass `onEvent` to `createSandbox`, so creation is the first frame.
 * Close it after the sandbox: later events are not recorded.
 */
export interface Recorder {
  onEvent(event: SandboxEvent): void;
  /** Resolves once every event so far is on disk. Throws if any event could not be recorded. */
  flush(): Promise<void>;
  /** Flush and mark the recording complete. */
  close(): Promise<void>;
}

export interface Replay {
  frames: Frame[];
  /** `interrupted` when the recorder never closed. The frames before that point are intact. */
  ending: "complete" | "interrupted";
}

const header = JSON.stringify({ format: "sandbox-sdk/replay", version: 1 });
const maxFileBytes = 67_108_864;

const errorCodes = {
  auth: true,
  not_found: true,
  quota: true,
  unavailable: true,
  unsupported: true,
  timeout: true,
  aborted: true,
  outcome_unknown: true,
  process_exited: true,
  port_not_ready: true,
  edit_not_found: true,
  edit_not_unique: true,
  file_not_found: true,
  invalid_argument: true,
  provider: true,
} satisfies Record<ErrorCode, true>;

const fileOperations = {
  read: true,
  write: true,
  append: true,
  edit: true,
  copy: true,
  move: true,
  chmod: true,
  list: true,
  stat: true,
  exists: true,
  remove: true,
  upload: true,
  download: true,
  search: true,
  mark: true,
  changes: true,
} satisfies Record<FileOperation, true>;

const isErrorCode = (value: JsonValue): value is ErrorCode =>
  isString(value) && Object.hasOwn(errorCodes, value);

const isFileOperation = (value: JsonValue | undefined): value is FileOperation =>
  isString(value) && Object.hasOwn(fileOperations, value);

const isFlag = (value: JsonValue | undefined): value is boolean | undefined =>
  value === undefined || isBoolean(value);

const isInteger = (value: JsonValue | undefined): value is number =>
  isNumber(value) && Number.isInteger(value);

/** Unparsed event fields, from a caller or a file. */
type EventFields = {
  readonly [Name in
    | "type"
    | "timestamp"
    | "durationMs"
    | "outcome"
    | "errorCode"
    | "created"
    | "ok"
    | "exitCode"
    | "timedOut"
    | "truncated"
    | "ready"
    | "operation"
    | "port"]?: JsonValue;
};

/** Copies the fields a recording may hold and drops the rest. Undefined when one of them is invalid. */
function toReplayEvent(fields: EventFields): ReplayEvent | undefined {
  const { type, timestamp, durationMs, outcome, errorCode } = fields;

  if (!isNumber(timestamp) || Number.isNaN(new Date(timestamp).getTime())) return undefined;

  if (!isNumber(durationMs) || !Number.isFinite(durationMs)) return undefined;

  if (outcome !== "ok" && outcome !== "error") return undefined;

  if (errorCode !== undefined && !isErrorCode(errorCode)) return undefined;
  const base: ReplayEventBase = { timestamp, durationMs, outcome, errorCode };

  switch (type) {
    case "sandbox.create": {
      const { created } = fields;

      return isFlag(created) ? { type, ...base, created } : undefined;
    }

    case "sandbox.run": {
      const { ok, exitCode, timedOut, truncated } = fields;

      if (!isFlag(ok) || !isFlag(timedOut) || !isFlag(truncated)) return undefined;

      if (exitCode !== undefined && exitCode !== null && !isInteger(exitCode)) return undefined;

      return { type, ...base, ok, exitCode, timedOut, truncated };
    }

    case "sandbox.start": {
      const { ready } = fields;

      return isFlag(ready) ? { type, ...base, ready } : undefined;
    }

    case "sandbox.file": {
      const { operation } = fields;

      return isFileOperation(operation) ? { type, ...base, operation } : undefined;
    }

    case "sandbox.preview": {
      const { port } = fields;

      return isInteger(port) || (outcome === "error" && isNumber(port) && Number.isFinite(port))
        ? { type, ...base, port }
        : undefined;
    }

    case "sandbox.connect":
    case "sandbox.pause":
    case "sandbox.resume":
    case "sandbox.snapshot":
    case "sandbox.close":
    case "sandbox.destroy":
      return { type, ...base };
    default:
      return undefined;
  }
}

/** Each line's hash covers the one before it, so an edited, missing or reordered line breaks the chain. */
const chain = (previous: string, json: string) =>
  createHash("sha256").update(`${previous}\n${json}`).digest("hex");

export function createRecorder(options: RecorderOptions): Recorder {
  if (!options.file) invalid("createRecorder needs a file");
  const file = resolve(options.file);
  let seq = 0;
  let hash = "";
  let bytes = 0;
  let pending = "";
  let handle: FileHandle | undefined;
  let writing: Promise<void> | undefined;
  let failure: { error: unknown } | undefined;
  let closing: Promise<void> | undefined;

  function append(json: string) {
    hash = chain(hash, json);
    const line = `${hash} ${json}\n`;
    bytes += Buffer.byteLength(line);

    // Refuse what openReplay would refuse, and keep the end marker's place.
    if (bytes > maxFileBytes - 1_024)
      failure ??= {
        error: new SandboxError("Recording is full at 64 MiB. Later events were not recorded.", {
          code: "invalid_argument",
          hint: "Start a new recorder with another file.",
        }),
      };

    if (!failure) pending += line;
  }

  async function drain() {
    try {
      if (!handle) {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        handle = await open(file, "wx", 0o600);
      }

      while (pending) {
        const batch = pending;
        pending = "";
        await handle.writeFile(batch);
      }
    } catch (error) {
      failure ??= { error };
      pending = "";
    }
  }

  // One drain at a time keeps the lines in order. A drain that starts late still sees everything pending.
  const write = (): Promise<void> => (writing = (writing ?? Promise.resolve()).then(drain, drain));

  async function flush() {
    await write();

    if (!failure) await handle?.sync();

    if (failure)
      throw new SandboxError(
        `Recording failed. Events are missing from ${file}, and the file is not a complete session.`,
        {
          code: failure.error instanceof SandboxError ? failure.error.code : "provider",
          hint: "The file must not exist yet, and its directory must be writable.",
          cause: failure.error,
        },
      );
  }

  append(header);
  void write();

  return {
    onEvent(event) {
      if (closing) return;
      const { errorCode } = event;

      const kept = toReplayEvent({
        ...event,
        // A provider written in JavaScript can report any text here.
        errorCode: errorCode === undefined || isErrorCode(errorCode) ? errorCode : "provider",
      });

      if (kept) append(JSON.stringify({ seq: ++seq, event: kept } satisfies Frame));
      else
        failure ??= {
          error: new SandboxError("The recorder was given an event it does not know.", {
            code: "invalid_argument",
          }),
        };
      void write();
    },
    flush: () => closing ?? flush(),
    close: () =>
      (closing ??= (async () => {
        append(JSON.stringify({ end: seq }));

        try {
          await flush();
        } finally {
          await handle?.close();
        }
      })()),
  };
}

const corrupt = (line: number) =>
  new SandboxError(`Recording is damaged at line ${line}. It cannot be replayed.`, {
    code: "invalid_argument",
    hint: "Use another recording. Only an unfinished last line is tolerated.",
  });

/** Read a recording. This only parses the file: it never contacts a provider or runs a command. */
export async function openReplay(file: string): Promise<Replay> {
  if ((await stat(file)).size > maxFileBytes) invalid("Recording is larger than 64 MiB");
  const lines = (await readFile(file, "utf8")).split("\n");
  // After a complete last line this is empty. Otherwise it is a write that was cut short.
  lines.pop();
  const frames: Frame[] = [];
  let hash = "";
  let ending: Replay["ending"] = "interrupted";

  for (const [index, line] of lines.entries()) {
    const number = index + 1;
    const json = line.slice(65);
    hash = chain(hash, json);

    if (line.slice(0, 65) !== `${hash} ` || ending === "complete") throw corrupt(number);

    if (index === 0) {
      if (json !== header) invalid("Recording has a format this SDK version does not know");
      continue;
    }

    let value: JsonValue;

    try {
      value = JSON.parse(json);
    } catch {
      throw corrupt(number);
    }

    if (!isJsonObject(value)) throw corrupt(number);

    if ("end" in value) {
      if (value.end !== frames.length) throw corrupt(number);
      ending = "complete";
      continue;
    }

    const event = isJsonObject(value.event) ? toReplayEvent(value.event) : undefined;
    const seq = frames.length + 1;

    if (!event || value.seq !== seq) throw corrupt(number);
    frames.push({ seq, event });
  }

  if (!lines.length) invalid("Not a Sandbox SDK recording");

  return { frames, ending };
}
