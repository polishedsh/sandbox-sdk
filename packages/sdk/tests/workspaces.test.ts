import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runCli } from "../src/cli/run.js";
import { connectSandbox, createSandbox } from "../src/index.js";
import { memory } from "../src/memory.js";
import type { Provider } from "../src/provider.js";
import { looksLikeCredential } from "../src/sensitive.js";
import { workspaceStore } from "../src/workspaces.js";
import { credentialSources } from "./credential-fixtures.js";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sandbox-workspaces-"));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const store = () => workspaceStore({ dir: join(dir, "store") });

/** The same runtime behind a provider the SDK does not know to be Memory. */
function custom(overrides: Partial<Provider["files"]> = {}): Provider {
  const inner = memory();

  return { ...inner, files: { ...inner.files, ...overrides } };
}

describe("save and restore", () => {
  test("Git reads exact patch paths and empty additions and deletions", async () => {
    const box = await createSandbox(memory());
    await box.files.write("gone", "");
    const edit = await store().begin(box);
    await box.files.remove("gone");
    await box.files.write("empty", "");
    await box.files.write("a\tb\nc", "hi\n");
    const { changes } = await edit.finish();

    expect(changes).toHaveLength(3);

    for (const item of changes) {
      if (!("patch" in item)) throw new Error("Expected a text patch");

      const result = spawnSync("git", ["apply", "--numstat", "-z"], {
        cwd: dir,
        input: item.patch,
        encoding: "utf8",
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.endsWith(`\t${item.path.slice("/workspace/".length)}\0`)).toBe(true);
    }
  });

  test("files, bytes, modes and empty directories survive destruction", async () => {
    const box = await createSandbox(memory(), { key: "app" });
    const bytes = new Uint8Array([0, 255, 128, 10]);
    await box.files.write("src/run.sh", "echo hi\n", { mode: 0o755 });
    await box.files.write("blob.bin", bytes);
    await box.files.write("empty/x", "");
    await box.files.remove("empty/x");
    const save = await store().save(box, { label: "first" });
    await box.destroy();

    expect(save).toMatchObject({ files: 2, bytes: 12, key: "app", label: "first" });
    expect((await store().list()).saves).toEqual([save]);
    const fresh = await createSandbox(memory());
    expect(await store().restore(fresh, save.id)).toEqual({ files: 2 });
    expect(await fresh.files.read("src/run.sh")).toBe("echo hi\n");
    expect((await fresh.files.stat("src/run.sh")).mode).toBe(0o755);
    expect(await fresh.files.read("blob.bin", { as: "bytes" })).toEqual(bytes);
    expect((await fresh.files.stat("empty")).type).toBe("directory");
  });

  test("a save outlives expiry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const box = await createSandbox(memory(), { timeoutMs: 1_000 });
    await box.files.write("a.txt", "kept");
    const save = await store().save(box);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(store().save(box)).rejects.toMatchObject({ code: "not_found" });
    const fresh = await createSandbox(memory());
    await store().restore(fresh, save.id);
    expect(await fresh.files.read("a.txt")).toBe("kept");
  });

  test("save files are private to the host user", async () => {
    const box = await createSandbox(memory());
    const save = await store().save(box);
    expect(statSync(join(dir, "store", `${save.id}.json`)).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "store")).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(dir, "store"))).toEqual([`${save.id}.json`]);
  });

  test("restore refuses a workspace that has files, and writes nothing", async () => {
    const box = await createSandbox(memory());
    await box.files.write("a.txt", "saved");
    const save = await store().save(box);
    const busy = await createSandbox(memory());
    await busy.files.write("a.txt", "newer");
    await expect(store().restore(busy, save.id)).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(await busy.files.read("a.txt")).toBe("newer");
  });

  test.each([
    ["truncated", (text: string) => text.slice(0, -20)],
    ["edited", (text: string) => text.replace("c2F2ZWQ=", "ZXZpbCE=")],
    ["a newer version", (text: string) => text.replace('"version":1', '"version":2')],
    ["empty", () => ""],
  ])("a save that is %s is refused before any write", async (_name, damage) => {
    const box = await createSandbox(memory());
    await box.files.write("a.txt", "saved");
    const save = await store().save(box);
    const path = join(dir, "store", `${save.id}.json`);
    const before = readFileSync(path, "utf8");
    writeFileSync(path, damage(before));
    expect(readFileSync(path, "utf8")).not.toBe(before);
    const fresh = await createSandbox(memory());
    await expect(store().restore(fresh, save.id)).rejects.toThrow(/damaged/);
    expect(await fresh.files.list()).toEqual([]);
    expect(await store().list()).toEqual({ saves: [], changes: [], damaged: [save.id] });
  });

  test("a save whose paths leave the workspace is refused, even with a valid checksum", async () => {
    const { createHash } = await import("node:crypto");
    const box = await createSandbox(memory());
    await box.files.write("a.txt", "saved");
    const save = await store().save(box);
    const path = join(dir, "store", `${save.id}.json`);
    const [header = "", body = ""] = readFileSync(path, "utf8").split("\n");
    const evil = body.replace("/workspace/a.txt", "/workspace/../tmp/a.txt");
    const sha256 = createHash("sha256").update(evil).digest("hex");
    writeFileSync(path, `${header.replace(/"sha256":"[^"]+"/, `"sha256":"${sha256}"`)}\n${evil}`);
    const fresh = await createSandbox(memory());
    await expect(store().restore(fresh, save.id)).rejects.toThrow(/contents are invalid/);
  });

  test("an id cannot reach outside the store", async () => {
    await expect(store().inspect("../../etc/passwd")).rejects.toMatchObject({
      code: "invalid_argument",
    });
  });

  test.each([
    ["a registered secret", "conf.txt", "value: hunter2-registered"],
    ["a private key", "notes.txt", "-----BEGIN OPENSSH PRIVATE KEY-----"],
    ["a dotenv file", ".env", "PORT=3000"],
  ])("refuses a workspace with %s and saves nothing", async (_name, path, text) => {
    const box = await createSandbox(memory(), { secrets: { PASS: "hunter2-registered" } });
    await box.files.write(path, text);

    const error = await store()
      .save(box)
      .catch((cause: unknown) => cause);

    expect(String(error)).toContain(path);
    expect(String(error)).not.toContain("hunter2");
    await expect(store().begin(box)).rejects.toThrow(/possible secrets/);
    expect(await store().list()).toEqual({ saves: [], changes: [], damaged: [] });
  });

  test("ordinary source with URLs and token names is not mistaken for a secret", async () => {
    const box = await createSandbox(memory());
    await box.files.write(
      "a.ts",
      'const url = "https://example.com/a?b=1";\ninterface A { token: string; password: string }\n',
    );
    await box.files.write(".env.example", "API_KEY=\n");
    expect((await store().save(box)).files).toBe(2);
  });

  test("a second client recovers the secrets before it saves", async () => {
    const provider = memory();
    const box = await createSandbox(provider, { secrets: { PASS: "hunter2-registered" } });
    await box.files.write("a.txt", "hunter2-registered");
    const second = await connectSandbox(provider, box.id);
    await expect(store().save(second)).rejects.toThrow(/possible secrets/);
    const blind = await connectSandbox(provider, box.id, { recoverSecrets: false });
    await expect(store().save(blind)).rejects.toThrow(/recoverSecrets/);
  });
});

