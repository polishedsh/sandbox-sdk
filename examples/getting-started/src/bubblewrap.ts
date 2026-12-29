// A custom provider that runs real commands on Linux with rootless bubblewrap, without Docker or an
// account. Needs /usr/bin/bwrap and /usr/bin/python3.
//
//   const box = await createSandbox(bubblewrap(), { network: "none" });
//
// This is an example for trusted code, not a security boundary: commands share the host kernel, can
// read the host's /usr, and have no CPU, memory or disk limits.
//
// Every command gets its own bwrap, so its own PID and network namespaces. Files in /workspace and
// /tmp persist between commands. Background children do not: use `box.start` for those, with
// `ready: { log }`, since one command cannot reach another's ports.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { SandboxError } from "@opencoredev/sandbox-sdk/provider";
import type {
  CreateInput,
  ErrorCode,
  ExecInput,
  FileInfo,
  OutputChunk,
  Provider,
  SandboxInfo,
} from "@opencoredev/sandbox-sdk/provider";

export interface BubblewrapNative {
  readonly id: string;
  /** Private host directory behind /workspace and /tmp. `destroy()` deletes it. */
  readonly hostDirectory: string;
}

export type BubblewrapProvider = Provider<BubblewrapNative, "network-policy">;

interface Command {
  /** Host PID of the namespace's init. Rejects when bwrap could not start. */
  readonly ready: Promise<number>;
  /** The exit code, once every process in the namespace is gone. */
  readonly done: Promise<number>;
  /** SIGTERM to the command's process group. */
  terminate(): void;
  /** SIGKILL to the namespace's init, which takes every process in it along. */
  kill(): void;
}

interface Box {
  readonly info: SandboxInfo;
  readonly root: string;
  readonly env: Record<string, string>;
  readonly commands: Set<Command>;
  /** Background processes by the PID the SDK recorded for them. */
  readonly processes: Map<number, Command>;
  destroying?: Promise<void>;
}

interface LaunchInput {
  argv: readonly string[];
  env: Record<string, string>;
  stdin?: string | Uint8Array;
  onData(stream: OutputChunk["stream"], bytes: Buffer): void;
}

const baseEnv = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", LANG: "C.UTF-8" };

/** Linux refuses a single argument of 128 KiB or more. */
const maxArgumentBytes = 131_071;

const fileTimeoutMs = 60_000;

/** How the SDK stops a process whose native hook belongs to another handle. */
const groupSignal = /^kill -(TERM|KILL) -(\d+) \|\| true$/;

const fail = (message: string, code: ErrorCode, cause?: unknown) =>
  new SandboxError(message, { code, provider: "bubblewrap", cause });

/**
 * One file operation, run inside the sandbox. It opens each path component without following links,
 * so a symlink the sandbox planted is refused rather than resolved. Exits 44 for a missing path, 45
 * for a refused one and 46 for any other failure.
 */
