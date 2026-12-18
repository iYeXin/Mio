# Mio API

`@iyexin/mio-api` 是 Web 侧的类型封装：所有调用返回 Promise，事件用 `Mio.on` 订阅。

```ts
import { Mio, app, fs } from "@iyexin/mio-api";

await Mio.ready;
const info = await app.info();
await fs.writeText("notes/hello.txt", "hello");
console.log(await fs.readText("notes/hello.txt"));

const unsubscribe = await Mio.on("app.lifecycle", (event) => {
  console.log(event);
});
```

## 目录

| 页面 | 内容 |
|---|---|
| [应用与系统集成](api/app.md) | `app`、返回键、`dialog`、`clipboard`、`shell`、`share` |
| [文件与存储](api/files.md) | `fs`（沙箱）、`files`（下载 / 相册 / 授权目录）、二进制传输 |
| [平台与视口](api/platform.md) | `platform`、视口与输入法、系统栏 |
| [Android 能力](api/android.md) | `notify`、`media`、`permissions`、`storage`、`foreground` |
| [桌面（Windows）](api/desktop.md) | `tray`、`windowApi`、`processApi` |
| [HTTP](api/http.md) | `http` 请求、下载、上传、本地服务 |
| [TCP](api/tcp.md) | 原始 TCP 连接、数据通道、流控与关闭语义 |
| [原生库](api/native.md) | `nativeApi` |

## 运行环境

壳在注入 bootstrap 时（早于任何应用代码）设置一个全局标记：

```js
window.__MIO__; // { platform: "android" | "windows", apiVersion: "2.1.0", theme: "light" | "dark", app: { id, name, version } }
```

`theme` 是 `window.theme` 解析后的启动主题（`system` 已按当时的系统亮度解析成
`light` / `dark`）。它早于应用代码可用，页面可以在第一次渲染前就套用与开屏图一致的配色；
之后系统主题变化时以 `prefers-color-scheme` 为准。

它只表示「页面运行在 Mio 里」，不带连接状态——在普通浏览器里为 `undefined`。
用途：

- `@iyexin/mio-api` 用它判断是否初始化：不在 Mio 里时所有调用立刻以
  `MIO_UNAVAILABLE` 拒绝，而不是等十秒超时；可用 `isMio()` / `environment()` 提前判断：

  ```ts
  import { isMio, environment } from "@iyexin/mio-api";
  if (isMio() && environment()?.platform === "android") {
    // Android 专属逻辑
  }
  ```

- 应用代码做平台特异分支时看 `__MIO__.platform`，不用去猜 `navigator.userAgent`；
- 需要「只有在 Mio 里才挂载原生对接层」时，用 `isMio()` 包一层即可，web 预览保持可用。

## 页面 origin

生产构建的页面从固定的本地地址加载：`http://127.0.0.1:<port>`，端口由应用 id 派生，
同一应用每次启动相同，不同应用不同。因此：

- localStorage / IndexedDB / Cache Storage / Service Worker 在重启和应用更新后保留；
- 页面是 secure context（`isSecureContext === true`），`crypto.subtle` 等 API 可用；
- 页面和桥同源，没有 CORS 与混合内容的额外限制；
- 端口被其它进程占用时启动失败并给出提示，而不是静默换端口（换端口会丢存储）。

`mio dev` 是例外：页面来自 Vite dev server，origin 是开发服务器地址。

## 调用与事件

RPC 默认**没有截止时间**：文件选择器、分享面板、`process.exec` 这类调用以实际完成为准。
连接断了由心跳检测（约 4 秒无响应即关闭），所有挂起的请求以 `MIO_DISCONNECTED` 拒绝。
需要上限时传 `{ timeoutMs }`（毫秒），`0` 等价于不设上限。

| 成员 | 说明 |
|---|---|
| `Mio.ready` | 等待 WebSocket 连接与握手完成 |
| `Mio.state` | `connecting` / `open` / `closed` |
| `Mio.invoke<T>(method, params?)` | 调用任意方法 |
| `Mio.on(name, handler)` | 订阅事件，返回取消函数 |
| `Mio.once(name, handler)` | 只订阅一次 |
| `Mio.off(name, handler)` | 取消订阅 |

