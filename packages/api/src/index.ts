// Side-effect import: installs window.Mio before app code runs. In production
// the runtime also injects this file before the app bundle; the bootstrap
// guards against double installation.
import "../bootstrap.js";
import type {
  BridgeState,
  MioBridge,
  MioDataChannelHandle,
  MioEnvironment,
} from "./types.js";
import {
  BlobClient,
  type MioBlobError,
  type OpenOptions,
  type SaveBody,
  type SaveOptions,
} from "./blobs.js";

export type { OpenOptions, SaveBody, SaveOptions } from "./blobs.js";
import { TcpClient } from "./tcp.js";

export { TcpConnection } from "./tcp.js";
export type {
  TcpCloseEvent,
  TcpConnectOptions,
  TcpInfo,
  TcpSetOptions,
  TcpSocketLike,
  TcpTransport,
} from "./tcp.js";

/** Bridge contract version implemented by this package; mirrors the shell. */
export const MIO_API_VERSION = "3.0.0";

export type {
  BridgeState,
  MioBridge,
  MioBootstrap,
  MioEnvironment,
} from "./types.js";

export interface AppFeatures {
  /** `nativeApi` is usable: supported platform and a packaged build. */
  native: boolean;
  /** `processApi` is usable (Windows only). */
  process: boolean;
  /** Window controls are available. */
  window: boolean;
  /** `notify.send` is usable (Android only). */
  notify: boolean;
  /** `media.pickImage` is usable. */
  media: boolean;
  /** Android foreground service, enabled by the app's config. */
  foreground: boolean;
  /** System picture-in-picture primitive is available (Android). */
  pip: boolean;
  /** Bluetooth Low Energy API is available (Android, Windows). */
  bluetooth: boolean;
  /** Raw TCP connections (`tcp.*`). */
  tcp: boolean;
  /** Multiplexed binary channels for process pipes, HTTP bodies and file streams. */
  dataPlane: boolean;
  /** Windows tray icon. */
  tray: boolean;
  /** System share sheet. */
  share: boolean;
  /** `storage` namespace (Android only). */
  storage: boolean;
}

/** Feature names, for code that forwards a feature flag dynamically. */
export type FeatureName = keyof AppFeatures;

/**
 * The capability graph `mio.config.json` was built with.
 *
 * The same vocabulary as `PermissionName`: declaring a capability keeps its
 * manifest entries, omitting it prunes them.
 */
export interface MioCapabilityGraph {
  notifications?: boolean;
  microphone?: boolean;
  bluetooth?: boolean;
  media?: {
    read?: Array<"images" | "video">;
    save?: boolean;
  };
  foreground?: boolean | { type?: string };
}

export interface AppInfo {
  id: string;
  name: string;
  version: string;
  title: string;
  platform: string;
  apiVersion: string;
  templateVersion: string;
  /** True when the page is served by a dev server instead of the app archive. */
  dev: boolean;
  /** ISO timestamp of when the shell started. */
  startedAt: string;
  /** Milliseconds since the shell started. */
  uptimeMs: number;
  features: AppFeatures;
  /**
   * The capability graph the app was built with.
   *
   * Absent when `mio.config.json` declared none, in which case the APK carries
   * the template's full manifest and `features` reports what the platform has.
   */
  capabilities?: MioCapabilityGraph;
}

export interface PlatformInfo {
  os: string;
  osVersion: string;
  locale: string;
  processors: number;
  platform: string;
  /** ABI this shell runs as: `arm64`, `x64`, `arm`, `x86`. */
  abi: string;
}

/** Safe-area insets in logical pixels (status bar, cutout, navigation bar). */
export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * Everything a page needs to lay itself out, in logical pixels.
 *
 * The parts stay separate — `layout`, `visual`, `insets`, `ime` — instead of one
 * folded size, so the page decides what the keyboard should do to it. The
 * runtime mirrors the same numbers into CSS variables (`--mio-layout-*`,
 * `--mio-visual-*`, `--mio-inset-*`, `--mio-ime-height`), so most pages do not
 * need to call this at all.
 */
export interface ViewportSize {
  width: number;
  height: number;
}

export interface Viewport {
  /** The window, in logical pixels. `height` does not change when the keyboard opens. */
  layout: ViewportSize;
  /**
   * What is actually visible.
   *
   * `height` excludes the keyboard, like the browser's `visualViewport`. `top`
   * is that viewport's offset and is always 0 here: the shell never pans the
   * window (`adjustNothing`), it only reports the keyboard.
   */
  visual: ViewportSize & { top: number };
  /** System bars and display cutout, in logical pixels. The keyboard is not part of this. */
  insets: Insets;
  ime: {
    /** Keyboard height; 0 when it is closed. */
    height: number;
    visible: boolean;
  };
  /** devicePixelRatio used to convert to logical pixels. */
  scale: number;
}

export interface DisplayInfo {
  scaleFactor: number;
  /** Display size in logical pixels. */
  bounds: {
    width: number;
    height: number;
  };
  insets: Insets;
  /** Usable desktop area (Windows). */
  workArea?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  /** Current window state (Windows). */
  window?: WindowState;
}

export interface SystemBarOptions {
  /**
   * Hide or show the bar. `hidden` keeps it hidden but lets a swipe bring it
   * back for good; `immersive` only peeks while swiping.
   */
  statusBar?: SystemBarMode;
  navigationBar?: SystemBarMode;
  /** `#RRGGBB` / `#AARRGGBB`; ignored on Android 15+. */
  statusBarColor?: string;
  /** `light` = light icons for a dark background, `dark` = dark icons. */
  statusBarIcons?: "light" | "dark";
  /** `#RRGGBB` / `#AARRGGBB`; ignored on Android 15+. */
  navigationBarColor?: string;
  navigationBarIcons?: "light" | "dark";
}

/** `visible`, or how a hidden bar comes back. */
export type SystemBarMode = "visible" | "hidden" | "immersive";

export interface SystemBarState {
  visible: boolean;
  mode: SystemBarMode;
  icons: "light" | "dark";
}

/** Current system bar state; also the payload of `app.systemBars`. */
export interface SystemBarsState {
  statusBar: SystemBarState;
  navigationBar: SystemBarState;
  /** False when the platform ignores bar colours (Android 15+). */
  colors: boolean;
}

export interface SystemBarResult extends SystemBarsState {
  /** Whether the icon appearance was applied. */
  icons: boolean;
}

export interface AppPaths {
  /** Root of everything the app owns. */
  data: string;
  /** The only writable sandbox; paths passed to `fs.*` are relative to it. */
  app: string;
  /** Where native libraries are extracted. */
  native: string;
  /** Directory of the installed executable. */
  install: string;
  /** System temp directory. */
  temp: string;

  // Well-known user folders. Present only where the platform has them; they are
  // outside the sandbox, so `fs.*` still refuses to touch them.
  /** Windows: the user profile directory. */
  home?: string;
  desktop?: string;
  documents?: string;
  downloads?: string;
  pictures?: string;
  music?: string;
  videos?: string;
  /** Android: the app-specific external files directory. */
  external?: string;
}

export interface AppLogResult {
  /** Path of the log file, relative to the `fs` sandbox. */
  path: string;
}

export interface FileEntry {
  name: string;
  path: string;
  /** Which location the entry belongs to; `sandbox` for `fs.list`. */
  location: string;
  type: string;
  size: number;
  modified: string;
}

/**
 * A place files live, named instead of addressed by raw path.
 *
 * `directory` is a real folder (the sandbox, a Windows known folder, an
 * attached path). `collection` is a platform media collection with no single
 * folder (Android's MediaStore); it has `uri` instead of `path`.
 */
export interface LocationInfo {
  name: string;
  kind: "directory" | "collection";
  readable: boolean;
  writable: boolean;
  path?: string;
  uri?: string;
}

/** The locations Mio knows about. Attached paths get `attached-<n>`. */
export type LocationName = "sandbox" | "downloads" | "pictures" | "documents" | (string & {});

export interface FileStat {
  type: string;
  size: number;
  modified: string;
}

export interface WindowState {
  supported: boolean;
  width?: number;
  height?: number;
  isMaximized?: boolean;
  isFullScreen?: boolean;
}

export interface ProcessSpawnOptions {
  /**
   * Executable path. Relative paths are resolved against the install directory
   * (next to the app executable) and then the app data directory; absolute
   * paths must resolve inside one of those two roots.
   */
  path: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface ProcessInfo {
  id: string;
  pid: number;
  executable: string;
  cwd?: string;
}

export interface ProcessChunk {
  id: string;
  pid: number;
  bytes: Uint8Array;
}

export interface ProcessExitEvent {
  id: string;
  pid: number;
  code: number;
  signal: string | null;
  executable?: string;
}

export interface NativeHandle {
  handle: string;
  name: string;
  /** ABI the library was checked against, e.g. `arm64` or `x64`. */
  abi: string;
  /** Path inside the app archive, e.g. `native/arm64/demo.so`. */
  path: string;
  /** Absolute path of the extracted copy the loader opened. */
  file: string;
  /** Whether the library exports the optional `mio_start` entry point. */
  entry: boolean;
  started: boolean;
}

export interface NativeStartResult {
  handle: string;
  /** Value returned by `mio_start`; null when the entry is still running. */
  code: number | null;
  running: boolean;
}

export interface NativeStopResult {
  handle: string;
  /** True when `mio_stop` existed and returned. */
  stopped: boolean;
  /** `not started`, `no mio_stop`, or the error the export raised. */
  reason?: string;
  /** The export did not return within the shutdown budget. */
  timedOut?: boolean;
}

export interface NativeEvent {
  handle: string;
  /** Caller-chosen id passed to the sink by native code. */
  event: number;
  a: number;
  b: number;
  c: number;
}

export type NativeValue = number | string;

function toBase64(data: Uint8Array | ArrayBuffer | string): string {
  let bytes: Uint8Array;
  if (typeof data === "string") {
    bytes = new TextEncoder().encode(data);
  } else if (data instanceof ArrayBuffer) {
    bytes = new Uint8Array(data);
  } else {
    bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * Whether the page is running inside the Mio shell.
 *
 * The runtime bootstrap sets `window.__MIO__` before any app code runs; outside
 * Mio the API stays inert instead of waiting for a bridge that will never come.
 */
export const isMio = (): boolean =>
  typeof window !== "undefined" && Boolean(window.__MIO__);

/** Platform, API contract version and app identity, when running inside Mio. */
export const environment = (): MioEnvironment | null =>
  (typeof window !== "undefined" && window.__MIO__) || null;

function notInMio(): Error {
  const error = new Error(
    "Not running inside Mio; @iyexin/mio-api stays inert outside the shell",
  );
  error.name = "MioError";
  (error as Error & { code?: string }).code = "MIO_UNAVAILABLE";
  return error;
}

function hasDevBootstrap(): boolean {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).has("__mio_port");
}

function waitForBridge(timeoutMs = 10_000): Promise<MioBridge> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Mio API is only available in a browser"));
  }
  if (window.Mio) return Promise.resolve(window.Mio);

  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = window.setInterval(() => {
      if (window.Mio) {
        window.clearInterval(timer);
        resolve(window.Mio);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        window.clearInterval(timer);
        reject(new Error("Mio bridge did not become ready"));
      }
    }, 50);
  });
}

