import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  TcpClient,
  type TcpInfo,
  type TcpSocketLike,
  type TcpTransport,
} from "../src/tcp.js";

class FakeSocket implements TcpSocketLike {
  binaryType = "blob";
  readyState = 0;
  bufferedAmount = 0;
  sent: Array<ArrayBuffer | ArrayBufferView | string> = [];
  closed: { code?: number; reason?: string } | null = null;
  private readonly listeners = new Map<string, Set<(event: any) => void>>();

  addEventListener(type: string, listener: (event: any) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: any = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  send(data: ArrayBuffer | ArrayBufferView | string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  receive(bytes: number[]): void {
    this.emit("message", { data: Uint8Array.from(bytes).buffer });
  }

  remoteClose(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.emit("close", { code, reason });
  }
}

class FakeTransport implements TcpTransport {
  readonly calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  readonly handlers = new Map<(params?: Record<string, unknown>) => unknown, string>();

  handle(method: string, handler: (params?: Record<string, unknown>) => unknown): void {
    this.handlers.set(handler, method);
  }

  async invoke<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, params });
    for (const [handler, name] of this.handlers) {
      if (name === method) return (await handler(params)) as T;
    }
    throw Object.assign(new Error(`no handler for ${method}`), { code: "METHOD_NOT_FOUND" });
  }
}

