/** The on-disk format: a header line with the body's SHA-256, then the body as JSON. */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { SandboxError } from "../errors.js";
import { isJsonObject, type JsonValue } from "../shared/json.js";
import { isNumber, isObject, isString } from "../shared/narrow.js";
import { findOrphan, workspaceRoot, type Entry, type Tree } from "./tree.js";

const format = "sandbox-sdk/workspace";

interface RecordBase {
  id: string;
  label?: string;
  sandboxId: string;
  createdAt: number;
}

export type StoredRecord = RecordBase &
  (
    | { kind: "save"; key?: string; tree: Tree }
    | { kind: "open-change"; before: Tree }
    /** `revision` is when `after` was captured. See `Capture`. */
    | { kind: "change"; before: Tree; after: Tree; revision: number }
  );

export type StoredKind = StoredRecord["kind"];

const idPattern = /^(?:save|change)_[0-9a-f-]{36}$/;

export const newId = (prefix: "save" | "change") => `${prefix}_${randomUUID()}`;

const damaged = (id: string, detail: string) =>
  new SandboxError(`Saved workspace ${id} is damaged: ${detail}. Nothing was changed.`, {
    code: "invalid_argument",
    hint: "Use another save. A damaged or partial save is never applied.",
  });

function fileOf(dir: string, id: string): string {
  if (!idPattern.test(id))
    throw new SandboxError("Invalid workspace ID. Pass an id returned by the store.", {
      code: "invalid_argument",
    });

  return join(dir, `${id}.json`);
}

const encodeTree = (tree: Tree) =>
  [...tree.values()].map((entry) =>
    entry.kind === "file" ? { ...entry, data: Buffer.from(entry.data).toString("base64") } : entry,
  );

function decodeEntry(value: JsonValue): Entry | undefined {
  if (!isJsonObject(value)) return undefined;
  const { kind, path, mode, data: encoded } = value;

  if (!isString(path) || posix.resolve(path) !== path) return undefined;

  if (path === workspaceRoot ? kind !== "directory" : !path.startsWith(`${workspaceRoot}/`))
    return undefined;

  if (
    mode !== undefined &&
    (!isNumber(mode) || !Number.isInteger(mode) || mode < 0 || mode > 0o7777)
  )
    return undefined;

  if (kind === "directory") return { kind, path, mode };

  if (kind !== "file" || !isString(encoded)) return undefined;
  const data = Buffer.from(encoded, "base64");

  // Buffer skips characters that are not base64, so check that nothing was skipped.
  if (data.toString("base64") !== encoded) return undefined;

  return { kind, path, mode, data };
}

/** Rejects bad entries, duplicates, and entries whose parent is not a directory in the same tree. */
function decodeTree(value: JsonValue | undefined): Tree | undefined {
  if (!Array.isArray(value)) return undefined;
  const tree = new Map<string, Entry>();

  for (const item of value) {
    const entry = decodeEntry(item);

    if (!entry || tree.has(entry.path)) return undefined;
    tree.set(entry.path, entry);
  }

  return findOrphan(tree) === undefined ? tree : undefined;
}