async function injectBootstrapFromQuery(): Promise<boolean> {
  if (typeof document === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  const port = params.get("__mio_port");
  if (!port) return false;
  if (document.querySelector("script[data-mio-bootstrap]")) return true;
  await new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = `http://127.0.0.1:${port}/__mio__/bootstrap.js`;
    script.async = true;
    script.dataset.mioBootstrap = "true";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Failed to load the Mio bootstrap"));
    document.head.appendChild(script);
  });
  return true;
}

export async function getMio(): Promise<MioBridge> {
  if (typeof window === "undefined") {
    throw new Error("Mio API is only available in a browser");
  }
  if (window.Mio) return window.Mio;
  // Outside the shell (plain `npm run dev`, tests, a browser preview) there is
  // nothing to wait for, so fail fast instead of polling for ten seconds.
  if (!window.__MIO__ && !hasDevBootstrap()) {
    throw notInMio();
  }

  // Dev mode: the shell adds __mio_port/__mio_token to the Vite URL. The
  // bootstrap file may also be bundled by the app, in which case this is a
  // no-op. Either way window.Mio is installed exactly once.
  if (!window.Mio) {
    try {
      await injectBootstrapFromQuery();
    } catch {
      // Fall through to waitForBridge for a useful timeout.
    }
  }
  return await waitForBridge();
}

async function invoke<T>(
  method: string,
  params?: Record<string, unknown>,
  options?: { timeoutMs?: number },
): Promise<T> {
  const bridge = await getMio();
  return await bridge.invoke<T>(method, params, options);
}

// ---------------------------------------------------------- data channels
//
// High-level wrappers never expose transport framing. They adapt standard Web
// streams to the credit-based channels owned by bootstraps' data plane. A
// credit is released when the reader pulls the next chunk (or a callback
// resolves), not merely when bytes arrive in JavaScript.

const DATA_WINDOW_BYTES = 256 * 1024;
const DATA_CHUNK_BYTES = 64 * 1024;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

type BodyChunk = Uint8Array | ArrayBuffer | ArrayBufferView | string;
export type HttpBody =
  | BodyChunk
  | Blob
  | ReadableStream<Uint8Array>
  | AsyncIterable<BodyChunk>;

function channelError(code: string, message: string): Error {
  const error = new Error(message);
  error.name = "MioError";
  (error as Error & { code?: string }).code = code;
  return error;
}

function asBytes(value: BodyChunk): Uint8Array {
  if (typeof value === "string") return textEncoder.encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

async function* bodyChunks(body: HttpBody | null | undefined): AsyncGenerator<Uint8Array> {
  if (body === null || body === undefined) return;
  if (typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const bytes = asBytes(body);
    if (bytes.byteLength) yield bytes;
    return;
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    yield* bodyChunks(body.stream());
    return;
  }
  if (typeof (body as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) yield value;
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }
  if (typeof (body as AsyncIterable<BodyChunk>)[Symbol.asyncIterator] === "function") {
    for await (const chunk of body as AsyncIterable<BodyChunk>) {
      const bytes = asBytes(chunk);
      if (bytes.byteLength) yield bytes;
    }
    return;
  }
  throw new TypeError("Unsupported body type");
}

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function collectReadable(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks, total);
}

async function openReadableChannel(
  id: number,
  lane: "interactive" | "bulk",
  windowBytes = DATA_WINDOW_BYTES,
): Promise<{ channel: MioDataChannelHandle; stream: ReadableStream<Uint8Array> }> {
  const bridge = await getMio();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let releaseCredit: (() => void) | null = null;
  let handle: MioDataChannelHandle | undefined;
  let closed = false;
  const highWaterMark = Math.max(1, Math.floor(windowBytes / DATA_CHUNK_BYTES));
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controllerValue) {
        controller = controllerValue;
      },
      pull() {
        if (releaseCredit) {
          const release = releaseCredit;
          releaseCredit = null;
          release();
        }
      },
      cancel(reason) {
        closed = true;
        handle?.abort(reason instanceof Error ? reason.message : String(reason ?? "cancelled"));
        if (releaseCredit) {
          const release = releaseCredit;
          releaseCredit = null;
          release();
        }
      },
    },
    { highWaterMark },
  );

  handle = await bridge.channels.attach({
    id,
    lane,
    direction: "read",
    windowBytes,
    onData(chunk) {
      if (closed) return;
      try {
        controller.enqueue(chunk);
      } catch {
        handle?.abort("stream consumer failed");
        return;
      }
      // When the bounded ReadableStream is full, hold the credit until the
      // consumer pulls again. This is the backpressure that reaches the shell.
      if (controller.desiredSize !== null && controller.desiredSize <= 0) {
        return new Promise<void>((resolve) => {
          releaseCredit = resolve;
        });
      }
    },
    onFinish() {
      if (closed) return;
      closed = true;
      try {
        controller.close();
      } catch {
        // The reader may already have cancelled.
      }
    },
    onReset(reason) {
      if (closed) return;
      closed = true;
      try {
        controller.error(channelError("CHANNEL_RESET", `Data channel reset: ${reason}`));
      } catch {
        // The reader may already have cancelled.
      }
      if (releaseCredit) {
        const release = releaseCredit;
        releaseCredit = null;
        release();
      }
    },
  });
  return { channel: handle, stream };
}

async function openWritableChannel(
  id: number,
  lane: "interactive" | "bulk",
  windowBytes = DATA_WINDOW_BYTES,
): Promise<MioDataChannelHandle> {
  const bridge = await getMio();
  return await bridge.channels.attach({
    id,
    lane,
    direction: "write",
    windowBytes,
  });
}

async function writeBodyToChannel(
  handle: MioDataChannelHandle,
  body: HttpBody | null | undefined,
): Promise<void> {
  try {
    for await (const chunk of bodyChunks(body)) {
      await handle.write(chunk);
    }
    await handle.finish();
  } catch (error) {
    handle.abort(error instanceof Error ? error.message : String(error));
    throw error;
  }
}

