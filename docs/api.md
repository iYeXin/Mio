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

## 运行环境

壳在注入 bootstrap 时（早于任何应用代码）设置一个全局标记：

```js
window.__MIO__; // { platform: "android" | "windows", apiVersion: "1.0.0", theme: "light" | "dark", app: { id, name, version } }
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

## app

| 方法 | 返回 |
|---|---|
| `app.info()` | `{ id, name, version, title, platform, apiVersion, templateVersion, dev, startedAt, uptimeMs, features, capabilities? }` |
| `app.paths()` | `{ data, app, native, install, temp }`；Windows 另有 `home` / `desktop` / `documents` / `downloads` / `pictures` / `music` / `videos`，Android 有 `external` |
| `app.log(level, message)` | 追加到 `logs/mio.log`（约 1 MB 轮转），返回 `{ path }` |
| `app.consumeBack()` | 告知壳这次返回已由页面处理 |
| `app.quit()` | 退出应用 |

`features` 用于在运行前判断能力：

| 字段 | 含义 |
|---|---|
| `dev` | 页面来自 dev server，没有应用归档（`nativeApi` 因此不可用） |
| `features.native` | `nativeApi` 可用 |
| `features.process` | `processApi` 可用（Windows） |
| `features.window` | 窗口控制可用 |
| `features.notify` | 通知可用（Android，且构建时声明了 `notifications` 能力） |
| `features.media` | 相册/文件选择可用 |
| `features.foreground` | 前台服务可用（Android 且配置声明 `android.foregroundService` 或 `capabilities.foreground`） |
| `features.storage` | 存储权限查询可用（Android，且声明了 `media.read`） |
| `features.tray` | 托盘可用（Windows） |
| `features.share` | 系统分享可用 |

`capabilities` 是构建时写进归档的能力声明（`mio.config.json` 的 `capabilities`）：

- **不写**该字段时它不出现，`features` 报告平台默认能力，行为与旧版本一致；
- **写了**就是权威：声明里没有的能力会在构建时从 APK 清单里裁掉，这里也不再报告可用。
  例如 `capabilities: {}` 会让 `features.notify` 与 `features.storage` 都是 `false`。

## platform

| 方法 | 返回 |
|---|---|
| `platform.info()` | `{ os, osVersion, locale, processors, platform, abi }` |
| `platform.viewport()` | 视口快照 `{ layout, visual, insets, ime, scale }`，逻辑像素；见「视口与键盘」 |
| `platform.display()` | 已弃用，用 `platform.viewport()`；`{ scaleFactor, bounds, workArea?, window? }` |
| `platform.insets()` | 已弃用，用 `viewport().insets`；安全边距 `{ top, right, bottom, left }` |
| `platform.setSystemBars({ statusBar?, navigationBar?, statusBarColor?, statusBarIcons?, navigationBarColor?, navigationBarIcons? })` | Android 系统栏：显示/隐藏、图标明暗、颜色；返回实际生效的状态 |
| `platform.systemBars()` | 当前状态 `{ statusBar: { visible, mode, icons }, navigationBar: {...}, colors }` |
| `platform.keepAwake(enabled)` | 保持屏幕常亮（Android、Windows） |
| `platform.orientation(mode)` | 锁定方向：`auto` / `portrait` / `landscape`（Android） |

## 页面 origin

生产构建的页面从固定的本地地址加载：`http://127.0.0.1:<port>`，端口由应用 id 派生，
同一应用每次启动相同，不同应用不同。因此：

- localStorage / IndexedDB / Cache Storage / Service Worker 在重启和应用更新后保留；
- 页面是 secure context（`isSecureContext === true`），`crypto.subtle` 等 API 可用；
- 页面和桥同源，没有 CORS 与混合内容的额外限制；
- 端口被其它进程占用时启动失败并给出提示，而不是静默换端口（换端口会丢存储）。

