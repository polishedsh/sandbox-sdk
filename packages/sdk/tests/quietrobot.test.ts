import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { SandboxError } from "../src/errors.js";
import {
  CpuClassMismatch,
  quietrobot,
  resolveConfig,
  resolveCpuClass,
} from "../src/providers/quietrobot/index.js";
import { sizeOf } from "../src/providers/quietrobot/wire.js";
import { fakeServer, type FakeServer } from "./http-fake.js";

let server: FakeServer;

beforeEach(async () => {
  server = await fakeServer();
});

afterEach(async () => {
  await server.close();
});

/** The fields a test changes on a sandbox answer. */
interface SandboxFields {
  status?: string;
  cpuClass?: string;
  metadata?: Record<string, string>;
  resumedFrom?: "warm" | "cold";
}

const sandbox = (fields: SandboxFields = {}) => ({
  id: "sbx_1",
  status: "running",
  cpuClass: "performance",
  cpus: 1,
  memoryMb: 2048,
  metadata: { "sandbox-sdk": "1" },
  createdAt: "2026-12-08T12:00:00Z",
  ...fields,
});

/** The fields a test changes on an execution answer. */
interface ExecutionFields {
  status?: string;
  exitCode?: number | null;
  stdout?: string;
}

const ran = (fields: ExecutionFields = {}) => ({
  id: "exe_1",
  status: "completed",
  exitCode: 0,
  stdout: "",
  stderr: "",
  ...fields,
});

const provider = (cpuClass = "performance") =>
  quietrobot({ apiKey: "qr_test_key", baseUrl: `${server.url}/`, cpuClass });

// The JSON body the adapter sent on its `index`th call to `route`.
const body = (route: string, index = 0) => JSON.parse(server.calls(route)[index]!.body.toString());

async function rejection(promise: Promise<unknown>): Promise<SandboxError> {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );

  if (!(error instanceof SandboxError)) throw new Error("expected a SandboxError");

  return error;
}

describe("quietrobot configuration", () => {
  test("refuses a base URL that would send the key unencrypted", () => {
    const env = { QR_API_KEY: "qr_k", QR_BASE_URL: "http://api.quietrobot.ai" };

    expect(() => resolveConfig({}, env)).toThrow(/https/);
    expect(resolveConfig({ baseUrl: "http://127.0.0.1:3000" }, env).baseUrl).toBe(
      "http://127.0.0.1:3000",
    );
  });

  test("asks for Standard unless the option or QR_CPU_CLASS names another class", () => {
    expect(resolveCpuClass({}, {})).toBe("standard");
    expect(resolveCpuClass({}, { QR_CPU_CLASS: "Performance" })).toBe("performance");
    expect(resolveCpuClass({ cpuClass: "standard" }, { QR_CPU_CLASS: "performance" })).toBe(
      "standard",
    );
    expect(() => resolveCpuClass({}, { QR_CPU_CLASS: "turbo" })).toThrow(/standard, performance/);
  });

  test("reads QR_API_KEY and QR_BASE_URL, and refuses a missing key as auth", () => {
    expect(
      resolveConfig({}, { QR_API_KEY: " qr_k ", QR_BASE_URL: "https://api.example//" }),
    ).toEqual({
      apiKey: "qr_k",
      baseUrl: "https://api.example",
    });
    expect(resolveConfig({}, { QR_API_KEY: "qr_k" }).baseUrl).toBe("https://api.quietrobot.ai");

    let error: unknown;

    try {
      resolveConfig({}, {});
    } catch (cause) {
      error = cause;
    }

    expect(error).toBeInstanceOf(SandboxError);
    expect(error).toMatchObject({ code: "auth" });
  });

  test("maps size presets to the bench's 1/1, 2/4 and 4/8, and has no disk option", () => {
    expect(sizeOf("small")).toEqual({ cpus: 1, memoryMb: 1024 });
    expect(sizeOf("medium")).toEqual({ cpus: 2, memoryMb: 4096 });
    expect(sizeOf("large")).toEqual({ cpus: 4, memoryMb: 8192 });
    expect(sizeOf({ cpu: 2, memoryMb: 4096 })).toEqual({ cpus: 2, memoryMb: 4096 });
    expect(sizeOf(undefined)).toBeUndefined();
    expect(() => sizeOf({ cpu: 1, memoryMb: 1024, diskGb: 10 })).toThrow(/no disk size/);
  });
});