async function pipeReadableToChannel(
  source: ReadableStream<Uint8Array>,
  target: MioDataChannelHandle,
): Promise<void> {
  const reader = source.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength) await target.write(value);
    }
    await target.finish();
  } catch (error) {
    target.abort(error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export interface ProcessStdin {
  /** Writes bytes with credit-based backpressure. Strings are UTF-8 encoded. */
  write(data: Uint8Array | ArrayBuffer | string): Promise<void>;
  /** Half-closes stdin and waits until the shell has consumed the final byte. */
  close(): Promise<void>;
  /** Abandons the stream and releases its window. */
  abort(reason?: string): void;
}

export interface ProcessHandle extends ProcessInfo {
  /** Ordered raw stdout bytes; chunk boundaries carry no meaning. */
  stdout: ReadableStream<Uint8Array>;
  /** Ordered raw stderr bytes. */
  stderr: ReadableStream<Uint8Array>;
  stdin: ProcessStdin;
  /** Resolves with the exit event, including events that beat the spawn reply. */
  exited: Promise<ProcessExitEvent>;
  kill(signal?: "term" | "kill"): Promise<{ id: string; pid: number; killed: boolean }>;
}

const processExitWaiters = new Map<string, Array<(event: ProcessExitEvent) => void>>();
const bufferedProcessExits = new Map<string, ProcessExitEvent>();
let processExitBridge: Promise<() => void> | undefined;

function ensureProcessExitBridge(): Promise<() => void> {
  if (!processExitBridge) {
    processExitBridge = Mio.on("process.exit", (event) => {
      const waiting = processExitWaiters.get(event.id);
      if (waiting) {
        processExitWaiters.delete(event.id);
        for (const resolve of waiting) resolve(event);
        return;
      }
      // A very short-lived process can exit before the spawn RPC reply is
      // processed. Keep a bounded record so ProcessHandle.exited never misses it.
      if (bufferedProcessExits.size >= 64) {
        const oldest = bufferedProcessExits.keys().next().value;
        if (oldest !== undefined) bufferedProcessExits.delete(oldest);
      }
      bufferedProcessExits.set(event.id, event);
    });
  }
  return processExitBridge;
}

function waitForProcessExit(id: string): Promise<ProcessExitEvent> {
  const early = bufferedProcessExits.get(id);
  if (early) {
    bufferedProcessExits.delete(id);
    return Promise.resolve(early);
  }
  return new Promise((resolve) => {
    const waiting = processExitWaiters.get(id) ?? [];
    waiting.push(resolve);
    processExitWaiters.set(id, waiting);
  });
}

/**
 * Native libraries with a small, fixed scalar ABI.
 *
 * A library is packed under `native/<abi>/<name>.so|dll` in the app content,
 * extracted to the app data directory on first load, and opened with `dlopen` /
 * `LoadLibrary`. Two ways to use it:
 *
 * - `call` invokes exported functions with the supported scalar signatures
 *   (`i32`, `i64`, `f64`, `str` arguments; `void`, `i32`, `i64`, `f64` returns);
 * - `start` calls the optional `mio_start(sink, config)` entry, after which the
 *   library can push scalar events to the page through the sink.
 *
 * Anything beyond scalars — buffers, structs, callbacks with pointers — is out
 * of scope by design: use files, the blob endpoint, or a sidecar process.
 */
export const nativeApi = {
  /** Loads `native/<abi>/<name>.<ext>` from the app content. */
  load: (name: string): Promise<NativeHandle> => invoke("native.load", { name }),

  /** Calls `mio_start(sink, config)`; returns its result or reports it running. */
  start: (handle: string, config?: string): Promise<NativeStartResult> =>
    invoke("native.start", { handle, config }),

  /**
   * Calls the optional `mio_stop()` export and marks the library as stopped.
   * The library stays loaded; `start` can be called again afterwards.
   */
  stop: (handle: string): Promise<NativeStopResult> => invoke("native.stop", { handle }),

  /**
   * Calls an exported function. `signature` must be one of the supported
   * shapes, e.g. `i32(i32,i32)`, `f64(str)`, `void()`.
   */
  call: (
    handle: string,
    symbol: string,
    signature: string,
    args: NativeValue[] = [],
  ): Promise<number | null> => invoke("native.call", { handle, symbol, signature, args }),

  /**
   * Pushes a scalar event into the library through its optional `mio_event`
   * export — the reverse direction of `onEvent`:
   *
   * ```c
   * void mio_event(int32_t event, int64_t a, int64_t b, double c);
   * ```
   */
  emit: (
    handle: string,
    event: number,
    a = 0,
    b = 0,
    c = 0,
  ): Promise<void> => invoke("native.emit", { handle, event, a, b, c }),

  list: (): Promise<NativeHandle[]> => invoke("native.list"),

  /** Scalar events pushed by native code through the `mio_start` sink. */
  onEvent: (handler: (event: NativeEvent) => void): Promise<() => void> =>
    Mio.on("native.event", (data) => handler(data as NativeEvent)),
};

/**
 * Sidecar processes. Windows only; every other platform rejects with
 * `UNSUPPORTED`.
 *
 * Mio does not provide native plugins. This namespace only starts a process and
 * moves its stdio; the wire protocol between the app and the sidecar is the
 * app's own business. Named `processApi` rather than `process` so importing it
 * never shadows the global `process`.
 */
export const processApi = {
  /**
   * Starts a process and returns its stdio as standard Web streams. stdout and
   * stderr are ordered raw bytes; stdin writes are credit-controlled. Use
   * `exited` (or `onExit`) for lifecycle metadata instead of reading a log.
   */
  spawn: async (options: ProcessSpawnOptions): Promise<ProcessHandle> => {
    await ensureProcessExitBridge();
    const info = await invoke<
      ProcessInfo & { channels: { stdin: number; stdout: number; stderr: number } }
    >("process.spawn", { ...options });
    const exited = waitForProcessExit(info.id);
    try {
      const [stdout, stderr, stdin] = await Promise.all([
        openReadableChannel(info.channels.stdout, "interactive"),
        openReadableChannel(info.channels.stderr, "interactive"),
        openWritableChannel(info.channels.stdin, "interactive"),
      ]);
      return {
        id: info.id,
        pid: info.pid,
        executable: info.executable,
        cwd: info.cwd,
        stdout: stdout.stream,
        stderr: stderr.stream,
        stdin: {
          write: (data) => stdin.write(data),
          close: () => stdin.finish(),
          abort: (reason) => stdin.abort(reason),
        },
        exited,
        kill: (signal = "term") => invoke("process.kill", { id: info.id, signal }),
      };
    } catch (error) {
      void invoke("process.kill", { id: info.id }).catch(() => {});
      throw error;
    }
  },

  /** SIGTERM, escalating to SIGKILL after five seconds. */
  kill: (
    id: string,
    signal: "term" | "kill" = "term",
  ): Promise<{ id: string; pid: number; killed: boolean }> =>
    invoke("process.kill", { id, signal }),

  list: (): Promise<ProcessInfo[]> => invoke("process.list"),

  /**
   * Runs a command to completion and captures its output. `command` goes
   * through `cmd.exe /c`; `path` starts a sandbox executable directly.
   */
  exec: (options: {
    command?: string;
    path?: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
    stdin?: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
  }): Promise<{
    code: number;
    pid: number;
    stdout: string;
    stderr: string;
    durationMs: number;
    truncated: boolean;
  }> => invoke("process.exec", options),

  /** The Mio application's own process id. */
  pid: (): Promise<{ pid: number }> => invoke("process.pid"),

  /** Environment of the application process; pass names to filter. */
  env: (names?: string[]): Promise<{ env: Record<string, string> }> =>
    invoke("process.env", names ? { names } : {}),

  /** Arguments the application itself was started with. */
  args: (): Promise<{ args: string[] }> => invoke("process.args"),

  onExit: (handler: (event: ProcessExitEvent) => void): Promise<() => void> =>
    Mio.on("process.exit", (data) => handler(data as ProcessExitEvent)),

  /** A stdio pipe or the process itself failed. */
  onError: (handler: (event: MioEventMap["process.error"]) => void): Promise<() => void> =>
    Mio.on("process.error", handler),
};

/**
 * Payload of every event the bridge pushes, keyed by name.
 *
 * One table means `Mio.on` can infer the handler argument from the event name
 * instead of handing back `unknown` and leaving every page to cast.
 */
export interface MioEventMap {
  "bridge.state": { state: BridgeState };
  "app.lifecycle": { state: string };
  "app.backPressed": { canGoBack: boolean };
  "app.viewport": Viewport;
  "app.systemBars": SystemBarsState;
  "native.loaded": NativeHandle;
  "native.event": NativeEvent;
  "process.exit": ProcessExitEvent;
  "process.error": { id: string; pid: number; stream: string; message: string };
  "http.request": {
    id: string;
    method: string;
    path: string;
    query: string;
    headers: Record<string, string | string[]>;
    remote: string;
    /** Receive-side channel for the request body. */
    bodyChannel: number;
    maxBodyBytes: number;
  };
  "http.progress": HttpProgress;
  "window.state": WindowState;
  "tray.click": { button: "left" | "right" };
  "tray.menu": { id: string; label?: string };
  "notify.denied": { id: number };
  "pip.state": PipStateEvent;
  "pip.action": PipActionEvent;
  "pip.error": { code?: string; message: string };
  "ble.adapterState": { state: BleAdapterState };
  "ble.scanResult": BleScanResult;
  "ble.scanState": { scanning: boolean };
  "ble.connection": BleConnectionEvent;
  "ble.value": {
    id: string;
    service?: string;
    characteristic?: string;
    instanceId?: number;
    value?: string;
    error?: string;
  };
  "ble.error": { message: string };
}

// The `string` overload keeps code that forwards a dynamic event name compiling;
// a literal name picks the typed overload.
function onEvent<K extends keyof MioEventMap>(
  name: K,
  handler: (data: MioEventMap[K]) => void,
): Promise<() => void>;
function onEvent(name: string, handler: (data: unknown) => void): Promise<() => void>;
async function onEvent(name: string, handler: (data: unknown) => void): Promise<() => void> {
  return (await getMio()).on(name, handler);
}

function offEvent<K extends keyof MioEventMap>(
  name: K,
  handler: (data: MioEventMap[K]) => void,
): Promise<void>;
function offEvent(name: string, handler: (data: unknown) => void): Promise<void>;
async function offEvent(name: string, handler: (data: unknown) => void): Promise<void> {
  (await getMio()).off(name, handler);
}

function onceEvent<K extends keyof MioEventMap>(
  name: K,
  handler: (data: MioEventMap[K]) => void,
): Promise<() => void>;
function onceEvent(name: string, handler: (data: unknown) => void): Promise<() => void>;
async function onceEvent(name: string, handler: (data: unknown) => void): Promise<() => void> {
  return (await getMio()).once(name, handler);
}

export const Mio = {
  get ready() {
    return getMio().then((bridge) => bridge.ready);
  },
  /** `connecting` | `open` | `closed`; changes arrive as `bridge.state`. */
  async connectionState(): Promise<BridgeState> {
    return (await getMio()).state;
  },
  /**
   * Connection state changes, unwrapped from the `{ state }` payload.
   *
   * The page can show an offline banner while the shell reconnects.
   */
  async onState(handler: (state: BridgeState) => void): Promise<() => void> {
    return onEvent("bridge.state", ({ state }) => handler(state));
  },
  async invoke<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ): Promise<T> {
    return await invoke<T>(method, params, options);
  },
  on: onEvent,
  off: offEvent,
  once: onceEvent,
  process: processApi,
  native: nativeApi,
};

export const app = {
  info: (): Promise<AppInfo> => invoke("app.info"),
  /** Absolute directories the app owns; `app` is the writable sandbox. */
  paths: (): Promise<AppPaths> => invoke("app.paths"),
  /**
   * Appends a timestamped `level message` line to `logs/mio.log` (rotated at
   * ~1 MB). Android has no console, so the file is the useful sink.
   */
  log: (level: "debug" | "info" | "warn" | "error", message: string): Promise<AppLogResult> =>
    invoke("app.log", { level, message }),
  quit: (): Promise<void> => invoke("app.quit"),

  /**
   * Marks the current back press as handled. Call it from an `app.backPressed`
   * handler when the page closed a dialog or moved between screens itself.
   */
  consumeBack: (): Promise<void> => invoke("app.consumeBack"),

  /** Lifecycle changes, unwrapped to their state name (`resumed`, `paused`, …). */
  onLifecycle: (handler: (state: string) => void): Promise<() => void> =>
    Mio.on("app.lifecycle", ({ state }) => handler(state)),

  /**
   * Android back button, with the "did the page handle it" answer in one place.
   *
   * Return `true` when the page consumed the press (closed a dialog, went back a
   * route); returning anything else lets the shell walk WebView history and exit
   * at the root. The shell waits 400 ms for the answer, so decide synchronously.
   */
  onBack: (
    handler: (event: { canGoBack: boolean }) => boolean | void,
  ): Promise<() => void> =>
    Mio.on("app.backPressed", (event) => {
      if (handler(event) !== true) return;
      void app.consumeBack().catch(() => {
        // The bridge may already be gone; the shell will fall back to history.
      });
    }),
};

export const platform = {
  info: (): Promise<PlatformInfo> => invoke("platform.info"),
  /**
   * Current viewport, with the four parts kept apart: `layout` (the window),
   * `visual` (what is visible, keyboard excluded), `insets` (system bars and
   * cutout) and `ime` (the keyboard). `app.viewport` pushes the same snapshot
   * whenever it changes and the runtime mirrors it into CSS variables; use this
   * for the initial read.
   */
  viewport: (): Promise<Viewport> => invoke("platform.viewport"),
  /** `app.viewport`; fires only when the snapshot actually changed. */
  onViewport: (handler: (viewport: Viewport) => void): Promise<() => void> =>
    Mio.on("app.viewport", (data) => handler(data as Viewport)),
  /**
   * @deprecated Use `viewport().insets`; this is the safe area without the IME,
   * which is exactly what `viewport().insets` already carries.
   */
  insets: (): Promise<Insets> => invoke("platform.insets"),
  /**
   * @deprecated Use `viewport()` for size and `windowApi.state()` for window
   * geometry. `display()` mixes screen bounds with a duplicate `insets` copy.
   */
  display: (): Promise<DisplayInfo> => invoke("platform.display"),
  /**
   * Android system bars: visibility, behaviour, icon contrast and (Android 14
   * and below) colours. Android 15+ is always edge-to-edge and ignores colours;
   * the page background paints that area instead.
   *
   * The returned state is the one actually applied, so it doubles as a query.
   */
  setSystemBars: (options: SystemBarOptions): Promise<SystemBarResult> =>
    invoke("platform.setSystemBars", { ...options }),
  /** Current bar visibility, behaviour and icon contrast (Android). */
  systemBars: (): Promise<SystemBarsState> => invoke("platform.systemBars"),
  /** `app.systemBars`; fires when the user reveals or hides a hidden bar. */
  onSystemBars: (handler: (state: SystemBarsState) => void): Promise<() => void> =>
    Mio.on("app.systemBars", (data) => handler(data as SystemBarsState)),
  /** Keeps the screen awake while the app runs (Android, Windows). */
  keepAwake: (enabled: boolean): Promise<void> =>
    invoke("platform.keepAwake", { enabled }),
  /** Locks the screen orientation (Android); `auto` releases the lock. */
  orientation: (mode: "auto" | "portrait" | "landscape"): Promise<void> =>
    invoke("platform.orientation", { mode }),
};

/**
 * Blob transport used by the `fs` byte methods.
 *
 * The endpoint is resolved lazily: importing the package outside the shell must
 * not touch the bridge (the module already fails fast on first call).
 */
const blobs = new BlobClient(async () => {
  const bridge = await getMio();
  return { url: (path: string, location?: string) => bridge.blobUrl(path, location) };
});

/**
 * URL the page can hand to the DOM.
 *
 * Newer shells mint a short-lived ticket bound to one path, so the bridge token
 * never leaves JS memory. Older shells have no `fs.url`; falling back to the
 * plain blob URL keeps those apps working at the cost of a token in the URL.
 */
async function blobTicketUrl(path: string): Promise<string> {
  try {
    const result = await invoke<{ url: string }>("fs.url", { path });
    return result.url;
  } catch (error) {
    if ((error as MioBlobError | undefined)?.code !== "METHOD_NOT_FOUND") throw error;
    return (await getMio()).blobUrl(path);
  }
}

async function openSandboxFileReadable(
  path: string,
  offset = 0,
  length?: number,
): Promise<{ channel: MioDataChannelHandle; stream: ReadableStream<Uint8Array> }> {
  const info = await invoke<{ channel: number; lane: "bulk" }>("fs.openReadChannel", {
    path,
    offset,
    ...(length === undefined ? {} : { length }),
  });
  return await openReadableChannel(info.channel, info.lane);
}

async function writeSandboxText(path: string, text: string, append = false): Promise<void> {
  const info = await invoke<{ channel: number; lane: "bulk" }>("fs.openWriteChannel", {
    path,
    append,
  });
  const handle = await openWritableChannel(info.channel, info.lane);
  await writeBodyToChannel(handle, text);
}

async function readSandboxText(path: string): Promise<string> {
  const opened = await openSandboxFileReadable(path);
  const bytes = await collectReadable(opened.stream);
  try {
    return textDecoder.decode(bytes);
  } catch (error) {
    throw channelError(
      "FS_ERROR",
      `File is not valid UTF-8: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export const fs = {
  /**
   * Text helpers are convenient wrappers over the same byte channels as
   * `stream`/`save`: large files never enter a JSON-RPC message.
   */
  readText: (path: string): Promise<string> => readSandboxText(path),
  writeText: (path: string, text: string): Promise<void> =>
    writeSandboxText(path, text, false),
  appendText: (path: string, text: string): Promise<void> =>
    writeSandboxText(path, text, true),

  // Binary reads and writes through the browser-facing blob endpoint: it
  // streams, supports `Range`, and lets the page use standard web types.
  /** Opens a file for reading; resolves with a `Response` (`200` or `206`). */
  open: (path: string, options?: OpenOptions): Promise<Response> =>
    blobs.open(path, options),
  /** Streams a file without buffering it in the page. */
  stream: (
    path: string,
    options?: OpenOptions,
  ): Promise<ReadableStream<Uint8Array>> => blobs.stream(path, options),
  /** Reads a file into a `Blob` (disk-backed in Chromium for large files). */
  blob: (path: string, options?: OpenOptions): Promise<Blob> =>
    blobs.blob(path, options),
  /** Reads a file into memory; fine for icons and config, not for video. */
  bytes: (path: string, options?: OpenOptions): Promise<Uint8Array> =>
    blobs.bytes(path, options),
  /** Writes a `Blob` / `ArrayBuffer` / typed array, atomically. */
  save: (path: string, data: SaveBody, options?: SaveOptions): Promise<void> =>
    blobs.save(path, data, options),
  /**
   * URL for `<img>`, `<video>` or `<a download>`.
   *
   * Resolves through the shell and carries a short-lived ticket bound to this
   * path, not the bridge token, so it is safe to leave in the DOM.
   */
  url: (path: string): Promise<string> => blobTicketUrl(path),

  /** @deprecated Use `bytes()`. */
  readBytes: async (path: string): Promise<Uint8Array> => blobs.bytes(path),
  /** @deprecated Use `save()`. */
  writeBytes: async (path: string, data: Uint8Array | ArrayBuffer): Promise<void> =>
    blobs.save(path, data),
  /** @deprecated Use `url()`; this URL carries the bridge token. */
  blobUrl: async (path: string): Promise<string> => (await getMio()).blobUrl(path),

  list: (path = "."): Promise<FileEntry[]> => invoke("fs.list", { path }),
  stat: (path: string): Promise<FileStat | null> => invoke("fs.stat", { path }),
  mkdir: (path: string): Promise<void> => invoke("fs.mkdir", { path }),
  remove: (path: string, recursive = false): Promise<boolean> =>
    invoke("fs.remove", { path, recursive }),
  rename: (from: string, to: string): Promise<void> => invoke("fs.rename", { from, to }),
  /** Copies a file or directory; files stream through a temporary sibling. */
  copy: (from: string, to: string): Promise<void> => invoke("fs.copy", { from, to }),
  exists: (path: string): Promise<boolean> => invoke("fs.exists", { path }),

  /**
   * A named place outside the sandbox.
   *
   * `sandbox` is the same as `fs` itself; `downloads`, `pictures` and
   * `documents` are the platform's folders or collections (some platforms do
   * not have them), and `attached-<n>` is a path added with `files.attach()`.
   */
  location: (name: LocationName): Promise<FileLocation> => files.at(name),
};

/** One location, bound to its name. */
export interface FileLocation {
  readonly info: LocationInfo;
  list(path?: string): Promise<FileEntry[]>;
  readText(path: string): Promise<string>;
  writeText(path: string, text: string): Promise<void>;
  stat(path: string): Promise<FileStat | null>;
  remove(path: string, options?: { recursive?: boolean }): Promise<boolean>;
  /** Ticket URL bound to this file; safe to leave in the DOM. */
  url(path: string): Promise<string>;
  /** Binary read through the blob endpoint. */
  open(path: string, options?: OpenOptions): Promise<Response>;
  /** Binary write through the blob endpoint. */
  save(path: string, data: SaveBody, options?: SaveOptions): Promise<void>;
}

function located(name: LocationName, info: LocationInfo): FileLocation {
  return {
    info,
    list: (path = "") => files.list(name, path),
    readText: (path) => files.readText(name, path),
    writeText: (path, text) => files.writeText(name, path, text),
    stat: (path) => files.stat(name, path),
    remove: (path, options) => files.remove(name, path, options),
    url: (path) => files.url(name, path),
    open: async (path, options = {}) => blobs.open(path, { ...options, location: name }),
    save: (path, data, options = {}) => blobs.save(path, data, { ...options, location: name }),
  };
}

/**
 * Files outside the sandbox, addressed by location.
 *
 * Mio does not pretend one path model fits every platform: on Windows the known
 * folders are real directories and `attach()` opens any path; on Android the
 * media collections are written through MediaStore, which needs no permission
 * on API 29+, and `attach()` is `UNSUPPORTED`.
 */
export const files = {
  /** Every location this app can use, sandbox first. */
  locations: (): Promise<LocationInfo[]> => invoke("files.locations"),
  /** One location by name, or `undefined` when the platform has none. */
  info: async (name: LocationName): Promise<LocationInfo | undefined> =>
    (await files.locations()).find((entry) => entry.name === name),
  /** Same as `fs.location()`, for code that already has the name. */
  at: async (name: LocationName): Promise<FileLocation> => {
    const info = await files.info(name);
    if (!info) {
      throw Object.assign(new Error(`Unknown location: ${name}`), {
        name: "MioError",
        code: "NOT_FOUND",
        data: { location: name },
      });
    }
    return located(name, info);
  },
  list: (location: LocationName, path = ""): Promise<FileEntry[]> =>
    invoke("files.list", { location, path }),
  readText: (location: LocationName, path: string): Promise<string> =>
    invoke("files.readText", { location, path }),
  writeText: (location: LocationName, path: string, text: string): Promise<void> =>
    invoke("files.writeText", { location, path, text }),
  stat: (location: LocationName, path: string): Promise<FileStat | null> =>
    invoke("files.stat", { location, path }),
  remove: (location: LocationName, path: string, options?: { recursive?: boolean }): Promise<boolean> =>
    invoke("files.remove", { location, path, recursive: options?.recursive === true }),
  /** Ticket URL for a location file; safe to put in the DOM. */
  url: async (location: LocationName, path: string): Promise<string> => {
    const result = await invoke<{ url: string }>("files.url", { location, path });
    return result.url;
  },
  /** Desktop only: adds an absolute directory as a location. */
  attach: (path: string): Promise<LocationInfo> => invoke("files.attach", { path }),
  /**
   * Android only: opens the folder picker and keeps the grant.
   *
   * Resolves with the new documents location, or null when the user cancels.
   * The grant survives restarts, so the location comes back on the next launch.
   */
  requestDocuments: (): Promise<LocationInfo | null> =>
    invoke("files.requestDocuments", undefined, NO_TIMEOUT),
};

/**
 * Raw TCP connections.
 *
 * `tcp.connect()` resolves once the connection and its binary data channel are
 * ready; payload never goes through JSON or base64. See `TcpConnection` for
 * flow control (`pause`/`resume`, `bufferedAmount`) and close semantics. The
 * connect options cover timeouts, local binding and the acknowledgement window
 * used for flow control.
 */
export const tcp = new TcpClient({ invoke: (method, params) => invoke(method, params) });

export interface HttpRequestOptions {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  /** UTF-8 request body. Binary bodies go through `bodyFile`. */
  body?: string;
  /** Sandbox path sent as the request body, streamed by the shell. */
  bodyFile?: string;
  timeoutMs?: number;
  followRedirects?: boolean;
  /** Overrides HTTPS_PROXY / HTTP_PROXY for this call. */
  proxy?: string;
  /** PEM bundle added to the trust store for this call. */
  caFile?: string;
  /** Writes the response to this sandbox path instead of returning text. */
  saveTo?: string;
  /** Inline body limit; larger binary responses must use `saveTo`. */
  maxBytes?: number;
}

export interface HttpResponse {
  status: number;
  url: string;
  headers: Record<string, string | string[]>;
  bytes: number;
  contentType?: string;
  /** Present when the response is textual and fits in `maxBytes`. */
  text?: string;
  /** Present when the response body was written to the sandbox. */
  path?: string;
}

export interface HttpTransferOptions {
  /** Correlates `http.progress` events; generated when omitted. */
  id?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  proxy?: string;
  caFile?: string;
}

export interface HttpProgress {
  id: string;
  direction: "download" | "upload";
  received: number;
  total: number | null;
  ratio: number | null;
}

export interface HttpServerRequest {
  id: string;
  method: string;
  path: string;
  query: string;
  headers: Record<string, string | string[]>;
  remote: string;
}

export interface HttpResponseInit {
  status?: number;
  headers?: Record<string, string>;
  /** String, byte buffer, Blob, ReadableStream or async iterable. */
  body?: HttpBody | null;
  /** Sandbox file streamed as the body; wins over `body`. */
  bodyFile?: string;
}

function httpRequestMeta(request: MioEventMap["http.request"]): HttpServerRequest {
  return {
    id: request.id,
    method: request.method,
    path: request.path,
    query: request.query,
    headers: request.headers,
    remote: request.remote,
  };
}

/**
 * Requests and a local HTTP server, backed by Dart instead of `fetch()`:
 * no CORS, any method, proxy support, and file-to-file streaming for bodies.
 */
export const http = {
  request: (options: HttpRequestOptions): Promise<HttpResponse> =>
    invoke("http.request", { ...options }),

  /** Streams the response into a sandbox file, optionally resuming it. */
  download: (
    options: HttpTransferOptions & { url: string; path: string; resume?: boolean },
  ): Promise<{
    status: number;
    path: string;
    bytes: number;
    transferred: number;
    resumed: boolean;
    headers: Record<string, string | string[]>;
  }> => invoke("http.download", { ...options }),

  /** Streams a sandbox file as the request body. */
  upload: (
    options: HttpTransferOptions & {
      url: string;
      path: string;
      method?: string;
      followRedirects?: boolean;
    },
  ): Promise<{
    status: number;
    bytes: number;
    headers: Record<string, string | string[]>;
    body: string;
  }> => invoke("http.upload", { ...options }),

  /**
   * Starts the in-app server. Defaults to loopback; pass `host: "0.0.0.0"`
   * to accept connections from the LAN.
   */
  serve: (options?: {
    host?: string;
    port?: number;
    maxBodyBytes?: number;
  }): Promise<{ host: string; port: number; alreadyRunning?: boolean }> =>
    invoke("http.serve", options ?? {}),

  stop: (): Promise<{ stopped: boolean }> => invoke("http.stop"),

  /**
   * Begins a streamed response. Bodies travel through a dedicated binary
   * channel; `status` and `headers` are the only response metadata on the
   * control WebSocket.
   */
  respond: async (id: string, response: HttpResponseInit): Promise<void> => {
    const began = await invoke<{ channel: number; lane: "bulk" }>("http.beginResponse", {
      id,
      status: response.status ?? 200,
      headers: response.headers ?? {},
    });
    const channel = await openWritableChannel(began.channel, began.lane);
    try {
      if (response.bodyFile !== undefined) {
        const source = await openSandboxFileReadable(response.bodyFile);
        try {
          await pipeReadableToChannel(source.stream, channel);
        } catch (error) {
          source.channel.abort(error instanceof Error ? error.message : String(error));
          throw error;
        }
      } else {
        await writeBodyToChannel(channel, response.body);
      }
    } catch (error) {
      channel.abort(error instanceof Error ? error.message : String(error));
      throw error;
    }
  },

  /**
   * Buffered request handler: the request body streams into the page over a
   * binary channel and is collected here into a `Uint8Array`. Returning nothing
   * sends `204`; a thrown error sends `500`.
   *
   * Use `onRequestStream` when the request body should be consumed
   * incrementally instead of buffered in the page.
   */
  async onRequest(
    handler: (request: HttpServerRequest & { body: Uint8Array }) =>
      HttpResponseInit | void | Promise<HttpResponseInit | void>,
  ): Promise<() => void> {
    return await Mio.on("http.request", async (data) => {
      const request = data as MioEventMap["http.request"];
      const meta = httpRequestMeta(request);
      try {
        const opened = await openReadableChannel(request.bodyChannel, "bulk");
        const body = await collectReadable(opened.stream);
        const response = await handler({ ...meta, body });
        await http.respond(request.id, response ?? { status: 204 });
      } catch (error) {
        await http
          .respond(request.id, {
            status: 500,
            headers: { "content-type": "text/plain; charset=utf-8" },
            body: error instanceof Error ? error.message : String(error),
          })
          .catch(() => {});
      }
    });
  },

  /**
   * Streaming request handler. `body` is a pull-driven `ReadableStream` backed
   * by credit-based backpressure; the response body may be any `HttpBody`.
   */
  async onRequestStream(
    handler: (request: HttpServerRequest & { body: ReadableStream<Uint8Array> }) =>
      HttpResponseInit | void | Promise<HttpResponseInit | void>,
  ): Promise<() => void> {
    return await Mio.on("http.request", async (data) => {
      const request = data as MioEventMap["http.request"];
      const meta = httpRequestMeta(request);
      let opened: { channel: MioDataChannelHandle; stream: ReadableStream<Uint8Array> } | undefined;
      try {
        opened = await openReadableChannel(request.bodyChannel, "bulk");
        const response = await handler({ ...meta, body: opened.stream });
        await http.respond(request.id, response ?? { status: 204 });
      } catch (error) {
        await http
          .respond(request.id, {
            status: 500,
            headers: { "content-type": "text/plain; charset=utf-8" },
            body: error instanceof Error ? error.message : String(error),
          })
          .catch(() => {});
      } finally {
        if (opened && !opened.stream.locked) {
          await opened.stream.cancel("request finished").catch(() => {});
        }
      }
    });
  },

  /** Progress for downloads and uploads; throttled by the shell. */
  onProgress: (handler: (progress: HttpProgress) => void): Promise<() => void> =>
    Mio.on("http.progress", (data) => handler(data as HttpProgress)),
};
/**
 * System file dialogs.
 *
 * Picked files are copied into the sandbox before they are returned, so every
 * path from `openFile` / `openFiles` is usable with `fs.*` straight away.
 */
/** Interactive calls end when the user answers, not when a timer fires. */
const NO_TIMEOUT = { timeoutMs: 0 };

export const dialog = {
  openFile: (extensions?: string[]): Promise<string | null> =>
    invoke("dialog.openFile", { extensions }, NO_TIMEOUT),
  openFiles: (extensions?: string[]): Promise<string[]> =>
    invoke("dialog.openFiles", { extensions }, NO_TIMEOUT),
  /**
   * Directory picker. Desktop only: Android answers with a `content://` tree
   * URI that no `fs.*` method can read, so it reports `UNSUPPORTED` there.
   */
  openDirectory: (): Promise<string | null> => invoke("dialog.openDirectory", undefined, NO_TIMEOUT),
  /**
   * Save dialog that returns a path to write later. Desktop only: Android's
   * Storage Access Framework never hands out a writable path; use `saveBytes`.
   */
  saveFile: (suggestedName?: string): Promise<string | null> =>
    invoke("dialog.saveFile", { suggestedName }, NO_TIMEOUT),
  /**
   * Save dialog that writes the bytes itself — the Android-compatible shape.
   *
   * Resolves to `true` when the user saved and `false` when they cancelled.
   * The bytes travel over the bridge as base64, so this is for documents and
   * images; for large files write into the sandbox with `fs.save` and hand the
   * file to the system with `share.file`.
   */
  saveBytes: async (
    suggestedName: string,
    data: Uint8Array | ArrayBuffer | Blob,
    options: { mimeType?: string } = {},
  ): Promise<boolean> => {
    const bytes =
      data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data;
    return await invoke<boolean>("dialog.saveBytes", {
      suggestedName,
      mimeType: options.mimeType,
      data: toBase64(bytes),
    });
  },
};

export const notify = {
  /**
   * Posts a system notification. Android only: it asks for the
   * POST_NOTIFICATIONS permission on first use (Android 13+).
   */
  send: (options: {
    title: string;
    body?: string;
    id?: number;
  }): Promise<{ id: number; requested?: boolean }> => invoke("notify.send", options, NO_TIMEOUT),
  /** Ongoing progress notification (Android); update it from your download loop. */
  progress: (options: {
    id?: number;
    title?: string;
    text?: string;
    progress: number;
    max?: number;
  }): Promise<{ id: number; requested?: boolean }> =>
    invoke("notify.progress", options, NO_TIMEOUT),
  cancel: (id: number): Promise<{ cancelled: boolean }> =>
    invoke("notify.cancel", { id }),
  /**
   * Fires when the user refuses the notification permission after `send` or
   * `progress` returned `requested: true`, so a page can stop pretending the
   * notification was delivered.
   */
  onDenied: (handler: (event: { id: number }) => void): Promise<() => void> =>
    Mio.on("notify.denied", (data) => handler(data as { id: number })),
};

export interface PickedImage {
  /** Path relative to the app sandbox, usable with `fs.*`. */
  path: string;
  name: string;
  mime: string;
  size: number;
}

export const media = {
  /**
   * Opens the system gallery on Android (file picker on Windows) and copies the
   * picked image into `media/` inside the sandbox. Resolves to null when the
   * user cancels.
   */
  pickImage: (): Promise<PickedImage | null> => invoke("media.pickImage", undefined, NO_TIMEOUT),
  /** Android system photo picker with multi-select; empty when cancelled. */
  pickImages: (options?: { max?: number }): Promise<PickedImage[]> =>
    invoke("media.pickImages", options ?? {}, NO_TIMEOUT),

  /**
   * Copies an image from the sandbox into the system gallery (Android) and
   * returns where it landed. No storage permission is needed on Android 10+.
   */
  saveImage: (options: {
    /** Sandbox-relative or absolute path. */
    path: string;
    /** Album under Pictures. Defaults to "Mio". */
    album?: string;
  }): Promise<{ uri: string; name: string; album: string; path?: string }> =>
    invoke("media.saveImage", options),
};

/** Runtime permission names; the same names appear in `mio.config.json`. */
export type PermissionName =
  | "notifications"
  | "microphone"
  | "media.images"
  | "media.video"
  | "media.save";

/**
 * Outcome of a permission check or request.
 *
 * `notApplicable` means asking would be a no-op: the app was built without the
 * capability (the permission was pruned from the manifest), or the platform has
 * no runtime permissions.
 */
export type PermissionState =
  | "granted"
  | "limited"
  | "denied"
  | "permanentlyDenied"
  | "notApplicable";

/**
 * Runtime permissions, through one entry point.
 *
 * A denial is a normal answer, not an error: these calls resolve with a state.
 * They only reject for an unknown name or a broken channel.
 */
export const permissions = {
  /** Current state; without a name, the state of every known permission. */
  status: async (
    name?: PermissionName,
  ): Promise<PermissionState | Record<PermissionName, PermissionState>> => {
    const result = await invoke<Record<string, PermissionState> | { state: PermissionState }>(
      "permissions.status",
      name === undefined ? {} : { name },
    );
    return name === undefined
      ? (result as Record<PermissionName, PermissionState>)
      : (result as { state: PermissionState }).state;
  },
  /** Asks the system; resolves with the answer, including `permanentlyDenied`. */
  request: async (name: PermissionName): Promise<PermissionState> => {
    const result = await invoke<{ state: PermissionState }>(
      "permissions.request",
      { name },
      NO_TIMEOUT,
    );
    return result.state;
  },
  /** Opens this app's system settings — the only way out of `permanentlyDenied`. */
  openSettings: (): Promise<void> => invoke("permissions.openSettings"),
};

export const storage = {
  /** Current storage permission state (Android only). */
  status: (
    type: "images" | "video" = "images",
  ): Promise<{ granted: boolean; scoped: boolean }> =>
    invoke("storage.status", { type }),

  /**
   * Requests read access to images/videos (Android 13+) or the legacy external
   * storage permission on older releases. Resolves with the resulting state.
   */
  request: (options?: {
    type?: "images" | "video";
  }): Promise<{ granted: boolean; scoped: boolean }> =>
    invoke("storage.request", options ?? {}, NO_TIMEOUT),
};

export const foreground = {
  /**
   * Starts an Android foreground service with an ongoing notification, so the
   * process (and the WebView) keeps running in the background.
   *
   * Requires `android.foregroundService: true` in mio.config.json; otherwise
   * the call fails with `FORBIDDEN`.
   */
  start: (options?: {
    title?: string;
    text?: string;
  }): Promise<{ running: boolean; requested?: boolean }> =>
    invoke("foreground.start", options ?? {}),
  stop: (): Promise<{ running: boolean }> => invoke("foreground.stop"),
  /** `supported` is platform capability; `declared` is the app's config flag. */
  info: (): Promise<{ supported: boolean; declared: boolean; running: boolean }> =>
    invoke("foreground.info"),
};

// ------------------------------------------------------------ picture in picture

export type PipFrameSource =
  | CanvasImageSource
  | ImageData
  | MediaStream
  | ArrayBuffer
  | ArrayBufferView;

export type PipControlLayout =
  | "none"
  | "media"
  | "mediaOnlyPause"
  | "mediaLive"
  | "mediaWithSeek10";

export type PipActionName =
  | "play"
  | "pause"
  | "previous"
  | "next"
  | "live"
  | "rewind"
  | "forward";

export interface PipStartOptions {
  /** RGBA frame width; the page resizes canvas/video sources to this size. */
  width: number;
  height: number;
  /** Frame rate used by the automatic source pump. Default 15. */
  fps?: number;
  /** System PiP window ratio; defaults to width:height. */
  aspectRatio?: [number, number];
  seamlessResize?: boolean;
  /** System PiP action buttons; default "none". */
  controls?: PipControlLayout;
  /** Whether playback is currently running; selects play vs pause icon. */
  playing?: boolean;
  /**
   * Optional continuous source. HTMLCanvasElement, HTMLVideoElement and
   * MediaStream (for example `canvas.captureStream()`) are sampled at `fps`;
   * omit it and call `session.writeFrame(frame)` manually.
   */
  source?: CanvasImageSource | MediaStream;
  /** Called for asynchronous source-pump failures; manual writeFrame rejects. */
  onError?: (error: Error) => void;
}

export interface PipStartInfo {
  channel: number;
  lane: "bulk";
  width: number;
  height: number;
  fps: number;
  frameBytes: number;
  format: "rgba8888";
  controls: PipControlLayout;
  playing: boolean;
}

export interface PipUpdateOptions {
  /** New PiP window ratio; applied live on Android 12+ and on next entry below. */
  aspectRatio?: [number, number];
  seamlessResize?: boolean;
  controls?: PipControlLayout;
  playing?: boolean;
}

export interface PipUpdateResult {
  controls: PipControlLayout;
  playing: boolean;
  aspectRatio: [number, number];
  seamlessResize: boolean;
}

export interface PipSession {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frameBytes: number;
  /** Changes action buttons, play icon, ratio or resize behavior for this session. */
  update(options: PipUpdateOptions): Promise<void>;
  /** Writes one RGBA frame; canvas/video/ImageData sources are resized here. */
  writeFrame(source: PipFrameSource): Promise<void>;
  /** Stops automatic sampling, releases the frame channel and exits PiP. */
  stop(): Promise<void>;
}

export interface PipInfo {
  supported: boolean;
  active: boolean;
  width: number | null;
  height: number | null;
  fps: number | null;
  frameBytes: number | null;
  aspectRatio: [number, number];
  seamlessResize: boolean;
  controls: PipControlLayout;
  playing: boolean;
}

export interface PipStateEvent {
  state: "entered" | "exited";
  width: number | null;
  height: number | null;
}

export interface PipActionEvent {
  action: PipActionName;
}

function isMediaStreamSource(source: unknown): source is MediaStream {
  return (
    typeof source === "object" &&
    source !== null &&
    typeof (source as MediaStream).getVideoTracks === "function"
  );
}

async function startPipSourcePump(
  write: (source: CanvasImageSource) => Promise<void>,
  source: CanvasImageSource | MediaStream,
  fps: number,
  onError?: (error: Error) => void,
): Promise<() => void> {
  let stopped = false;
  let busy = false;
  let video: HTMLVideoElement | null = null;
  let target: CanvasImageSource;
  if (isMediaStreamSource(source)) {
    video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.style.cssText =
      "position:fixed;left:-2px;top:-2px;width:1px;height:1px;opacity:0;pointer-events:none;";
    video.srcObject = source;
    document.body.appendChild(video);
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(
        () => reject(channelError("PIP_SOURCE_TIMEOUT", "The media stream produced no video metadata")),
        5000,
      );
      video!.onloadedmetadata = () => {
        window.clearTimeout(timer);
        resolve();
      };
      video!.onerror = () => {
        window.clearTimeout(timer);
        reject(channelError("PIP_SOURCE_FAILED", "The media stream could not be decoded by <video>"));
      };
    });
    try {
      await video.play();
    } catch {
      // Muted autoplay normally succeeds; drawing still reports a useful error
      // when the WebView really cannot play the stream.
    }
    target = video;
  } else {
    target = source;
  }

  const timer = window.setInterval(
    () => {
      if (stopped || busy) return;
      busy = true;
      void write(target)
        .catch((error: unknown) => {
          if (stopped) return;
          onError?.(error instanceof Error ? error : new Error(String(error)));
        })
        .finally(() => {
          busy = false;
        });
    },
    Math.max(1, Math.round(1000 / fps)),
  );
  return () => {
    stopped = true;
    window.clearInterval(timer);
    if (video) {
      video.pause();
      video.srcObject = null;
      video.remove();
    }
  };
}

export const pip = {
  /** Hardware/OS support; false on Windows until a native PiP implementation exists. */
  supported: async (): Promise<boolean> =>
    (await invoke<{ supported: boolean }>("pip.supported")).supported,

  info: (): Promise<PipInfo> => invoke("pip.info"),

  /**
   * Enters system PiP with non-WebView content. Provide `source`
   * (for example a canvas, video or `canvas.captureStream()`) or call
   * `session.writeFrame(...)` for app-generated RGBA frames.
   */
  start: async (options: PipStartOptions): Promise<PipSession> => {
    if (!Number.isInteger(options.width) || !Number.isInteger(options.height)) {
      throw channelError("BAD_REQUEST", "pip.start width and height must be integers");
    }
    const fps = options.fps ?? 15;
    if (!Number.isFinite(fps) || fps < 1 || fps > 60) {
      throw channelError("BAD_REQUEST", "pip.start fps must be from 1 to 60");
    }
    const info = await invoke<PipStartInfo>("pip.start", {
      width: options.width,
      height: options.height,
      fps,
      ...(options.aspectRatio ? { aspectRatio: options.aspectRatio } : {}),
      ...(options.seamlessResize !== undefined
        ? { seamlessResize: options.seamlessResize }
        : {}),
      ...(options.controls !== undefined ? { controls: options.controls } : {}),
      ...(options.playing !== undefined ? { playing: options.playing } : {}),
    });
    let channel: MioDataChannelHandle;
    try {
      channel = await openWritableChannel(info.channel, info.lane);
    } catch (error) {
      await invoke("pip.stop").catch(() => {});
      throw error;
    }
    let targetCanvas: HTMLCanvasElement | null = null;
    let targetContext: CanvasRenderingContext2D | null = null;
    let stopped = false;
    let stopPump: (() => void) | null = null;

    const writeFrame = async (source: PipFrameSource): Promise<void> => {
      if (stopped) throw channelError("PIP_STOPPED", "The PiP session has stopped");
      if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
        const bytes =
          source instanceof ArrayBuffer
            ? new Uint8Array(source)
            : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
        if (bytes.byteLength !== info.frameBytes) {
          throw channelError(
            "BAD_REQUEST",
            `PiP frame must be ${info.width}x${info.height} RGBA (${info.frameBytes} bytes)`,
          );
        }
        await channel.write(bytes);
        return;
      }
      if (!targetCanvas || !targetContext) {
        targetCanvas = document.createElement("canvas");
        targetCanvas.width = info.width;
        targetCanvas.height = info.height;
        const context = targetCanvas.getContext("2d", { willReadFrequently: true });
        if (!context) throw channelError("PIP_FAILED", "Could not create the 2D frame canvas");
        targetContext = context;
      }
      let drawable: CanvasImageSource = source as CanvasImageSource;
      if (source instanceof ImageData) {
        if (source.width === info.width && source.height === info.height) {
          const bytes = new Uint8Array(
            source.data.buffer,
            source.data.byteOffset,
            source.data.byteLength,
          );
          await channel.write(bytes);
          return;
        }
        const temp = document.createElement("canvas");
        temp.width = source.width;
        temp.height = source.height;
        const tempContext = temp.getContext("2d");
        if (!tempContext) throw channelError("PIP_FAILED", "Could not prepare the ImageData frame");
        tempContext.putImageData(source, 0, 0);
        drawable = temp;
      }
      targetContext.clearRect(0, 0, info.width, info.height);
      targetContext.drawImage(drawable, 0, 0, info.width, info.height);
      const pixels = targetContext.getImageData(0, 0, info.width, info.height).data;
      await channel.write(
        new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength),
      );
    };

    const session: PipSession = {
      width: info.width,
      height: info.height,
      fps: info.fps,
      frameBytes: info.frameBytes,
      update: async (changes: PipUpdateOptions): Promise<void> => {
        if (stopped) throw channelError("PIP_STOPPED", "The PiP session has stopped");
        await invoke("pip.update", {
          ...(changes.aspectRatio ? { aspectRatio: changes.aspectRatio } : {}),
          ...(changes.seamlessResize !== undefined
            ? { seamlessResize: changes.seamlessResize }
            : {}),
          ...(changes.controls !== undefined ? { controls: changes.controls } : {}),
          ...(changes.playing !== undefined ? { playing: changes.playing } : {}),
        });
      },
      writeFrame,
      stop: async (): Promise<void> => {
        if (stopped) return;
        // Ask the shell to leave PiP before aborting the frame channel. A
        // channel reset also tears down the shell session, so aborting first
        // would skip the native exit request entirely.
        await invoke("pip.stop");
        stopped = true;
        stopPump?.();
        channel.abort("PiP stopped");
      },
    };

    if (options.source) {
      try {
        stopPump = await startPipSourcePump(
          (source) => writeFrame(source),
          options.source,
          info.fps,
          options.onError,
        );
      } catch (error) {
        stopped = true;
        channel.abort("PiP source failed");
        await invoke("pip.stop").catch(() => {});
        throw error;
      }
    }
    return session;
  },

  /** Exits PiP and releases the frame channel. */
  stop: async (): Promise<{ active: boolean }> => invoke("pip.stop"),

  /**
   * Updates PiP action buttons, the play/pause icon, aspect ratio or seamless
   * resize for the prepared session. Ratio/seamless changes apply live on
   * Android 12+ and on the next entry on older releases.
   */
  update: (options: PipUpdateOptions): Promise<PipUpdateResult> =>
    invoke("pip.update", {
      ...(options.aspectRatio ? { aspectRatio: options.aspectRatio } : {}),
      ...(options.seamlessResize !== undefined
        ? { seamlessResize: options.seamlessResize }
        : {}),
      ...(options.controls !== undefined ? { controls: options.controls } : {}),
      ...(options.playing !== undefined ? { playing: options.playing } : {}),
    }),

  /** `started` means the system PiP window is active; it may be entered by the user gesture. */
  onState: (handler: (event: PipStateEvent) => void): Promise<() => void> =>
    Mio.on("pip.state", (data) => handler(data as PipStateEvent)),

  /** System PiP action button taps (play, pause, previous, next, live, rewind, forward). */
  onAction: (handler: (event: PipActionEvent) => void): Promise<() => void> =>
    Mio.on("pip.action", (data) => handler(data as PipActionEvent)),

  /** Frame decode/size errors reported by the shell, plus source-pump failures if wired. */
  onError: (handler: (event: { code?: string; message: string }) => void): Promise<() => void> =>
    Mio.on("pip.error", (data) => handler(data as { code?: string; message: string })),
};

