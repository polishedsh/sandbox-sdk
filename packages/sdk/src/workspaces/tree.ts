/** Workspace trees and their Memory operations. Nothing here awaits, so a Memory commit is atomic. */
import { posix } from "node:path";
import { SandboxError } from "../errors.js";
import { wholeFilePatch } from "../files.js";
import {
  liveNodes,
  type LiveWorkspace,
  type MemoryNode,
  type MemoryWorkspace,
} from "../live-handle.js";
import { isSensitiveFile, isSensitiveText, safeText, textOf } from "../sensitive.js";

export const workspaceRoot = "/workspace";

/** A captured file or directory. `mode` is absent when the provider does not report it. */
export type Entry = { path: string; mode?: number } & (
  | { kind: "file"; data: Uint8Array }
  | { kind: "directory" }
);

/** Entries by absolute path. */
export type Tree = ReadonlyMap<string, Entry>;

export type Change =
  | { kind: "added" | "modified" | "removed"; path: string; patch: string }
  | { kind: "binary"; change: "added" | "modified" | "removed"; path: string }
  | { kind: "directory"; change: "added" | "removed"; path: string }
  | { kind: "mode"; path: string; before: number; after: number };

/** `revision` is the Memory file map's revision at the moment of capture, and 0 for other providers. */
export interface Capture {
  tree: Tree;
  revision: number;
}

export const inWorkspace = (path: string) => path.startsWith(`${workspaceRoot}/`);

function entryOf(path: string, node: MemoryNode): Entry {
  const { data, mode } = node;

  return data === null ? { kind: "directory", path, mode } : { kind: "file", path, mode, data };
}

const failure = (workspace: LiveWorkspace, message: string, hint?: string) =>
  new SandboxError(message, {
    code: "invalid_argument",
    provider: workspace.provider.name,
    sandboxId: workspace.id,
    hint,
  });

export const tooLarge = (workspace: LiveWorkspace, maxBytes: number) =>
  failure(
    workspace,
    `Workspace is larger than ${maxBytes} bytes. Nothing was saved. Remove files or raise maxBytes.`,
  );

/** Copies the whole Memory workspace in one step. */
export function captureMemory(workspace: MemoryWorkspace, maxBytes: number): Capture {
  const tree = new Map<string, Entry>();
  const nodes = liveNodes(workspace);
  let bytes = 0;

  if (nodes.get(workspaceRoot)?.data)
    throw failure(workspace, "/workspace is a file, not a directory. Nothing was saved.");

  for (const [path, node] of nodes) {
    if (path !== workspaceRoot && !inWorkspace(path)) continue;
    bytes += node.data?.length ?? 0;

    if (bytes > maxBytes) throw tooLarge(workspace, maxBytes);
    const entry = entryOf(path, node);
    tree.set(path, entry.kind === "file" ? { ...entry, data: new Uint8Array(entry.data) } : entry);
  }

  return { tree, revision: nodes.revision };
}

/** The first path whose parent is not a directory in the same tree. Such a tree cannot be written back. */
export function findOrphan(tree: Tree): string | undefined {
  for (const path of tree.keys()) {
    if (path === workspaceRoot) continue;
    const parent = posix.dirname(path);

    if (parent !== workspaceRoot && tree.get(parent)?.kind !== "directory") return path;
  }

  return undefined;
}

/** Refuses a tree that could be stored but never read back. */
export function refuseIncomplete(workspace: LiveWorkspace, tree: Tree): Tree {
  const orphan = findOrphan(tree);

  if (orphan !== undefined)
    throw failure(
      workspace,
      `Workspace is inconsistent: the parent of ${safeText(workspace.redactor, orphan)} is not a directory. Nothing was saved. Remove that path first.`,
    );

  return tree;
}

/** Leaving a file out could later read as a deletion, so one possible secret refuses the whole tree. */
export function refuseSecrets(workspace: LiveWorkspace, tree: Tree): Tree {
  const { redactor } = workspace;
  const found: string[] = [];

  for (const [path, entry] of tree)
    if (
      entry.kind === "file"
        ? isSensitiveFile(redactor, path, entry.data)
        : isSensitiveText(redactor, path)
    )
      found.push(safeText(redactor, path));

  if (found.length)
    throw failure(
      workspace,
      `Workspace holds possible secrets. Nothing was saved. Remove them first: ${found.slice(0, 10).join(", ")}${found.length > 10 ? ` and ${found.length - 10} more` : ""}.`,
      "Pass secrets with createSandbox({ secrets }) instead of writing them to workspace files.",
    );

  return tree;
}

const sameContent = (a: Entry, b: Entry) =>
  a.kind === "file" && b.kind === "file" ? Buffer.compare(a.data, b.data) === 0 : a.kind === b.kind;

/** Undefined when the modes match or either side has none to compare. */
const modeChange = (a: Entry, b: Entry) =>
  a.mode === undefined || b.mode === undefined || a.mode === b.mode
    ? undefined
    : { before: a.mode, after: b.mode };

