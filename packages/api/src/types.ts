export interface MioBootstrap {
  port: number;
  /**
   * Bridge token. Only present when the document was served to a request that
   * already presented it — the shell's `/__mio__/open` handshake sets a cookie
   * and redirects here, so a plain `GET /` gets the page without it.
   */
  token?: string;
  apiVersion: string;
  platform: string;
  app: {
    id: string;
    name: string;
    version: string;
  };
}

export type BridgeState = "connecting" | "open" | "closed";

export type DataChannelDirection = "read" | "write" | "rw";

export interface DataChannelAttachOptions {
  id: number;
  lane: "interactive" | "bulk";
  direction: DataChannelDirection;
  windowBytes?: number;
  onData?: (chunk: Uint8Array) => void | Promise<void>;
  onFinish?: () => void | Promise<void>;
  onReset?: (reason: string) => void;
}

export interface MioDataChannelHandle {
  readonly id: number;
  readonly lane: "interactive" | "bulk";
  readonly kind: string;
  /** Feeds bytes to the shell; credit-based, so this resolves only when sent. */
  write(data: Uint8Array | ArrayBuffer | string): Promise<void>;
  /** Sends END and waits until the shell has consumed the complete stream. */
  finish(): Promise<void>;
  /** Cancels the stream and releases its window on both sides. */
  abort(reason?: string): void;
}

export interface MioDataChannels {
  /** Registers a channel returned by a domain RPC and sends its initial window. */
  attach(options: DataChannelAttachOptions): Promise<MioDataChannelHandle>;
}

/**
 * Set by the runtime bootstrap before any app code runs, so a page can tell
 * whether it is inside the Mio shell and which platform it is on.
 */
export interface MioEnvironment {
  platform: string;
  apiVersion: string;
  /**
   * Startup appearance declared by `window.theme`, already resolved to
   * `light` or `dark`. Available before the app bundle runs, so the page can
   * paint the same theme as the splash.
   */
  theme?: "light" | "dark";
  app: { id?: string; name?: string; version?: string };
}

export interface MioBridge {
  readonly __mio: true;
  readonly apiVersion: string;
  readonly platform: string;
  readonly app: { id?: string; name?: string; version?: string };
  readonly ready: Promise<{ apiVersion: string; platform: string; app: Record<string, unknown> }>;
  /** Transport state; changes are reported as the `bridge.state` event. */
  readonly state: BridgeState;
  invoke<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ): Promise<T>;
  on(name: string, handler: (data: unknown) => void): () => void;
  off(name: string, handler: (data: unknown) => void): void;
  once(name: string, handler: (data: unknown) => void): () => void;
  /**
   * Absolute URL of the blob endpoint for a file, usable with fetch().
   *
   * `location` comes from `files.locations()` and defaults to the sandbox.
   */
  blobUrl(path: string, location?: string): string;
  /** Read a file over HTTP (streaming, no base64 overhead). */
  readBlob(path: string, location?: string): Promise<Uint8Array>;
  /** Write a file over HTTP. */
  writeBlob(path: string, data: ArrayBuffer | ArrayBufferView, location?: string): Promise<void>;
  /** Low-level binary channel client used by the typed API wrappers. */
  channels: MioDataChannels;
}

declare global {
  interface Window {
    Mio?: MioBridge;
    /** Present only inside the Mio shell. */
    __MIO__?: MioEnvironment;
    __MIO_BOOT__?: MioBootstrap;
  }
}