function baseInfo(overrides: Partial<TcpInfo> = {}): TcpInfo {
  return {
    id: "abc",
    host: "127.0.0.1",
    port: 9,
    state: "open",
    attached: true,
    paused: false,
    writeClosed: false,
    bytesIn: 0,
    bytesOut: 0,
    inFlight: 0,
    noDelay: true,
    window: 4096,
    openedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function connectClient(): {
  transport: FakeTransport;
  socket: FakeSocket;
  client: TcpClient;
  urls: string[];
} {
  const transport = new FakeTransport();
  transport.handle("tcp.connect", () => ({ ...baseInfo(), url: "ws://127.0.0.1:1/__mio__/tcp?id=abc&ticket=t" }));
  const urls: string[] = [];
  const socket = new FakeSocket();
  const client = new TcpClient(transport, (url) => {
    urls.push(url);
    return socket;
  });
  return { transport, socket, client, urls };
}

async function connect(): Promise<{ transport: FakeTransport; socket: FakeSocket; connection: Awaited<ReturnType<TcpClient["connect"]>> }> {
  const { transport, socket, client, urls } = connectClient();
  const pending = client.connect({ host: "127.0.0.1", port: 9, windowBytes: 4096 });
  await tick();
  assert.deepEqual(urls, ["ws://127.0.0.1:1/__mio__/tcp?id=abc&ticket=t"]);
  socket.open();
  const connection = await pending;
  return { transport, socket, connection };
}

describe("tcp", () => {
  it("connect passes the options, opens the channel and resolves when ready", async () => {
    const { transport, socket, connection } = await connect();
    assert.equal(connection.id, "abc");
    assert.equal(connection.host, "127.0.0.1");
    assert.equal(connection.port, 9);
    assert.equal(connection.state, "open");
    assert.equal(socket.readyState, 1);
    assert.equal(socket.binaryType, "arraybuffer");
    assert.deepEqual(transport.calls[0], {
      method: "tcp.connect",
      params: { host: "127.0.0.1", port: 9, windowBytes: 4096 },
    });
  });

  it("a channel that fails to open releases the TCP connection", async () => {
    const { transport, socket, client } = connectClient();
    transport.handle("tcp.close", () => ({ closed: true }));
    const pending = client.connect({ host: "127.0.0.1", port: 9 });
    await tick();
    socket.emit("error");
    await assert.rejects(pending, (error: any) => {
      assert.equal(error.code, "TCP_CHANNEL_FAILED");
      assert.equal(error.name, "MioError");
      return true;
    });
    const close = transport.calls.find((call) => call.method === "tcp.close");
    assert.deepEqual(close?.params, { id: "abc" });
  });

  it("delivers incoming bytes as Uint8Array views and acks them over the bridge", async () => {
    const { transport, socket, connection } = await connect();
    const chunks: Uint8Array[] = [];
    connection.onData((chunk) => chunks.push(chunk));

    socket.receive([1, 2, 3]);
    assert.deepEqual(chunks.map((chunk) => [...chunk]), [[1, 2, 3]]);
    assert.ok(chunks[0] instanceof Uint8Array);

    // Acks never go over the data channel (pausing it must not block them),
    // and small amounts are batched onto a short timer.
    assert.equal(socket.sent.length, 0);
    assert.equal(transport.calls.filter((call) => call.method === "tcp.ack").length, 0);
    await sleep(20);
    const acks = transport.calls.filter((call) => call.method === "tcp.ack");
    assert.deepEqual(acks, [{ method: "tcp.ack", params: { id: "abc", bytes: 3 } }]);

    // Two messages inside one timer window coalesce into a single ack.
    socket.receive([4, 5]);
    socket.receive([6, 7, 8]);
    await sleep(20);
    const after = transport.calls.filter((call) => call.method === "tcp.ack");
    assert.equal(after.length, 2);
    assert.deepEqual(after[1].params, { id: "abc", bytes: 5 });
  });

  it("acks a quarter window without waiting for the timer", async () => {
    const { transport, socket } = await connect(); // window 4096 -> threshold 1024
    socket.receive(new Array(1024).fill(0));
    const acks = transport.calls.filter((call) => call.method === "tcp.ack");
    assert.equal(acks.length, 1);
    assert.deepEqual(acks[0].params, { id: "abc", bytes: 1024 });
  });

  it("send passes binary views through and UTF-8 encodes strings", async () => {
    const { socket, connection } = await connect();
    const bytes = new Uint8Array([9, 8, 7]);
    connection.send(bytes);
    connection.send("hi");
    assert.equal(socket.sent.length, 2);
    assert.equal(socket.sent[0], bytes, "the view is handed over without copying");
    assert.deepEqual([...(socket.sent[1] as Uint8Array)], [0x68, 0x69]);
  });

  it("send throws symbolic errors once the socket is closed", async () => {
    const { socket, connection } = await connect();
    socket.remoteClose(1000, "remote closed");
    assert.throws(
      () => connection.send("x"),
      (error: any) => error.code === "TCP_CLOSED",
    );
  });

  it("finish half-closes and refuses further writes", async () => {
    const { transport, socket, connection } = await connect();
    transport.handle("tcp.finish", () => ({ finished: true }));
    await connection.finish();
    assert.deepEqual(transport.calls.at(-1), { method: "tcp.finish", params: { id: "abc" } });
    assert.throws(
      () => connection.send("x"),
      (error: any) => error.code === "TCP_WRITE_CLOSED",
    );
    assert.equal(socket.readyState, 1, "the channel stays open for reading");
  });

  it("close and destroy send the right force flag once", async () => {
    const { transport, connection } = await connect();
    transport.handle("tcp.close", () => ({ closed: true }));
    await connection.close();
    await connection.close();
    const closes = transport.calls.filter((call) => call.method === "tcp.close");
    assert.equal(closes.length, 1);
    assert.deepEqual(closes[0].params, { id: "abc", force: false });

    const second = await connect();
    second.transport.handle("tcp.close", () => ({ closed: true }));
    await second.connection.destroy();
    assert.deepEqual(second.transport.calls.at(-1), {
      method: "tcp.close",
      params: { id: "abc", force: true },
    });
  });

  it("close ignores a connection the shell already dropped", async () => {
    const { transport, connection } = await connect();
    transport.handle("tcp.close", () => {
      throw Object.assign(new Error("gone"), { code: "TCP_NOT_FOUND" });
    });
    await connection.close();
    assert.equal(connection.state, "open");
  });

  it("reports the close event to the promise and to onClose", async () => {
    const { socket, connection } = await connect();
    const events: Array<{ code: number; reason: string }> = [];
    connection.onClose((event) => events.push(event));
    socket.remoteClose(1011, "socket error");
    assert.deepEqual(await connection.closed, { code: 1011, reason: "socket error" });
    assert.equal(connection.state, "closed");
    assert.deepEqual(events, [{ code: 1011, reason: "socket error" }]);

    // Late subscribers still get the event.
    const late: Array<{ code: number; reason: string }> = [];
    connection.onClose((event) => late.push(event));
    await tick();
    assert.deepEqual(late, [{ code: 1011, reason: "socket error" }]);
  });

  it("pause, resume, setOption and info call the shell with the connection id", async () => {
    const { transport, connection } = await connect();
    transport.handle("tcp.pause", () => baseInfo({ paused: true }));
    transport.handle("tcp.resume", () => baseInfo({ paused: false }));
    transport.handle("tcp.setOption", (params) => baseInfo({ noDelay: params?.noDelay === true }));
    transport.handle("tcp.info", () => baseInfo({ bytesIn: 12 }));

    assert.equal((await connection.pause()).paused, true);
    assert.equal((await connection.resume()).paused, false);
    assert.equal((await connection.setOption({ noDelay: true })).noDelay, true);
    assert.equal((await connection.info()).bytesIn, 12);

    assert.deepEqual(transport.calls.at(-4), { method: "tcp.pause", params: { id: "abc" } });
    assert.deepEqual(transport.calls.at(-3), { method: "tcp.resume", params: { id: "abc" } });
    assert.deepEqual(transport.calls.at(-2), { method: "tcp.setOption", params: { id: "abc", noDelay: true } });
    assert.deepEqual(transport.calls.at(-1), { method: "tcp.info", params: { id: "abc" } });
  });

  it("list and info are available on the client", async () => {
    const transport = new FakeTransport();
    transport.handle("tcp.list", () => [baseInfo()]);
    transport.handle("tcp.info", () => baseInfo({ id: "x" }));
    const client = new TcpClient(transport, () => new FakeSocket());
    assert.equal((await client.list()).length, 1);
    assert.equal((await client.info("x")).id, "x");
  });

  it("bufferedAmount reflects the socket", async () => {
    const { socket, connection } = await connect();
    socket.bufferedAmount = 1024;
    assert.equal(connection.bufferedAmount, 1024);
  });
});
