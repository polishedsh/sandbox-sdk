import { describe, expect, it } from "vitest";
import { createSandbox, connectSandbox } from "../src/index.js";
import { runbox } from "../src/providers/runbox/index.js";
import type { Fetch } from "../src/http.js";

const config = { baseUrl: "https://sandbox.example", token: "fixture-token", group: "tests" };

describe("Runbox", () => {
  it("keeps the group token on the configured service and keys scoped to an instance", async () => {
    const calls: string[] = [];

    const fetch: Fetch = async (url, init) => {
      const headers = new Headers(init.headers);
      expect(new URL(url).origin).toBe(config.baseUrl);
      expect(headers.get("authorization")).toBe("Bearer " + config.token);
      expect(headers.get("X-Runbox-Group")).toBe("tests");
      expect(headers.get("X-Runbox-Namespace")).toBe("sandbox-sdk");
      expect(String(init.body)).not.toContain(config.token);
      calls.push(headers.get("X-Runbox-Identity") ?? "");

      return Response.json({ exit_code: 17, stdout: "output" });
    };

    const provider = runbox({ ...config, fetch });
    const box = await createSandbox(provider, { key: "my-key", labels: { suite: "a" } });
    const reopened = await createSandbox(provider, { key: "my-key" });
    expect(reopened.id).toBe(box.id);
    expect(await provider.list({ suite: "b" })).toEqual([]);
    const result = await box.run("exit 17");
    expect(result.exitCode).toBe(17);
    expect(result.stdout).toBe("output");
    await expect(runbox(config).destroy(box.id)).rejects.toMatchObject({ code: "not_found" });
    await reopened.close();
    await box.destroy();
    expect(new Set(calls)).toEqual(new Set([box.id]));
    await expect(connectSandbox(provider, box.id)).rejects.toMatchObject({ code: "not_found" });
  });
  it("preserves binary data and passes paths through query parameters", async () => {
    const data = new Uint8Array([0, 255, 42]);

    const fetch: Fetch = async (url, init) => {
      expect(new URL(url).searchParams.get("path")).toBe("目录/q ?#&.bin");

      if (init.method === "PUT")
        expect(new Uint8Array(await new Response(init.body).arrayBuffer())).toEqual(data);

      return new Response(data);
    };

    const provider = runbox({ ...config, fetch });
    const { id } = await provider.create({ labels: {} });
    const path = "/workspace/目录/q ?#&.bin";
    await provider.files.write(id, path, data);
    expect(await provider.files.read(id, path)).toEqual(data);

    for (const invalid of [
      "/workspace/../outside",
      "/workspace/dir\\bad",
      "/workspace-other/x",
      "/etc/passwd",
    ]) {
      await expect(provider.files.read(id, invalid)).rejects.toMatchObject({
        code: "invalid_argument",
      });
    }
  });
  it("distinguishes missing files from a failed deletion and keeps failed handles", async () => {
    const provider = runbox({
      ...config,
      fetch: async () => Response.json({ message: config.token }, { status: 404 }),
    });

    const { id } = await provider.create({ labels: {} });
    await expect(provider.files.read(id, "/workspace/missing")).rejects.toMatchObject({
      code: "file_not_found",
    });
    await expect(provider.destroy(id)).rejects.toMatchObject({
      code: "not_found",
      message: expect.not.stringContaining(config.token),
    });
    expect((await provider.connect(id)).id).toBe(id);
  });
  it("retries deletion only after an explicit busy response", async () => {
    const errors = ["busy", "conflict"];
    let calls = 0;

    const provider = runbox({
      ...config,
      fetch: async () => {
        calls++;
        const code = errors.shift();

        return code ? Response.json({ code }, { status: 409 }) : new Response();
      },
    });

    const { id } = await provider.create({ labels: {} });

    await expect(provider.destroy(id)).rejects.toThrow();
    expect(calls).toBe(2);
    await provider.destroy(id);
    expect(calls).toBe(3);
  });

  it("omits the root query and only treats a missing workspace root as empty", async () => {
    const paths: (string | null)[] = [];

    const provider = runbox({
      ...config,
      fetch: async (url) => {
        paths.push(new URL(url).searchParams.get("path"));

        return Response.json({}, { status: 404 });
      },
    });

    const { id } = await provider.create({ labels: {} });

    expect(await provider.files.list(id, "/workspace")).toEqual([]);
    await expect(provider.files.list(id, "/workspace/missing")).rejects.toMatchObject({
      code: "file_not_found",
    });
    expect(paths).toEqual([null, "missing"]);
  });

  it("reads live events and fails if the stream ends before the exit record", async () => {
    const output = JSON.stringify({ type: "output", data: "streamed" }) + "\n";
    const done = JSON.stringify({ type: "exit", result: { exit_code: 0 } }) + "\n";
    const responses = [output + done, output];
    const provider = runbox({ ...config, fetch: async () => new Response(responses.shift()) });
    const { id } = await provider.create({ labels: {} });
    const chunks: string[] = [];

    const input = {
      command: "echo streamed",
      env: {},
      cwd: "/workspace",
      timeoutMs: 1000,
      streaming: true,
      onChunk({ text }: { text: string }) {
        chunks.push(text);
      },
    };

    expect(await provider.exec(id, input)).toEqual({ timedOut: false, exitCode: 0 });
    expect(chunks).toEqual(["streamed"]);
    await expect(provider.exec(id, input)).rejects.toMatchObject({ code: "outcome_unknown" });
  });
  it("rejects unsafe origins and options that the existing group cannot enforce", async () => {
    for (const baseUrl of [
      "http://example.org",
      "https://user@host",
      "https://example.org?token=x",
    ]) {
      expect(() => runbox({ ...config, baseUrl })).toThrow();
    }

    const provider = runbox(config);

    const box = await provider.create({ labels: {}, ports: [8080] });

    await expect(provider.previewUrl(box.id, 8080)).rejects.toMatchObject({ code: "unsupported" });

    for (const option of [
      { network: "none" as const },
      { timeoutMs: 100 },
      { size: "large" as const },
    ]) {
      await expect(provider.create({ labels: {}, ...option })).rejects.toMatchObject({
        code: "unsupported",
      });
    }
  });
});
