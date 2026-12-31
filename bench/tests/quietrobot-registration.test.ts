import { afterEach, describe, expect, it, vi } from "vitest";
import { memory } from "@opencoredev/sandbox-sdk/memory";
import { requestedSize } from "../src/allocation.js";
import { cloudProviders } from "../src/attempts.js";
import { lookupSandbox } from "../src/existence.js";
import { estimateCost } from "../src/pricing.js";
import { loadProvider, missingCredentials, type FactoryOptions } from "../src/providers.js";
import { provisionedAllocation } from "../src/provisioned-allocations.js";
import { bound } from "./native-fakes.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Each bench name and the CPU class it pins. */
const classes = [
  ["quietrobot", "standard"],
  ["quietrobot-performance", "performance"],
] as const;

/** Load `name` with a fake quietrobot() factory; returns what was imported and the options seen. */
async function load(name: string, env: NodeJS.ProcessEnv) {
  const imported: string[] = [];
  const seen: FactoryOptions[] = [];

  const loaded = await loadProvider(
    name,
    env,
    async (specifier: string) => {
      imported.push(specifier);

      return {
        quietrobot: (options: FactoryOptions) => {
          seen.push(options);

          return memory();
        },
      };
    },
    { template: {}, product: {}, factory: { cpuClass: "standard" } },
  );

  return { loaded, imported, seen };
}

describe("Quiet Robot bench registration: one name per CPU class", () => {
  it("registers each class as a cloud provider with the 1/1, 2/4 and 4/8 presets", () => {
    for (const [name] of classes) {
      expect(cloudProviders).toContain(name);
      expect(requestedSize(name, "small")).toEqual({ cpu: 1, memoryGiB: 1 });
      expect(requestedSize(name, "medium")).toEqual({ cpu: 2, memoryGiB: 4 });
      expect(requestedSize(name, "large")).toEqual({ cpu: 4, memoryGiB: 8 });
      expect(missingCredentials(name, {})).toEqual(["QR_API_KEY"]);
    }

    expect(provisionedAllocation("quietrobot", null)).toEqual({ cpu: 1, memoryGiB: 2 });
    expect(provisionedAllocation("quietrobot-performance", null)).toEqual({ cpu: 2, memoryGiB: 4 });
  });

  for (const [name, cpuClass] of classes)
    it(`loads ${name} through the quietrobot entry point, pinned to ${cpuClass} last`, async () => {
      const { loaded, imported, seen } = await load(name, { QR_API_KEY: "qr_test_key" });

      expect(loaded.kind).toBe("ready");
      expect(imported).toEqual(["@opencoredev/sandbox-sdk/quietrobot"]);
      expect(seen).toEqual([expect.objectContaining({ cpuClass })]);
    });

  it("refuses a QR_CPU_CLASS that differs from the name's class, naming the right one", async () => {
    await expect(
      load("quietrobot", { QR_API_KEY: "qr_test_key", QR_CPU_CLASS: "Performance" }),
    ).rejects.toThrow("use --providers quietrobot-performance");

    const { loaded } = await load("quietrobot", {
      QR_API_KEY: "qr_test_key",
      QR_CPU_CLASS: "standard",
    });

    expect(loaded.kind).toBe("ready");
  });

  it("prices each class at its own rates: an hour at 2 vCPU / 4 GiB", () => {
    const size = { cpu: 2, memoryGiB: 4, diskGiB: 0 };

    expect(estimateCost("quietrobot", 3_600_000, size)).toBeCloseTo(0.09, 9);
    expect(estimateCost("quietrobot-performance", 3_600_000, size)).toBeCloseTo(0.158, 9);
  });
});

describe("Quiet Robot existence: read-only, stopped and error are ended", () => {
  for (const [status, code, expected] of [
    ["running", 200, "present"],
    ["paused", 200, "present"],
    ["archived", 200, "present"],
    ["stopped", 200, "terminal"],
    ["error", 200, "terminal"],
    ["gone", 404, "not-found"],
  ] as const)
    it(`a ${status} read is ${expected}`, async () => {
      const id = "sbx_test1";
      const calls: { url: string; init?: RequestInit }[] = [];

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        calls.push({ url: String(input), init });

        return code === 404
          ? Response.json({ error: "Sandbox not found", code: "not_found" }, { status: 404 })
          : Response.json({ id, status, cpuClass: "performance" });
      });

      const provider = bound(
        { ...memory(), name: "quietrobot" },
        { apiKey: "qr_test_key", baseUrl: "https://qr.test/" },
      );

      const evidence = await lookupSandbox(provider, id, 5000);

      expect(evidence.result).toBe(expected);
      expect(calls.map((c) => [c.init?.method ?? "GET", c.url])).toEqual([
        ["GET", `https://qr.test/api/v1/sandboxes/${id}`],
      ]);
      expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer qr_test_key");
      expect(calls[0]?.init?.redirect).toBe("error");
    });
});