const fileProgram = `
import os, shutil, stat, sys
op, path, *rest = sys.argv[1:]
names = path.split("/")[1:]
out = sys.stdout.buffer
os.umask(0o022)

class Refused(Exception): pass

def is_link(name, fd):
    try: return stat.S_ISLNK(os.lstat(name, dir_fd=fd).st_mode)
    except FileNotFoundError: return False

def walk(parts, create=False):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open("/", flags)
    for name in parts:
        if is_link(name, fd): raise Refused("symlink in path")
        if create:
            try: os.mkdir(name, dir_fd=fd)
            except FileExistsError: pass
        fd = os.open(name, flags, dir_fd=fd)
    return fd

def regular(flags):
    parent = walk(names[:-1])
    if is_link(names[-1], parent): raise Refused("symlink")
    fd = os.open(names[-1], flags | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    if not stat.S_ISREG(os.fstat(fd).st_mode): raise OSError("not a regular file")
    return fd

def describe(name, fd, shown):
    s = os.lstat(name, dir_fd=fd)
    kind = "symlink" if stat.S_ISLNK(s.st_mode) else "directory" if stat.S_ISDIR(s.st_mode) else "file"
    head = "%s %d %r %d " % (kind, s.st_size, s.st_mtime_ns / 1e6, stat.S_IMODE(s.st_mode))
    out.write(head.encode() + os.fsencode(shown) + b"\\0")

def read():
    with open(regular(os.O_RDONLY), "rb") as file:
        if rest:
            file.seek(int(rest[0]))
            out.write(file.read(int(rest[1])))
        else: shutil.copyfileobj(file, out)

def write():
    parent = walk(names[:-1], True)
    name = names[-1]
    mode = 0o644
    try:
        old = os.lstat(name, dir_fd=parent)
        if stat.S_ISLNK(old.st_mode): raise Refused("symlink")
        if not stat.S_ISREG(old.st_mode): raise OSError("not a regular file")
        mode = stat.S_IMODE(old.st_mode)
    except FileNotFoundError: pass
    if rest[1]: mode = int(rest[1], 8)
    # Renamed into place, so a concurrent reader never sees half a file.
    fd = os.open(rest[0], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=parent)
    try:
        with open(fd, "wb") as file:
            shutil.copyfileobj(sys.stdin.buffer, file)
            file.flush()
            os.fchmod(fd, mode)
        os.rename(rest[0], name, src_dir_fd=parent, dst_dir_fd=parent)
    except BaseException:
        os.unlink(rest[0], dir_fd=parent)
        raise

def list_():
    fd = walk(names)
    for name in sorted(os.listdir(fd), key=os.fsencode):
        try: describe(name, fd, path + "/" + name)
        except FileNotFoundError: pass

def remove():
    if len(names) < 2: raise Refused("sandbox root")
    parent = walk(names[:-1])
    name = names[-1]
    if not stat.S_ISDIR(os.lstat(name, dir_fd=parent).st_mode): os.unlink(name, dir_fd=parent)
    elif rest[0] == "true":
        os.fchdir(parent)
        shutil.rmtree(name)
    else: raise OSError("is a directory; pass recursive: true")

def chmod():
    parent = walk(names[:-1])
    if is_link(names[-1], parent): raise Refused("symlink")
    os.chmod(names[-1], int(rest[0], 8), dir_fd=parent)

try:
    {
        "read": read, "write": write, "list": list_, "remove": remove, "chmod": chmod,
        "stat": lambda: describe(names[-1], walk(names[:-1]), path),
        "mkdir": lambda: walk(names, True),
    }[op]()
    out.flush()
except Refused as error:
    print(error, file=sys.stderr)
    sys.exit(45)
except OSError as error:
    missing = isinstance(error, FileNotFoundError) or (
        isinstance(error, NotADirectoryError) and op in ("read", "stat", "remove"))
    print(error.strerror or error, file=sys.stderr)
    sys.exit(44 if missing else 46)
`;

type FileOperation = "read" | "write" | "list" | "stat" | "remove" | "mkdir" | "chmod";

/** Only the two persistent directories are reachable; anything else would vanish with the command. */
function checkPath(path: string) {
  if (
    !/^\/(workspace|tmp)(\/|$)/.test(path) ||
    /\0|\/$/.test(path) ||
    posix.normalize(path) !== path
  )
    throw fail(
      "File access refused. Paths must be normalized and inside /workspace or /tmp. Check the path.",
      "invalid_argument",
    );
}

function parseEntries(output: Buffer): FileInfo[] {
  return output
    .toString()
    .split("\0")
    .slice(0, -1)
    .map((record) => {
      const [, type, size, modifiedAt, mode, path] =
        /^(\w+) (\d+) (\S+) (\d+) ([^]+)$/.exec(record) ?? [];

      if ((type !== "file" && type !== "directory" && type !== "symlink") || path === undefined)
        throw fail("File listing failed. The sandbox returned an invalid entry.", "provider");

      return {
        path,
        type,
        size: Number(size),
        modifiedAt: Number(modifiedAt),
        mode: Number(mode),
      };
    });
}

function bwrapOptions(box: Box, env: Record<string, string>): string[] {
  const options = [
    ["--unshare-all"],
    ["--die-with-parent"],
    ["--new-session"],
    ["--clearenv"],
    ["--ro-bind", "/usr", "/usr"],
    ["--symlink", "usr/bin", "/bin"],
    ["--symlink", "usr/lib", "/lib"],
    ["--symlink", "usr/lib64", "/lib64"],
    ["--dev", "/dev"],
    ["--proc", "/proc"],
    ["--bind", join(box.root, "workspace"), "/workspace"],
    ["--bind", join(box.root, "tmp"), "/tmp"],
    ["--chdir", "/"],
    ...Object.entries({ ...baseEnv, ...box.env, ...env }).map(([name, value]) => {
      if (!name || name.includes("="))
        throw fail(
          "Command refused. An environment variable has an invalid name.",
          "invalid_argument",
        );

      return ["--setenv", name, value];
    }),
  ].flat();

  if (options.some((option) => option.includes("\0")))
    throw fail("Command refused. The environment contains a NUL byte.", "invalid_argument");

  return options;
}

