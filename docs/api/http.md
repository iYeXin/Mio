# HTTP 客户端与服务

由壳执行，不受 WebView 的同源策略与 CORS 限制。请求、下载、上传和本地服务。

## http

```ts
const r = await http.request({ url: "https://api.github.com/repos/iYeXin/Mio" });
r.status;  // 200
r.text;    // 文本响应体
r.path;    // 二进制响应体所在的沙箱路径

await http.download({ url, path: "downloads/app.zip", id: "zip", resume: true });
await http.upload({ url: "https://example.com/put", path: "downloads/app.zip" });
```

| 方法 | 说明 |
|---|---|
| `http.request({ url, method?, headers?, body?, bodyFile?, timeoutMs?, followRedirects?, proxy?, caFile?, saveTo?, maxBytes? })` | 返回 `{ status, url, headers, bytes, contentType, text?, path? }` |
| `http.download({ url, path, resume?, id?, ... })` | 流式写文件，支持 Range 续传，返回 `{ status, path, bytes, transferred, resumed }` |
| `http.upload({ url, path, method?, id?, ... })` | 流式上传沙箱文件，返回 `{ status, bytes, headers, body }` |
| `http.serve({ host?, port?, maxBodyBytes? })` | 启动本地服务，返回 `{ host, port }` |
| `http.stop()` | 关闭服务 |
| `http.respond(id, { status?, headers?, body?, bodyFile? })` | 流式回应一次请求；`body` 可为字符串、字节缓冲、Blob、`ReadableStream` 或异步可迭代对象 |
| `http.onRequest(handler)` | 订阅并自动回应；请求体收集为 `Uint8Array`，返回取消函数 |
| `http.onRequestStream(handler)` | 同上，但请求体是拉取驱动的 `ReadableStream<Uint8Array>`，可边收边处理 |
| `http.beginResponse({ id, status?, headers? })` | 底层“开始响应”控制调用，返回响应通道 `{ channel, lane }`；`respond` 已封装 |
| `http.onProgress(handler)` | 订阅 `http.progress` |

规则：

- 请求体是字符串或沙箱文件（`bodyFile`），二进制不经过 JSON；
- 文本类响应且不超过 `maxBytes`（默认 8 MB）直接回 `text`，否则写入沙箱回 `path`；
- `saveTo` 把响应流写入指定文件；
- 只允许 http/https；
- 代理优先级：`proxy` 参数 > `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`，`NO_PROXY` 生效；
- `caFile` 指向沙箱里的 PEM，追加到信任链；
- `download` 校验 `Content-Length`，续传先写 `.part`，校验通过再改名。

本地服务默认绑定 `127.0.0.1`，需要局域网访问时传 `host: "0.0.0.0"`：

```ts
await http.serve({ host: "0.0.0.0", port: 8080 });
await http.onRequestStream(async (request) => {
  if (request.path === "/health") {
    return { status: 200, headers: { "content-type": "text/plain" }, body: "ok" };
  }
  if (request.path === "/echo") {
    // 请求体和响应体都是 Web Stream，不先进入 JSON/base64。
    return { status: 200, body: request.body };
  }
  return { status: 404 };
});
```

本地服务收到的请求由控制事件 `http.request` 通知，事件携带 `{ id, method, path, query,
headers, remote, bodyChannel, maxBodyBytes }`；`onRequest` / `onRequestStream` 已负责
建立接收通道。请求体从壳流向页面，页面按消费速度归还 credit；响应正文通过
`http.beginResponse` 创建的写通道直接发送给 HTTP 客户端。

60 秒内不开始回应返回 504；响应体连续 60 秒没有进展会中止；请求体超过
`maxBodyBytes`（默认 16 MB）时壳会重置请求体通道并直接返回 413。处理器抛出异常时
`onRequest` / `onRequestStream` 自动返回 500。