`mio dev` 是例外：页面来自 Vite dev server，origin 是开发服务器地址。

## 视口与键盘

Android 16（targetSdk 36）起系统强制 edge-to-edge：窗口就是整块屏幕，页面画到状态栏、刘海
和导航栏下面，应用无法退出这个模式。窗口**不会**因为输入法弹出而改变大小
（`adjustNothing`——否则平台视图每帧重排，键盘动画就会卡），所以页面需要自己知道
"窗口多大、现在能看见多少、被系统盖住多少、键盘多高"。

`platform.viewport()` / `app.viewport` 把四件事**分开**给：

```js
{
  layout: { width: 412, height: 892 },          // 窗口；键盘弹出时不变
  visual: { width: 412, height: 592, top: 0 },  // 可见区域；高度已扣掉键盘
  insets: { top: 24, right: 0, bottom: 16, left: 0 },  // 系统栏与刘海，不含键盘
  ime: { height: 300, visible: true },          // 键盘；收起时 height 为 0
  scale: 2.625                                  // devicePixelRatio
}
```

- `layout` 用来铺背景：整块屏幕都归页面，背景要画到系统栏下面才不出现色块；
- `visual` 用来定内容高度、算滚动区域，键盘弹出时它变小；
- `insets` 只描述系统栏和刘海遮住的量，**不含键盘**；
- `ime` 只描述键盘，收起时为 0。

不再有"高度里已经偷偷扣掉键盘"这种隐式行为，也不需要自己把 `insets` 和键盘高度相减。
`visual.top` 恒为 0：壳不做平移（`adjustNothing`），保留该字段是为了和浏览器的
`visualViewport.offsetTop` 对齐。

桥把这些数字镜像成 `<html>` 上的 CSS 变量（只在真正变化时写，一帧最多写一次）：

| 变量 | 来自 |
|---|---|
| `--mio-layout-width` / `--mio-layout-height` | `layout` |
| `--mio-visual-width` / `--mio-visual-height` | `visual` |
| `--mio-inset-top` / `-right` / `-bottom` / `-left` | `insets` |
| `--mio-ime-height` | `ime.height` |

变量只表达数据，不表达策略：要"键盘把底部元素顶起来"，自己写公式。

### 三种常见布局

**整屏背景**（背景铺到系统栏下，内容各管各的）：

```css
html, body { margin: 0; height: 100%; }
.app-shell { min-height: var(--mio-layout-height, 100dvh); }
```

**内容避开键盘**（列表、表单；键盘出现时容器变矮）：

```css
.screen {
  height: var(--mio-visual-height, 100dvh);
  overflow: auto;
  padding-bottom: max(var(--mio-ime-height, 0px), var(--mio-inset-bottom, 0px));
}
```

**贴底输入区**（安全区用 padding，键盘只做位移——合成器动画，不重排）：

```css
.composer {
  position: fixed;
  right: 0;
  bottom: 0;
  left: 0;
  padding-bottom: var(--mio-inset-bottom, env(safe-area-inset-bottom, 0px));
  transform: translateY(calc(-1 * max(var(--mio-ime-height, 0px) - var(--mio-inset-bottom, 0px), 0px)));
  will-change: transform;
}
```

`padding` / `height` 不要跟着键盘每帧变：那是布局，会重排；只有 `transform` 和 `opacity`
是合成器动画。

在壳里**不要**再混用 `visualViewport`：它的时序和壳上报的不一致。真实浏览器里
（`mio dev` 的预览，或没有视口桥的旧壳），bootstrap 退回到 `visualViewport` 填
`--mio-ime-height` / `--mio-visual-*` / `--mio-layout-*`；安全区在浏览器里读不到，
`--mio-inset-*` 保持未设置，由使用处的 `env()` 兜底。

### 系统栏

`statusBar` / `navigationBar` 控制显示方式：

