// Side-effect import: installs window.Mio before app code runs. In production
// the runtime also injects this file before the app bundle; the bootstrap
// guards against double installation.
import "../bootstrap.js";
import type { BridgeState, MioBridge, MioEnvironment } from "./types.js";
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
export const MIO_API_VERSION = "2.1.0";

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
  /** Raw TCP connections (`tcp.*`). */
  tcp: boolean;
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

async function subscribeProcessStream(
  name: "process.stdout" | "process.stderr",
  handler: (chunk: ProcessChunk) => void,
): Promise<() => void> {
  return await Mio.on(name, (data) => {
    const event = data as { id: string; pid: number; data: string };
    handler({ id: event.id, pid: event.pid, bytes: fromBase64(event.data) });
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
  spawn: (options: ProcessSpawnOptions): Promise<ProcessInfo> =>
    invoke("process.spawn", { ...options }),

  /** Sends bytes to the child's stdin. Strings are encoded as UTF-8. */
  write: (id: string, data: Uint8Array | ArrayBuffer | string): Promise<void> =>
    invoke("process.write", { id, data: toBase64(data) }),

  closeStdin: (id: string): Promise<void> => invoke("process.closeStdin", { id }),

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

  /** stdout chunks; concatenate `bytes` — chunk boundaries are arbitrary. */
  onStdout: (handler: (chunk: ProcessChunk) => void): Promise<() => void> =>
    subscribeProcessStream("process.stdout", handler),

  onStderr: (handler: (chunk: ProcessChunk) => void): Promise<() => void> =>
    subscribeProcessStream("process.stderr", handler),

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
  "process.stdout": { id: string; pid: number; data: string };
  "process.stderr": { id: string; pid: number; data: string };
  "process.exit": ProcessExitEvent;
  "process.error": { id: string; pid: number; stream: string; message: string };
  "http.request": {
    id: string;
    method: string;
    path: string;
    query: string;
    headers: Record<string, string | string[]>;
    remote: string;
    bodyBase64: string;
  };
  "http.progress": HttpProgress;
  "window.state": WindowState;
  "tray.click": { button: "left" | "right" };
  "tray.menu": { id: string; label?: string };
  "notify.denied": { id: number };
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

export const fs = {
  readText: (path: string): Promise<string> => invoke("fs.readText", { path }),
  writeText: (path: string, text: string): Promise<void> =>
    invoke("fs.writeText", { path, text }),
  appendText: (path: string, text: string): Promise<void> =>
    invoke("fs.appendText", { path, text }),

  // Binary reads and writes go through the HTTP blob endpoint: it streams,
  // supports `Range`, and lets the page use the standard web types. The JSON
  // methods above stay for small text, where one round trip beats two.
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

  respond: (
    id: string,
    response: {
      status?: number;
      headers?: Record<string, string>;
      /** UTF-8 body. */
      body?: string;
      /** Sandbox path sent as the body; wins over `body`. */
      bodyFile?: string;
    },
  ): Promise<void> => invoke("http.respond", { id, ...response }),

  /**
   * Routes incoming requests to `handler` and answers them automatically.
   * Returning nothing sends `204 No Content`; a thrown error sends `500`.
   */
  async onRequest(
    handler: (request: {
      id: string;
      method: string;
      path: string;
      query: string;
      headers: Record<string, string | string[]>;
      remote: string;
      body: Uint8Array;
    }) => { status?: number; headers?: Record<string, string>; body?: string } | void
      | Promise<{ status?: number; headers?: Record<string, string>; body?: string } | void>,
  ): Promise<() => void> {
    return await Mio.on("http.request", async (data) => {
      const request = data as {
        id: string;
        method: string;
        path: string;
        query: string;
        headers: Record<string, string | string[]>;
        remote: string;
        bodyBase64: string;
      };
      try {
        const response = await handler({ ...request, body: fromBase64(request.bodyBase64) });
        await http.respond(request.id, response ?? { status: 204 });
      } catch (error) {
        await http.respond(request.id, {
          status: 500,
          headers: { "content-type": "text/plain; charset=utf-8" },
          body: error instanceof Error ? error.message : String(error),
        });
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
  }): Promise<{ running: boolean }> => invoke("foreground.start", options ?? {}),
  stop: (): Promise<{ running: boolean }> => invoke("foreground.stop"),
  /** `supported` is platform capability; `declared` is the app's config flag. */
  info: (): Promise<{ supported: boolean; declared: boolean; running: boolean }> =>
    invoke("foreground.info"),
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
