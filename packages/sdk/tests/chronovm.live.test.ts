import { describe, expect, test, vi } from "vitest";
import { createSandbox } from "../src/index.js";
import { chronovm, type ChronoVMOptions } from "../src/providers/chronovm/index.js";
import { runConformance } from "../src/testing.js";

const credentials = Boolean(process.env.CHRONOVM_API_KEY);

if (credentials) vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const run = process.env.SANDBOX_TEST_RUN_ID ?? `chronovm-${Date.now()}`;

// Every live machine carries this run's label.
function liveProvider(options: ChronoVMOptions = {}) {
  const provider = chronovm(options);
  const create = provider.create;
  provider.create = (input) =>
    create({ ...input, labels: { ...input.labels, "live-run": run } });

  return provider;
}

describe.skipIf(!credentials)("ChronoVM live (billable)", () => {
  runConformance(() => liveProvider(), { live: true });
});

describe.skipIf(!credentials)("ChronoVM live options", { timeout: 240_000 }, () => {
  test("exec runs a command and captures output", async () => {
    const box = await createSandbox(liveProvider());

    try {
      const result = await box.run("echo 'hello from chronovm'");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("hello from chronovm");
    } finally {
      await box.destroy();
    }
  });

  test("file write and read work", async () => {
    const box = await createSandbox(liveProvider());

    try {
      const data = new TextEncoder().encode("test data 123");
      await box.files.write("/workspace/test.txt", data);

      const read = await box.files.read("/workspace/test.txt");
      expect(read).toBe("test data 123");
    } finally {
      await box.destroy();
    }
  });

  test("pause and resume keep state", async () => {
    const box = await createSandbox(liveProvider());

    try {
      // Write a file
      const data = new TextEncoder().encode("persistent");
      await box.files.write("/workspace/state.txt", data);

      // Pause
      await box.pause();

      // Resume
      await box.resume();

      // File should still exist
      const read = await box.files.read("/workspace/state.txt");
      expect(read).toBe("persistent");
    } finally {
      await box.destroy();
    }
  });

  test("snapshot and delete work", async () => {
    const provider = liveProvider();
    const box = await createSandbox(provider);

    try {
      const { id } = await box.snapshot();
      expect(id).toBeTruthy();

      await provider.deleteSnapshot?.(id);
    } finally {
      await box.destroy();
    }
  });

  test("preview URL is returned for a port", async () => {
    const box = await createSandbox(liveProvider());

    try {
      // Start a simple server in the background
      await box.run("python3 -m http.server 8080 &");

      const { url } = await box.preview(8080);
      expect(url).toContain("/edge/app/8080-");
      expect(url).toMatch(/^https:\/\//);
    } finally {
      await box.destroy();
    }
  });

  // destroy deletes the machine, so anything still listed here is a leak.
  test("no machine from this run is left", async () => {
    const live = async () => (await liveProvider().list({ "live-run": run })).map((m) => m.id);

    await expect.poll(live, { timeout: 30_000, interval: 3000 }).toEqual([]);
  });
});