# 文件与存储

两个命名空间：`fs` 管沙箱，`files` 管沙箱之外的位置（下载、相册、授权目录）。二进制都走同一个 blob 端点，支持流式、`Range` 与取消。

## fs

根目录是应用数据目录下的 `app/`，相对路径都从这里解析。

| 方法 | 说明 |
|---|---|
| `fs.readText(path)` | 读 UTF-8 文本（走 RPC，无额外请求） |
| `fs.writeText(path, text)` | 写 UTF-8 文本，自动建父目录，原子写 |
| `fs.appendText(path, text)` | 追加文本，文件不存在时创建 |
| `fs.open(path, options?)` | 打开文件，返回标准 `Response`（`200` / `206`） |
| `fs.stream(path, options?)` | 返回 `ReadableStream<Uint8Array>`，不占内存 |
| `fs.blob(path, options?)` | 返回 `Blob`（Chromium 对大文件落磁盘） |
| `fs.bytes(path, options?)` | 返回 `Uint8Array` |
| `fs.save(path, data)` | 写 `Blob` / `ArrayBuffer` / TypedArray，原子写 |
| `fs.url(path)` | 给 `<img>` / `<video>` / `<a download>` 用的短时 URL |
| `fs.list(path?)` | 返回 `FileEntry[]` |
| `fs.stat(path)` | 返回 `FileStat \| null` |
| `fs.mkdir(path)` | 递归创建目录 |
| `fs.remove(path, recursive?)` | 删除文件/目录 |
| `fs.rename(from, to)` | 重命名 |
| `fs.copy(from, to)` | 复制文件或目录 |
| `fs.exists(path)` | 是否存在 |
| `fs.readBytes` / `fs.writeBytes` / `fs.blobUrl` | 旧写法，分别用 `bytes` / `save` / `url` |

绝对路径默认拒绝。通过 `dialog.openFile` / `openFiles` / `saveFile` / `openDirectory`
选过的路径会获得本次运行的授权，之后可以直接使用：

```ts
const target = await dialog.saveFile("score.png");
if (target) await fs.save(target, png);
```

目录授权覆盖子路径，应用退出后失效。

### 读取二进制

`fs.open` 返回的是标准 `Response`，所以 `body` / `blob()` / `text()` / `arrayBuffer()`
都能直接用，不再需要"先整块读进内存"：

```ts
// 流式读，边读边处理
const res = await fs.open("video/clip.mp4");
for await (const chunk of res.body!) {
  hash.update(chunk);
}

// 只读前 1 MB
const head = await fs.open("big.bin", { range: "0-1048575" }); // 206 + Content-Range

// 交给 <img> / <video>：短时 URL，不带桥 token
el.src = await fs.url("media/cover.png");

// 取消了就真的停止
const controller = new AbortController();
await fs.stream("big.bin", { signal: controller.signal });
controller.abort(); // 迭代器以 MIO_ABORTED 结束

// 写：Blob 会被浏览器直接送到网络层，不先进 JS 堆
await fs.save("backup.zip", await (await fetch(zipUrl)).blob());
```

`options` 支持 `range`、`headers`、`signal`。`open()` 在 `403` / `404` / `416` / `5xx`
时**抛错**（`FS_FORBIDDEN` / `FS_NOT_FOUND` / `BAD_REQUEST` / `FS_ERROR`），
只有 `200` / `206` 才返回 `Response`——与其它 API 一样，错误只有一种表达。
`Response` 的 body 只能消费一次，需要多次读取时先 `await res.blob()`。

失败语义统一：**路径不存在**一律 `FS_NOT_FOUND`（`readText` / `list` / `copy` / `rename` /
`open` 都是），其它 I/O 失败才是 `FS_ERROR`。`stat` / `exists` / `remove` 是查询语义，
用 `null` / `false` 表示不存在，不抛错。


### 二进制传输

二进制数据不经过 JSON-RPC，走独立的 HTTP 端点：

```text
GET|HEAD /__mio__/blob?token=<token>&path=<path>   读取（支持 Range）
POST|PUT /__mio__/blob?token=<token>&path=<path>   写入请求体
GET|HEAD /__mio__/blob?ticket=<ticket>             读取，URL 自带凭证
```

