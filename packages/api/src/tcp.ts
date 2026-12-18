/**
 * Raw TCP connections.
 *
 * Control calls (`connect`, options, close) go over the JSON-RPC bridge;
 * payload bytes never do. Each connection gets its own WebSocket carrying
 * binary frames, and the page acknowledges what it received so the shell can
 * pause the TCP socket instead of buffering without bound.
 *
 * Data channel wire protocol:
 *
 *   page -> shell   binary frame            bytes to write to the TCP socket
 *   shell -> page   binary frame            bytes read from the TCP socket
 *
 * The shell only sends while fewer than the connection's window is
 * unacknowledged. The wrapper reports what it received with `tcp.ack` over the
 * JSON-RPC bridge (never over the data channel: the shell pauses that channel
 * when the TCP write buffer is full, and an ack queued behind paused data would
 * deadlock both directions). A page that talks to `/__mio__/tcp` directly has
 * to send those acknowledgements itself, or use `TcpConnection`.
 */

/** Options for `tcp.connect()`. */
export interface TcpConnectOptions {
  host: string;
  port: number;
  /** Connect deadline in milliseconds; 0 waits for the OS. Default 10000. */
  timeoutMs?: number;
  /** Disable Nagle's algorithm; default true (latency over batching). */
  noDelay?: boolean;
  /** Local address to bind before connecting. */
  localAddress?: string;
  /** Local port to bind; 0 lets the OS pick one. */
  localPort?: number;
  /** Close the connection after this many ms without traffic; 0 (default) never. */
  idleTimeoutMs?: number;
  /** Unacknowledged bytes the shell may have in flight before pausing TCP. */
  windowBytes?: number;
}

/** Snapshot of one connection, as `tcp.list()` / `tcp.info()` return it. */
export interface TcpInfo {
  id: string;
  host: string;
  port: number;
  state: "open" | "closed";
  /** Whether the page's data channel is attached. */
  attached: boolean;
  /** The page paused reading (`pause()`). */
  paused: boolean;
  /** The sending side was half-closed (`finish()`). */
  writeClosed: boolean;
  /** Bytes read from the TCP socket (flowing to the page). */
  bytesIn: number;
  /** Bytes written to the TCP socket (sent by the page). */
  bytesOut: number;
  /** Bytes sent to the page that the page has not acknowledged yet. */
  inFlight: number;
  noDelay: boolean;
  /** Window in bytes used for acknowledgement-based flow control. */
  window: number;
  openedAt: string;
}

export interface TcpCloseEvent {
  /** WebSocket close code; `1006` when the browser reports an abnormal close. */
  code: number;
  /** `remote closed`, `closed`, `destroyed`, `idle`, `socket error`, ... */
  reason: string;
}

export interface TcpSetOptions {
  noDelay?: boolean;
}

/** The subset of the DOM `WebSocket` this module uses; fakeable in tests. */
export interface TcpSocketLike {
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: ArrayBuffer | ArrayBufferView | string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
}

/** The control plane (`Mio.invoke`, without the timeout argument). */
export interface TcpTransport {
  invoke<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

export interface MioTcpError extends Error {
  code: string;
  data?: unknown;
}

function tcpError(code: string, message: string, data?: unknown): MioTcpError {
  const error = new Error(message) as MioTcpError;
  error.name = "MioError";
  error.code = code;
  if (data !== undefined) error.data = data;
  return error;
}

const OPEN = 1;
const encoder = new TextEncoder();

function defaultSocket(url: string): TcpSocketLike {
  return new WebSocket(url) as unknown as TcpSocketLike;
}

function waitForOpen(socket: TcpSocketLike): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };
    const onOpen = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("the data channel failed to open"));
    };
    const onClose = (event: { code?: number; reason?: string }) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`the data channel closed before opening (${event?.code ?? "?"}: ${event?.reason ?? ""})`));
    };
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
  });
}

/**
 * One open TCP connection.
 *
 * `onData` delivers each binary message as a `Uint8Array` view (no copy);
 * `send` accepts a string (UTF-8 encoded), an `ArrayBuffer` or a view over one
 * (no copy on the way out). Backpressure: check `bufferedAmount` before
 * queueing more sends, and call `pause()`/`resume()` for explicit flow control
 * over what the shell reads from the socket.
 */
