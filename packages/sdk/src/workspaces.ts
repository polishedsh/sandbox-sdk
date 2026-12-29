import { resolve } from "node:path";
import { SandboxError, invalid } from "./errors.js";
import { createSandbox } from "./index.js";
import { liveWorkspace, type LiveWorkspace } from "./live-handle.js";
import type { Provider } from "./provider.js";
import { isSensitiveText, safeText } from "./sensitive.js";
import type { CreateOptions, ProviderSandbox, SandboxBase } from "./types.js";
import {
  newId,
  PublishedRecordError,
  readAll,
  readRecord,
  writeRecord,
  type StoredRecord,
} from "./workspaces/disk.js";
import { captureProvider, writeFresh } from "./workspaces/provider.js";
import {
  captureMemory,
  diff,
  refuseIncomplete,
  refuseSecrets,
  restoreTree,
  undoTree,
  type Capture,
  type Change,
  type UndoResult,
} from "./workspaces/tree.js";

export type { Change, UndoResult };

export interface WorkspaceStoreOptions {
  /** Host directory for saves and checkpoints. Created with mode 0700 on the first write. */
  dir: string;
  /** Refuse workspaces with more file bytes than this. Default: 67108864 (64 MiB). */
  maxBytes?: number;
}

export interface SaveInfo {
  id: string;
  label?: string;
  /** The sandbox the files came from. */
  sandboxId: string;
  /** That sandbox's key, when it had one. */
  key?: string;
  /** Epoch milliseconds. */
  createdAt: number;
  files: number;
  bytes: number;
}

export interface ChangeInfo {
  id: string;
  label?: string;
  sandboxId: string;
  createdAt: number;
  /** `open` until `finish()` succeeds. An open change cannot be inspected or undone. */
  state: "open" | "finished";
}

export interface ChangeSet {
  id: string;
  label?: string;
  createdAt: number;
  /** Sorted by path. Empty when nothing changed. */
  changes: Change[];
}

export interface CaptureOptions {
  label?: string;
  /**
   * Required for every provider but Memory: your promise that nothing writes to `/workspace` during the
   * call. The SDK reads the workspace twice through the provider and refuses it if the two passes differ.
   */
  quiescent?: boolean;
}

/** `createSandbox` options that cannot resolve to an existing sandbox or a prepared workspace. */
export type RecoverOptions = Omit<CreateOptions, "key" | "keyMode" | "locator" | "trackChanges"> & {
  from?: undefined;
};

export interface PendingChange {
  readonly id: string;
  /** Record the workspace as it is now. Retry capture failures. If the record was published but syncing failed, inspect it instead. */
  finish(): Promise<ChangeSet>;
}

/**
 * Saves of a sandbox's `/workspace` on the host's disk. `save()`, `begin()` and `finish()` resolve only
 * once their data is synced. All three refuse symlinks and possible secrets rather than leave files out.
 *
 * Nothing is saved on its own. Call `save()` before the sandbox is destroyed or expires: files written after
 * the last save are lost with it. Only files come back, never processes, installed packages or memory.
 */
export interface WorkspaceStore {
  /** Save every file and directory, with permission bits, while the sandbox is alive. Files elsewhere are not saved. */
  save(box: SandboxBase<unknown>, options?: CaptureOptions): Promise<SaveInfo>;
  /** Memory only. Write a save into a sandbox whose `/workspace` is empty, in one step. */
  restore(box: SandboxBase<unknown>, saveId: string): Promise<{ files: number }>;
  /**
   * Create a new sandbox holding a save's files, or a change's files from before it began. Works with any
   * provider. The files are read back to check them, and the new sandbox is destroyed if anything fails.
   */
  recover<P extends Provider>(
    provider: P,
    id: string,
    options?: RecoverOptions,
  ): Promise<{ box: ProviderSandbox<P>; files: number }>;
  list(): Promise<{ saves: SaveInfo[]; changes: ChangeInfo[]; damaged: string[] }>;
  /** Checkpoint before an edit. The diff includes net changes from all writers at `finish()`. */
  begin(box: SandboxBase<unknown>, options?: CaptureOptions): Promise<PendingChange>;
  /** Read a finished change without a sandbox. */
  inspect(changeId: string): Promise<ChangeSet>;
  /**
   * Memory only. Put back every path the change edited, deleted or added, in the sandbox it was made in.
   * If any of them was written again since `finish()`, even with the same content, it writes nothing.
   * On other providers use `recover(provider, changeId)`, which leaves the live sandbox alone.
   */
  undo(box: SandboxBase<unknown>, changeId: string): Promise<UndoResult>;
}

const changeSet = (record: Extract<StoredRecord, { kind: "change" }>): ChangeSet => ({
  id: record.id,
  label: record.label,
  createdAt: record.createdAt,
  changes: diff(record.before, record.after),
});

function saveInfo(record: Extract<StoredRecord, { kind: "save" }>): SaveInfo {
  const { id, label, sandboxId, key, createdAt } = record;
  let files = 0;
  let bytes = 0;

  for (const entry of record.tree.values())
    if (entry.kind === "file") {
      files++;
      bytes += entry.data.length;
    }

  return { id, label, sandboxId, key, createdAt, files, bytes };
}

function checkLabel(workspace: LiveWorkspace, label: string | undefined) {
  if (label !== undefined && isSensitiveText(workspace.redactor, label))
    invalid("The label looks like it holds a secret");
}