- token 与 WebSocket 相同，每次启动随机生成；
- `ticket` 由 `fs.url()` 签发：只绑定一个文件、5 分钟后失效、**不携带桥 token**，
  所以可以安全地放进 DOM；带了 `ticket` 时 `path` 参数被忽略，URL 泄漏也不能换文件；
- 路径规则与 `fs.*` 一致；
- 支持 `Range`，返回 `206` 与 `Content-Range`；越界的 `bytes=` 返回 `416`；
- 响应带真实 `Content-Type`（按扩展名），`<img>` / `<video>` 可以直接播放；
- 上传流式写盘，不把整个文件读进内存；先写唯一命名的 `.part` 再原子重命名，
  因此并发写同一路径不会互相覆盖半成品；
- dev 模式下跨 origin 请求带 CORS 头，仅允许已注册的 origin。

`@iyexin/mio-api` 已封装为 `fs.open` / `stream` / `blob` / `bytes` / `save` / `url`；
底层也可直接用 `window.Mio.readBlob` / `writeBlob` / `blobUrl`（后者带 token，仅适合程序内使用）。

## files

沙箱之外的位置。平台的文件模型不一样，Mio 不假装一样：

| 位置 | Windows | Android |
|---|---|---|
| `sandbox` | 应用数据目录（与 `fs.*` 等价） | 应用私有目录 |
| `downloads` | 用户的"下载"（已知文件夹） | `MediaStore.Downloads`，29+ 不需要权限 |
| `pictures` | 用户的"图片" | `MediaStore.Images` |
| `documents` | 用户的"文档" | SAF 授权目录（尚未实现，位置不存在） |
| `attached-<n>` | `files.attach()` 注册的目录 | 不支持，`attach()` 抛 `UNSUPPORTED` |

`kind` 有两种：`directory` 是真目录（有 `path`），`collection` 是媒体集合（有 `uri`，
条目没有路径）。Windows 用已知文件夹 API 解析，OneDrive 把"文档"重定向到别处也不会错。

```ts
const downloads = await fs.location("downloads");
await downloads.writeText("reports/q1.txt", "…");
const entries = await downloads.list("reports");   // path 相对位置根
const url = await downloads.url("reports/q1.txt"); // 可直接给 <a download>
await downloads.save("big.bin", blob);             // 二进制走 blob 端点
```

直接用扁平方法也可以：

| 方法 | 说明 |
|---|---|
| `files.locations()` | 所有可用位置 `LocationInfo[]` |
| `files.list(location, path?)` | 列目录，`path` 相对位置根 |
| `files.readText(location, path)` | 读文本 |
| `files.writeText(location, path, text)` | 写文本，原子写 |
| `files.stat(location, path)` | `FileStat \| null` |
| `files.remove(location, path, options?)` | 删除，返回文件是否曾经存在 |
| `files.url(location, path)` | 短时 ticket URL |
| `files.open(location, path, options?)` | 二进制读，返回标准 `Response` |
| `files.save(location, path, data)` | 二进制写，原子写 |
| `files.attach(path)` | 仅桌面：注册绝对目录，返回 `LocationInfo` |
| `files.requestDocuments()` | 仅 Android：弹出目录选择器并持久化授权，返回 `LocationInfo` 或 `null`（取消） |

规则：

- 位置内的路径不能是绝对路径、不能用 `..` 走出去（`FS_FORBIDDEN`）；
- 未知位置报 `NOT_FOUND`，不会悄悄退回沙箱；
- 平台没有的位置不会出现在 `files.locations()` 里，`fs.location()` 以 `NOT_FOUND` 拒绝；
- 集合（Android 的相册/下载）由 MediaStore 写入，落在 `<Pictures|Download>/<应用名>/` 下，
  同名文件是新文件（Android 允许），需要覆盖时先 iles.remove；
- 集合需要 Android 10（API 29）及以上；更早的系统上位置仍会列出，调用返回 `UNSUPPORTED`；
- documents 只在用户授权过目录之后才出现，授权跨重启保留；
- 集合的二进制读写经过一个临时文件中转（平台通道不能流式传输），多一次拷贝，换来
  Range、原子性与取消语义和普通文件一致。