// ------------------------------------------------------------------ bluetooth

export type BleAdapterState =
  | "unknown"
  | "unsupported"
  | "unauthorized"
  | "turningOn"
  | "turningOff"
  | "turnedOff"
  | "turnedOn";

export interface BleScanResult {
  id: string;
  name: string;
  rssi: number;
  connectable: boolean;
  services: string[];
  manufacturerData: Array<{ companyId: number; data: Uint8Array }>;
  serviceData: Array<{ service: string; data: Uint8Array }>;
  txPower: number | null;
  timeStamp: string;
}

export interface BleScanOptions {
  /** Only advertise these service UUIDs (empty means no filter). */
  services?: string[];
  /** Only advertise these local names (empty means no filter). */
  names?: string[];
  /** Scan stops after this delay; omit to scan until `stopScan`. */
  timeoutMs?: number;
  /** Report RSSI/name updates for a device already in the result set. */
  continuousUpdates?: boolean;
}

export interface BleDeviceInfo {
  id: string;
  name: string;
}

export interface BleConnectOptions {
  /**
   * flutter_blue_plus 2.x license choice. "commercial" requires a paid
   * license from the plugin author; the framework does not decide for you.
   */
  license: "nonprofit" | "commercial";
  timeoutMs?: number;
  mtu?: number;
}

