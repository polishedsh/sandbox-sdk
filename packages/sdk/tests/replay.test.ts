import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runCli } from "../src/cli/run.js";
import { createSandbox } from "../src/index.js";
import { memory } from "../src/memory.js";
import { createRecorder, openReplay } from "../src/replay.js";
import { credentialSources } from "./credential-fixtures.js";

let dir = "";
let file = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sandbox-replay-"));
  file = join(dir, "nested", "session.replay");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function record() {
  let calls = 0;

  const provider = memory({
    handlers: {
      count: ({ stdout }) => {
        stdout(`call ${++calls}\n`);

        return 3;
      },
    },
  });

  const recorder = createRecorder({ file });
  const box = await createSandbox(provider, { onEvent: recorder.onEvent });
  await box.files.write("a.txt", "file body");
  await box.run("count");
  await box.files.read("missing.txt").catch(() => {});
  await box.destroy();
  await recorder.close();

  return { calls: () => calls };
}

function cli() {
  let out = "";
  const io = { env: {}, stdout: (text: string) => void (out += text), stderr: () => {} };

  return {
    run: (...args: string[]) => {
      out = "";

      return runCli(args, io);
    },
    out: () => out,
  };
}

describe("recorder and replay", () => {
  test("flush joins an in-progress or completed close", async () => {
    const recorder = createRecorder({ file });
    await Promise.all([recorder.close(), recorder.flush()]);
    await recorder.flush();
    expect((await openReplay(file)).ending).toBe("complete");
  });

  test("a rejected preview does not lose later operations", async () => {
    const recorder = createRecorder({ file });
    const box = await createSandbox(memory(), { onEvent: recorder.onEvent });
    await expect(box.preview(1.5)).rejects.toThrow();
    await box.destroy();
    await recorder.close();
    const { frames } = await openReplay(file);
    expect(frames.map(({ event }) => event.type)).toEqual([
      "sandbox.create",
      "sandbox.preview",
      "sandbox.destroy",
    ]);
    expect(frames[1]?.event.outcome).toBe("error");
  });

  test("replays every outcome in order and never runs a command", async () => {
    const { calls } = await record();
    expect(calls()).toBe(1);
    const { frames, ending } = await openReplay(file);
    expect(ending).toBe("complete");
    expect(frames.map(({ seq, event }) => [seq, event.type, event.outcome])).toEqual([
      [1, "sandbox.create", "ok"],
      [2, "sandbox.file", "ok"],
      [3, "sandbox.run", "ok"],
      [4, "sandbox.file", "error"],
      [5, "sandbox.destroy", "ok"],
    ]);
    expect(frames[1]?.event).toMatchObject({ operation: "write" });
    expect(frames[2]?.event).toMatchObject({ exitCode: 3, ok: false, timedOut: false });
    expect(frames[3]?.event).toMatchObject({ operation: "read", errorCode: "file_not_found" });
    expect(await cli().run("replay", file)).toBe(0);
    expect(calls()).toBe(1);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("a timeout keeps its outcome", async () => {
    const recorder = createRecorder({ file });
    await using box = await createSandbox(memory(), { onEvent: recorder.onEvent });
    await box.run("sleep 30", { timeoutMs: 20 });
    await recorder.close();
    expect((await openReplay(file)).frames[1]?.event).toMatchObject({ timedOut: true, ok: false });
  });

  test("a cut-off last line is interrupted; any earlier damage is refused", async () => {
    await record();
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n");
    writeFileSync(file, text.slice(0, -10));
    expect(await openReplay(file)).toMatchObject({ ending: "interrupted", frames: { length: 5 } });
    writeFileSync(file, text.replace('"write"', '"chmod"'));
    await expect(openReplay(file)).rejects.toThrow(/line 3/);
    writeFileSync(file, lines.filter((_, index) => index !== 2).join("\n"));
    await expect(openReplay(file)).rejects.toThrow(/line 3/);
    writeFileSync(file, "");
    await expect(openReplay(file)).rejects.toThrow(/Not a Sandbox SDK recording/);
  });

  test("never overwrites a file, and reports events it could not record", async () => {
    await record();
    const before = readFileSync(file, "utf8");
    const recorder = createRecorder({ file });
    const box = await createSandbox(memory(), { onEvent: recorder.onEvent });
    await box.destroy();
    await expect(recorder.flush()).rejects.toThrow(/Events are missing/);
    await expect(recorder.close()).rejects.toThrow(/Events are missing/);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("the CLI steps to a frame and back", async () => {
    await record();
    const { run, out } = cli();
    expect(await run("replay", file, "--step", "3")).toBe(0);
    expect(out()).toContain("5 frames, complete");
    expect(out()).toMatch(/#3 .* sandbox\.run exit 3 /);
    expect(await run("replay", file, "--step", "2")).toBe(0);
    expect(out()).toMatch(/#2 .* sandbox\.file write /);
    expect(await run("replay", file, "--step", "9")).toBe(2);
    expect(await run("replay")).toBe(2);
  });
});

describe("what a recording leaves out", () => {
  const allowed = new Set(
    "type timestamp durationMs outcome errorCode created ok exitCode timedOut truncated ready operation port".split(
      " ",
    ),
  );

  test.each(credentialSources)("%s, wherever it appears", async (_name, _path, text, value) => {
    const provider = memory({
      handlers: { say: ({ stdout }) => (stdout(`${text}\n`), 0), "PASSWORD=plainword": () => 0 },
    });

    const recorder = createRecorder({ file });

    const box = await createSandbox(provider, {
      onEvent: recorder.onEvent,
      key: `key ${value}`,
      secrets: { PASS: "hunter2-registered" },
    });

    await box.run(`say '${text}'`, { cwd: `/workspace/${value}` }).catch(() => {});
    await box.files.write(`${value}/${text.replaceAll("/", "")}.txt`, text);
    await box.files.read(`missing ${text}`).catch(() => {});
    // Its default process name is made from the first word, value included.
    await box.start(`PASSWORD=${value.split(" ")[0]} say`).catch(() => {});
    await box.start(`say '${text}'`, { name: "plainword-fallback" }).catch(() => {});

    await box
      .start("say done", { name: "tiny", ready: { log: /never/ }, readyTimeoutMs: 50 })
      .catch(() => {});

    await box.destroy();
    await recorder.close();

    const recorded = readFileSync(file, "utf8");
    const { frames } = await openReplay(file);
    expect(frames.filter(({ event }) => event.type === "sandbox.start")).toHaveLength(3);

    for (const hidden of [value, "plainword", "say", "hunter2", "workspace", "missing", "memory"])
      expect(recorded).not.toContain(hidden);

    for (const { event } of frames)
      expect(Object.keys(event).filter((name) => !allowed.has(name))).toEqual([]);
    const { run, out } = cli();
    expect(await run("replay", file, "--json")).toBe(0);
    expect(out()).not.toContain(value);
  });

  test("fields and error text the recorder does not know", async () => {
    const recorder = createRecorder({ file });

    const event = {
      type: "sandbox.destroy",
      timestamp: 1,
      provider: "memory",
      durationMs: 1,
      outcome: "error",
      errorCode: "password was plainword",
      output: "plainword",
    };

    // @ts-expect-error A JavaScript caller can pass any text.
    recorder.onEvent(event);
    await recorder.close();
    expect(readFileSync(file, "utf8")).not.toContain("plainword");
    expect((await openReplay(file)).frames[0]?.event).toMatchObject({ errorCode: "provider" });
  });
});