## 事件

| 事件 | 数据 |
|---|---|
| `bridge.state` | `{ state: "connecting" \| "open" \| "closed" }` |
| `app.lifecycle` | `{ state: "resumed" \| "inactive" \| "paused" \| "detached" \| ... }` |
| `app.viewport` | `{ width, height, insets, ime, scale }`，视口真正变化时才发 |
| `app.systemBars` | `{ statusBar: { visible, mode, icons }, navigationBar: {...}, colors }`，用户划出/收回系统栏时触发 |
| `app.backPressed` | `{ canGoBack }` |
| `http.request` | `{ id, method, path, query, headers, remote, bodyBase64 }` |
| `http.progress` | `{ id, direction, received, total, ratio }`，约 120 ms 节流 |
| `window.state` | `{ x, y, width, height, isMaximized, isFullScreen }`（Windows） |
| `tray.click` | `{ button: "left" \| "right" }`（Windows） |
| `tray.menu` | `{ id, label }`（Windows） |
| `process.stdout` / `process.stderr` | `{ id, pid, data }`（base64 分块） |
| `process.exit` | `{ id, pid, code, signal, executable }` |
| `process.error` | `{ id, pid, stream, message }` |
| `native.loaded` | `{ handle, name, abi, path, file, entry, started }` |
| `native.event` | `{ handle, event, a, b, c }` |

事件消息格式：

```json
{ "jsonrpc": "2.0", "method": "event", "params": { "name": "app.lifecycle", "data": { "state": "paused" } } }
```

`Mio.on` 按事件名推导 handler 参数类型；常用的几个还有解包后的便捷入口：

| 便捷入口 | 等价事件 | 参数 |
|---|---|---|
| `Mio.onState(handler)` | `bridge.state` | `state: "connecting" \| "open" \| "closed"` |
| `app.onLifecycle(handler)` | `app.lifecycle` | `state: string` |
| `app.onBack(handler)` | `app.backPressed` | `{ canGoBack }`；返回 `true` 表示页面已处理，壳不会再走历史 |
| `processApi.onError(handler)` | `process.error` | `{ id, pid, stream, message }` |

`app.onBack` 的 handler 要在 400 ms 内给出答案（壳的等待窗口），所以只做同步判断；要异步
处理就先自己 `consumeBack()`。

## 错误

Promise 以 `MioError` 拒绝，带 `code`、`message`、`data`。`code` 是稳定的符号码，
应用应按它分支；`rpcCode` 是 JSON-RPC 的整数码。