/** Start one bwrap. Registered with the box before returning, so `destroy` never misses it. */
function launch(box: Box, input: LaunchInput): Command {
  const options = bwrapOptions(box, input.env);

  // Options go through a pipe: environment values stay out of the host's process list, and out of
  // bwrap's own environment, where one like LD_PRELOAD would run on the host.
  const child = spawn(
    "/usr/bin/bwrap",
    ["--args", "3", "--json-status-fd", "4", "--", ...input.argv],
    { cwd: "/", env: {}, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"] },
  );

  const [stdin, stdout, stderr, args, status] = child.stdio;
  let init: number | undefined;
  let exitCode: number | undefined;
  let exited = false;
  let killed = false;
  let failure: SandboxError | undefined;
  let report = "";
  let errorTail = "";

  // Never signal once bwrap has reaped init: its PID may already belong to another process.
  const signal = (target: number, name: NodeJS.Signals) => {
    if (exited || exitCode !== undefined) return;

    try {
      process.kill(target, name);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  };

  // Killing bwrap itself instead could orphan an init that has not yet asked to die with its parent.
  const kill = () => {
    killed = true;

    if (init !== undefined) signal(init, "SIGKILL");
  };

  const done = new Promise<number>((resolve, reject) => {
    child.once("error", (cause) =>
      reject(
        fail(
          "Command not started. Could not run /usr/bin/bwrap. Install it.",
          "unavailable",
          cause,
        ),
      ),
    );
    child.once("exit", () => {
      exited = true;
    });
    // "close" waits for the output pipes, so it also proves that nothing still holds them.
    child.once("close", () => {
      if (failure) reject(failure);
      else if (exitCode !== undefined) resolve(exitCode);
      else if (killed) resolve(137);
      else
        reject(
          fail(
            `Command not started. ${errorTail.trim() || "bwrap reported no status"}. Check that unprivileged user namespaces are allowed.`,
            "provider",
          ),
        );
    });
  });

  const ready = new Promise<number>((resolve, reject) => {
    done.then(() => reject(fail("Command ended before it started.", "provider")), reject);

    // bwrap writes {"child-pid": N, ...} at launch, then {"exit-code": N} only if the command ran.
    status?.on("data", (bytes: Buffer) => {
      report += bytes.toString();
      const code = /"exit-code": (\d+)[ ,]/.exec(report)?.[1];
      const pid = /"child-pid": (\d+)[ ,]/.exec(report)?.[1];

      if (init === undefined && pid !== undefined) {
        init = Number(pid);

        if (killed) kill();
        resolve(init);
      }

      if (code !== undefined) exitCode = Number(code);
    });
  });

  const receive = (stream: OutputChunk["stream"]) => (bytes: Buffer) => {
    if (failure) return;

    if (stream === "stderr") errorTail = (errorTail + bytes.toString()).slice(-2048);

    // A listener that throws ends the command; thrown from here it would crash the host instead.
    try {
      input.onData(stream, bytes);
    } catch (cause) {
      failure =
        cause instanceof SandboxError
          ? cause
          : fail("Command stopped. Its output listener threw.", "provider", cause);
      kill();
    }
  };

  stdout?.on("data", receive("stdout"));
  stderr?.on("data", receive("stderr"));

  // A command may exit without reading its input; `done` reports what matters.
  stdin?.on("error", () => {});
  stdin?.end(input.stdin ?? "");

  if (args && "write" in args) {
    args.on("error", () => {});
    args.end(options.map((option) => `${option}\0`).join(""));
  }

  const command: Command = {
    ready,
    done,
    kill,
    // --new-session makes init the group leader. Without a handler it ignores SIGTERM, so only the
    // command's processes receive it.
    terminate: () => {
      if (init !== undefined) signal(-init, "SIGTERM");
    },
  };

  box.commands.add(command);
  const forget = () => box.commands.delete(command);
  done.then(forget, forget);
  ready.catch(() => {});

  return command;
}

function launchShell(
  box: Box,
  input: Pick<ExecInput, "command" | "cwd" | "env" | "stdin" | "onChunk">,
): Command {
  if (input.command.includes("\0") || Buffer.byteLength(input.command) > maxArgumentBytes)
    throw fail(
      "Command refused. It contains a NUL byte or exceeds 128 KiB. Write a script file and run that.",
      "invalid_argument",
    );

  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };

  const emit = (stream: OutputChunk["stream"], text: string) => {
    if (text) input.onChunk({ stream, text });
  };

  const command = launch(box, {
    // The working directory and command are arguments, never spliced into the script.
    argv: [
      "/bin/sh",
      "-c",
      'umask 022; cd -- "$1" || exit; exec /bin/sh -c "$2"',
      "sh",
      input.cwd,
      input.command,
    ],
    env: input.env,
    stdin: input.stdin,
    onData: (stream, bytes) => emit(stream, decoders[stream].write(bytes)),
  });

  const done = command.done.then((code) => {
    emit("stdout", decoders.stdout.end());
    emit("stderr", decoders.stderr.end());

    return code;
  });

  done.catch(() => {});

  return { ...command, done };
}

async function fileOperation(
  box: Box,
  operation: FileOperation,
  path: string,
  options: { args?: readonly string[]; stdin?: Uint8Array } = {},
): Promise<Buffer> {
  checkPath(path);
  const output: Buffer[] = [];
  let message = "";

  const command = launch(box, {
    argv: [
      "/usr/bin/python3",
      "-I",
      "-S",
      "-c",
      fileProgram,
      operation,
      path,
      ...(options.args ?? []),
    ],
    env: {},
    stdin: options.stdin,
    onData(stream, bytes) {
      if (stream === "stdout") output.push(bytes);
      else message += bytes.toString();
    },
  });

  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    command.kill();
  }, fileTimeoutMs);

  const code = await command.done.finally(() => clearTimeout(timer));

  if (code === 0) return Buffer.concat(output);
  const detail = `File ${operation} failed. ${path}: ${message.trim() || `exit ${code}`}.`;

  if (timedOut) throw fail(`${detail} It timed out.`, "timeout");

  throw fail(
    detail,
    code === 44 ? "file_not_found" : code === 45 ? "invalid_argument" : "provider",
  );
}