export function workspaceStore(options: WorkspaceStoreOptions): WorkspaceStore {
  if (!options.dir) invalid("workspaceStore needs a dir");
  const dir = resolve(options.dir);
  const maxBytes = options.maxBytes ?? 67_108_864;

  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    invalid("maxBytes must be a positive integer");

  const open = (box: SandboxBase<unknown>, feature: string, options: CaptureOptions) =>
    liveWorkspace(box, feature, {
      allowProvider: options.quiescent === true,
      hint: "Stop everything that writes to /workspace, then pass quiescent: true.",
    });

  async function memoryOnly(box: SandboxBase<unknown>, feature: string) {
    const hint = "Use store.recover(provider, id) to get the files in a new sandbox.";
    const workspace = await liveWorkspace(box, feature, { allowProvider: false, hint });

    if (workspace.kind !== "memory") invalid(hint);

    return workspace;
  }

  async function capture(workspace: LiveWorkspace): Promise<Capture> {
    const captured =
      workspace.kind === "memory"
        ? captureMemory(workspace, maxBytes)
        : { tree: await captureProvider(workspace, maxBytes), revision: 0 };

    refuseIncomplete(workspace, captured.tree);
    refuseSecrets(workspace, captured.tree);

    return captured;
  }

  async function finished(changeId: string) {
    const record = await readRecord(dir, changeId);

    if (record.kind === "save") invalid(`${changeId} is a save, not a change`);

    if (record.kind === "open-change") invalid(`Change ${changeId} was never finished`);

    return record;
  }

  return {
    async save(box, options = {}) {
      const { label } = options;
      const workspace = await open(box, "store.save", options);
      checkLabel(workspace, label);

      const record = {
        kind: "save",
        id: newId("save"),
        label,
        sandboxId: workspace.id,
        key: box.key === undefined ? undefined : safeText(workspace.redactor, box.key),
        createdAt: Date.now(),
        tree: (await capture(workspace)).tree,
      } satisfies StoredRecord;

      await writeRecord(dir, record);

      return saveInfo(record);
    },
    async restore(box, saveId) {
      const workspace = await memoryOnly(box, "store.restore");
      const record = await readRecord(dir, saveId);

      if (record.kind !== "save") invalid(`${saveId} is a change, not a save`);

      return { files: restoreTree(workspace, record.tree) };
    },
    async recover<P extends Provider>(provider: P, id: string, options: RecoverOptions = {}) {
      const record = await readRecord(dir, id);
      const tree = record.kind === "save" ? record.tree : record.before;

      if ("key" in options && options.key !== undefined)
        invalid("recover needs a new sandbox, not a keyed or existing one. Omit key");
      const box = await createSandbox(provider, options);

      // Types cannot stop a caller's wider options object from carrying a key. Never touch, or destroy, theirs.
      if (!box.created) {
        await box.close();
        invalid("recover needs a new sandbox, but these options opened an existing one. Omit key");
      }

      try {
        const workspace = await liveWorkspace(box, "store.recover", {
          allowProvider: true,
          hint: "",
        });

        return { box, files: await writeFresh(workspace, tree) };
      } catch (error) {
        try {
          await box.destroy();
        } catch {
          throw new SandboxError(
            `Recovery failed, and so did destroying the new sandbox ${box.id}. Its files are incomplete. Destroy it yourself.`,
            { code: "outcome_unknown", provider: provider.name, sandboxId: box.id, cause: error },
          );
        }

        throw error;
      }
    },
    async list() {
      const saves: SaveInfo[] = [];
      const changes: ChangeInfo[] = [];

      const damaged = await readAll(dir, (record) => {
        if (record.kind === "save") {
          saves.push(saveInfo(record));

          return;
        }

        const { id, label, sandboxId, createdAt } = record;
        const state = record.kind === "change" ? "finished" : "open";
        changes.push({ id, label, sandboxId, createdAt, state });
      });

      saves.sort((a, b) => a.createdAt - b.createdAt);
      changes.sort((a, b) => a.createdAt - b.createdAt);

      return { saves, changes, damaged };
    },
    async begin(box, options = {}) {
      const { label } = options;
      const workspace = await open(box, "store.begin", options);
      checkLabel(workspace, label);
      const base = { id: newId("change"), label, sandboxId: workspace.id, createdAt: Date.now() };
      const { tree: before } = await capture(workspace);
      await writeRecord(dir, { ...base, kind: "open-change", before });
      let state: "open" | "finishing" | "finished" = "open";

      return {
        id: base.id,
        async finish() {
          if (state !== "open") invalid(`Change ${base.id} is already ${state}`);
          state = "finishing";

          try {
            const { tree: after, revision } = await capture(workspace);

            const record = {
              ...base,
              kind: "change",
              before,
              after,
              revision,
            } satisfies StoredRecord;

            await writeRecord(dir, record);
            state = "finished";

            return changeSet(record);
          } catch (error) {
            state = error instanceof PublishedRecordError ? "finished" : "open";
            throw error;
          }
        },
      };
    },
    async inspect(changeId) {
      return changeSet(await finished(changeId));
    },
    async undo(box, changeId) {
      const workspace = await memoryOnly(box, "store.undo");
      const record = await finished(changeId);

      if (record.sandboxId !== workspace.id)
        throw new SandboxError(
          `Change ${changeId} was made in another sandbox. Nothing was written. Undo it in ${record.sandboxId}.`,
          { code: "invalid_argument", provider: workspace.provider.name, sandboxId: workspace.id },
        );

      return undoTree(workspace, record.before, {
        tree: record.after,
        revision: record.revision,
      });
    },
  };
}
