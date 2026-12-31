import { afterEach, expect, test } from "vitest";
import { quietrobot } from "@opencoredev/sandbox-sdk/quietrobot";
import { bindConnection } from "../src/connections.js";
import { inspectSnapshot, snapshotCleaner, snapshotsFromSource } from "../src/snapshots.js";

const realFetch = globalThis.fetch;
const options = { apiKey: "qr_test_fake", baseUrl: "https://qr.invalid" };
const provider = bindConnection(quietrobot(options), options);

afterEach(() => {
  globalThis.fetch = realFetch;
});

type Listed = { id: string; name?: string; sourceSandboxId?: string | null };

function serve(status: number, body: Partial<Listed> & { snapshots?: Listed[] }) {
  const seen: string[] = [];
  // SAFETY: the code under test calls fetch with a string URL and an init, as handled here.
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen.push(`${init?.method ?? "GET"} ${url}`);

    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;

  return seen;
}

test("deletes a snapshot, and takes a missing one as deleted", async () => {
  const seen = serve(404, {});
  const clean = await snapshotCleaner("quietrobot-performance", provider, "sbx_1");

  await clean("snp_1", new AbortController().signal);

  expect(seen).toEqual(["DELETE https://qr.invalid/api/v1/snapshots/snp_1"]);
});

test("keeps the entry when a delete is refused", async () => {
  serve(409, {});
  const clean = await snapshotCleaner("quietrobot", provider, "sbx_1");

  await expect(clean("snp_1", new AbortController().signal)).rejects.toThrow("delete failed");
});

test("reports a snapshot's source, and its absence", async () => {
  serve(200, { id: "snp_1", sourceSandboxId: "sbx_1" });

  expect(await inspectSnapshot("quietrobot", provider, "sbx_1", "snp_1")).toEqual({
    exists: true,
    sourceId: "sbx_1",
  });

  serve(404, {});

  expect(await inspectSnapshot("quietrobot", provider, "sbx_1", "snp_1")).toEqual({
    exists: false,
  });
});

test("does not authorize a delete without a source", async () => {
  serve(200, { id: "snp_1", sourceSandboxId: null });

  await expect(inspectSnapshot("quietrobot", provider, "sbx_1", "snp_1")).rejects.toThrow(
    "source metadata unavailable",
  );
});

test("finds only the source's own snapshots", async () => {
  serve(200, {
    snapshots: [
      { id: "snp_1", name: "a", sourceSandboxId: "sbx_1" },
      { id: "snp_2", name: "b", sourceSandboxId: "sbx_2" },
    ],
  });

  expect(await snapshotsFromSource("quietrobot", provider, "sbx_1")).toEqual([
    { id: "snp_1", name: "a" },
  ]);
});
