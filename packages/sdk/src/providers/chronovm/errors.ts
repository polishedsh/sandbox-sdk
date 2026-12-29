import {
  SandboxError,
  describeNative,
  reason,
  redacting,
  type ErrorCode,
  type FailedRequest,
  type HttpFailure,
} from "../../provider.js";

/** The provider name on every ChronoVM error. */
export const provider = "chronovm";

/** An error this adapter writes itself. The message never holds text from ChronoVM. */
export function fail(
  message: string,
  code: ErrorCode = "provider",
  options: { sandboxId?: string; retryable?: boolean; cause?: unknown } = {},
): SandboxError {
  return new SandboxError(`ChronoVM: ${message}`, { code, provider, ...options });
}

/**
 * The HTTP client's `mapError` hook. ChronoVM answers failures with a status and a plain `error`
 * string; there are no documented machine-readable codes, so the status alone decides. A write
 * answered with a 5xx may have taken effect (the request reached the edge), so it is
 * `outcome_unknown`, the same way the Maritime adapter treats an undocumented 5xx on a write.
 */
export function mapChronoVMError(
  failure: HttpFailure,
  request: FailedRequest,
): ErrorCode | undefined {
  if (failure.kind !== "status") return undefined;

  if (failure.status === 404 && request.operation.endsWith("/files")) return "file_not_found";

  if (failure.status === 409) return "invalid_argument";

  if (failure.status === 429) return "quota";

  if (failure.status >= 500) {
    const writes = new Set(["POST", "PATCH", "PUT", "DELETE"]);

    return writes.has(request.method) ? "outcome_unknown" : "unavailable";
  }

  return undefined;
}

/**
 * Wraps anything that is not already a {@link SandboxError}. Only the error's name and the HTTP
 * status survive: a native message can quote a response body, which can echo request data or a
 * credential, so the API key is redacted from whatever text is kept.
 */
export function chronovmError(cause: unknown, sandboxId?: string): SandboxError {
  if (cause instanceof SandboxError) return cause;

  const described = describeNative(cause, {
    code: "provider",
    redact: redacting([process.env.CHRONOVM_API_KEY]),
  });

  return new SandboxError(
    `ChronoVM request failed: ${reason("provider", described.detail)}. Check CHRONOVM_API_KEY, then retry.`,
    {
      code: "provider",
      provider,
      sandboxId,
      cause: described.cause,
    },
  );
}