| 值 | 行为 |
|---|---|
| `visible` | 正常显示 |
| `hidden` | 隐藏；从屏幕边缘划出后保持显示，直到再次设置 |
| `immersive` | 隐藏（沉浸）；划出时短暂显示，随后自动隐藏 |

`statusBarIcons` / `navigationBarIcons`：`light` 表示浅色图标（适合深色背景），`dark` 表示
深色图标（适合浅色背景）。

启动时的默认值来自配置：`android.statusBar` 决定状态栏行为，`window.theme` 决定图标明暗
（深色主题用浅色图标），页面不需要在加载后再补一次。运行时修改：

```ts
await platform.setSystemBars({ statusBar: "immersive" });
```

查询当前状态，以及监听用户把隐藏的状态栏划出来：

```ts
const bars = await platform.systemBars();
// { statusBar: { visible: true, mode: "visible", icons: "dark" },
//   navigationBar: { ... }, colors: false }

platform.onSystemBars((state) => {
  // 用户划出/收回隐藏的系统栏时触发
  console.log(state.statusBar.visible, state.statusBar.mode);
});
```

`mode` 是当前行为：显示时是 `visible`，隐藏时是 `hidden` 或 `immersive`。`setSystemBars`
返回的也是同一份状态，可以直接当查询用。

**颜色**：`statusBarColor` / `navigationBarColor` 只在 Android 14 及更早生效；Android 15+
强制 edge-to-edge，颜色被系统忽略（`colors: false`），状态栏区域显示的是页面自己的背景。

**图标**：暗色主题下让图标变浅，不依赖系统主题时用 `__MIO__.theme`：

```ts
const dark =
  window.__MIO__?.theme === "dark" ||
  window.matchMedia("(prefers-color-scheme: dark)").matches;
await platform.setSystemBars({
  statusBarIcons: dark ? "light" : "dark",
  navigationBarIcons: dark ? "light" : "dark",
});
```

主题在应用内切换时，用应用自己的主题状态调用同一段，并在切换后重新调用一次；需要跟随系统
主题时监听：

```ts
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", syncBars);
```

`window.theme` 固定为 `dark` / `light` 时，Android 12+ 会切换应用夜间模式，页面里的
`prefers-color-scheme` 与开屏图一致；Android 11 及更早没有按应用切换夜间模式的系统接口，
壳只负责开屏图和状态栏图标，页面要一致时读 `__MIO__.theme`。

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

## dialog

系统文件选择器。

| 方法 | 说明 |
|---|---|
| `dialog.openFile(extensions?)` | 选择文件，复制进沙箱，返回沙箱相对路径或 `null` |
| `dialog.openFiles(extensions?)` | 多选，返回路径数组（取消时为空） |
| `dialog.openDirectory()` | 选择目录（桌面端），返回绝对路径或 `null` |
| `dialog.saveFile(suggestedName?)` | 选择保存位置（桌面端），返回绝对路径或 `null` |
| `dialog.saveBytes(suggestedName, data, { mimeType? })` | 选择保存位置并**立即写入**，返回 `true` / `false`（取消） |

平台差异：

- **Android 没有"可写路径"**：Storage Access Framework 只给 URI，必须当场写入。所以
  Android 上 `saveFile` 抛 `UNSUPPORTED`，`saveBytes` 才是可用的保存方式；
- `saveBytes` 的字节经桥以 base64 传输，**上限 32 MB**，适合文档和图片。大文件先
  `fs.save` 进沙箱，再用 `share.file` 交给系统；
- **Android 没有可用的目录句柄**：`openDirectory` 返回的是 `content://` 树 URI，任何
  `fs.*` 都读不了，所以它在 Android 上抛 `UNSUPPORTED`；需要目录内容就逐个 `openFiles`；
- 所有对话框失败（含平台实现缺失）都抛 `DIALOG_FAILED`，不再泄漏底层异常。