export interface BleCharacteristicProperties {
  read: boolean;
  write: boolean;
  writeWithoutResponse: boolean;
  notify: boolean;
  indicate: boolean;
}

export interface BleCharacteristicInfo {
  uuid: string;
  instanceId: number;
  properties: BleCharacteristicProperties;
  descriptors: Array<{ uuid: string }>;
}

export interface BleServiceInfo {
  uuid: string;
  primary: boolean;
  characteristics: BleCharacteristicInfo[];
}

export interface BleDiscovery {
  id: string;
  services: BleServiceInfo[];
}

export interface BleValueEvent {
  id: string;
  service: string;
  characteristic: string;
  instanceId: number;
  value: Uint8Array;
}

export interface BleConnectionEvent {
  id: string;
  state?: "connected" | "disconnected";
  error?: string;
}

export interface BleWriteOptions {
  /** Default false: wait for the write acknowledgement. */
  withoutResponse?: boolean;
  /** With-response writes may exceed the MTU (up to 512 bytes). */
  allowLongWrite?: boolean;
}

function bleScanResultFromWire(raw: unknown): BleScanResult {
  const entry = raw as {
    id: string;
    name?: string;
    rssi?: number;
    connectable?: boolean;
    services?: string[];
    manufacturerData?: Array<{ companyId: number; data: string }>;
    serviceData?: Array<{ service: string; data: string }>;
    txPower?: number | null;
    timeStamp?: string;
  };
  return {
    id: entry.id,
    name: entry.name ?? "",
    rssi: entry.rssi ?? 0,
    connectable: entry.connectable ?? false,
    services: entry.services ?? [],
    manufacturerData: (entry.manufacturerData ?? []).map((item) => ({
      companyId: item.companyId,
      data: fromBase64(item.data),
    })),
    serviceData: (entry.serviceData ?? []).map((item) => ({
      service: item.service,
      data: fromBase64(item.data),
    })),
    txPower: entry.txPower ?? null,
    timeStamp: entry.timeStamp ?? "",
  };
}