describe("quietrobot create", () => {
  test("deletes a sandbox whose create answer it cannot read", async () => {
    server.on("POST /api/v1/sandboxes", { json: { id: "sbx_1" } });
    server.on("DELETE /api/v1/sandboxes/sbx_1", { status: 204 });

    await rejection(provider().create({ labels: {} }));

    expect(server.calls("DELETE /api/v1/sandboxes/sbx_1")).toHaveLength(1);
  });

  test("asks for the class, size and template, keeps labels in metadata and makes /workspace", async () => {
    server.on("POST /api/v1/sandboxes", {
      status: 201,
      json: { ...sandbox({ metadata: {} }), run: ran() },
    });

    const info = await provider().create({
      labels: { run: "r1" },
      key: "k1",
      size: { cpu: 2, memoryMb: 4096 },
      env: { A: "1" },
    });

    expect(info).toEqual({
      id: "sbx_1",
      key: "k1",
      labels: { run: "r1" },
      createdAt: Date.parse("2026-12-08T12:00:00Z"),
      state: "running",
    });
    expect(body("POST /api/v1/sandboxes")).toEqual({
      template: "base",
      cpuClass: "performance",
      cpus: 2,
      memoryMb: 4096,
      env: { A: "1" },
      metadata: { "sandbox-sdk": "1", "sdk-key": "k1", "label:run": "r1" },
      run: {
        cmd: "mkdir -p /home/sandbox/workspace && { [ -e /workspace ] || sudo ln -sfn /home/sandbox/workspace /workspace; }",
        timeoutMs: 30_000,
      },
    });
    expect(server.calls("POST /api/v1/sandboxes")[0]!.headers.authorization).toBe(
      "Bearer qr_test_key",
    );
  });

  test("a Performance start that ran as Standard is destroyed and refused as a mismatch", async () => {
    server
      .on("POST /api/v1/sandboxes", {
        status: 201,
        json: { ...sandbox({ cpuClass: "standard" }), run: ran() },
      })
      .on("DELETE /api/v1/sandboxes/{id}", { json: sandbox({ status: "stopped" }) });

    const error = await rejection(provider().create({ labels: {} }));

    expect(error).toBeInstanceOf(CpuClassMismatch);
    expect(error).toMatchObject({
      requested: "performance",
      actual: "standard",
      sandboxId: "sbx_1",
    });
    expect(error.message).toMatch(/ran as standard, not the requested performance/);
    expect(server.calls("DELETE /api/v1/sandboxes/sbx_1")).toHaveLength(1);
  });

  test("a class the API did not report is a mismatch too", async () => {
    server
      .on("POST /api/v1/sandboxes", {
        status: 201,
        json: { ...sandbox({ cpuClass: undefined }), run: ran() },
      })
      .on("DELETE /api/v1/sandboxes/{id}", { json: sandbox({ status: "stopped" }) });

    expect(await rejection(provider("standard").create({ labels: {} }))).toMatchObject({
      requested: "standard",
      actual: null,
    });
  });

  test("a size under the class's memory floor keeps the API's reason", async () => {
    server.on("POST /api/v1/sandboxes", {
      status: 400,
      json: {
        error: {
          code: "invalid_request",
          message:
            "memoryMb must be a multiple of 256 between 2048 and 4096 for 1 performance vCPU",
        },
      },
    });

    const error = await rejection(provider().create({ labels: {}, size: "small" }));

    expect(error.code).toBe("invalid_argument");
    expect(error.message).toMatch(/between 2048 and 4096 for 1 performance vCPU/);
    expect(body("POST /api/v1/sandboxes")).toMatchObject({ cpus: 1, memoryMb: 1024 });
  });

  test("a failed workspace setup destroys the sandbox", async () => {
    server
      .on("POST /api/v1/sandboxes", {
        status: 201,
        json: { ...sandbox(), run: ran({ exitCode: 1 }) },
      })
      .on("DELETE /api/v1/sandboxes/{id}", { json: sandbox({ status: "stopped" }) });

    const error = await rejection(provider().create({ labels: {} }));

    expect(error.message).toMatch(/workspace setup exited 1/);
    expect(server.calls("DELETE /api/v1/sandboxes/sbx_1")).toHaveLength(1);
  });
});