`openFile` / `openFiles` 返回的路径自动获得 `fs` 读写授权；`saveBytes` 桌面端写入的
文件同样会获得授权。

## tray（Windows）

| 方法 | 说明 |
|---|---|
| `tray.set({ icon?, tooltip?, menu? })` | 设置托盘图标、提示与菜单；`icon` 是沙箱内的 PNG |
| `tray.remove()` | 移除托盘 |
| `tray.onClick(handler)` | `{ button: "left" \| "right" }` |
| `tray.onMenu(handler)` | `{ id, label }` |

## share

| 方法 | 说明 |
|---|---|
| `share.text({ text, subject? })` | 分享文本 |
| `share.file({ path, mimeType?, subject? })` | 分享沙箱文件 |

Android 走 `Intent.ACTION_SEND`，Windows 走系统分享面板。

## clipboard

| 方法 | 说明 |
|---|---|
| `clipboard.readText()` | 读文本或 `null` |
| `clipboard.writeText(text)` | 写文本 |

## shell

| 方法 | 说明 |
|---|---|
| `shell.openExternal(url)` | 只允许 http/https/mailto |
| `shell.openPath(path)` | 用默认程序打开沙箱文件（Windows、Android） |
| `shell.reveal(path)` | 在资源管理器中定位文件/目录（Windows） |

## http

