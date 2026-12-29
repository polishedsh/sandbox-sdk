import type { ModalClientParams, Sandbox } from "modal";
import { loadPeer } from "../../peer.js";
import {
  createModalProvider,
  type ModalAdapter,
  type ModalOptions as NativeModalOptions,
  type ModalPersistentCapability,
} from "./provider.js";

export type {
  ModalCapability,
  ModalPersistentCapability,
  ModalDestroyEvent,
  ModalPendingSandbox,
  ModalPreparedApp,
  ModalResources,
  PrepareAppOptions,
} from "./provider.js";

export type ModalOptions = NativeModalOptions & {
  /** Defaults to MODAL_TOKEN_ID, then the active profile in ~/.modal.toml. */
  tokenId?: string;
  /** Defaults to MODAL_TOKEN_SECRET, then the active profile in ~/.modal.toml. */
  tokenSecret?: string;
  /** Other `ModalClient` settings, such as `timeoutMs`, `maxRetries` or `logLevel`. */
  client?: Omit<ModalClientParams, "tokenId" | "tokenSecret" | "environment">;
};

export type ModalProvider = ModalAdapter<Sandbox>;

/** A `persistent: true` provider: Persistent Sandboxes, which also pause and resume. */
export type ModalPersistentProvider = ModalAdapter<Sandbox, ModalPersistentCapability>;

/** Modal Sandboxes through the official `modal` SDK, an optional peer loaded on first use. */
export function modal(options: ModalOptions & { persistent: true }): ModalPersistentProvider;
export function modal(options?: ModalOptions & { persistent?: false }): ModalProvider;
/** Persistence unknown at compile time: pause is not promised. */
export function modal(options: ModalOptions): ModalProvider;
export function modal(options: ModalOptions = {}): ModalPersistentProvider {
  const { tokenId, tokenSecret, client, ...settings } = options;

  return createModalProvider(async () => {
    const { ModalClient, Sandbox: NativeSandbox } = await loadPeer(
      "modal",
      "modal",
      () => import("modal"),
    );

    // Unset fields stay unset, so the SDK falls back to the environment and the profile file.
    const params: ModalClientParams = { ...client };

    if (tokenId !== undefined) params.tokenId = tokenId;

    if (tokenSecret !== undefined) params.tokenSecret = tokenSecret;

    if (settings.environment !== undefined) params.environment = settings.environment;

    // modal 0.12.1 added Persistent Sandboxes; an older client ignores the create option.
    return Object.assign(new ModalClient(params), {
      persistentSandboxes: "experimentalPause" in NativeSandbox.prototype,
    });
  }, settings);
}
