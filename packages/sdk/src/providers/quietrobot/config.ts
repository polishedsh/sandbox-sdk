/**
 * Where a Quiet Robot adapter connects, as whom, and which CPU class it asks for. The control plane is
 * `${baseUrl}/api/v1`, authenticated with `Authorization: Bearer <key>`.
 */
import { isPrivateHost } from "../../http.js";
import { failure } from "./errors.js";

/** The CPU classes the adapter asks for: Standard has shared vCPUs, Performance dedicated ones. */
export const cpuClasses = ["standard", "performance"] as const;

export type CpuClass = (typeof cpuClasses)[number];

const isCpuClass = (value: string): value is CpuClass =>
  cpuClasses.some((cpuClass) => cpuClass === value);

/** What `quietrobot(options)` sends its requests with. It holds the key: never log, print or store it. */
export interface QuietRobotConfig {
  readonly apiKey: string;
  /** The API host without trailing slashes, e.g. https://api.quietrobot.ai. */
  readonly baseUrl: string;
}

type Env = Readonly<Record<string, string | undefined>>;

const defaultBaseUrl = "https://api.quietrobot.ai";

/**
 * The key and host the adapter uses: options first, then QR_API_KEY and QR_BASE_URL. Throws `auth`
 * when the key is missing, as the adapter does on its first request.
 */
export function resolveConfig(
  options: { apiKey?: string; baseUrl?: string } = {},
  env: Env = process.env,
): QuietRobotConfig {
  const apiKey = (options.apiKey ?? env.QR_API_KEY)?.trim();

  if (!apiKey)
    throw failure(
      "Quiet Robot API key is missing. Authentication is required. Set QR_API_KEY or pass apiKey.",
      "auth",
    );

  const baseUrl = (options.baseUrl ?? env.QR_BASE_URL)?.trim() || defaultBaseUrl;

  // Checked here too, not only in the HTTP client: callers send this key with their own requests.
  if (!keepsKeyPrivate(baseUrl))
    throw failure("The Quiet Robot base URL must be an https URL", "invalid_argument");

  return { apiKey, baseUrl: baseUrl.replace(/\/+$/, "") };
}

function keepsKeyPrivate(baseUrl: string) {
  if (!URL.canParse(baseUrl)) return false;
  const { protocol, hostname } = new URL(baseUrl);

  return protocol === "https:" || (protocol === "http:" && isPrivateHost(hostname));
}

/** The class sandboxes are asked for: the option, then QR_CPU_CLASS, then Standard. */
export function resolveCpuClass(options: { cpuClass?: string } = {}, env: Env = process.env) {
  const value = (options.cpuClass ?? env.QR_CPU_CLASS)?.trim().toLowerCase() || "standard";

  if (!isCpuClass(value))
    throw failure(`cpuClass must be one of ${cpuClasses.join(", ")}`, "invalid_argument");

  return value;
}