`http` 由壳执行，不受 WebView 的同源策略与 CORS 限制。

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
| `http.respond(id, { status?, headers?, body?, bodyFile? })` | 回应一次请求 |
| `http.onRequest(handler)` | 订阅并自动回应，返回取消函数 |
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
await http.onRequest(async (request) => {
  if (request.path === "/health") {
    return { status: 200, headers: { "content-type": "text/plain" }, body: "ok" };
  }
  return { status: 404 };
});
```

请求事件数据：`{ id, method, path, query, headers, remote, body: Uint8Array }`。60 秒内
不回应返回 504；请求体超过 `maxBodyBytes`（默认 16 MB）返回 413。

## notify

| 方法 | 说明 |
|---|---|
| `notify.send({ title, body?, id? })` | 系统通知（Android）；Android 13+ 首次调用请求权限，立即返回 `{ id, requested? }` |
| `notify.progress({ id?, title?, text?, progress, max? })` | 常驻进度通知，同样返回 `{ id, requested? }` |
| `notify.cancel(id)` | 取消通知 |

`requested: true` 表示这条通知要等用户在系统弹窗里授权后才会出现。用户拒绝时不会
再有返回值可拿，改为推送事件：

```ts
notify.onDenied(({ id }) => console.warn("通知被拒绝", id));
```

| 事件 | 数据 |
|---|---|
| `notify.denied` | `{ id }` |

## media

| 方法 | 说明 |
|---|---|
| `media.pickImage()` | 打开系统相册（Windows 上是文件选择器），复制到沙箱 `media/`，返回 `{ path, name, mime, size }` 或 `null` |
| `media.pickImages({ max? })` | 多选；Android 13+ 走系统 Photo Picker，取消时返回空数组 |
| `media.saveImage({ path, album? })` | 把沙箱图片写入系统相册 `Pictures/<album>`（默认 `Mio`），返回 `{ uri, name, album, path? }` |

`pickImage` 返回的 `path` 相对沙箱，可直接交给 `fs.blob` / `fs.stream` / `fs.url`。
`saveImage` 在 Android 10+ 不需要存储权限。

## permissions

运行时权限的统一入口。名称与 `mio.config.json` 的 `capabilities` 一致，页面不需要知道
Android 哪个版本拆分过哪个权限。

| 名称 | 对应权限 |
|---|---|
| `notifications` | `POST_NOTIFICATIONS`（Android 13+；更低版本视为已授予） |
| `media.images` | `READ_MEDIA_IMAGES`（13+）/ `READ_EXTERNAL_STORAGE`（≤12） |
| `media.video` | `READ_MEDIA_VIDEO`（13+）/ `READ_EXTERNAL_STORAGE`（≤12） |
| `media.save` | `WRITE_EXTERNAL_STORAGE`（≤28）；29+ 不需要权限 |

| 方法 | 返回 |
|---|---|
| `permissions.status(name?)` | 单个 `PermissionState`；不传名字时返回 `{ notifications, "media.images", … }` |
| `permissions.request(name)` | 弹过系统对话框之后的 `PermissionState` |
| `permissions.openSettings()` | 打开本应用的系统设置页 |

`PermissionState`：

| 值 | 含义 |
|---|---|
| `granted` | 已授予 |
| `denied` | 被拒绝，还可以再次询问 |
| `permanentlyDenied` | 用户选了"不再询问"，只能去设置页改；`status` 分辨不出来，只有 `request` 能 |
| `notApplicable` | 这个应用没声明该能力（权限在构建时被裁掉），或平台没有运行时权限 |

```ts
const state = await permissions.status("notifications");
if (state === "denied") {
  const after = await permissions.request("notifications");
  if (after === "permanentlyDenied") await permissions.openSettings();
}
```

拒绝是正常结果，不抛错；只有未知名称（`BAD_REQUEST`）或通道异常（`PERMISSION_FAILED`）才
会拒绝。声明了 `capabilities` 的应用，未声明的权限直接返回 `notApplicable`，不会弹出一个
注定失败的对话框。

## storage

| 方法 | 返回 |
|---|---|
| `storage.status(type?)` | `{ granted, scoped }`，`type` 为 `"images"`（默认）或 `"video"` |
| `storage.request({ type?: "images" \| "video" })` | 申请相册读取权限，返回同样的状态 |

Android 13+ 使用 `READ_MEDIA_IMAGES` / `READ_MEDIA_VIDEO`，更老的系统使用
`READ_EXTERNAL_STORAGE`。`scoped=true` 表示分区存储：直接写共享目录不可用，改用
`media.saveImage`。

## foreground

Android 前台服务：带常驻通知，让进程在后台继续存活。需要先在配置里声明：

```json
{ "android": { "foregroundService": true } }
```

| 方法 | 说明 |
|---|---|
| `foreground.start({ title?, text? })` | 启动服务并显示常驻通知 |
| `foreground.stop()` | 停止服务 |
| `foreground.info()` | `{ supported, declared, running }` |

未声明时 `start` 返回 `FORBIDDEN`；非 Android 平台返回 `UNSUPPORTED`。服务类型为
`dataSync`，Android 14+ 需要 `FOREGROUND_SERVICE_DATA_SYNC`（模板已包含）。

## nativeApi

进程内加载自己的动态库，两种用法：

1. **只调函数**：`nativeApi.call()`，用固定的标量签名调用导出函数；
2. **跑主入口**：`nativeApi.start()` 调用可选的 `mio_start`，库通过回调向页面推标量事件。

```ts
import { nativeApi } from "@iyexin/mio-api";

const lib = await nativeApi.load("demo");
const sum = await nativeApi.call(lib.handle, "mio_add", "i32(i32,i32)", [2, 3]);

