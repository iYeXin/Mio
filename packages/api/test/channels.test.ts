import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";

const bootstrapSource = readFileSync(new URL("../bootstrap.js", import.meta.url), "utf8");

const flush = (ms = 2): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function encodeFrame(type: number, id: number, payload: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(16 + payload.byteLength);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  bytes.set([0x4d, 0x49, 0x4f, 0x31], 0);
  view.setUint8(4, 1);
  view.setUint8(5, type);
  view.setUint32(8, id, true);
  view.setUint32(12, payload.byteLength, true);
  bytes.set(payload, 16);
  return buffer;
}

interface Frame {
  type: number;
  id: number;
  payload: Uint8Array;
}

function decodeFrame(buffer: ArrayBuffer): Frame {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  return {
    type: view.getUint8(5),
    id: view.getUint32(8, true),
    payload: bytes.slice(16),
  };
}

interface Harness {
  Mio: any;
  control: any;
  data: any;
  controlSent: any[];
  dataSent: Frame[];
  controlMessage(method: string, params: Record<string, unknown>): void;
}

async function boot(readyCredit = 0): Promise<Harness> {
  const sockets: any[] = [];
  const controlSent: any[] = [];
  const dataSent: Frame[] = [];
  const noop = (): void => {};
  const timers = {
    setTimeout: (fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      const timer = setTimeout(fn, ms, ...args);
      timer.unref?.();
      return timer;
    },
    setInterval: (fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      const timer = setInterval(fn, ms, ...args);
      timer.unref?.();
      return timer;
    },
    clearTimeout,
    clearInterval,
  };

  class FakeWebSocket {
    static readonly OPEN = 1;
    static readonly CONNECTING = 0;
    static readonly CLOSED = 3;
    readyState = 0;
    binaryType = "blob";
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: any }) => void) | null = null;
    onclose: ((event: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(readonly url: string) {
      sockets.push(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.();
      });
    }

    send(data: any): void {
      if (this.url.includes("/__mio__/rpc")) {
        const message = JSON.parse(String(data));
        controlSent.push(message);
        if (message.id === undefined) return;
        let result: unknown = null;
        if (message.method === "data.connect") {
          result = { url: "ws://127.0.0.1:9999/__mio__/data?lane=" + message.params.lane };
        } else if (message.method === "channel.ready") {
          result = { credit: readyCredit };
        }
        queueMicrotask(() =>
          this.onmessage?.({
            data: JSON.stringify({ jsonrpc: "2.0", id: message.id, result }),
          }),
        );
      } else if (this.url.includes("/__mio__/data")) {
        dataSent.push(decodeFrame(data));
      }
    }

    close(): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code: 1000, reason: "" });
    }
  }

  const window: any = {
    __MIO_BOOT__: {
      port: 43210,
      token: "test-token",
      apiVersion: "3.0.0",
      platform: "windows",
      theme: "light",
      app: { id: "dev.test.channels", name: "Channels", version: "1.0.0" },
    },
    location: { search: "" },
    addEventListener: noop,
    dispatchEvent: noop,
    setTimeout: timers.setTimeout,
    setInterval: timers.setInterval,
    clearTimeout: timers.clearTimeout,
    clearInterval: timers.clearInterval,
  };
  const document = {
    cookie: "",
    visibilityState: "visible",
    documentElement: {
      style: { getPropertyValue: () => "", setProperty: noop },
      classList: { add: noop },
    },
    querySelector: () => null,
    addEventListener: noop,
    head: { appendChild: noop },
    createElement: () => ({}),
  };
  const sandbox: any = {
    window,
    document,
    console: { log: noop, info: noop, warn: noop, error: noop, debug: noop },
    WebSocket: FakeWebSocket,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Map,
    Set,
    Promise,
    CustomEvent: class {
      constructor(readonly type: string, readonly init?: unknown) {}
    },
    ...timers,
  };
  vm.createContext(sandbox);
  vm.runInNewContext(bootstrapSource, sandbox, { filename: "bootstrap.js" });
  const Mio = window.Mio;
  await Mio.ready;
  await flush();
  const control = sockets.find((socket) => socket.url.includes("/__mio__/rpc"));
  return {
    Mio,
    control,
    get data() {
      return sockets.find((socket) => socket.url.includes("/__mio__/data"));
    },
    controlSent,
    dataSent,
    controlMessage(method, params) {
      control.onmessage({ data: JSON.stringify({ jsonrpc: "2.0", method, params }) });
    },
  };
}

describe("binary channels in bootstrap", () => {
  it("delivers DATA and withholds credit until the consumer resolves", async () => {
    const harness = await boot(0);
    const chunks: Uint8Array[] = [];
    let release: (() => void) | undefined;
    const attaching = harness.Mio.channels.attach({
      id: 7,
      lane: "interactive",
      direction: "read",
      windowBytes: 4096,
      onData(chunk: Uint8Array) {
        chunks.push(chunk.slice());
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });
    await flush(5);
    const channel = await attaching;
    assert.equal(channel.id, 7);
    assert.equal(harness.data instanceof Object, true);

    const payload = new Uint8Array(2048).fill(7);
    harness.data.onmessage({ data: encodeFrame(1, 7, payload) });
    await flush(5);
    assert.equal(chunks.length, 1);
    assert.deepEqual([...chunks[0]!], [...payload]);
    assert.equal(
      harness.controlSent.some((message) => message.method === "channel.credit"),
      false,
      "credit must not be returned while onData still holds the chunk",
    );

    release?.();
    await flush(5);
    const credit = harness.controlSent.find((message) => message.method === "channel.credit");
    assert.deepEqual(credit?.params, { id: 7, bytes: 2048 });

    harness.data.onmessage({ data: encodeFrame(2, 7, new Uint8Array()) });
    await flush(5);
  });

  it("paces writes with server credit and waits for done after END", async () => {
    const harness = await boot(2048);
    const channel = await harness.Mio.channels.attach({
      id: 9,
      lane: "interactive",
      direction: "write",
      windowBytes: 4096,
    });
    const writing = channel.write(new Uint8Array(3000).fill(3));
    await flush(5);
    assert.equal(harness.dataSent.length, 1);
    assert.equal(harness.dataSent[0]!.type, 1);
    assert.equal(harness.dataSent[0]!.id, 9);
    assert.equal(harness.dataSent[0]!.payload.byteLength, 2048);

    harness.controlMessage("channel.credit", { id: 9, bytes: 3000 });
    await writing;
    assert.equal(harness.dataSent.length, 2);
    assert.equal(harness.dataSent[1]!.payload.byteLength, 952);
    assert.equal(harness.dataSent.reduce((sum, frame) => sum + frame.payload.byteLength, 0), 3000);

    let finished = false;
    const finishing = channel.finish().then(() => {
      finished = true;
    });
    await flush(5);
    assert.equal(harness.dataSent.at(-1)?.type, 2);
    assert.equal(finished, false, "finish waits for the shell to consume END");
    harness.controlMessage("channel.done", { id: 9 });
    await finishing;
    assert.equal(finished, true);
  });
});
