import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { after, before, describe, it } from "node:test";
import { BlobClient, codeForStatus } from "../src/blobs.js";

/**
 * A stand-in for the shell's `/__mio__/blob` endpoint: same verbs, same status
 * codes, same `Range` behaviour, so the client is tested against the contract
 * instead of a mock object.
 */
const files = new Map<string, Buffer>();
let server: Server;
let port = 0;

const CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  json: "application/json",
  bin: "application/octet-stream",
};

function contentTypeFor(path: string): string {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return CONTENT_TYPES[extension] ?? "application/octet-stream";
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("error", reject);
    request.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
  const path = url.searchParams.get("path") ?? "";
  if (path === "slow.bin") await new Promise((resolve) => setTimeout(resolve, 200));
  if (response.destroyed) return;

  if (request.method === "POST") {
    if (path === "forbidden.bin") {
      response.statusCode = 403;
      response.end("forbidden");
      return;
    }
    files.set(path, await readBody(request));
    response.statusCode = 204;
    response.end();
    return;
  }

  if (path === "forbidden.bin") {
    response.statusCode = 403;
    response.end("no grant");
    return;
  }
  const body = files.get(path);
  if (!body) {
    response.statusCode = 404;
    response.end("not found");
    return;
  }

  const range = request.headers.range;
  const match = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
  if (match) {
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), body.length - 1);
    if (start >= body.length || start > end) {
      response.statusCode = 416;
      response.end("range not satisfiable");
      return;
    }
    response.statusCode = 206;
    response.setHeader("content-type", contentTypeFor(path));
    response.setHeader("content-range", `bytes ${start}-${end}/${body.length}`);
    response.setHeader("content-length", String(end - start + 1));
    response.end(request.method === "HEAD" ? undefined : body.subarray(start, end + 1));
    return;
  }

  response.statusCode = 200;
  response.setHeader("content-type", contentTypeFor(path));
  response.setHeader("accept-ranges", "bytes");
  response.setHeader("content-length", String(body.length));
  response.end(request.method === "HEAD" ? undefined : body);
}

function client(): BlobClient {
  return new BlobClient(async () => ({
    url: (path: string) =>
      `http://127.0.0.1:${port}/blob?token=test&path=${encodeURIComponent(path)}`,
  }));
}

before(async () => {
  server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      response.statusCode = 500;
      response.end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  port = typeof address === "object" && address ? address.port : 0;
  files.set(
    "notes/hello.txt",
    Buffer.from("hello blob transport", "utf8"),
  );
  files.set("image.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
  files.set("data.json", Buffer.from('{"ok":true}', "utf8"));
  files.set("slow.bin", Buffer.from("slow", "utf8"));
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("codeForStatus", () => {
  it("maps the codes the shell actually returns", () => {
    assert.equal(codeForStatus(403), "FS_FORBIDDEN");
    assert.equal(codeForStatus(404), "FS_NOT_FOUND");
    assert.equal(codeForStatus(400), "BAD_REQUEST");
    assert.equal(codeForStatus(416), "BAD_REQUEST");
    assert.equal(codeForStatus(500), "FS_ERROR");
    assert.equal(codeForStatus(507), "FS_ERROR");
  });
});

describe("open", () => {
  it("returns a 200 Response with the body", async () => {
    const response = await client().open("notes/hello.txt");
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "hello blob transport");
  });

  it("parses a range into a 206 with Content-Range", async () => {
    const response = await client().open("notes/hello.txt", { range: "6-9" });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), "bytes 6-9/20");
    assert.equal(await response.text(), "blob");
  });

  it("keeps the shell's content type", async () => {
    const response = await client().open("image.png");
    assert.equal(response.headers.get("content-type"), "image/png");
  });

  it("rejects a missing file with FS_NOT_FOUND", async () => {
    await assert.rejects(client().open("missing.bin"), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "FS_NOT_FOUND");
      return true;
    });
  });

  it("rejects a path outside the sandbox with FS_FORBIDDEN", async () => {
    await assert.rejects(client().open("forbidden.bin"), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "FS_FORBIDDEN");
      return true;
    });
  });

  it("rejects a range past the end with BAD_REQUEST", async () => {
    await assert.rejects(
      client().open("notes/hello.txt", { range: "100-200" }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "BAD_REQUEST");
        return true;
      },
    );
  });
});

describe("stream", () => {
  it("delivers the bytes without buffering them first", async () => {
    const stream = await client().stream("notes/hello.txt");
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    const text = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
    assert.equal(text, "hello blob transport");
  });
});

describe("blob and bytes", () => {
  it("returns a Blob with the content type", async () => {
    const blob = await client().blob("image.png");
    assert.equal(blob.type, "image/png");
    assert.equal(blob.size, 8);
  });

  it("returns the same bytes as the file", async () => {
    const bytes = await client().bytes("notes/hello.txt");
    assert.equal(Buffer.from(bytes).toString("utf8"), "hello blob transport");
  });
});

describe("save", () => {
  it("writes a Blob body", async () => {
    await client().save("written/from-blob.bin", new Blob([new Uint8Array([1, 2, 3])]));
    assert.deepEqual([...(files.get("written/from-blob.bin") ?? Buffer.alloc(0))], [1, 2, 3]);
  });

  it("writes an ArrayBuffer body", async () => {
    const buffer = new TextEncoder().encode("abc").buffer;
    await client().save("written/from-buffer.bin", buffer);
    assert.equal(files.get("written/from-buffer.bin")?.toString("utf8"), "abc");
  });

  it("rejects a forbidden path with FS_FORBIDDEN", async () => {
    await assert.rejects(
      client().save("forbidden.bin", new Blob(["x"])),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "FS_FORBIDDEN");
        return true;
      },
    );
  });
});

describe("abort", () => {
  it("rejects with MIO_ABORTED instead of a generic failure", async () => {
    const controller = new AbortController();
    const pending = client().open("slow.bin", { signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(pending, (error: unknown) => {
      assert.equal((error as { code?: string }).code, "MIO_ABORTED");
      return true;
    });
  });
});