await nativeApi.onEvent(({ handle, event, a, b, c }) => {
  console.log(handle, event, a, b, c);
});
const started = await nativeApi.start(lib.handle, '{"level":"info"}');
```

| 方法 | 返回 |
|---|---|
| `nativeApi.load(name)` | `{ handle, name, abi, path, file, entry, started }` |
| `nativeApi.start(handle, config?)` | `{ handle, code, running }` |
| `nativeApi.stop(handle)` | `{ handle, stopped, reason?, timedOut? }` |
| `nativeApi.call(handle, symbol, signature, args?)` | 标量结果或 `null` |
| `nativeApi.emit(handle, event, a?, b?, c?)` | `void` |
| `nativeApi.list()` | 已加载的库 |

### 库的落点

库放在应用内容的 `native/<abi>/<name>.so`（Android）或 `native/<abi>/<name>.dll`
（Windows），`<abi>` 是 `arm64`、`x64`、`arm`、`x86` 之一。首次 `load` 时解压到应用
数据目录再加载；同一进程内重复 `load` 返回同一个 handle。

可运行的示例见
[examples/native-demo](https://github.com/iYeXin/Mio/tree/main/examples/native-demo)。

### 支持的签名

参数类型 `i32`、`i64`、`f64`、`str`，返回类型 `void`、`i32`、`i64`、`f64`。参数形状
共 13 种（`str` 只能在首位）：

```text
()
(i32)          (i32,i32)        (i32,i32,i32)
(i64)          (i64,i64)
(f64)          (f64,f64)
(str)          (str,i32)        (str,i32,i32)
(i32,f64)      (i32,f64,f64)
```

每种形状支持 4 种返回类型，例如 `i32(i32,i32)`、`f64(f64,f64)`、`void(str)`。其它签名
返回 `NATIVE_BAD_SIGNATURE`。

`str` 参数由壳分配、调用后释放，库不得保留该指针。指针、结构体和缓冲区出参不在支持
范围内；这类数据用文件或 `http` 传输。

### 主入口与事件

```c
typedef void (*mio_sink_fn)(int32_t event, int64_t a, int64_t b, double c);
int32_t mio_start(mio_sink_fn sink, const char* config);
```

- `mio_start` 在独立 isolate 中调用，阻塞不会冻结界面；5 秒内返回则得到 `code`，
  否则返回 `running: true` 并继续运行；
- `config` 是 UTF-8 只读字符串，只在调用期间有效；
- 库可以在任意线程调用 `sink`，参数只有标量；
- 同一线程内事件保序，跨线程不保证；
- `nativeApi.stop()` 调用可选的 `void mio_stop(void)`；应用退出时壳也会对已启动的库
  做一次有界的 `mio_stop`（每个 1 秒）；
- 反方向用 `nativeApi.emit()`，走可选的 `mio_event` 导出。

```c
void mio_event(int32_t event, int64_t a, int64_t b, double c);
```

## processApi（Windows）

启动外部可执行文件并读写 stdio。除 Windows 外返回 `UNSUPPORTED`。

```ts
import { processApi } from "@iyexin/mio-api";

const child = await processApi.spawn({ path: "sidecar/helper.exe", args: ["--port", "0"] });
await processApi.write(child.id, new TextEncoder().encode("ping\n"));
await processApi.closeStdin(child.id);

await processApi.onStdout(({ id, bytes }) => {
  if (id === child.id) console.log(new TextDecoder().decode(bytes));
});
await processApi.onExit(({ id, code }) => console.log(id, "exited", code));
```

| 方法 | 返回 |
|---|---|
| `processApi.spawn({ path, args?, cwd?, env? })` | `{ id, pid, executable, cwd }` |
| `processApi.write(id, data)` | `void`，`data` 可为 `Uint8Array` / `ArrayBuffer` / 字符串 |
| `processApi.closeStdin(id)` | `void` |
| `processApi.kill(id, signal?)` | `{ id, pid, killed }`，`signal` 为 `"term"` 或 `"kill"` |
| `processApi.list()` | `{ id, pid, executable }[]` |
| `processApi.exec({ command?, path?, args?, cwd?, env?, stdin?, timeoutMs?, maxOutputBytes? })` | `{ code, pid, stdout, stderr, durationMs, truncated }` |
| `processApi.pid()` | `{ pid }` |
| `processApi.env(names?)` | `{ env }` |
| `processApi.args()` | `{ args }` |

`exec` 的两种模式：

```ts
// 系统命令，走 cmd.exe /c
await processApi.exec({ command: "dir /b", cwd: "downloads" });