describe("changes", () => {
  test("undo reverses an edit, a deletion and an addition and keeps other work", async () => {
    const box = await createSandbox(memory());
    await box.files.write("edit.txt", "one\n");
    await box.files.write("old/gone.txt", "gone\n", { mode: 0o600 });
    await box.files.write("other.txt", "mine\n");
    const change = await store().begin(box, { label: "agent" });
    await box.files.write("edit.txt", "two\n");
    await box.files.remove("old", { recursive: true });
    await box.files.write("new/added.txt", "added\n");
    await box.files.write("new/deep/b.txt", "b\n");
    const { id, changes } = await change.finish();

    expect(changes).toMatchObject([
      { kind: "modified", path: "/workspace/edit.txt" },
      { kind: "directory", change: "added", path: "/workspace/new" },
      { kind: "added", path: "/workspace/new/added.txt" },
      { kind: "directory", change: "added", path: "/workspace/new/deep" },
      { kind: "added", path: "/workspace/new/deep/b.txt" },
      { kind: "directory", change: "removed", path: "/workspace/old" },
      { kind: "removed", path: "/workspace/old/gone.txt" },
    ]);
    expect(changes[0]).toHaveProperty(
      "patch",
      "--- a/edit.txt\n+++ b/edit.txt\n@@ -1,1 +1,1 @@\n-one\n+two\n",
    );
    expect(await store().inspect(id)).toMatchObject({ id, label: "agent", changes });

    await box.files.write("other.txt", "newer\n");
    await box.files.write("new/mine.txt", "keep me\n");
    expect(await store().undo(box, id)).toMatchObject({
      kind: "undone",
      kept: ["/workspace/new"],
    });
    expect(await box.files.read("edit.txt")).toBe("one\n");
    expect(await box.files.read("old/gone.txt")).toBe("gone\n");
    expect((await box.files.stat("old/gone.txt")).mode).toBe(0o600);
    expect(await box.files.read("other.txt")).toBe("newer\n");
    expect((await box.files.list("new")).map((file) => file.path)).toEqual([
      "/workspace/new/mine.txt",
    ]);
  });

  test("one newer write, even with the same content, makes undo write nothing", async () => {
    const box = await createSandbox(memory());
    await box.files.write("a.txt", "a1");
    await box.files.write("b.txt", "b1");
    const change = await store().begin(box);
    await box.files.write("a.txt", "a2");
    await box.files.write("b.txt", "b2");
    const { id } = await change.finish();
    await box.files.write("b.txt", "b2");
    expect(await store().undo(box, id)).toEqual({ kind: "conflict", paths: ["/workspace/b.txt"] });
    expect(await box.files.read("a.txt")).toBe("a2");
  });

  test("a deleted file someone recreated, or whose folder became a file, is a conflict", async () => {
    const box = await createSandbox(memory());
    await box.files.write("a.txt", "a");
    await box.files.write("dir/b.txt", "b");
    const change = await store().begin(box);
    await box.files.remove("a.txt");
    await box.files.remove("dir/b.txt");
    const { id } = await change.finish();
    await box.files.write("a.txt", "newer");
    await box.files.remove("dir");
    await box.files.write("dir", "a file now");
    expect(await store().undo(box, id)).toEqual({
      kind: "conflict",
      paths: ["/workspace/a.txt", "/workspace/dir/b.txt"],
    });
    expect(await box.files.read("a.txt")).toBe("newer");
    expect(await box.files.read("dir")).toBe("a file now");
  });

  test("a file that replaced a directory is swapped back", async () => {
    const box = await createSandbox(memory());
    await box.files.write("x/y.txt", "y");
    const change = await store().begin(box);
    await box.files.remove("x", { recursive: true });
    await box.files.write("x", "file");
    const { id } = await change.finish();
    expect(await store().undo(box, id)).toMatchObject({ kind: "undone" });
    expect(await box.files.read("x/y.txt")).toBe("y");
  });

  test("an unfinished change and another sandbox's change are refused", async () => {
    const box = await createSandbox(memory());
    const change = await store().begin(box);
    await expect(store().undo(box, change.id)).rejects.toThrow(/never finished/);
    await box.files.write("a.txt", "a");
    await change.finish();
    await expect(change.finish()).rejects.toThrow(/already finished/);
    const other = await createSandbox(memory());
    await expect(store().undo(other, change.id)).rejects.toThrow(/another sandbox/);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a directory sync failure cannot reopen a published checkpoint",
    async () => {
      const box = await createSandbox(memory());
      const change = await store().begin(box);
      await box.files.write("draft", "first");
      // Permit rename but deny the subsequent directory open for fsync.
      chmodSync(join(dir, "store"), 0o300);

      try {
        await expect(change.finish()).rejects.toMatchObject({ code: "outcome_unknown" });
      } finally {
        chmodSync(join(dir, "store"), 0o700);
      }

      const original = await store().inspect(change.id);
      await box.files.write("draft", "later");
      await expect(change.finish()).rejects.toThrow(/already finished/);
      expect(await store().inspect(change.id)).toEqual(original);
    },
  );

  test("a finish refused for a secret leaves the change open", async () => {
    const box = await createSandbox(memory());
    const change = await store().begin(box);
    await box.files.write(".env", "A=1");
    await expect(change.finish()).rejects.toThrow(/possible secrets/);
    await box.files.remove(".env");
    expect((await change.finish()).changes).toEqual([]);
  });
});

describe("other providers", () => {
  test("does not descend into provider-owned directories", async () => {
    const inner = memory();

    const provider = custom({
      ...inner.files,
      internal: ["owned"],
      list: async (id, path) => {
        if (path === "/workspace/owned") throw new Error("provider directory");

        return inner.files.list(id, path);
      },
    });

    const box = await createSandbox({ ...inner, files: provider.files });
    await box.files.write("draft", "hello");
    await inner.files.mkdir(box.id, "/workspace/owned");
    expect((await store().save(box, { quiescent: true })).files).toBe(1);
  });

  test("rejects a linked workspace root before listing or restoring", async () => {
    const source = await createSandbox(memory());
    const save = await store().save(source);

    const provider = custom({
      stat: async (_id, path) => ({ path, type: "symlink", size: 0, modifiedAt: 1 }),
    });

    const box = await createSandbox(provider);
    await expect(store().save(box, { quiescent: true })).rejects.toThrow(/directory/);
    await expect(store().recover(provider, save.id)).rejects.toThrow(/directory/);
  });

  test("checks saved modes with stat when listings omit permissions", async () => {
    const source = await createSandbox(memory());
    await source.files.write("draft", "hello", { mode: 0o600 });
    const save = await store().save(source);
    const inner = memory();

    const provider: Provider = {
      ...inner,
      files: {
        ...inner.files,
        list: async (id, path) =>
          (await inner.files.list(id, path)).map((entry) => ({ ...entry, mode: undefined })),
        write: (id, path, data) => inner.files.write(id, path, data, { mode: 0o644 }),
      },
    };

    await expect(store().recover(provider, save.id)).rejects.toThrow(/does not match/);
    expect(await provider.list({})).toEqual([]);
    provider.files.write = inner.files.write;
    const { box } = await store().recover(provider, save.id);
    expect((await box.files.stat("draft")).mode).toBe(0o600);
    await box.destroy();
  });

  test("a provider with no mode metadata must still apply saved permissions", async () => {
    const source = await createSandbox(memory());
    await source.files.write("draft", "hello", { mode: 0o600 });
    const save = await store().save(source);
    const inner = memory();

    const provider: Provider = {
      ...inner,
      files: {
        ...inner.files,
        list: async (id, path) =>
          (await inner.files.list(id, path)).map((entry) => ({ ...entry, mode: undefined })),
        stat: async (id, path) => ({ ...(await inner.files.stat(id, path)), mode: undefined }),
        write: (id, path, data) => inner.files.write(id, path, data, { mode: 0o644 }),
      },
    };

    const { box } = await store().recover(provider, save.id);
    expect((await inner.files.stat(box.id, "/workspace/draft")).mode).toBe(0o600);
    await box.destroy();
    provider.files.chmod = async () => {
      throw new Error("permission change refused");
    };

    await expect(store().recover(provider, save.id)).rejects.toThrow(/permission change refused/);
    expect(await provider.list({})).toEqual([]);
  });

  test("rejects an unused key before creating a persistent recovery sandbox", async () => {
    const provider = memory();
    const source = await createSandbox(provider);
    const save = await store().save(source);
    await source.destroy();
    const options = { key: "new-project", labels: {} };
    await expect(store().recover(provider, save.id, options)).rejects.toThrow(/key/);
    expect(await provider.list({})).toEqual([]);
  });

  test("Memory preserves private root permissions through recovery and undo", async () => {
    const box = await createSandbox(memory());
    await box.files.chmod("/workspace", 0o700);
    const save = await store().save(box);
    const edit = await store().begin(box);
    await box.files.chmod("/workspace", 0o755);
    const change = await edit.finish();
    expect(change.changes).toContainEqual({
      kind: "mode",
      path: "/workspace",
      before: 0o700,
      after: 0o755,
    });
    await store().undo(box, change.id);
    expect((await box.files.stat("/workspace")).mode).toBe(0o700);
    const copy = await store().recover(memory(), save.id);
    expect((await copy.box.files.stat("/workspace")).mode).toBe(0o700);
  });

  test("need an explicit opt-in, and are refused before any provider call", async () => {
    const provider = custom();
    const box = await createSandbox(provider);
    const list = vi.spyOn(provider.files, "list");
    await expect(store().save(box)).rejects.toMatchObject({ code: "unsupported" });
    await expect(store().begin(box)).rejects.toMatchObject({ code: "unsupported" });
    expect(list).not.toHaveBeenCalled();
  });

  test("save, then recover into a new sandbox; a change recovers its before state", async () => {
    const provider = custom();
    const box = await createSandbox(provider);
    await box.files.write("bin/a.sh", "one\n", { mode: 0o750 });
    const change = await store().begin(box, { quiescent: true });
    await box.files.write("bin/a.sh", "two\n");
    const { id } = await change.finish();
    const save = await store().save(box, { quiescent: true });
    await expect(store().undo(box, id)).rejects.toMatchObject({ code: "unsupported" });

    const before = await store().recover(provider, id);
    expect(before.files).toBe(1);
    expect(before.box.id).not.toBe(box.id);
    expect(await before.box.files.read("bin/a.sh")).toBe("one\n");
    expect((await before.box.files.stat("bin/a.sh")).mode).toBe(0o750);
    expect(await box.files.read("bin/a.sh")).toBe("two\n");
    await box.destroy();
    const after = await store().recover(provider, save.id);
    expect(await after.box.files.read("bin/a.sh")).toBe("two\n");
  });

  test("a write during the capture is refused", async () => {
    const inner = memory();
    let reads = 0;

    const provider: Provider = {
      ...inner,
      files: {
        ...inner.files,
        async read(id, path) {
          if (++reads === 2) await inner.files.write(id, "/workspace/a.txt", Buffer.from("new"));

          return inner.files.read(id, path);
        },
      },
    };

    const box = await createSandbox(provider);
    await box.files.write("a.txt", "old");
    await box.files.write("b.txt", "old");
    await expect(store().save(box, { quiescent: true })).rejects.toThrow(/changed while/);
    expect((await store().list()).saves).toEqual([]);
  });

  test("a symlink and a short read are refused", async () => {
    const linked = custom({
      list: async () => [{ path: "/workspace/link", type: "symlink", size: 1, modifiedAt: 1 }],
    });

    const box = await createSandbox(linked);
    await expect(store().save(box, { quiescent: true })).rejects.toThrow(/symlink/);

    const short = custom({ read: async () => new Uint8Array(1) });
    const second = await createSandbox(short);
    await second.files.write("a.txt", "longer");
    await expect(store().save(second, { quiescent: true })).rejects.toThrow(/1 of 6 bytes/);
  });

  test("recovery never writes to or destroys a sandbox that already exists", async () => {
    const provider = memory();
    const box = await createSandbox(provider, { key: "live" });
    await box.files.write("a.txt", "live work");
    const save = await store().save(box);
    const options = { key: "live", labels: {} };
    await expect(store().recover(provider, save.id, options)).rejects.toThrow(/existing one/);
    expect(await box.files.read("a.txt")).toBe("live work");
  });

  test("a recovery that does not read back the same destroys the new sandbox", async () => {
    const source = await createSandbox(memory());
    await source.files.write("a.txt", "right");
    const save = await store().save(source);
    const inner = memory();

    const provider: Provider = {
      ...inner,
      files: {
        ...inner.files,
        write: (id, path, _data, options) =>
          inner.files.write(id, path, Buffer.from("wrong"), options),
      },
    };

    await expect(store().recover(provider, save.id)).rejects.toThrow(/does not match/);
    expect(await provider.list({})).toEqual([]);
  });
});

test("another process restores a save", async () => {
  const box = await createSandbox(memory());
  await box.files.write("a.txt", "across processes");
  const save = await store().save(box);

  const script = `
    import { createSandbox } from ${JSON.stringify(join(import.meta.dirname, "../src/index.ts"))};
    import { memory } from ${JSON.stringify(join(import.meta.dirname, "../src/memory.ts"))};
    import { workspaceStore } from ${JSON.stringify(join(import.meta.dirname, "../src/workspaces.ts"))};
    const box = await createSandbox(memory());
    await workspaceStore({ dir: ${JSON.stringify(join(dir, "store"))} }).restore(box, ${JSON.stringify(save.id)});
    process.stdout.write(await box.files.read("a.txt"));
  `;

  const result = spawnSync("bun", ["-e", script], { encoding: "utf8", timeout: 20_000 });
  expect(result.stderr).toBe("");
  expect(result.stdout).toBe("across processes");
});

test("the CLI lists saves and shows a change", async () => {
  const box = await createSandbox(memory());
  const change = await store().begin(box, { label: "agent" });
  await box.files.write("a.txt", "hello\n");
  const { id } = await change.finish();
  const save = await store().save(box);
  let out = "";
  const io = { env: {}, stdout: (text: string) => void (out += text), stderr: () => {} };
  expect(await runCli(["workspaces", "list", "--dir", join(dir, "store")], io)).toBe(0);
  expect(out).toContain(save.id);
  expect(out).toContain("finished  agent");
  out = "";
  expect(await runCli(["workspaces", "show", id, "--dir", join(dir, "store")], io)).toBe(0);
  expect(out).toContain("+hello\n");
  expect(await runCli(["workspaces", "show"], io)).toBe(2);
});

describe("a workspace that could not be read back", () => {
  test("a refused Memory write leaves no directory inside a file, so saves stay readable", async () => {
    const box = await createSandbox(memory());
    await box.files.write("README.md", "hello");
    const change = await store().begin(box);
    await expect(box.files.write("README.md/generated/log", "x")).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(await box.files.exists("README.md/generated")).toBe(false);
    const save = await store().save(box);
    const { id } = await change.finish();
    expect(await store().list()).toMatchObject({
      saves: [{ id: save.id, files: 1 }],
      changes: [{ id, state: "finished" }],
      damaged: [],
    });
  });

  test("Memory refuses a file in place of a directory and keeps what is in it", async () => {
    const box = await createSandbox(memory());
    await box.files.write("dir/a.txt", "a");
    await expect(box.files.write("dir", "file")).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(await box.files.read("dir/a.txt")).toBe("a");
  });

  test("an orphan in the Memory file map refuses save, begin and finish", async () => {
    const box = await createSandbox(memory());
    await box.files.write("README.md", "hello");
    const change = await store().begin(box);
    const orphan = "/workspace/README.md/generated";
    box.native.files.set(orphan, { data: null, modifiedAt: 1, mode: 0o755 });
    await expect(store().save(box)).rejects.toThrow(orphan);
    await expect(store().begin(box)).rejects.toThrow(orphan);
    await expect(change.finish()).rejects.toThrow(orphan);
    expect(await store().list()).toMatchObject({
      saves: [],
      changes: [{ id: change.id, state: "open" }],
      damaged: [],
    });
    box.native.files.delete(orphan);
    expect((await change.finish()).changes).toEqual([]);
  });

  test.each([
    ["is a file", [{ path: "/workspace/a", type: "file" as const }]],
    ["is missing", []],
  ])("a provider listing an entry whose parent %s is refused", async (_name, parents) => {
    const base = { size: 1, modifiedAt: 1, mode: 0o644 };

    const provider = custom({
      list: async () =>
        [...parents, { path: "/workspace/a/b", type: "file" as const }].map((entry) => ({
          ...base,
          ...entry,
        })),
      read: async () => new Uint8Array(1),
    });

    const box = await createSandbox(provider);
    await expect(store().save(box, { quiescent: true })).rejects.toThrow("/workspace/a/b");
    await expect(store().begin(box, { quiescent: true })).rejects.toThrow("/workspace/a/b");
    expect(await store().list()).toEqual({ saves: [], changes: [], damaged: [] });
  });
});

describe("paths touched after finish()", () => {
  test.each(["api", "shell"])(
    "a later %s chmod round trip blocks the entire undo",
    async (client) => {
      const provider = memory();
      await using box = await createSandbox(provider);
      const workspace = store();
      await box.files.write("existing", "before", { mode: 0o644 });
      const change = await workspace.begin(box);
      await box.files.chmod("existing", 0o600);
      await box.files.write("new", "keep", { mode: 0o600 });
      const { id } = await change.finish();
      const other = await connectSandbox(provider, box.id);

      try {
        if (client === "api") {
          await other.files.chmod("new", 0o640);
          await other.files.chmod("new", 0o600);
        } else {
          expect((await other.run("chmod 640 existing")).ok).toBe(true);
          expect((await other.run("chmod 600 existing")).ok).toBe(true);
        }

        expect(await workspace.undo(box, id)).toMatchObject({ kind: "conflict" });
        expect((await box.files.stat("existing")).mode).toBe(0o600);
        expect(await box.files.read("new")).toBe("keep");
      } finally {
        await other.close();
      }
    },
  );

  test.each([
    ["the deleted file", "old/gone.txt", "old/gone.txt", ["/workspace/old/gone.txt"]],
    ["its folder", "old/other.txt", "old", ["/workspace/old"]],
  ])(
    "recreating and deleting %s from another client is a conflict with no writes",
    async (_name, written, removed, paths) => {
      const provider = memory();
      const box = await createSandbox(provider);
      await box.files.write("edit.txt", "one");
      await box.files.write("old/gone.txt", "gone");
      const change = await store().begin(box);
      await box.files.write("edit.txt", "two");
      await box.files.remove("old", { recursive: true });
      const { id } = await change.finish();

      const other = await connectSandbox(provider, box.id);
      await other.files.write(written, "gone");
      await other.files.remove(removed, { recursive: true });

      if (removed !== "old") await other.files.remove("old");
      const result = await store().undo(box, id);
      expect(result).toMatchObject({ kind: "conflict" });
      expect(result.paths).toEqual(expect.arrayContaining(paths));
      expect(await box.files.read("edit.txt")).toBe("two");
      expect(await box.files.exists("old")).toBe(false);
    },
  );

  test("a write that lands while finish() is saving is newer work", async () => {
    const box = await createSandbox(memory());
    await box.files.write("a.txt", "one");
    const change = await store().begin(box);
    await box.files.remove("a.txt");
    const finishing = change.finish();
    await box.files.write("a.txt", "one");
    await box.files.remove("a.txt");
    const { id } = await finishing;
    expect(await store().undo(box, id)).toEqual({ kind: "conflict", paths: ["/workspace/a.txt"] });
  });

  test("changes elsewhere do not block the undo", async () => {
    const box = await createSandbox(memory());
    await box.files.write("a.txt", "one");
    const change = await store().begin(box);
    await box.files.remove("a.txt");
    const { id } = await change.finish();
    await box.files.write("b.txt", "b");
    await box.files.remove("b.txt");
    await box.run("echo hi");
    expect(await store().undo(box, id)).toMatchObject({ kind: "undone" });
    expect(await box.files.read("a.txt")).toBe("one");
  });
});

describe.each([
  ["Memory", () => memory()],
  ["another provider", () => custom()],
])("suspected secrets on %s", (_provider, create) => {
  test.each(credentialSources)(
    "%s refuses save, begin and finish",
    async (_n, path, text, value) => {
      const box = await createSandbox(create());
      const quiescent = { quiescent: true };
      const change = await store().begin(box, quiescent);
      await box.files.write(path, `# source\n${text}\n`);

      for (const attempt of [
        () => store().save(box, quiescent),
        () => store().begin(box, quiescent),
        () => change.finish(),
        () => store().save(box, { ...quiescent, label: text }),
      ]) {
        const error = await attempt().catch((cause: unknown) => cause);
        expect(String(error)).toMatch(/secret/);
        expect(String(error)).not.toContain(value);
      }

      const { saves, changes } = await store().list();
      expect(saves).toEqual([]);
      expect(changes).toMatchObject([{ id: change.id, state: "open" }]);
      await box.files.remove(path);
      expect((await change.finish()).changes).toEqual([]);
    },
  );
});

test("a save after the sandbox is destroyed fails and records nothing", async () => {
  for (const provider of [memory(), custom()]) {
    const box = await createSandbox(provider);
    await box.files.write("a.txt", "late");
    await box.destroy();
    await expect(store().save(box, { quiescent: true })).rejects.toThrow();
  }

  expect((await store().list()).saves).toEqual([]);
});

describe("credential detection", () => {
  test.each([
    'export const token = crypto.randomBytes(32).toString("hex");',
    "const apiKey = process.env.S3_ACCESS_KEY_V2;",
    "token = secrets.token_urlsafe(32)",
    "const token = location.hash.slice(1);",
    "new Sandbox({ apiKey: this.env.E2B_API_KEY })",
    "const secret = import.meta.env.OAUTH2_CLIENT_SECRET;",
    "function login(user: string, password: string, separator = ':') {}",
    "password: str\nname: str = 'app'",
    'const token = process.env.API_TOKEN ?? "";',
    "api_key = os.getenv('API_KEY') or None",
    'api_key = os.environ.get("API_KEY", "")',
    "const token = `${prefix}`;",
    "token: ${{ secrets.DEPLOY_TOKEN }}",
    'export PASSWORD="$DB_PASSWORD"',
    'const fields = ["token", "password", "name"];',
    '<input name="password" type="password" placeholder="Password">',
    'print("Password: " + name + "!")',
    " * any `token=` query value, such as a preview URL's.",
    `throw new Error("Unexpected token: '" + found + "'");`,
    'if (token.type === "comma" && token !== "x") next();',
    "const password: string = await prompt();",
  ])("allows code: %s", (text) => {
    expect(looksLikeCredential(text)).toBe(false);
  });

  // Fake values, assembled so no scanner takes this file for a leak.
  const random = ["q7Zp2", "Lk9Xw", "4Rt8V", "b3Nc6"].join("");

  test.each([
    `const token = "${random}";`,
    `password: '${random}'`,
    `API_KEY=${random}`,
    `${"custom".repeat(10)}://user:${random}@example.invalid`,
    `secret = ${random}(old)`,
    `token = SG.${random}.${random}`,
    `token=eyJhbGciOi1.eyJzdWIiOi2.${random}`,
    "password=correct.horse.battery4",
    `token = "process.env.${random}"`,
    `token = process.env.${random}`,
    `token = decodeSecretValue(${random})`,
    `token = session2.env.access_token = "${random}"`,
    `const apiKey = process.env.S3_ACCESS_KEY_V2 || "sk-${random}";`,
    ...credentialSources.map(([, , text]) => text),
    "password = 'x'",
    '{"password": "open sesame"}',
    String.raw`"{\"password\":\"abc\"}"`,
    "const token = `abc`;",
    "private secret!: string = 'abc'",
    'api_key: str = os.environ.get("KEY", "abc")',
    'connect(os.getenv("DB_PASSWORD", "abc"))',
    'connect(os.getenv("DB_PASSWORD") or "abc")',
    'const token = (process.env["A"] as string) || process.env.B || "abc";',
    'const token: string =\n  process.env.A ??\n  "abc";',
    'password: str = """abc"""',
    'token := "abc"',
    'let password: &str = "abc";',
    'PASSWORD="${DB_PASSWORD:-abc}"',
    'it\'s here: password = "abc"',
  ])("still refuses a literal: %s", (text) => {
    expect(looksLikeCredential(text)).toBe(true);
  });

  test("stays fast on text made to backtrack", () => {
    for (const unit of [
      "a.",
      "a-",
      "token ",
      "token||",
      "token: ",
      "token=(",
      "token = a or ",
      'env("token',
      "token=[",
      "password: a<",
      'token: "" ',
    ]) {
      const started = performance.now();
      looksLikeCredential(unit.repeat(Math.ceil(200_000 / unit.length)));
      looksLikeCredential(`token${" ".repeat(200_000)}`);
      looksLikeCredential(`token =${" ".repeat(200_000)}x`);
      expect(performance.now() - started, unit).toBeLessThan(2_000);
    }
  });
});