export function changedPaths(before: Tree, after: Tree): string[] {
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => {
      const a = before.get(path);
      const b = after.get(path);

      return !a || !b || modeChange(a, b) !== undefined || !sameContent(a, b);
    })
    .sort();
}

/** One path's change as entries: a file replaced by a directory reads as removed, then added. */
function describe(path: string, before: Entry | undefined, after: Entry | undefined): Change[] {
  const changes: Change[] = [];

  if (before && after && before.kind !== after.kind)
    return [...describe(path, before, undefined), ...describe(path, undefined, after)];

  const mode = before && after && modeChange(before, after);

  if (mode) changes.push({ kind: "mode", path, ...mode });

  if (before && after && sameContent(before, after)) return changes;
  const change = !before ? "added" : !after ? "removed" : "modified";

  if (before?.kind === "directory" || after?.kind === "directory") {
    if (change !== "modified") changes.push({ kind: "directory", change, path });

    return changes;
  }

  const oldText = before && textOf(before.data);
  const newText = after && textOf(after.data);

  if ((before && oldText === undefined) || (after && newText === undefined))
    changes.push({ kind: "binary", change, path });
  else
    changes.push({
      kind: change,
      path,
      patch: wholeFilePatch(posix.relative(workspaceRoot, path), oldText, newText),
    });

  return changes;
}

export function diff(before: Tree, after: Tree): Change[] {
  return changedPaths(before, after).flatMap((path) =>
    describe(path, before.get(path), after.get(path)),
  );
}

function put(nodes: Map<string, MemoryNode>, entry: Entry) {
  nodes.set(entry.path, {
    // Not slice(): on a Buffer it shares memory, and Memory hands out slices of what it holds.
    data: entry.kind === "file" ? new Uint8Array(entry.data) : null,
    modifiedAt: Math.max(Date.now(), (nodes.get(entry.path)?.modifiedAt ?? 0) + 1),
    mode: entry.mode ?? (entry.kind === "file" ? 0o644 : 0o755),
  });
}

/** Writes a whole tree into an empty workspace, or throws before writing anything. */
export function restoreTree(workspace: MemoryWorkspace, tree: Tree): number {
  const nodes = liveNodes(workspace);

  if (nodes.get(workspaceRoot)?.data !== null || [...nodes.keys()].some(inWorkspace))
    throw failure(
      workspace,
      "Restore needs an empty /workspace. Nothing was written. Create a fresh sandbox and restore into it.",
    );

  let files = 0;

  for (const entry of tree.values()) {
    put(nodes, entry);

    if (entry.kind === "file") files++;
  }

  return files;
}

export type UndoResult =
  /** `kept` lists directories the change added that stay because newer files are in them. */
  | { kind: "undone"; paths: string[]; kept: string[] }
  /** Nothing was written. Each path changed after `finish()`, or can no longer be put back. */
  | { kind: "conflict"; paths: string[] };

/**
 * Reverses `before` → `after` when every changed path is still exactly as `after` left it. A path set or
 * deleted since `after` was captured is a conflict, even when it looks the same again.
 */
export function undoTree(
  workspace: MemoryWorkspace,
  before: Tree,
  { tree: after, revision }: Capture,
): UndoResult {
  const nodes = liveNodes(workspace);
  const paths = changedPaths(before, after);

  const conflicts = new Set(
    paths.filter((path) => {
      if (nodes.lastChange(path) > revision) return true;
      const node = nodes.get(path);
      const current = node && entryOf(path, node);
      const expected = after.get(path);

      if (!current || !expected) return Boolean(current) !== Boolean(expected);

      // Through box.native a caller can also edit a file in place, which no revision records.
      return current.mode !== expected.mode || !sameContent(current, expected);
    }),
  );

  // What each touched path becomes. Everything else keeps its live node.
  const isDirectoryAfterUndo = (path: string) =>
    before.has(path) || after.has(path)
      ? paths.includes(path)
        ? before.get(path)?.kind === "directory"
        : nodes.get(path)?.data === null
      : nodes.get(path)?.data === null;

  const touched = new Set(paths);
  const untouched = [...nodes.keys()].filter((path) => inWorkspace(path) && !touched.has(path));
  const kept: string[] = [];

  for (const path of paths) {
    const target = before.get(path);

    // A path can only come back inside a directory that exists once the undo is done.
    if (target && path !== workspaceRoot && !isDirectoryAfterUndo(posix.dirname(path)))
      conflicts.add(path);

    if (target?.kind === "directory" || nodes.get(path)?.data !== null) continue;

    if (!untouched.some((other) => other.startsWith(`${path}/`))) continue;

    // The change's directory now holds someone else's files: keep it, unless a file must take its place.
    if (target) conflicts.add(path);
    else kept.push(path);
  }

  if (conflicts.size) return { kind: "conflict", paths: [...conflicts].sort() };

  for (const path of paths) {
    const target = before.get(path);

    if (target) put(nodes, target);
    else if (!kept.includes(path)) nodes.delete(path);
  }

  return { kind: "undone", paths: paths.filter((path) => !kept.includes(path)), kept };
}