// 沙箱里的可执行文件，直接启动
await processApi.exec({ path: "sidecar/tool.exe", args: ["--json"], stdin: "\n" });
```

输出各截断到 `maxOutputBytes`（默认 1 MB），`truncated` 标记是否截断。

约定：

- 可执行文件只能位于安装目录（exe 旁）或应用数据目录 `app/`；相对路径先按安装目录
  解析，再按数据目录解析；
- 路径校验前解析 symlink，逃逸返回 `PROCESS_FORBIDDEN`；
- 不经过 shell，`args` 以数组传给 `CreateProcess`；
- `cwd` 默认是可执行文件所在目录，同样必须在允许目录内；
- `env` 与父进程环境合并；
- stdout/stderr 以 base64 分块推送，单块 ≤ 16 KB，块边界没有语义；
- 并发上限 32 个侧车进程；
- `write` 排队写入，不阻塞 RPC；
- `kill` 先发 SIGTERM，5 秒未退出再发 SIGKILL（Windows 上都是 `TerminateProcess`）；
- 关闭窗口或 `app.quit()` 会先结束所有侧车；进程被强杀时可能残留，孙进程不跟踪；
- 侧车与主进程同用户权限，应用代码必须是可信代码。

事件：

| 事件 | 数据 |
|---|---|
| `process.stdout` / `process.stderr` | `{ id, pid, bytes }`（`processApi.onStdout` 已解码） |
| `process.exit` | `{ id, pid, code, signal, executable }` |
| `process.error` | `{ id, pid, stream, message }` |

## windowApi（Windows）

| 方法 | 说明 |
|---|---|
| `windowApi.state()` | `{ supported, x, y, width, height, isMaximized, isFullScreen }` |
| `windowApi.setTitle(title)` | 设置窗口标题 |
| `windowApi.minimize()` | 最小化 |
| `windowApi.maximize()` | 最大化 |
| `windowApi.restore()` | 还原 |
| `windowApi.close()` | 关闭窗口 |
| `windowApi.center()` | 居中 |
| `windowApi.moveTo(x, y)` | 移动窗口 |
| `windowApi.setSize(width, height)` | 设置尺寸 |
| `windowApi.setFullScreen(bool)` | 全屏切换 |
| `windowApi.setAlwaysOnTop(bool)` | 置顶 |
| `windowApi.setDecorations(bool)` | 去掉/恢复标题栏，配合 `startDragging()` 自绘 |
| `windowApi.startDragging()` | 开始原生拖动 |
| `windowApi.setResizable(bool)` | 是否允许缩放 |
| `windowApi.setMinimumSize(width, height)` | 最小尺寸 |
| `windowApi.setVisible(bool)` | 显示/隐藏 |
| `windowApi.setMenuBarVisible(bool)` | 原生菜单栏显隐 |
| `windowApi.setHasShadow(bool)` | DWM 阴影；无边框窗口下带小圆角 |
| `windowApi.focus()` | 聚焦 |
| `windowApi.blur()` | 失焦 |
| `windowApi.fitToWorkArea({ margin? })` | 缩进可用桌面区域 |
| `windowApi.onState(handler)` | 移动/缩放/最大化后推送 `window.state` |

Android 上 `windowApi` 返回 `supported: false`，动作调用抛 `UNSUPPORTED`。

## 返回键

Android 的返回键由应用决定，顺序是：

1. 壳发 `app.backPressed`（带 `canGoBack`），页面在 400 ms 内调用 `app.consumeBack()`
   表示已处理，壳不再做任何事；
2. 未处理时，如果当前地址不是应用入口，壳在 WebView 历史里后退；
3. 两者都不成立，壳退出应用。

框架不弹“再按一次退出”这样的提示；需要的话应用自己实现：

```ts
Mio.on("app.backPressed", () => {
  if (closeDialog()) void app.consumeBack();
});
```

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
{ "requires": { "apiVersion": "1.0.0" } }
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