| code | 含义 |
|---|---|
| `METHOD_NOT_FOUND` | 未知方法 |
| `BAD_REQUEST` | 参数缺失或类型错误 |
| `UNSUPPORTED` | 当前平台不支持 |
| `FS_FORBIDDEN` | 路径越界或未授权 |
| `FS_NOT_FOUND` | 文件/目录不存在 |
| `FS_ERROR` | blob 传输失败（`data.status` 是 HTTP 状态码） |
| `PROCESS_FORBIDDEN` | 可执行文件或 cwd 位于允许目录之外 |
| `PROCESS_NOT_FOUND` | 可执行文件/目录不存在，或 id 已失效 |
| `PROCESS_START_FAILED` | 系统拒绝启动 |
| `PROCESS_STDIN_CLOSED` | stdin 已关闭 |
| `PROCESS_WRITE_FAILED` | 写 stdin 失败 |
| `PROCESS_LIMIT` | 并发侧车超过 32 |
| `PROCESS_TIMEOUT` | `processApi.exec` 超时（默认 30 秒，最大 300 秒） |
| `NATIVE_NOT_FOUND` | 内容里没有这个库 |
| `NATIVE_UNAVAILABLE` | 平台不支持，或 dev 模式没有归档 |
| `NATIVE_INVALID` | 不是动态库，或 ABI 不符 |
| `NATIVE_LOAD_FAILED` | 系统加载失败 |
| `NATIVE_SYMBOL_NOT_FOUND` | 库没有导出该符号 |
| `NATIVE_BAD_SIGNATURE` | 签名不支持，或参数类型/个数不符 |
| `NATIVE_NO_ENTRY` | 没有导出 `mio_start` |
| `NATIVE_ALREADY_STARTED` | 重复 `start()` |
| `NATIVE_NO_EVENT_HANDLER` | 没有导出 `mio_event` |
| `NATIVE_NOT_LOADED` | handle 不存在 |
| `NATIVE_CALL_FAILED` | 原生调用抛出未分类错误 |
| `NATIVE_START_FAILED` | `mio_start` 抛错 |
| `NATIVE_WORKER_LOST` | worker isolate 退出 |
| `WINDOW_ERROR` | 窗口操作失败 |
| `SHELL_ERROR` | 打开 URL / 文件 / 资源管理器失败 |
| `HTTP_BAD_URL` | 只允许 http/https |
| `HTTP_ERROR` | 请求失败（DNS、连接、写文件等） |
| `HTTP_TIMEOUT` | 请求超时 |
| `HTTP_RESPONSE_TOO_LARGE` | 响应超过 `http.request` 上限（32 MB），改用 `download` |
| `HTTP_BIND_FAILED` | 端口被占用或地址不可用 |
| `HTTP_NO_PENDING_REQUEST` | `http.respond` 的 id 不存在或已回应 |
| `HTTP_INCOMPLETE` | 传输提前结束，与 `Content-Length` 不符 |
| `HTTP_RANGE_UNSUPPORTED` | 续传请求未被服务器接受 |
| `HTTP_TLS_ERROR` | TLS 握手或证书校验失败 |
| `NOTIFY_FAILED` | 通知发送失败 |
| `MEDIA_FAILED` | 选择图片失败 |
| `SAVE_FAILED` | 写入相册失败 |
| `DIALOG_FAILED` | 系统文件选择器打开或返回失败 |
| `STORAGE_DENIED` | 没有写入共享存储的权限 |
| `STORAGE_ERROR` | 存储权限查询/申请失败 |
| `PERMISSION_FAILED` | 权限查询/申请/打开设置页失败 |
| `FOREGROUND_FAILED` | 前台服务启动/停止失败 |
| `TRAY_ICON_MISSING` | 托盘图标不存在 |
| `SHARE_FAILED` | 分享失败 |
| `SHARE_FILE_MISSING` | 要分享的文件不存在 |
| `FORBIDDEN` | 配置未声明该能力 |
| `MIO_TIMEOUT` | 调用超时（30 秒） |
| `MIO_ABORTED` | 调用被 `AbortSignal` 取消 |
| `MIO_DISCONNECTED` | WebSocket 断开 |

## 版本兼容

`mio-manifest.json` 声明所需的 API 版本，构建时自动写入：

```json
{ "requires": { "apiVersion": "2.1.0" } }
```

Shell 启动时校验：主版本必须相同，运行时版本必须 ≥ 要求版本。不满足时显示错误页。

## 边界

- 文本走 JSON-RPC，二进制走 blob 端点；
- 窗口尺寸和位置用逻辑像素，物理像素 = 逻辑值 × `platform.viewport().scale`；
- `fs` 不跟随 symlink，不提供 watch；
- blob 端点只绑定 `127.0.0.1`；
- 桥的 token 只经启动握手（`/__mio__/open` → cookie）下发：origin 端口由应用 id
  推导，可被同机其他进程猜到，token 猜不到；没有 cookie 的浏览器直接打开
  `http://127.0.0.1:<端口>/` 只会得到页面，`window.Mio` 不会出现；
- `processApi` 只支持 Windows；
- `nativeApi` 只支持标量调用与标量事件，加载后不能卸载，原生段错误会结束整个应用；
- `nativeApi` 只在 `mio build` 的产物里可用，dev 模式没有应用归档。
