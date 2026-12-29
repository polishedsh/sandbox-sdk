import { SandboxError, type Redactor } from "./errors.js";
import type { Files } from "./files.js";
import type { Provider } from "./provider.js";
import type { SandboxBase } from "./types.js";

/** One Memory file or directory (`data: null`). `mode` holds POSIX permission bits. */
export interface MemoryNode {
  data: Uint8Array | null;
  modifiedAt: number;
  mode: number;
}

/**
 * A Memory sandbox's files, which also remembers when each `/workspace` path was last set or deleted. A path
 * that was created and deleted again looks untouched in a plain map.
 */
export class MemoryNodes extends Map<string, MemoryNode> {
  /** Counts every change under `/workspace`. */
  revision = 0;
  private readonly changedAt = new Map<string, number>();

  /** The revision that last set or deleted `path`, or 0 when nothing has. */
  lastChange(path: string): number {
    return this.changedAt.get(path) ?? 0;
  }

  override set(path: string, node: MemoryNode): this {
    this.record(path);

    return super.set(path, node);
  }

  override delete(path: string): boolean {
    if (!super.delete(path)) return false;
    this.record(path);

    return true;
  }

  override clear(): void {
    for (const path of this.keys()) this.record(path);
    super.clear();
  }

  private record(path: string) {
    if (path === "/workspace" || path.startsWith("/workspace/"))
      this.changedAt.set(path, ++this.revision);
  }
}

interface LiveHandle {
  readonly provider: Provider;
  readonly id: string;
  readonly redactor: Redactor;
  /** The handle's file calls, without `onEvent` events. */
  readonly files: Files;
  /** False after `recoverSecrets: false`: the redactor may not know the sandbox's secrets. */
  readonly knowsSecrets: boolean;
  /** Recovers the sandbox's secrets into the redactor. Throws when the handle is closed. */
  ready(): Promise<boolean>;
  isOpen(): boolean;
}

interface LiveBase {
  readonly id: string;
  readonly provider: Provider;
  readonly redactor: Redactor;
}

/** Direct access to a live Memory sandbox: no provider calls, events or idle renewal. */
export interface MemoryWorkspace extends LiveBase {
  readonly kind: "memory";
  /** The sandbox's own file map, or undefined once the handle is closed or the sandbox is gone. */
  nodes(): MemoryNodes | undefined;
}

/** Any other provider, read through its file calls. */
export interface ProviderWorkspace extends LiveBase {
  readonly kind: "provider";
  readonly files: Files;
}

export type LiveWorkspace = MemoryWorkspace | ProviderWorkspace;

const handles = new WeakMap<SandboxBase<unknown>, LiveHandle>();
const memories = new WeakMap<Provider, (id: string) => MemoryNodes | undefined>();

export function registerLiveHandle(box: SandboxBase<unknown>, handle: LiveHandle) {
  handles.set(box, handle);
}

export function registerMemory(provider: Provider, peek: (id: string) => MemoryNodes | undefined) {
  memories.set(provider, peek);
}

/**
 * Checks that `box` is a real SDK handle, then recovers its secrets. Without `allowProvider`, anything but
 * the built-in Memory provider is refused before a provider call, with `hint` as the way forward.
 */
export async function liveWorkspace(
  box: SandboxBase<unknown>,
  feature: string,
  { allowProvider, hint }: { allowProvider: boolean; hint: string },
): Promise<LiveWorkspace> {
  const handle = handles.get(box);

  if (!handle)
    throw new SandboxError(
      `${feature} needs a sandbox handle from createSandbox or connectSandbox.`,
      { code: "invalid_argument" },
    );

  const { provider, id, redactor, files } = handle;
  const peek = memories.get(provider);

  if (!peek && !allowProvider)
    throw new SandboxError(`${feature} works on its own only with the Memory provider. ${hint}`, {
      code: "unsupported",
      provider: provider.name,
      hint,
    });

  if (!handle.knowsSecrets)
    throw new SandboxError(
      `${feature} must know the sandbox's secrets to keep them out. Connect without recoverSecrets: false.`,
      { code: "invalid_argument", provider: provider.name },
    );

  await handle.ready();

  return peek
    ? {
        kind: "memory",
        id,
        provider,
        redactor,
        nodes: () => (handle.isOpen() ? peek(id) : undefined),
      }
    : { kind: "provider", id, provider, redactor, files };
}

/** The live file map, or `not_found` when the sandbox is gone. */
export function liveNodes(workspace: MemoryWorkspace): MemoryNodes {
  const nodes = workspace.nodes();

  if (!nodes)
    throw new SandboxError(
      "Sandbox is gone. Its handle was closed, or it was destroyed or expired.",
      {
        code: "not_found",
        provider: workspace.provider.name,
        sandboxId: workspace.id,
      },
    );

  return nodes;
}