describe("quietrobot lifecycle", () => {
  test("a resume that woke on another class is refused; a cold wake makes /workspace again", async () => {
    server.on("POST /api/v1/sandboxes/{id}/resume", {
      json: sandbox({ cpuClass: "standard", resumedFrom: "cold" }),
    });

    expect(await rejection(provider().resume!("sbx_1"))).toBeInstanceOf(CpuClassMismatch);
    expect(server.calls("POST /api/v1/sandboxes/{id}/exec")).toHaveLength(0);

    server
      .on("POST /api/v1/sandboxes/{id}/resume", { json: sandbox({ resumedFrom: "cold" }) })
      .on("POST /api/v1/sandboxes/{id}/exec", { json: ran() });

    await provider().resume!("sbx_1");
    expect(body("POST /api/v1/sandboxes/{id}/exec").cmd).toMatch(
      /ln -sfn \/home\/sandbox\/workspace/,
    );
  });

  test("connect refuses a running sandbox on another class", async () => {
    server.on("GET /api/v1/sandboxes/{id}", { json: sandbox({ cpuClass: "standard" }) });

    expect(await rejection(provider().connect("sbx_1"))).toBeInstanceOf(CpuClassMismatch);
  });

  test("pause waits out a saved sandbox's pausing", async () => {
    server.on("POST /api/v1/sandboxes/{id}/pause", { json: sandbox({ status: "pausing" }) }).on(
      "GET /api/v1/sandboxes/{id}",
      { json: sandbox({ status: "pausing" }) },
      {
        json: sandbox({ status: "paused" }),
      },
    );

    await provider().pause!("sbx_1");
    expect(server.calls("GET /api/v1/sandboxes/{id}")).toHaveLength(2);
  });
});

