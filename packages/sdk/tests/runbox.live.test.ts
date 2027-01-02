import { describe } from "vitest";
import { runbox } from "../src/providers/runbox/index.js";
import { runConformance } from "../src/testing.js";

describe.skipIf(process.env.RUNBOX_TEST_LIVE !== "1")("Runbox live", () => {
  let provider: ReturnType<typeof runbox> | undefined;

  runConformance(() => (provider ??= runbox()), {
    live: true,
    unsupported: {
      processes: "Runbox jobs do not implement the SDK process-record protocol.",
      previews: "Runbox does not publish preview ports.",
      gitPush: "The guest has no global /workspace mount.",
    },
  });
});