function decodeRecord(id: string, value: JsonValue): StoredRecord | undefined {
  if (!isJsonObject(value) || value.id !== id) return undefined;
  const { kind, sandboxId, createdAt, label, key } = value;

  if (!isString(sandboxId) || !isNumber(createdAt)) return undefined;

  if (label !== undefined && !isString(label)) return undefined;

  if (key !== undefined && !isString(key)) return undefined;
  const base = { id, label, sandboxId, createdAt };

  if (kind === "save") {
    const tree = decodeTree(value.tree);

    return tree && { ...base, kind, key, tree };
  }

  const before = decodeTree(value.before);

  if (kind === "open-change") return before && { ...base, kind, before };
  const after = decodeTree(value.after);
  // A record without one can still be inspected. Revision 0 makes every undo of it a conflict.
  const { revision = 0 } = value;

  if (!isNumber(revision) || !Number.isSafeInteger(revision) || revision < 0) return undefined;

  return kind === "change" && before && after
    ? { ...base, kind, before, after, revision }
    : undefined;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

async function syncDirectory(path: string) {
  // Windows cannot open a directory for fsync.
  if (process.platform === "win32") return;
  const handle = await open(path, "r");

  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The rename succeeded. Retrying a finish would overwrite an already visible checkpoint. */
export class PublishedRecordError extends SandboxError {}

/** Resolves only once the record and its directory entry are on disk. */
export async function writeRecord(dir: string, record: StoredRecord): Promise<void> {
  const target = fileOf(dir, record.id);

  const body = JSON.stringify(
    record.kind === "save"
      ? { ...record, tree: encodeTree(record.tree) }
      : record.kind === "change"
        ? { ...record, before: encodeTree(record.before), after: encodeTree(record.after) }
        : { ...record, before: encodeTree(record.before) },
  );

  const temporary = join(dir, `.${record.id}.${randomUUID()}.tmp`);
  const created = await mkdir(dir, { recursive: true, mode: 0o700 });

  if (created !== undefined) {
    // Persist every new directory entry, including intermediate parents on the first save.
    let parent = dirname(dir);
    const firstParent = dirname(created);

    while (parent !== firstParent) {
      await syncDirectory(parent);
      parent = dirname(parent);
    }

    await syncDirectory(firstParent);
  }

  try {
    const handle = await open(temporary, "wx", 0o600);

    try {
      await handle.writeFile(
        `${JSON.stringify({ format, version: 1, sha256: sha256(body) })}\n${body}`,
      );
      await handle.sync();
    } finally {
      await handle.close();
    }

    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }

  try {
    await syncDirectory(dir);
  } catch (cause) {
    throw new PublishedRecordError(
      `Workspace record ${record.id} is visible, but its durability could not be confirmed. Check the store before continuing.`,
      { code: "outcome_unknown", cause },
    );
  }
}

function isMissing(error: unknown): error is { code: "ENOENT" } {
  return isObject(error) && "code" in error && error.code === "ENOENT";
}

export async function readRecord(dir: string, id: string): Promise<StoredRecord> {
  const path = fileOf(dir, id);
  let text: string;

  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (!isMissing(error)) throw error;
    throw new SandboxError(`Saved workspace ${id} not found in the store directory.`, {
      code: "not_found",
      hint: "Check the store's dir and the id. store.list() shows what is saved.",
    });
  }

  const split = text.indexOf("\n");
  const body = text.slice(split + 1);
  let header: JsonValue;
  let value: JsonValue;

  try {
    header = JSON.parse(text.slice(0, Math.max(split, 0)));
  } catch {
    throw damaged(id, "its header is unreadable");
  }

  if (!isJsonObject(header)) throw damaged(id, "its header is unreadable");

  if (header.format !== format || header.version !== 1)
    throw damaged(id, "this SDK version does not know its format");

  if (header.sha256 !== sha256(body)) throw damaged(id, "its checksum does not match");

  try {
    value = JSON.parse(body);
  } catch {
    throw damaged(id, "its contents are unreadable");
  }

  const record = decodeRecord(id, value);

  if (!record) throw damaged(id, "its contents are invalid");

  return record;
}

/** Visit one record at a time and return damaged IDs. A missing directory is an empty store. */
export async function readAll(dir: string, visit: (record: StoredRecord) => void) {
  const broken: string[] = [];
  let names: string[] = [];

  try {
    names = await readdir(dir);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  for (const name of names.sort()) {
    const id = name.replace(/\.json$/, "");

    if (id === name || !idPattern.test(id)) continue;

    try {
      visit(await readRecord(dir, id));
    } catch (error) {
      if (!(error instanceof SandboxError)) throw error;
      broken.push(id);
    }
  }

  return broken;
}