export class TcpConnection {
  readonly id: string;
  readonly host: string;
  readonly port: number;

  /** Resolves when the data channel closes; carries the code and reason. */
  readonly closed: Promise<TcpCloseEvent>;

  private readonly socket: TcpSocketLike;
  private readonly transport: TcpTransport;
  private readonly dataHandlers = new Set<(chunk: Uint8Array) => void>();
  private readonly closeHandlers = new Set<(event: TcpCloseEvent) => void>();
  private resolveClosed: (event: TcpCloseEvent) => void = () => {};
  private closeEvent: TcpCloseEvent | null = null;
  private readonly ackThreshold: number;
  private ackBytes = 0;
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  private writeClosed = false;
  private closing = false;

  constructor(info: TcpInfo, socket: TcpSocketLike, transport: TcpTransport) {
    this.id = info.id;
    this.host = info.host;
    this.port = info.port;
    this.socket = socket;
    this.transport = transport;
    // Acknowledge at a quarter of the window so the shell never waits for the
    // last byte before it can send again; small amounts flush on a short timer.
    this.ackThreshold = Math.max(1024, Math.floor(info.window / 4));
    this.closed = new Promise<TcpCloseEvent>((resolve) => {
      this.resolveClosed = resolve;
    });
    socket.binaryType = "arraybuffer";
    socket.addEventListener("message", (event) => this.onMessage(event));
    socket.addEventListener("close", (event) => this.handleClose(event));
  }

  /** `"open"` until the data channel closes. */
  get state(): "open" | "closed" {
    return this.closeEvent ? "closed" : "open";
  }

  /** Bytes queued in the browser for sending to the shell. */
  get bufferedAmount(): number {
    return this.socket.bufferedAmount;
  }

  /**
   * Calls `handler` with each chunk the remote sent. The `Uint8Array` is a
   * view on the received buffer; copy it if you keep it past the callback.
   * Returns an unsubscribe function.
   */
  onData(handler: (chunk: Uint8Array) => void): () => void {
    this.dataHandlers.add(handler);
    return () => {
      this.dataHandlers.delete(handler);
    };
  }

