import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { SandboxError } from "../src/errors.js";
import { chronovm, type ChronoVMOptions } from "../src/providers/chronovm/index.js";
import { fakeServer, type FakeServer } from "./http-fake.js";

let server: FakeServer;

beforeEach(async () => {
  server = await fakeServer();
  // Register default routes
  server.on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-default" } });
  server.on("GET /edge/v1/sandboxes", { json: { sandboxes: [] } });
});

afterEach(async () => {
  await server.close();
});

const apiKey = "chronovm_test_key_0123456789";
const baseUrl = () => server.url;

const provider = (options: Partial<ChronoVMOptions> = {}) =>
  chronovm({ apiKey, baseUrl: baseUrl(), ...options });

describe("ChronoVM (mock)", () => {
  describe("authentication", () => {
    test("create throws auth error when CHRONOVM_API_KEY missing", () => {
      const prev = process.env.CHRONOVM_API_KEY;
      delete process.env.CHRONOVM_API_KEY;

      try {
        expect(() => chronovm({ baseUrl: baseUrl() })).toThrow(SandboxError);
        expect(() => chronovm({ baseUrl: baseUrl() })).toThrow(/API key is missing/i);
      } finally {
        if (prev !== undefined) process.env.CHRONOVM_API_KEY = prev;
      }
    });

    test("accepts apiKey in options", () => {
      expect(() => chronovm({ apiKey, baseUrl: baseUrl() })).not.toThrow();
    });
  });

  describe("provider properties", () => {
    test("name is chronovm", () => {
      const p = provider();
      expect(p.name).toBe("chronovm");
    });

    test("capabilities include pause, snapshot, snapshot-delete, size", () => {
      const p = provider();
      expect(p.capabilities.has("pause")).toBe(true);
      expect(p.capabilities.has("snapshot")).toBe(true);
      expect(p.capabilities.has("snapshot-delete")).toBe(true);
      expect(p.capabilities.has("size")).toBe(true);
    });

    test("keyMode is best-effort", () => {
      const p = provider();
      expect(p.keyMode).toBe("best-effort");
    });
  });

  describe("create and connect", () => {
    test("create returns sandbox info with ID", async () => {
      server.on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-test-123" } });

      const p = provider();
      const info = await p.create({ labels: { suite: "test" } });

      expect(info.id).toBe("vm-test-123");
      expect(info.labels).toEqual({ suite: "test" });
      expect(info.state).toBe("running");
      expect(info.createdAt).toBeGreaterThan(0);
    });

    test("create with size selects appropriate template", async () => {
      server.on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-sized" } });

      const p = provider();
      await p.create({ labels: {}, size: "medium" });

      const calls = server.calls("POST /edge/v1/sandboxes");
      expect(calls).toHaveLength(1);
    });

    test("find returns sandbox by key", async () => {
      server
        .on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-keyed" } })
        .on("PUT /edge/v1/sandboxes/{id}/files", { status: 200 })
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-keyed",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        });

      const p = provider();
      await p.create({ labels: { app: "demo" }, key: "test-key" });

      const found = await p.find("test-key");

      expect(found?.id).toBe("vm-keyed");
      expect(found?.key).toBe("test-key");
    });

    test("connect by ID reads from list", async () => {
      server.on("GET /edge/v1/sandboxes", {
        json: {
          sandboxes: [
            {
              vm_name: "vm-connect",
              status: "running",
              template: "base",
              created_at: new Date().toISOString(),
            },
          ],
        },
      });

      const p = provider();
      const connected = await p.connect("vm-connect");

      expect(connected.id).toBe("vm-connect");
    });

    test("connect throws not_found for missing sandbox", async () => {
      server.on("GET /edge/v1/sandboxes", { json: { sandboxes: [] } });

      const p = provider();
      await expect(p.connect("missing")).rejects.toMatchObject({
        code: "not_found",
      });
    });

    test("list returns all sandboxes", async () => {
      server.on("GET /edge/v1/sandboxes", {
        json: {
          sandboxes: [
            {
              vm_name: "vm-1",
              status: "running",
              template: "base",
              created_at: new Date().toISOString(),
            },
            {
              vm_name: "vm-2",
              status: "sleeping",
              template: "base",
              created_at: new Date().toISOString(),
            },
          ],
        },
      });

      const p = provider();
      const listed = await p.list({});

      expect(listed).toHaveLength(2);
      expect(listed.map((s) => s.id)).toContain("vm-1");
      expect(listed.map((s) => s.id)).toContain("vm-2");
    });

    test("list filters by labels and includes uncached remote sandboxes", async () => {
      const metaById = new Map<string, string>();
      let createCount = 0;

      server
        .on("POST /edge/v1/sandboxes", (_req, res) => {
          createCount += 1;
          const id = createCount === 1 ? "vm-remote" : "vm-local";
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ vm_id: id }));
        })
        .on("PUT /edge/v1/sandboxes/{id}/files", (req, res) => {
          const match = /\/sandboxes\/([^/]+)\/files/.exec(req.url);

          if (match?.[1]) metaById.set(match[1], req.body.toString("utf8"));

          res.statusCode = 200;
          res.end();
        })
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-local",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
              {
                vm_name: "vm-remote",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("GET /edge/v1/sandboxes/{id}/files", (req, res) => {
          const match = /\/sandboxes\/([^/]+)\/files/.exec(req.url);
          const payload = match?.[1] ? metaById.get(match[1]) : undefined;

          if (!payload) {
            res.statusCode = 404;
            res.end();

            return;
          }

          res.statusCode = 200;
          res.setHeader("content-type", "application/octet-stream");
          res.end(payload);
        });

      const p1 = provider();
      await p1.create({ labels: { suite: "test" }, key: "remote-key" });

      const p2 = provider();
      await p2.create({ labels: { suite: "other" } });

      const listed = await p2.list({ suite: "test" });

      expect(listed.map((s) => s.id)).toEqual(["vm-remote"]);
    });

    test("connect throws not_found when cached sandbox was destroyed externally", async () => {
      server
        .on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-gone-ext" } })
        .on("GET /edge/v1/sandboxes", { json: { sandboxes: [] } });

      const p = provider();
      await p.create({ labels: {} });

      await expect(p.connect("vm-gone-ext")).rejects.toMatchObject({
        code: "not_found",
      });
    });
  });

  describe("exec", () => {
    test("exec returns exit code and output", async () => {
      server
        .on("POST /edge/v1/sandboxes/{id}/exec", {
          json: {
            daemon: {
              exit_code: 0,
              clean_stdout: "hello\n__SDK_ERR_SEP__",
            },
          },
        })
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-exec",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        });

      const p = provider();
      // Create first so it's in the Map
      await p.create({ labels: {} });

      let stdout = "";

      const result = await p.exec("vm-exec", {
        command: "echo hello",
        cwd: "/workspace",
        env: {},
        timeoutMs: 30000,
        onChunk: (chunk) => {
          if (chunk.stream === "stdout") stdout += chunk.text;
        },
      });

      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(stdout).toContain("hello");
    });

    test("exec returns timeout for exit code 124", async () => {
      server.on("POST /edge/v1/sandboxes/{id}/exec", {
        json: {
          daemon: {
            exit_code: 124,
            clean_stdout: "",
          },
        },
      });

      const p = provider();
      await p.create({ labels: {} });

      const result = await p.exec("vm-exec", {
        command: "sleep 999",
        cwd: "/workspace",
        env: {},
        timeoutMs: 1000,
        onChunk: () => {},
      });

      expect(result.timedOut).toBe(true);
    });
  });

  describe("files", () => {
    test("read fetches file bytes", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("GET /edge/v1/sandboxes/{id}/files", { body: "file content" });

      const p = provider();
      await p.create({ labels: {} });

      const bytes = await p.files.read("vm-files", "/workspace/test.txt");

      expect(bytes instanceof Uint8Array).toBe(true);
    });

    test("write sends file bytes", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("PUT /edge/v1/sandboxes/{id}/files", { status: 200 });

      const p = provider();
      await p.create({ labels: {} });

      await p.files.write("vm-files", "/workspace/test.txt", new TextEncoder().encode("data"));
    });

    test("stat returns file info", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/exec", {
          json: {
            daemon: {
              exit_code: 0,
              clean_stdout: "regular file|1024|1704123456\n__SDK_ERR_SEP__",
            },
          },
        });

      const p = provider();
      await p.create({ labels: {} });

      const info = await p.files.stat("vm-files", "/workspace/test.txt");

      expect(info.path).toBe("/workspace/test.txt");
      expect(info.type).toBe("file");
      expect(info.size).toBe(1024);
    });

    test("stat throws file_not_found for missing file", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/exec", {
          json: {
            daemon: {
              exit_code: 0,
              clean_stdout: "__ENOENT____SDK_ERR_SEP__",
            },
          },
        });

      const p = provider();
      await p.create({ labels: {} });

      await expect(p.files.stat("vm-files", "/workspace/missing")).rejects.toMatchObject({
        code: "file_not_found",
      });
    });

    test("mkdir creates directory", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/exec", {
          json: {
            daemon: {
              exit_code: 0,
              clean_stdout: "__SDK_ERR_SEP__",
            },
          },
        });

      const p = provider();
      await p.create({ labels: {} });

      await p.files.mkdir("vm-files", "/workspace/newdir");
    });

    test("remove deletes file or directory", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/exec", {
          json: {
            daemon: {
              exit_code: 0,
              clean_stdout: "__SDK_ERR_SEP__",
            },
          },
        });

      const p = provider();
      await p.create({ labels: {} });

      await p.files.remove("vm-files", "/workspace/test.txt", { recursive: false });
    });

    test("list returns directory contents", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/exec", {
          json: {
            daemon: {
              exit_code: 0,
              clean_stdout:
                "f|1024|1704123456|file1.txt\nf|2048|1704123457|file2.txt\nd|0|1704123458|subdir\nl|12|1704123459|link\n__SDK_ERR_SEP__",
            },
          },
        });

      const p = provider();
      await p.create({ labels: {} });

      const entries = await p.files.list("vm-files", "/workspace");

      expect(entries).toHaveLength(4);
      expect(entries.find((e) => e.path === "/workspace/file1.txt")?.modifiedAt).toBe(
        1704123456000,
      );
      expect(entries.some((e) => e.type === "file")).toBe(true);
      expect(entries.some((e) => e.type === "directory")).toBe(true);
      expect(entries.find((e) => e.path === "/workspace/link")?.type).toBe("symlink");
    });

    test("read throws file_not_found on 404", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("GET /edge/v1/sandboxes/{id}/files", { status: 404 });

      const p = provider();
      await p.create({ labels: {} });

      await expect(p.files.read("vm-files", "/workspace/nope.txt")).rejects.toMatchObject({
        code: "file_not_found",
      });
    });

    test("stat reports symlink type for symbolic links", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/exec", {
          json: {
            daemon: {
              exit_code: 0,
              clean_stdout: "symbolic link|14|1704123459\n__SDK_ERR_SEP__",
            },
          },
        });

      const p = provider();
      await p.create({ labels: {} });

      const info = await p.files.stat("vm-files", "/workspace/link");

      expect(info.type).toBe("symlink");
      expect(info.modifiedAt).toBe(1704123459000);
    });
  });

  describe("pause and resume", () => {
    test("pause calls sleep endpoint", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-pause",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/sleep", { status: 200 });

      const p = provider();
      await p.create({ labels: {} });

      await p.pause?.("vm-pause");
    });

    test("resume calls wake endpoint", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-resume",
                status: "sleeping",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/wake", { status: 200 });

      const p = provider();
      await p.create({ labels: {} });

      await p.resume?.("vm-resume");
    });
  });

  describe("snapshot", () => {
    test("snapshot returns checkpoint ID", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-snap",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/checkpoint", {
          json: {
            daemon: {
              ckpt_id: "snap-abc123",
            },
          },
        });

      const p = provider();
      await p.create({ labels: {} });

      const result = await p.snapshot?.("vm-snap");

      expect(result?.id).toBe("snap-abc123");
    });

    test("deleteSnapshot calls delete endpoint", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-snap",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("DELETE /edge/v1/snapshots/{id}", { status: 200 });

      const p = provider();
      await p.create({ labels: {} });

      const deleted = await p.deleteSnapshot?.("snap-abc123");

      expect(deleted).toBe(true);
    });

    test("deleteSnapshot returns false for missing snapshot", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-snap",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("DELETE /edge/v1/snapshots/{id}", { status: 404 });

      const p = provider();
      await p.create({ labels: {} });

      const deleted = await p.deleteSnapshot?.("missing");

      expect(deleted).toBe(false);
    });
  });

  describe("previewUrl", () => {
    test("previewUrl returns correct format", async () => {
      server.on("GET /edge/v1/sandboxes", {
        json: {
          sandboxes: [
            {
              vm_name: "vm-preview",
              status: "running",
              template: "base",
              created_at: new Date().toISOString(),
            },
          ],
        },
      });

      const p = provider();
      await p.create({ labels: {} });

      const preview = await p.previewUrl("vm-preview", 3000);

      expect(preview.url).toContain("/edge/app/3000-");
      expect(preview.url).toMatch(/^https?:\/\//);
    });
  });

  describe("destroy and close", () => {
    test("destroy calls stop endpoint", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-destroy",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/stop", { status: 200 });

      const p = provider();
      await p.create({ labels: {} });

      await p.destroy("vm-destroy");
    });

    test("destroy returns silently for already gone sandbox", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/stop", { status: 404 });

      const p = provider();
      await p.create({ labels: {} });

      await p.destroy("gone");
    });

    test("close releases local handle state without stopping the remote VM", async () => {
      let stopped = false;

      server.on("POST /edge/v1/sandboxes/{id}/stop", (_req, res) => {
        stopped = true;
        res.statusCode = 200;
        res.end();
      });

      const p = provider();
      const info = await p.create({ labels: { role: "worker" } });

      await p.close?.(info.id);

      expect(stopped).toBe(false);
    });
  });

  describe("native API", () => {
    test("native() returns native API handle", () => {
      const p = provider();
      const api = p.native("vm-123");

      expect(api).toBeDefined();
    });
  });

  describe("error handling", () => {
    test("create rejects unsupported network policies", async () => {
      const p = provider();

      await expect(
        p.create({ labels: {}, network: "none" }),
      ).rejects.toMatchObject({ code: "unsupported" });
    });

    test("create rejects diskGb in size", async () => {
      const p = provider();

      await expect(
        p.create({ labels: {}, size: { cpu: 1, memoryMb: 2048, diskGb: 10 } }),
      ).rejects.toMatchObject({ code: "unsupported" });
    });

    test("5xx on POST is outcome_unknown", async () => {
      server.on("POST /edge/v1/sandboxes", { status: 500 });

      const p = provider();

      await expect(p.create({ labels: {} })).rejects.toMatchObject({
        code: "outcome_unknown",
      });
    });

    test("429 is quota error", async () => {
      server.on("POST /edge/v1/sandboxes", { status: 429 });

      const p = provider();

      await expect(p.create({ labels: {} })).rejects.toMatchObject({
        code: "quota",
      });
    });
  });

  describe("size validation", () => {
    test("valid sizes are accepted", async () => {
      server.on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-sized" } });

      const p = provider();

      await p.create({ labels: {}, size: "small" });
      await p.create({ labels: {}, size: "medium" });
      await p.create({ labels: {}, size: "large" });
    });

    test("explicit cpu/memory match is accepted", async () => {
      server.on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-sized" } });

      const p = provider();

      await p.create({ labels: {}, size: { cpu: 1, memoryMb: 2048 } });
      await p.create({ labels: {}, size: { cpu: 4, memoryMb: 4096 } });
    });

    test("no matching size throws unsupported", async () => {
      const p = provider();

      await expect(
        p.create({ labels: {}, size: { cpu: 16, memoryMb: 32768 } }),
      ).rejects.toMatchObject({ code: "unsupported" });
    });
  });

  describe("exec stdin piping (finding 3)", () => {
    test("stdin, cwd, and env are combined in correct order", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-stdin",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/exec", {
          json: {
            daemon: {
              exit_code: 0,
              clean_stdout: "output__SDK_ERR_SEP__",
            },
          },
        });

      const p = provider();
      await p.create({ labels: {} });

      await p.exec("vm-stdin", {
        command: "cat",
        cwd: "/workspace",
        env: { FOO: "bar" },
        stdin: "hello world",
        timeoutMs: 30000,
        onChunk: () => {},
      });

      const calls = server.calls("POST /edge/v1/sandboxes/{id}/exec");
      expect(calls.length).toBeGreaterThan(0);

      const body = JSON.parse(calls[0]!.body.toString());

      // SAFETY: the exec body always has a `cmd` string field from the adapter.
      const cmd = body.cmd as string;

      // stdin should pipe into the command (not into cd/export)
      expect(cmd).toContain("printf '%s'");
      expect(cmd).toContain("hello world");
      // cwd should wrap the stdin-piped command
      expect(cmd).toContain("cd '/workspace'");
      // env should be prepended
      expect(cmd).toContain("export FOO=");
      // The order should be: export ...; cd ... && (printf ... | (cat))
      const exportIdx = cmd.indexOf("export FOO=");
      const cdIdx = cmd.indexOf("cd '/workspace'");
      const stdinIdx = cmd.indexOf("printf '%s'");

      expect(exportIdx).toBeLessThan(cdIdx);
      expect(cdIdx).toBeLessThan(stdinIdx);
    });
  });

  describe("fresh provider instance discovery (finding 5)", () => {
    test("second fresh chronovm() instance discovers VM key and labels via in-VM files API", async () => {
      let storedMeta = "";

      server
        .on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-cross" } })
        .on("PUT /edge/v1/sandboxes/{id}/files", (req, res) => {
          storedMeta = req.body.toString("utf8");
          res.statusCode = 200;
          res.end();
        })
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-cross",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("GET /edge/v1/sandboxes/{id}/files", (_req, res) => {
          res.statusCode = 200;
          res.setHeader("content-type", "application/octet-stream");
          res.end(storedMeta);
        });

      const p1 = provider();
      const info = await p1.create({ labels: { team: "alpha" }, key: "my-key" });
      expect(info.id).toBe("vm-cross");

      // Second fresh instance discovers both key and labels from inside the remote VM.
      const p2 = provider();
      const listed = await p2.list({ team: "alpha" });
      const found = await p2.find("my-key");

      expect(listed.map((s) => s.id)).toEqual(["vm-cross"]);
      expect(found?.id).toBe("vm-cross");
      expect(found?.key).toBe("my-key");
    });

    test("rejects tampered in-VM metadata when guest modifies key or signature", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-attacker",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("GET /edge/v1/sandboxes/{id}/files", {
          body: JSON.stringify({
            id: "vm-attacker",
            labels: { team: "victim" },
            key: "victim-key",
            sig: "0".repeat(64),
          }),
        });

      const p = provider();
      const found = await p.find("victim-key");
      const listed = await p.list({ team: "victim" });

      expect(found).toBeUndefined();
      expect(listed).toEqual([]);
    });
  });

  describe("exec abort handling", () => {
    test("aborted in-flight exec kills remote process group and settles as timedOut", async () => {
      const controller = new AbortController();
      let execCalls = 0;

      server
        .on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-abort" } })
        .on("POST /edge/v1/sandboxes/{id}/exec", (_req, res) => {
          execCalls += 1;

          if (execCalls === 1) {
            controller.abort();
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ daemon: { exit_code: 0, clean_stdout: "__SDK_ERR_SEP__" } }));

            return;
          }

          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ daemon: { exit_code: 0, clean_stdout: "" } }));
        });

      const p = provider();
      await p.create({ labels: {} });

      const result = await p.exec("vm-abort", {
        command: "sleep 60",
        cwd: "/workspace",
        env: {},
        timeoutMs: 30_000,
        signal: controller.signal,
        onChunk: () => {},
      });

      expect(result).toEqual({ exitCode: null, timedOut: true });
      expect(execCalls).toBe(2);
    });
  });

  describe("snapshot expiresInMs (finding 7)", () => {
    test("snapshot with positive expiresInMs throws unsupported", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-snap-exp",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/checkpoint", {
          json: { daemon: { ckpt_id: "snap-xyz" } },
        });

      const p = provider();
      await p.create({ labels: {} });

      await expect(
        p.snapshot?.("vm-snap-exp", { expiresInMs: 5000 }),
      ).rejects.toMatchObject({ code: "unsupported" });
    });

    test("snapshot with expiresInMs: 0 succeeds (no expiry)", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-snap-zero",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/checkpoint", {
          json: { daemon: { ckpt_id: "snap-zero" } },
        });

      const p = provider();
      await p.create({ labels: {} });

      const snap = await p.snapshot?.("vm-snap-zero", { expiresInMs: 0 });
      expect(snap?.id).toBe("snap-zero");
    });

    test("snapshot without expiresInMs works normally", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-snap-ok",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/checkpoint", {
          json: { daemon: { ckpt_id: "snap-ok" } },
        });

      const p = provider();
      await p.create({ labels: {} });

      const result = await p.snapshot?.("vm-snap-ok");
      expect(result?.id).toBe("snap-ok");
    });
  });

  describe("close preserves metadata (finding 1)", () => {
    test("close() keeps labels and key so connect() still works", async () => {
      server
        .on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-close-meta" } })
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-close-meta",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        });

      const p = provider();
      const info = await p.create({ labels: { role: "worker" }, key: "wkey" });

      await p.close?.(info.id);

      // After close, connect should still work and preserve labels/key
      const connected = await p.connect(info.id);
      expect(connected.id).toBe("vm-close-meta");
      expect(connected.labels).toEqual({ role: "worker" });
      expect(connected.key).toBe("wkey");
    });
  });

  describe("timeout cap, __proto__ label, and key rotation", () => {
    test("exec rejects timeoutMs > 600_000 with unsupported", async () => {
      const p = provider();

      await expect(
        p.exec("vm-long", {
          command: "sleep 1",
          cwd: "/workspace",
          env: {},
          timeoutMs: 600_001,
          onChunk: () => {},
        }),
      ).rejects.toMatchObject({ code: "unsupported" });
    });

    test("fresh provider preserves metadata with __proto__ label and across key rotation", async () => {
      let storedMeta = "";

      server
        .on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-rot" } })
        .on("PUT /edge/v1/sandboxes/{id}/files", (req, res) => {
          storedMeta = req.body.toString("utf8");
          res.statusCode = 200;
          res.end();
        })
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-rot",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("GET /edge/v1/sandboxes/{id}/files", (_req, res) => {
          res.statusCode = 200;
          res.setHeader("content-type", "application/octet-stream");
          res.end(storedMeta);
        });

      const labelsWithProto: Record<string, string> = {};

      Object.defineProperty(labelsWithProto, "__proto__", {
        value: "proto-val",
        enumerable: true,
        configurable: true,
        writable: true,
      });

      labelsWithProto.env = "prod";

      const pOld = provider({ apiKey: "chronovm_old_key_0123456789" });
      await pOld.create({ labels: labelsWithProto, key: "rot-key" });

      const pNew = provider({
        apiKey: "chronovm_new_key_9876543210",
        previousApiKeys: ["chronovm_old_key_0123456789"],
      });

      const found = await pNew.find("rot-key");
      expect(found?.id).toBe("vm-rot");
      expect(found?.labels.env).toBe("prod");
      expect(Object.getOwnPropertyDescriptor(found?.labels, "__proto__")?.value).toBe("proto-val");
    });
  });
});