export const ble = {
  /** Whether this device/platform can run BLE at all. */
  supported: async (): Promise<boolean> =>
    ((await invoke("ble.supported")) as { supported: boolean }).supported,

  info: (): Promise<{
    supported: boolean;
    state: BleAdapterState;
    scanning: boolean;
  }> => invoke("ble.info"),

  /**
   * Starts a BLE scan. Results arrive as `ble.scanResult`; `ble.devices()`
   * returns the buffered set. A new scan clears the previous client buffer.
   */
  startScan: (options: BleScanOptions = {}): Promise<{ started: boolean }> =>
    invoke("ble.startScan", {
      services: options.services ?? [],
      names: options.names ?? [],
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.continuousUpdates !== undefined
        ? { continuousUpdates: options.continuousUpdates }
        : {}),
    }),

  stopScan: (): Promise<{ stopped: boolean }> => invoke("ble.stopScan"),

  /** Devices seen by the current/last scan, keyed by id. */
  devices: async (): Promise<BleScanResult[]> => {
    const list = (await invoke("ble.devices")) as unknown[];
    return list.map(bleScanResultFromWire);
  },

  connected: (): Promise<BleDeviceInfo[]> => invoke("ble.connected"),

  /**
   * Connects to a scanned device. `license` is required because
   * flutter_blue_plus 2.x distinguishes nonprofit and commercial use.
   */
  connect: (
    id: string,
    options: BleConnectOptions,
  ): Promise<{ id: string; connected: boolean }> =>
    invoke("ble.connect", {
      id,
      license: options.license,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.mtu !== undefined ? { mtu: options.mtu } : {}),
    }),

  disconnect: (
    id: string,
    options: { timeoutMs?: number } = {},
  ): Promise<{ id: string; connected: boolean }> =>
    invoke("ble.disconnect", {
      id,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    }),

  /** Discovers GATT services, characteristics, properties and descriptors. */
  discover: (id: string): Promise<BleDiscovery> => invoke("ble.discover", { id }),

  read: async (
    id: string,
    service: string,
    characteristic: string,
    options: { instanceId?: number } = {},
  ): Promise<Uint8Array> => {
    const result = (await invoke("ble.read", {
      id,
      service,
      characteristic,
      instanceId: options.instanceId ?? 0,
    })) as { value: string };
    return fromBase64(result.value);
  },

  write: (
    id: string,
    service: string,
    characteristic: string,
    data: Uint8Array | ArrayBuffer | string,
    options: BleWriteOptions & { instanceId?: number } = {},
  ): Promise<{ written: boolean }> =>
    invoke("ble.write", {
      id,
      service,
      characteristic,
      instanceId: options.instanceId ?? 0,
      data: toBase64(data),
      ...(options.withoutResponse !== undefined
        ? { withoutResponse: options.withoutResponse }
        : {}),
      ...(options.allowLongWrite !== undefined
        ? { allowLongWrite: options.allowLongWrite }
        : {}),
    }),

  /**
   * Enables/disables notifications or indications. Enabled values arrive as
   * `ble.value` with a `Uint8Array`. Identical UUID pairs can be disambiguated
   * with `instanceId` from `discover()`.
   */
  setNotify: (
    id: string,
    service: string,
    characteristic: string,
    enabled: boolean,
    options: { instanceId?: number } = {},
  ): Promise<{ enabled: boolean }> =>
    invoke("ble.setNotify", {
      id,
      service,
      characteristic,
      enabled,
      instanceId: options.instanceId ?? 0,
    }),

  /** Android: negotiates a larger ATT MTU (23–517); returns the negotiated value. */
  requestMtu: (id: string, mtu: number): Promise<{ mtu: number }> =>
    invoke("ble.requestMtu", { id, mtu }),

  /** Reads the signal strength of an already-connected device. */
  readRssi: (id: string): Promise<{ rssi: number }> => invoke("ble.readRssi", { id }),

  onAdapterState: (handler: (state: BleAdapterState) => void): Promise<() => void> =>
    Mio.on("ble.adapterState", (data) =>
      handler((data as { state: BleAdapterState }).state),
    ),

  onScanResult: (handler: (result: BleScanResult) => void): Promise<() => void> =>
    Mio.on("ble.scanResult", (data) => handler(bleScanResultFromWire(data))),

  onScanState: (handler: (scanning: boolean) => void): Promise<() => void> =>
    Mio.on("ble.scanState", (data) =>
      handler((data as { scanning: boolean }).scanning),
    ),

  onConnection: (handler: (event: BleConnectionEvent) => void): Promise<() => void> =>
    Mio.on("ble.connection", (data) => handler(data as BleConnectionEvent)),

  onValue: (handler: (event: BleValueEvent) => void): Promise<() => void> =>
    Mio.on("ble.value", (data) => {
      const entry = data as {
        id: string;
        service?: string;
        characteristic?: string;
        instanceId?: number;
        value?: string;
        error?: string;
      };
      if (entry.error !== undefined || entry.value === undefined) return;
      handler({
        id: entry.id,
        service: entry.service ?? "",
        characteristic: entry.characteristic ?? "",
        instanceId: entry.instanceId ?? 0,
        value: fromBase64(entry.value),
      });
    }),

  /** Stream errors that are not tied to a single request (e.g. scan failures). */
  onError: (handler: (message: string) => void): Promise<() => void> =>
    Mio.on("ble.error", (data) => handler((data as { message: string }).message)),
};