  /**
   * Calls `handler` once with the close event (immediately on the next tick
   * when the connection already closed). Returns an unsubscribe function.
   */
  onClose(handler: (event: TcpCloseEvent) => void): () => void {
    if (this.closeEvent) {
      const event = this.closeEvent;
      queueMicrotask(() => handler(event));
      return () => {};
    }
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  /** Writes to the TCP socket. String input is UTF-8 encoded. */
  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.writeClosed) {
      throw tcpError("TCP_WRITE_CLOSED", "The sending side was closed with finish()", {
        id: this.id,
      });
    }
    if (this.socket.readyState !== OPEN) {
      throw tcpError("TCP_CLOSED", "The connection is closed", { id: this.id });
    }
    if (typeof data === "string") {
      this.socket.send(encoder.encode(data));
    } else {
      this.socket.send(data);
    }
  }

  /**
   * Half-closes: sends FIN once queued writes are flushed, but keeps receiving
   * until the remote closes. `send()` throws `TCP_WRITE_CLOSED` afterwards.
   */
  async finish(): Promise<void> {
    if (this.writeClosed || this.closeEvent) {
      this.writeClosed = true;
      return;
    }
    await this.transport.invoke("tcp.finish", { id: this.id });
    this.writeClosed = true;
  }

  /** Stops the shell reading from the TCP socket until `resume()`. */
  async pause(): Promise<TcpInfo> {
    return await this.transport.invoke<TcpInfo>("tcp.pause", { id: this.id });
  }

  /** Resumes after `pause()`. */
  async resume(): Promise<TcpInfo> {
    return await this.transport.invoke<TcpInfo>("tcp.resume", { id: this.id });
  }

  /** Changes socket options on the live connection. */
  async setOption(options: TcpSetOptions): Promise<TcpInfo> {
    return await this.transport.invoke<TcpInfo>("tcp.setOption", {
      id: this.id,
      ...options,
    });
  }

  /** Current counters and state from the shell. */
  async info(): Promise<TcpInfo> {
    return await this.transport.invoke<TcpInfo>("tcp.info", { id: this.id });
  }

  /** Graceful close: flushes queued writes, sends FIN and closes both sides. */
  async close(): Promise<void> {
    await this.shutdown({ force: false });
  }

  /** Immediate close: drops queued data and resets the connection. */
  async destroy(): Promise<void> {
    await this.shutdown({ force: true });
  }

  private async shutdown(options: { force: boolean }): Promise<void> {
    if (this.closeEvent || this.closing) return;
    this.closing = true;
    try {
      await this.transport.invoke("tcp.close", {
        id: this.id,
        force: options.force,
      });
    } catch (error) {
      // Already gone on the shell's side (e.g. the remote closed first).
      this.closing = false;
      if ((error as { code?: string })?.code !== "TCP_NOT_FOUND") throw error;
    }
  }

  private onMessage(event: { data?: unknown }): void {
    const data = event.data;
    let bytes: Uint8Array;
    if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
      // Text frames from the shell do not exist; ignore anything unexpected.
      return;
    }
    this.ackBytes += bytes.byteLength;
    this.scheduleAck();
    for (const handler of this.dataHandlers) handler(bytes);
  }

  /**
   * Reports what was delivered, after the handlers for it have run: that is
   * what makes a slow handler apply backpressure. Batched to a quarter of the
   * window, with a short trailing flush for small amounts.
   */
  private scheduleAck(): void {
    if (this.closeEvent) return;
    if (this.ackBytes >= this.ackThreshold) {
      if (this.ackTimer !== null) {
        clearTimeout(this.ackTimer);
        this.ackTimer = null;
      }
      this.flushAck();
      return;
    }
    if (this.ackTimer !== null) return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      this.flushAck();
    }, 4);
  }

  private flushAck(): void {
    const bytes = this.ackBytes;
    if (bytes === 0) return;
    this.ackBytes = 0;
    if (this.closeEvent) return;
    void this.transport.invoke("tcp.ack", { id: this.id, bytes }).catch(() => {
      // The shell may have closed the connection; the close event reports it.
    });
  }

  private handleClose(event: { code?: number; reason?: string }): void {
    if (this.closeEvent) return;
    if (this.ackTimer !== null) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
    this.ackBytes = 0;
    const close: TcpCloseEvent = {
      code: typeof event.code === "number" ? event.code : 1006,
      reason: typeof event.reason === "string" ? event.reason : "",
    };
    this.closeEvent = close;
    this.resolveClosed(close);
    for (const handler of this.closeHandlers) handler(close);
    this.closeHandlers.clear();
    this.dataHandlers.clear();
  }
}

/**
 * Client for the `tcp` namespace.
 *
 * The transport and the socket factory are injected so the wrapper can be
 * tested in Node with a fake socket and without a shell.
 */
export class TcpClient {
  constructor(
    private readonly transport: TcpTransport,
    private readonly openSocket: (url: string) => TcpSocketLike = defaultSocket,
  ) {}

  /**
   * Opens a TCP connection and attaches its data channel. Resolves once the
   * channel is open, so `await tcp.connect()` is ready to `send()`.
   */
  async connect(options: TcpConnectOptions): Promise<TcpConnection> {
    const result = await this.transport.invoke<TcpInfo & { url: string }>("tcp.connect", {
      ...options,
    });
    const socket = this.openSocket(result.url);
    try {
      await waitForOpen(socket);
    } catch (error) {
      // The shell keeps the TCP socket until the channel attaches; release it now.
      void this.transport.invoke("tcp.close", { id: result.id }).catch(() => {});
      throw tcpError(
        "TCP_CHANNEL_FAILED",
        error instanceof Error ? error.message : String(error),
        { id: result.id },
      );
    }
    return new TcpConnection(result, socket, this.transport);
  }

  /** Every connection the shell currently keeps open. */
  async list(): Promise<TcpInfo[]> {
    return await this.transport.invoke<TcpInfo[]>("tcp.list");
  }

  /** State and counters of one connection. */
  async info(id: string): Promise<TcpInfo> {
    return await this.transport.invoke<TcpInfo>("tcp.info", { id });
  }
}