describe("quietrobot exec", () => {
  test("sends one plain run, then polls a command still running after the API's 90 s", async () => {
    server
      .on("POST /api/v1/sandboxes/{id}/exec", { json: ran({ status: "running", exitCode: null }) })
      .on("GET /api/v1/executions/{id}", { json: ran({ stdout: "hi\n", exitCode: 3 }) });

    const chunks: string[] = [];

    const result = await provider().exec("sbx_1", {
      command: "echo hi; exit 3",
      cwd: "/workspace",
      env: { B: "2" },
      timeoutMs: 120_000,
      onChunk: (chunk) => chunks.push(`${chunk.stream}:${chunk.text}`),
    });

    expect(result).toEqual({ exitCode: 3, timedOut: false });
    expect(chunks).toEqual(["stdout:hi\n"]);
    const sent = body("POST /api/v1/sandboxes/{id}/exec");
    expect(sent).toMatchObject({ cmd: "echo hi; exit 3", cwd: "/workspace", timeoutMs: 120_000 });
    expect(sent.background).toBeUndefined();
    expect(Object.keys(sent.env)).toEqual([
      "B",
      expect.stringMatching(/^SANDBOX_SDK_EXEC_[0-9a-f]{32}$/),
    ]);
  });

  test("streams and long commands run in the background and follow the output", async () => {
    server
      .on("POST /api/v1/sandboxes/{id}/exec", { status: 202, json: ran({ status: "running" }) })
      .on(
        "GET /api/v1/executions/{id}/output",
        { json: { stdout: "a", stderr: "", out: 1, err: 0, done: false } },
        { json: { stdout: "b", stderr: "e", out: 2, err: 1, done: true, exitCode: 0 } },
      );

    const chunks: string[] = [];

    const result = await provider().exec("sbx_1", {
      command: "make",
      cwd: "/workspace",
      env: {},
      timeoutMs: 600_000,
      onChunk: (chunk) => chunks.push(chunk.text),
    });

    expect(result).toEqual({ exitCode: 0, timedOut: false });
    expect(chunks).toEqual(["a", "b", "e"]);
    expect(body("POST /api/v1/sandboxes/{id}/exec").background).toBe(true);
    expect(server.calls("GET /api/v1/executions/{id}/output")[1]!.url).toMatch(/out=1&err=0/);
  });

  test("an abort before the answer kills the command found by its tag", async () => {
    server
      .on("POST /api/v1/sandboxes/{id}/exec", { hang: true })
      .on("GET /api/v1/sandboxes/{id}/executions", (_request, response) => {
        const env: object = body("POST /api/v1/sandboxes/{id}/exec").env;
        const tag = Object.keys(env).find((key) => key.startsWith("SANDBOX_SDK_EXEC_"));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            executions: [
              { id: "exe_other", envKeys: ["SANDBOX_SDK_EXEC_0"] },
              { id: "exe_mine", envKeys: [tag] },
            ],
          }),
        );
      })
      .on("POST /api/v1/executions/{id}/kill", { json: ran({ status: "completed" }) });

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);

    const result = await provider().exec("sbx_1", {
      command: "sleep 60",
      cwd: "/workspace",
      env: {},
      timeoutMs: 60_000,
      signal: controller.signal,
      onChunk: () => {},
    });

    expect(result).toEqual({ exitCode: null, timedOut: true });
    expect(server.calls("GET /api/v1/sandboxes/{id}/executions")[0]!.url).toMatch(/status=running/);
    expect(server.calls("POST /api/v1/executions/exe_mine/kill")).toHaveLength(1);
  });

  test("a command held for approval is refused, not waited on", async () => {
    server.on("POST /api/v1/sandboxes/{id}/exec", {
      status: 202,
      json: ran({ status: "pending_approval" }),
    });

    const error = await rejection(
      provider().exec("sbx_1", {
        command: "true",
        cwd: "/",
        env: {},
        timeoutMs: 1000,
        onChunk: () => {},
      }),
    );

    expect(error.code).toBe("unsupported");
    expect(error.message).toMatch(/approval/);
  });
});

describe("quietrobot files and previews", () => {
  test("a missing file is file_not_found; a missing sandbox stays not_found", async () => {
    server.on(
      "GET /api/v1/sandboxes/{id}/files",
      { status: 404, json: { error: { code: "file_error", message: "no such file" } } },
      { status: 404, json: { error: { code: "not_found", message: "Sandbox not found" } } },
    );

    expect((await rejection(provider().files.read("sbx_1", "/workspace/x"))).code).toBe(
      "file_not_found",
    );
    expect((await rejection(provider().files.read("sbx_1", "/workspace/x"))).code).toBe(
      "not_found",
    );
    expect(server.calls("GET /api/v1/sandboxes/{id}/files")[0]!.url).toMatch(
      /path=%2Fworkspace%2Fx/,
    );
  });

  test("a preview keeps the ports already shared and sends the private port's token", async () => {
    server
      .on("GET /api/v1/sandboxes/{id}/ports", {
        json: { ports: [{ port: 8080, access: "public", url: "https://a.qr.dev" }] },
      })
      .on("PUT /api/v1/sandboxes/{id}/ports", {
        json: {
          ports: [
            { port: 8080, access: "public", url: "https://a.qr.dev" },
            { port: 3000, access: "private", url: "https://b.qr.dev", token: "tok" },
          ],
        },
      });

    expect(await provider().previewUrl("sbx_1", 3000)).toEqual({
      url: "https://b.qr.dev",
      headers: { "X-QR-Preview-Token": "tok" },
    });
    expect(body("PUT /api/v1/sandboxes/{id}/ports")).toEqual({
      ports: [
        { port: 8080, access: "public" },
        { port: 3000, access: "private" },
      ],
    });
  });
});