export interface TrayMenuItem {
  id?: string;
  label?: string;
  separator?: boolean;
}

export const tray = {
  /**
   * Windows tray icon. `icon` is a sandbox path to a PNG; menu clicks arrive as
   * `tray.menu` events, left/right clicks as `tray.click`.
   */
  set: (options: {
    icon?: string;
    tooltip?: string;
    menu?: TrayMenuItem[];
  }): Promise<{ set: boolean }> => invoke("tray.set", options),
  remove: (): Promise<{ removed: boolean }> => invoke("tray.remove"),
  onClick: (handler: (event: { button: "left" | "right" }) => void): Promise<() => void> =>
    Mio.on("tray.click", (data) => handler(data as { button: "left" | "right" })),
  onMenu: (handler: (event: { id: string; label?: string }) => void): Promise<() => void> =>
    Mio.on("tray.menu", (data) => handler(data as { id: string; label?: string })),
};

export const share = {
  text: (options: { text: string; subject?: string }): Promise<{ status: string }> =>
    invoke("share.text", options),
  /** Shares a sandbox file through the system share sheet. */
  file: (options: {
    path: string;
    mimeType?: string;
    subject?: string;
  }): Promise<{ status: string }> => invoke("share.file", options),
};

export const clipboard = {
  readText: (): Promise<string | null> => invoke("clipboard.readText"),
  writeText: (text: string): Promise<void> => invoke("clipboard.writeText", { text }),
};

