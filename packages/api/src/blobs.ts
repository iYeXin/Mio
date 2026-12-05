/**
 * Blob transport client.
 *
 * File bytes never travel over the JSON-RPC bridge: the shell serves them from
 * an HTTP endpoint that streams, supports `Range`, and rejects paths outside the
 * app sandbox. This module turns that endpoint into the standard web types
 * (`Response`, `Blob`, `ReadableStream`) instead of the `Uint8Array` the old
 * `readBytes` produced, so large files stay streaming and cancellation works.
 *
 * It deliberately has no `window`/`document` dependency: the shell URL is
 * injected, which keeps the logic testable in Node against a real HTTP server.
 */

/** What the client needs from the bridge: an absolute URL per sandbox path. */
export interface BlobUrlSource {
  url(path: string, location?: string): string;
}

export interface OpenOptions {
  /** Location name from files.locations(); defaults to the sandbox. */
  location?: string;
  /** `Range: bytes=0-99`; the shell answers with `206` and `Content-Range`. */
  range?: string;
  headers?: Record<string, string>;
  /** Cancels the request; the promise rejects with `MIO_ABORTED`. */
  signal?: AbortSignal;
}

export interface SaveOptions {
  /** Location name from files.locations(); defaults to the sandbox. */
  location?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/**
 * Accepted write bodies.
 *
 * A `ReadableStream` body is intentionally absent: streaming request bodies need
 * `duplex: "half"`, whose WebView support is not verified on every shell, and a
 * silently half-working upload is worse than a documented `Blob`. Materialise a
 * stream first (`await fs.save(path, await response.blob())`).
 */
export type SaveBody = Blob | ArrayBuffer | ArrayBufferView;

export interface MioBlobError extends Error {
  /** Stable symbolic code, e.g. `FS_NOT_FOUND`. */
  code: string;
  data?: unknown;
}

function mioError(code: string, message: string, data?: unknown): MioBlobError {
  const error = new Error(message) as MioBlobError;
  error.name = "MioError";
  error.code = code;
  if (data !== undefined) error.data = data;
  return error;
}

/** HTTP status -> the symbolic code the rest of the API uses. */
export function codeForStatus(status: number): string {
  switch (status) {
    case 400:
      return "BAD_REQUEST";
    case 403:
      return "FS_FORBIDDEN";
    case 404:
      return "FS_NOT_FOUND";
    case 416:
      // `Range` started past the end of the file.
      return "BAD_REQUEST";
    default:
      return "FS_ERROR";
  }
}

function isAbort(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: string }).name === "AbortError"
  );
}

function isMioError(error: unknown): error is MioBlobError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: string }).name === "MioError"
  );
}

function transportError(path: string, error: unknown): MioBlobError {
  if (isAbort(error)) {
    return mioError("MIO_ABORTED", "Blob request was aborted", { path });
  }
  if (isMioError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  return mioError("MIO_DISCONNECTED", `Blob request failed: ${path}: ${message}`, { path });
}

async function responseError(path: string, response: Response): Promise<MioBlobError> {
  let detail = "";
  try {
    detail = (await response.text()).slice(0, 500);
  } catch {
    // The body may already be gone; the status is enough.
  }
  const code = codeForStatus(response.status);
  return mioError(
    code,
    detail || `Blob request failed with status ${response.status}`,
    { status: response.status, path },
  );
}

export class BlobClient {
  constructor(private readonly source: () => Promise<BlobUrlSource>) {}

  /** Resolves a sandbox path to the shell's absolute blob URL. */
  private async endpoint(path: string, location?: string): Promise<string> {
    return (await this.source()).url(path, location);
  }

  /**
   * Opens a file for reading and returns the raw `Response`.
   *
   * `200` and `206` come back as-is so `.body`, `.blob()`, `.text()` and
   * `.arrayBuffer()` all work. Any other status rejects with a `MioError`
   * carrying the symbolic code, which keeps one error model across the API
   * (unlike `fetch`, which resolves with `!ok`).
   */
  async open(path: string, options: OpenOptions = {}): Promise<Response> {
    const url = await this.endpoint(path, options.location);
    const headers: Record<string, string> = { ...options.headers };
    if (options.range) headers["Range"] = `bytes=${options.range}`;

    let response: Response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers,
        signal: options.signal,
        // The shell already sends `no-store`; keep the browser from keeping a
        // second copy of an app file it cannot see the source of.
        cache: "no-store",
      });
    } catch (error) {
      throw transportError(path, error);
    }

    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // Nothing left to release.
      }
      throw await responseError(path, response);
    }
    return response;
  }

  /** Reads the file as a stream; nothing is buffered in the page. */
  async stream(path: string, options: OpenOptions = {}): Promise<ReadableStream<Uint8Array>> {
    const response = await this.open(path, options);
    if (!response.body) {
      throw mioError("FS_ERROR", `Blob response has no body: ${path}`, { path });
    }
    return response.body;
  }

  /**
   * Reads the file into a `Blob`.
   *
   * Prefer this over `bytes()` for large files: Chromium stores a `Blob` in its
   * blob storage (spilled to disk above a threshold) instead of a JS heap
   * buffer, and the value can go straight into `URL.createObjectURL`,
   * `<img src>` or `FormData`.
   */
  async blob(path: string, options: OpenOptions = {}): Promise<Blob> {
    return await (await this.open(path, options)).blob();
  }

  /** Reads the file into memory. Fine for icons and config, not for video. */
  async bytes(path: string, options: OpenOptions = {}): Promise<Uint8Array> {
    return new Uint8Array(await (await this.open(path, options)).arrayBuffer());
  }

  /**
   * Writes `body` to a sandbox path.
   *
   * The shell streams the request into a temporary sibling and renames it into
   * place, so a dropped connection cannot leave a truncated file behind.
   */
  async save(path: string, body: SaveBody, options: SaveOptions = {}): Promise<void> {
    const url = await this.endpoint(path, options.location);
    // `BodyInit` narrows views to `ArrayBufferView<ArrayBuffer>`; the public
    // type stays permissive so callers can pass any view they already hold.
    const payload = body as BodyInit;
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        body: payload,
        headers: options.headers,
        signal: options.signal,
      });
    } catch (error) {
      throw transportError(path, error);
    }
    if (!response.ok) {
      throw await responseError(path, response);
    }
    try {
      await response.body?.cancel();
    } catch {
      // An empty 204; nothing to cancel.
    }
  }
}