function checkCreate(input: CreateInput) {
  if (input.network !== "none")
    throw fail(
      'Creation refused. Bubblewrap sandboxes have no network. Pass network: "none".',
      "unsupported",
    );

  if (input.ports?.length || input.timeoutMs !== undefined || input.idleTimeoutMs !== undefined)
    throw fail(
      "Creation refused. Bubblewrap sandboxes have no ports or expiry. Remove ports, timeoutMs and idleTimeoutMs.",
      "unsupported",
    );

  if (input.signal?.aborted) throw fail("Creation aborted.", "aborted");
}

/**
 * Real local sandboxes on Linux. They belong to this provider instance: reconnect through the same
 * one, and expect them to be deleted when the host process exits.
 */
export function bubblewrap(): BubblewrapProvider {
  const boxes = new Map<string, Box>();

  const lookup = (id: string): Box => {
    const box = boxes.get(id);

    if (!box || box.destroying) throw fail("Sandbox not found. It was destroyed.", "not_found");

    return box;
  };

  const withKey = (key: string) =>
    [...boxes.values()].find((box) => box.info.key === key && !box.destroying);

  const deleteAll = () => {
    for (const box of boxes.values()) {
      for (const command of box.commands) command.kill();

      try {
        rmSync(box.root, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // The process is exiting and nothing is left to report to.
      }
    }
  };

  async function teardown(box: Box) {
    const running = [...box.commands];

    for (const command of running) command.kill();
    await Promise.allSettled(running.map((command) => command.done));

    // The sandbox may have locked its own directories, which would stop the host's delete.
    await launch(box, {
      argv: ["/usr/bin/chmod", "-R", "u+rwX", "/workspace", "/tmp"],
      env: {},
      onData() {},
    }).done.catch(() => {});
    await rm(box.root, { recursive: true, force: true });
    boxes.delete(box.info.id);

    if (boxes.size === 0) process.off("exit", deleteAll);
  }

  async function destroy(id: string) {
    const box = boxes.get(id);

    if (!box) return;

    // A failed teardown keeps the box, so destroy can be called again.
    box.destroying ??= teardown(box).catch((error) => {
      box.destroying = undefined;
      throw error;
    });
    await box.destroying;
  }

  return {
    name: "bubblewrap",
    keyMode: "exact",
    // The SDK keeps process records through file calls; startProcess runs the command itself.
    processMode: "stream",
    capabilities: new Set(["network-policy"] as const),
    async create(input) {
      checkCreate(input);
      const root = await mkdtemp(join(tmpdir(), "sandbox-sdk-bwrap-"));

      const box: Box = {
        info: {
          id: randomUUID(),
          key: input.key,
          labels: { ...input.labels },
          state: "running",
          createdAt: Date.now(),
        },
        root,
        env: { ...input.env },
        commands: new Set(),
        processes: new Map(),
      };

      if (input.key !== undefined && withKey(input.key)) {
        await rm(root, { recursive: true, force: true });
        throw fail("Creation refused. Another sandbox has this key.", "provider");
      }

      if (boxes.size === 0) process.on("exit", deleteAll);
      boxes.set(box.info.id, box);

      try {
        await mkdir(join(root, "workspace"));
        await mkdir(join(root, "tmp"));
        // Proves that bwrap and python3 work here before anyone relies on them.
        await fileOperation(box, "stat", "/workspace");

        if (input.signal?.aborted) throw fail("Creation aborted.", "aborted");
      } catch (error) {
        await destroy(box.info.id);
        throw error;
      }

      return { ...box.info };
    },
    async find(key) {
      const box = withKey(key);

      return box && { ...box.info };
    },
    async connect(id) {
      return { ...lookup(id).info };
    },
    async list(labels) {
      return [...boxes.values()].flatMap((box) =>
        !box.destroying &&
        Object.entries(labels).every(([name, value]) => box.info.labels[name] === value)
          ? [{ ...box.info }]
          : [],
      );
    },
    destroy,
    async exec(id, input) {
      const box = lookup(id);

      if (input.signal?.aborted) return { exitCode: null, timedOut: true };

      // A command cannot see another's PID namespace, so deliver the SDK's stop signal from here.
      // Only this sandbox's own processes match, and `box.run` wraps commands, so they never do.
      const [, name, pid] = groupSignal.exec(input.command) ?? [];
      const target = box.processes.get(Number(pid));

      if (target) {
        if (name === "TERM") target.terminate();
        else {
          target.kill();
          await target.done.catch(() => {});
        }

        return { exitCode: 0, timedOut: false };
      }

      const command = launchShell(box, input);
      let cancelled = false;

      const cancel = () => {
        cancelled = true;
        command.kill();
      };

      const timer = setTimeout(cancel, input.timeoutMs);
      input.signal?.addEventListener("abort", cancel, { once: true });

      try {
        const exitCode = await command.done;

        return cancelled ? { exitCode: null, timedOut: true } : { exitCode, timedOut: false };
      } finally {
        clearTimeout(timer);
        input.signal?.removeEventListener("abort", cancel);
      }
    },
    async startProcess(id, input) {
      const box = lookup(id);

      if (input.signal?.aborted) throw fail("Process start aborted.", "aborted");
      const command = launchShell(box, input);
      const pid = await command.ready;
      box.processes.set(pid, command);

      // 126: bwrap failed before the command ran. Its message is already in the process log.
      const exit = command.done
        .catch(() => 126)
        .then((exitCode) => {
          box.processes.delete(pid);

          return { exitCode, signal: null };
        });

      return {
        pid,
        wait: () => exit,
        async stop({ graceMs }) {
          command.terminate();
          const timer = setTimeout(command.kill, graceMs);
          await exit;
          clearTimeout(timer);
        },
      };
    },
    files: {
      writeCreatesParents: true,
      writeSupportsMode: true,
      async read(id, path) {
        return new Uint8Array(await fileOperation(lookup(id), "read", path));
      },
      async readRange(id, path, { offset, length }) {
        const args = [String(offset), String(length)];

        return new Uint8Array(await fileOperation(lookup(id), "read", path, { args }));
      },
      async write(id, path, data, options) {
        await fileOperation(lookup(id), "write", path, {
          args: [`.sandbox-sdk-${randomUUID()}`, options?.mode?.toString(8) ?? ""],
          stdin: data,
        });
      },
      async list(id, path) {
        return parseEntries(await fileOperation(lookup(id), "list", path));
      },
      async stat(id, path) {
        const [entry] = parseEntries(await fileOperation(lookup(id), "stat", path));

        if (!entry) throw fail(`File stat failed. ${path} returned nothing.`, "provider");

        return entry;
      },
      async remove(id, path, { recursive }) {
        await fileOperation(lookup(id), "remove", path, { args: [String(recursive)] });
      },
      async mkdir(id, path) {
        await fileOperation(lookup(id), "mkdir", path);
      },
      async chmod(id, path, mode) {
        await fileOperation(lookup(id), "chmod", path, { args: [mode.toString(8)] });
      },
    },
    async previewUrl() {
      throw fail(
        "Preview unavailable. Bubblewrap sandboxes have no network. Use log readiness instead.",
        "unsupported",
      );
    },
    native(id) {
      return { id, hostDirectory: lookup(id).root };
    },
  };
}
