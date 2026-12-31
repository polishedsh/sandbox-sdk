import { SandboxError, type ErrorCode } from "../../errors.js";
import type { CpuClass } from "./config.js";

export const provider = "quietrobot";

export function failure(message: string, code: ErrorCode = "provider", sandboxId?: string) {
  return new SandboxError(
    code === "auth" ? message : `${message}. Check the Quiet Robot sandbox and retry.`,
    { code, provider, sandboxId },
  );
}

/**
 * A sandbox that runs on another CPU class than the one asked for. The API reports the class in the
 * sandbox's `cpuClass`, and such a sandbox is not a sample of the class asked for.
 */
export class CpuClassMismatch extends SandboxError {
  readonly requested: CpuClass;
  /** The class the API reported, or null when it reported none. */
  readonly actual: string | null;
  constructor(requested: CpuClass, actual: string | null, sandboxId: string) {
    super(
      `Sandbox ran as ${actual ?? "no class"}, not the requested ${requested}. It is not a sample of ${requested}`,
      {
        code: "unavailable",
        provider,
        sandboxId,
        hint: "Retry when the requested class has room; never count this sandbox as that class.",
      },
    );
    this.requested = requested;
    this.actual = actual;
  }
}

/** The mismatch for a sandbox reported on `actual`, or undefined when it runs on `requested`. */
export function classMismatch(
  requested: CpuClass,
  actual: string | null,
  sandboxId: string,
): CpuClassMismatch | undefined {
  return actual === requested ? undefined : new CpuClassMismatch(requested, actual, sandboxId);
}