export const shell = {
  openExternal: (url: string): Promise<void> => invoke("shell.openExternal", { url }),
  /**
   * Opens a file from the app sandbox with the system default application.
   * Windows only: Android would need a content provider Mio does not ship.
   */
  openPath: (path: string): Promise<void> => invoke("shell.openPath", { path }),
  /** Shows a sandbox file or folder in Explorer, selected when possible. */
  reveal: (path: string): Promise<void> => invoke("shell.reveal", { path }),
};

export const windowApi = {
  state: (): Promise<WindowState> => invoke("window.state"),
  setTitle: (title: string): Promise<void> => invoke("window.setTitle", { title }),
  minimize: (): Promise<void> => invoke("window.minimize"),
  maximize: (): Promise<void> => invoke("window.maximize"),
  restore: (): Promise<void> => invoke("window.restore"),
  close: (): Promise<void> => invoke("window.close"),
  center: (): Promise<void> => invoke("window.center"),
  moveTo: (x: number, y: number): Promise<void> => invoke("window.moveTo", { x, y }),
  setSize: (width: number, height: number): Promise<void> =>
    invoke("window.setSize", { width, height }),
  setFullScreen: (fullScreen: boolean): Promise<void> =>
    invoke("window.setFullScreen", { fullScreen }),
  setAlwaysOnTop: (alwaysOnTop: boolean): Promise<void> =>
    invoke("window.setAlwaysOnTop", { alwaysOnTop }),

  /** Hides the title bar; pair with `startDragging()` for a custom title bar. */
  setDecorations: (decorations: boolean): Promise<void> =>
    invoke("window.setDecorations", { decorations }),

  /** Starts a native drag; call from a title-bar pointer-down handler. */
  startDragging: (): Promise<void> => invoke("window.startDragging"),

  setResizable: (resizable: boolean): Promise<void> =>
    invoke("window.setResizable", { resizable }),

  setMinimumSize: (width: number, height: number): Promise<void> =>
    invoke("window.setMinimumSize", { width, height }),

  /** Fires after moves, resizes and maximize changes (Windows). */
  onState: (handler: (state: WindowState) => void): Promise<() => void> =>
    Mio.on("window.state", (data) => handler(data as WindowState)),

  /** Sizes and centres the window inside the usable desktop area (Windows). */
  fitToWorkArea: (options?: { margin?: number }): Promise<{ width: number; height: number }> =>
    invoke("window.fitToWorkArea", options ?? {}),
};

export default Mio;
