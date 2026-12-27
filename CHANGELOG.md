# Changelog

本文件记录 Mio 的对外变更。版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)；
`MIO_API_VERSION`（桥契约）与 CLI 版本分开演进，见 [docs/release.md](docs/release.md)。

## 3.0.1 — 2026-12-27

- **修复 `PipSession.stop()` 没有真正退出 PiP**：之前先中止帧通道，壳收到通道 reset
  后清理了会话，后面的 `pip.stop` 直接返回，系统 PiP 窗口仍留在屏幕上。现在会先请求
  Activity 回到前台、退出 PiP，再释放帧通道。Android 17 AVD 上验证窗口实际退出，
  页面后续逻辑继续执行。
- **补齐 WebView 麦克风所需权限**：模板现在声明、`capabilities.microphone` 保留并写入
  `MODIFY_AUDIO_SETTINGS`。缺少它时 Android WebView 的
  `getUserMedia({ audio: true })` 会报 `NotReadableError: Could not start audio source`；
  补齐后 AVD 返回 `live` 音频轨道。桥契约保持 3.0.0。

## 3.0.0 — 2026-12-27

- **权限系统增强与麦克风权限**：新增 `capabilities.microphone`（构建时保留/裁剪
  `RECORD_AUDIO`）和 `permissions.*("microphone")` 运行时申请；APK 清单同步加入
  `READ_MEDIA_VISUAL_USER_SELECTED`，`permissions.status` 在 Android 14+ 部分相册
  授权时返回新状态 `limited`。`permanentlyDenied` 结果会被记住，页面刷新/重启后
  `status` 也能识别并避免重复弹窗；原生层校验实际清单声明，未知平台状态改为
  `PERMISSION_FAILED`，请求队列在 Activity 销毁或弹窗调用失败时不再永久挂起。
  **注意**：现有权限仍通过统一的 Android 原生队列处理，没有整体替换为
  `permission_handler`（其 13.x 的 `photos`/`videos` 在 Android 12 及以下需要额外的
  `storage` 分支，`storage` 又同时请求读写权限，无法保持 Mio 已有的版本映射与裁剪语义）。
- **新增 PiP API（Android）**：`pip.supported/info/start/stop/onState`。PiP 窗口由
  `simple_pip_mode` 插件管理，内容不取自 WebView：页面通过统一二进制数据通道发送
  固定尺寸 RGBA 帧（支持 Canvas、Video、`canvas.captureStream()` 媒体流自动采样，
  也支持手动 `writeFrame`），Android Flutter 根用 `RawImage` 渲染并覆盖 WebView。
  Windows 暂不支持，会明确返回 `PIP_UNSUPPORTED`。
- **PiP 交互与控制增强**：`pip.start` 支持系统操作按钮预设（`media` / `mediaOnlyPause`
  / `mediaLive` / `mediaWithSeek10`）与播放状态；新增 `pip.update`、`session.update`
  （运行中更新比例、无缝缩放、按钮布局与播放/暂停图标）、`pip.onAction` 系统按钮
  回调、`pip.onError` 帧错误事件与自动采样泵 `onError`。Android 12+ 的比例/布局更新
  实时生效，低版本在下一次进入时生效。
- **新增 BLE API（flutter_blue_plus 2.3.17）**：`ble.supported/info/startScan/stopScan/
  devices/connected/connect/disconnect/discover/read/write/setNotify/requestMtu/
  readRssi`，以及 `ble.adapterState/scanResult/scanState/connection/value/error`
  事件。支持 Android 与 Windows（WinRT），GATT 值以 `Uint8Array` 读写，支持
  通知/指示、重复 UUID 的 `instanceId` 消歧、MTU 与 RSSI。新增
  `capabilities.bluetooth`（模板清单带 Android 12+ 与旧版 BLE 权限，声明能力集时自动
  保留/裁剪）。**注意**：flutter_blue_plus 2.x 对营利性使用要求商业许可，
  `ble.connect` 强制显式传入 `license: "nonprofit" | "commercial"`。
- **完善 Android 前台服务**：`capabilities.foreground.type` 从配置一路写进 APK 清单的
  `<service android:foregroundServiceType>` 位掩码与 `startForeground` 类型参数；
  支持 dataSync/mediaPlayback 等类型，修复只加权限但清单仍固定 dataSync 的问题。
  服务改为 `START_NOT_STICKY`，补充 Android 15+ `onTimeout` 自停、通知类别/立即显示，
  并在非 Android 上先返回 `UNSUPPORTED` 再检查配置声明。
- **统一二进制数据面（桥契约 3.0.0）**：控制面继续使用 JSON-RPC over WebSocket，新增
  独立的多路复用二进制 WebSocket lane（`interactive` / `bulk`）。每条逻辑通道是有序
  字节流，使用 `MIO1` 16 字节帧头；credit、ready、reset、done 仍在控制 WebSocket 上，
  避免被暂停的数据连接阻塞。接收方在消费者真正处理完一块后才归还窗口。
- **进程 stdio 迁移**：`processApi.spawn` 现在返回 `ProcessHandle`，提供标准
  `ReadableStream` 的 `stdout` / `stderr`、带 credit 背压的 `stdin` 和 `exited`。
  移除了 `process.write` / `process.closeStdin` / `onStdout` / `onStderr` 及
  `process.stdout` / `process.stderr` 的 base64 事件。
- **HTTP 服务正文迁移**：`http.serve` 的每个请求体、响应体都走二进制通道；
  `http.respond` 支持字符串、字节缓冲、Blob、ReadableStream 和异步可迭代体，
  新增 `http.onRequestStream` 以流式消费请求体；旧的 `bodyBase64` 事件移除。
- **文件正文迁移**：沙箱 `fs.readText` / `writeText` / `appendText` 改为
  `fs.openReadChannel` / `fs.openWriteChannel` 的流式封装；随机范围读、原子写和消费者
  背压不再经过控制 WebSocket。DOM 直接使用的 `fs.url` / blob HTTP 边缘继续保留。
- 新增 `app.info().features.dataPlane`、`window.Mio.channels`；增加二进制帧、双向 credit、
  取消、lane 断开重置的 Dart/JS 测试与 `http.serve` 双工集成测试。
- 本次为破坏性桥变更：CLI/包版本与 API 契约一起提升到 `3.0.0`；旧壳不再与新 SDK
  混用，模板需随新版本一起重建、发布。

## 2.1.0 — 2026-12-18

- **新增 `tcp` 命名空间（桥契约 2.1.0）**：页面直接控制原始 TCP 连接。控制调用
  （`tcp.connect` / `close` / `pause` / `resume` / `finish` / `setOption` / `list` /
  `info`）走 JSON-RPC；**字节不走**——每条连接有自己的 WebSocket 二进制通道，不经过
  JSON 或 base64。两个方向都有有界背压：壳 → 页面用页面回执的窗口（`windowBytes`，
  默认 256 KB）在页面处理慢时暂停 TCP 套接字，页面 → 壳在套接字写缓冲积压时暂停
  WebSocket 读取（页面可用 `conn.bufferedAmount` 节流）；`finish()` 支持半关闭（发 FIN
  后继续接收），`destroy()` 立即关闭；连接默认关闭 Nagle，可选本地绑定、连接超时与
  空闲超时。新应用需要桥契约 2.1.0（壳由 `requires.apiVersion` 检查）。
- `app.info().features` 新增 `tcp` 字段。

## 2.0.0 — 2026-12-05

- **新增 `files` 命名空间（2.0）**：用"位置（location）"表达沙箱之外的文件，而不是裸路径。
  `sandbox` / `downloads` / `pictures` / `documents` 在 Windows 上是已知文件夹（OneDrive
  重定向也能解析），在 Android 上沙箱之外走 MediaStore；`files.attach(path)` 仅桌面可用，
  把任意绝对目录注册成位置，Android 上抛 `UNSUPPORTED`——平台差异是显式的。位置内路径不能
  `..` 出去，未知位置报 `NOT_FOUND`；`fs.location(name)` 返回绑定的 `FileLocation`。
  Android 的 `downloads` / `pictures` 走 MediaStore（API 29+），落在
  `<Pictures|Download>/<应用名>/` 下、不需要任何存储权限；集合的二进制读写经过一个临时文件
  中转（平台通道不能流式传输），保留 Range 与原子写语义；
- **SAF 授权目录 `documents`（Android）**：`files.requestDocuments()` 弹出目录选择器，
  用 `takePersistableUriPermission` 持久化授权，重启后位置自动恢复；读写删都走
  `DocumentsContract`；
- **RPC 默认不再有 30 秒截止时间**：文件选择器、目录选择、分享面板、权限对话框、
  `process.exec` 和大文件下载都以实际完成为准。存活检测交给心跳（约 4 秒无响应即断开，
  挂起请求以 `MIO_DISCONNECTED` 拒绝）；需要上限时传 `{ timeoutMs }`；
- **视口契约改为四段式（破坏性）**：`platform.viewport()` / `app.viewport` 从
  `{ width, height, insets, ime, scale }` 改成 `{ layout, visual, insets, ime, scale }`。
  `layout` 是窗口（键盘弹出时不变），`visual` 是实际可见区域（高度扣掉键盘，对应浏览器的
  `visualViewport`），`insets` 只含系统栏与刘海，`ime` 只含键盘——不再把键盘折进 `height`，
  也没有「这个高度到底含不含键盘」的歧义。CSS 变量同步拆成 `--mio-layout-*` 与
  `--mio-visual-*`，并去掉表达策略的 `--mio-ime-lift` / `--mio-safe-bottom`：
  需要「顶起」的地方按 `max(ime, inset-bottom)` 自己组合；
- **桥 token 不再随页面公开**：origin 端口由应用 id 推导（为了 storage 稳定），同机其他
  进程猜得到端口，之前可以直接 `GET /` 从 `window.__MIO_BOOT__` 里拿到 token，进而接管
  桥。现在壳先加载 `/__mio__/open?__mio_token=…`，该路由校验 token、写 `__mio_token`
  cookie 并 302 到 `/`；页面 HTML 只在请求本身已出示 token（cookie 或 query）时才注入
  `__MIO_BOOT__.token`。猜中端口拿到的是一份没有凭证的页面；
- 兼容两个方向：旧应用（bootstrap 只认 `boot.token`）在新壳上仍工作，因为握手先设
  cookie，页面照旧带 token；新应用（bootstrap 先读 `boot.token`、没有则读 cookie）在旧壳
  上也工作，因为旧壳一直注入 token；
- 直接用浏览器打开 `http://127.0.0.1:<端口>/` 仍能看到页面，但 `window.Mio` 不会出现；
  调试请用 `mio dev`，或在同一个壳里先访问握手 URL；
- **`fs` 的二进制改成 Web 标准类型**：新增 `fs.open()`（返回标准 `Response`，`200` / `206`）、
  `fs.stream()`、`fs.blob()`、`fs.bytes()`、`fs.save()`，`readBytes` / `writeBytes` /
  `blobUrl` 标记为旧写法。大文件不再整块进 JS 堆，`Range` 与 `AbortSignal` 直接可用，
  HTTP 状态映射成符号码（403 → `FS_FORBIDDEN`、404 → `FS_NOT_FOUND`、416 → `BAD_REQUEST`），
  新增错误码 `MIO_ABORTED`；
- **blob URL 不再携带桥 token**：新增 `fs.url()`，由壳签发只绑定该文件、5 分钟过期的
  ticket；带 ticket 的请求忽略 `path`，URL 泄漏也换不到别的文件。旧壳没有该 RPC 时会
  回落到原来的 `blobUrl`，旧应用不受影响；
- blob 响应改成真实的 `Content-Type`（按扩展名），`<img>` / `<video>` 可以直接播放；
  越界的 `Range` 按 RFC 9110 返回 `416`；
- 写入改成每次唯一命名的 `.part` 且按路径串行化：并发写同一路径不再交错，也不会因为
  `exists` 与 `rename` 竞态而报错；
- `@iyexin/mio-api` 补了 14 个测试（之前 `node --test` 一个用例都没有），覆盖读取、
  范围、错误码、取消与写入，用真实 HTTP 服务器验证端点契约；
- **Android 对话框语义修正**：`dialog.saveFile` 不再抛内部异常，Android 上明确返回
  `UNSUPPORTED`（SAF 不给可写路径）；新增 `dialog.saveBytes(name, data, { mimeType? })`，
  选好位置后立刻写入，两端一致地返回 `true` / `false`；`dialog.openDirectory` 在 Android
  上明确 `UNSUPPORTED`（它返回的 `content://` 树 URI 任何 `fs.*` 都读不了）；所有对话框
  失败统一成 `DIALOG_FAILED`；
- **通知不再静默失败**：`notify.send` / `notify.progress` 返回真实的 `requested`；权限被
  拒时推送 `notify.denied` 事件（新增 `notify.onDenied`）；并发通知由单槽位改成队列，
  不再互相覆盖；`notify.progress` 也会检查权限；
- 通知小图标改用专用单色 vector drawable，不再拿 launcher 自适应图标当小图标；
- `media.saveImage` 按扩展名写入正确的 MIME（不再一律 `image/png`），异常时清理
  `IS_PENDING` 条目；`storage.status(type)` 检查请求的类型，不再只看图片；
- `app.paths.external` 改用 `path_provider`，不再依赖可能不存在的 `EXTERNAL_STORAGE`
  环境变量；Android 清单补了 `mailto` 的 `<queries>`，并删除约 140 行已废弃的 Kotlin
  图片选择实现；`android.minSdk` 现在会真正写进 APK 的 `<uses-sdk>`（只允许在模板
  最低版本之上调高）；
- 文档：README 的原生库示例改成真实签名；`docs/release.md` 对齐 0.2.15 的版本模型、
  模板分发方式与测试数量；`docs/api.md` 把 `windowApi.minimize/maximize/restore`、
  `windowApi.focus/blur` 拆成独立条目；
- `scripts/verify-release.ps1` 的 API 文档覆盖检查从「方法名子串匹配」改为精确匹配
  `namespace.method`（并按 `nativeApi` / `processApi` / `windowApi` 映射公开名），
  同时覆盖 `@iyexin/mio-api` 导出的方法；
- **能力声明与构建期清单裁剪**：`mio.config.json` 新增 `capabilities`。声明之后，模板里
  没有被声明的可裁剪权限（通知、媒体读写、前台服务）和 `<service>` 会在构建时从
  `AndroidManifest.xml` 移除；不声明时模板原样保留，旧项目行为不变。同一个模板实测：
  默认 8 个权限 + 1 个 service，`capabilities: {}` 只剩 `INTERNET`；
- AXML 编辑器现在能增删元素（`<uses-permission>`、`<service>`）。新增属性时要求模板的
  resource map 里有对应 ID，缺少时构建报错，而不是静默写出一条 Android 读不到的属性；
- `mio-manifest.json` 记录 `capabilities`，页面可读 `app.info().capabilities`；
  `features.notify` / `features.storage` 按声明报告，`capabilities: {}` 时不再谎报可用；
- `capabilities.foreground` 会一并打开 `android.foregroundService` 这个运行时门控，
  两个开关不会互相打架；
- **新增 `permissions` 命名空间**：`permissions.status()` / `request()` / `openSettings()`，
  名称与 `capabilities` 同一套词汇（`notifications`、`media.images`、`media.video`、
  `media.save`），状态区分 `granted` / `denied` / `permanentlyDenied` / `notApplicable`。
  Android 侧用一条队列串行化系统对话框，不再让两个请求互相覆盖；未声明的能力直接返回
  `notApplicable`，不弹注定失败的对话框；
- **通知改用 `flutter_local_notifications`**：删掉壳体里约 200 行手写的
  `Notification.Builder`、channel 创建和权限队列，改由插件负责。频道名与重要性保持不变
  （`mio` default、`mio.progress` low），`requested` 与 `notify.denied` 的语义也不变；
  插件合并进来的 `VIBRATE` 权限纳入能力裁剪，关掉通知能力时一起移除；
- 模板的 Gradle 配置增加 core library desugaring（插件要求），Android 模板体积约 +0.2 MB；
- **`shell.openPath` 支持 Android**：改用 `open_filex`，通过它的 FileProvider 把沙箱文件交给
  系统默认程序（Windows 仍走原来的 ShellExecute 路径）。插件净增的
  `READ_MEDIA_AUDIO` 已加入能力裁剪白名单，声明 `capabilities` 的应用不会带上它；
- **错误码收敛**：路径不存在统一报 `FS_NOT_FOUND`（`readText` / `rename` 之前报 `FS_ERROR`），
  `stat` / `exists` / `remove` 仍是查询语义；
- **事件类型化**：新增 `MioEventMap`，`Mio.on/off/once` 按事件名推导参数类型；新增
  `Mio.onState`、`app.onLifecycle`、`app.onBack`（返回 `true` 自动 `consumeBack`）、
  `processApi.onError`；
- **能力类型化**：`AppInfo.capabilities` 现在是 `MioCapabilityGraph`，不再是 `Record<string, unknown>`；
- 构建期加了清单**事后校验**：`injectApk` 之后重新读回 `AndroidManifest.xml`，按能力计划断言
  该加的权限加上了、该删的权限和 `<service>` 删掉了；模板与配置不一致时直接构建失败，
  不再静默产出缺权限的 APK。

## 0.2.15 — 2026-11-20

- **启动主题**：`window.theme`（`system` / `light` / `dark`）。壳在页面代码执行前解析它，
  用它选开屏图和状态栏图标的明暗；Android 12+ 还会切换应用夜间模式，让
  `prefers-color-scheme` 与开屏图一致；
- **按主题的开屏图**：`window.splash` / `window.splashBackground` 可以写成
  `{ "light": ..., "dark": ... }`，构建时两张图都打进归档，启动时按主题选；原来的字符串
  写法等价于两个主题共用一张；
- **状态栏行为**：`android.statusBar` 设置启动值（`visible` / `hidden` / `immersive`），
  运行时用 `platform.setSystemBars({ statusBar, navigationBar })` 修改；新增
  `platform.systemBars()` 查询和 `app.systemBars` 事件，用户把隐藏的系统栏划出来时也会
  触发，`mode` 字段说明当前是 `hidden` 还是 `immersive`；
- **旋转锁定**：`android.orientation`（`auto` / `portrait` / `landscape`）在启动时应用，
  `portrait` 即竖屏锁定；
- 页面环境多了 `__MIO__.theme`（`light` / `dark`），早于应用代码可用，开屏图与首屏配色
  可以保持一致；
- Android 的系统栏图标不再由整段 appearance 覆盖，只改状态栏/导航栏对应的位；
- **清单改写改为解码-修改-编码**：`AndroidManifest.xml` 先解码成结构化模型（元素、属性、
  命名空间、resource map），改完再编码回去，模板里的其他内容原样保留，后续加权限、
  meta-data 这类结构性修改不用再写第二套二进制编辑器；
- 顺带修掉改包名时把 `MioForegroundService` 类名一起改写的问题：清单里声明的服务类必须
  留在模板包内，否则 `foreground.start` 起不来；现在只改包名、包名派生的权限名和
  provider authorities，类名不动。

## 0.2.14 — 2026-11-19

- **修复工具链缓存发现不到**：`inspectAndroidTools` 现在会扫描
  `~/.mio/tools/android/<bundle 版本>/<平台>`（`MIO_TOOLS_CACHE_DIR` 可覆盖），并读取
  `.mio-tools.json` 标记。之前下载安装后，下一次构建仍然联网重拉清单，断网时即使组件完整
  也会报 `BUNDLE_DOWNLOAD_FAILED`；`mio tools` 打印的缓存路径也改成真实位置；
- **版本号单一来源**：CLI 版本从自身 `package.json` 读取，不再在 `constants.ts` 里手写
  两份；新增 `scripts/check-versions.mjs`，在 CI 里校验四个 `package.json` 与四处 API
  契约版本是否一致，`verify-release.ps1` 改为调用它；
- `@iyexin/mio-api` 导出 `MIO_API_VERSION`，页面可以比对壳上报的 `apiVersion`。

## 0.2.10 — 2026-11-19

- **新的视口契约 `platform.viewport()` / `app.viewport`**：一次返回 `{ width, height,
  insets, ime, scale }`，`height` 已扣掉输入法（等同浏览器的 `visualViewport`），`insets`
  只表示安全区，`ime` 只表示输入法。取代 0.2.9 里「安全区一套、键盘一套」的两条通道——
  页面不再需要自己判断「键盘高度要不要减掉导航栏」；
- bootstrap 把派生值写成 CSS 变量：`--mio-inset-*`、`--mio-ime-height`、
  `--mio-ime-lift`（`max(0, 输入法 - 导航栏)`）、`--mio-safe-bottom`、
  `--mio-viewport-*`，只在真正变化时写入；真实浏览器里退回 `visualViewport`；
- **键盘不再挤压 WebView**：Android 的 `windowSoftInputMode` 改为 `adjustNothing`，
  `Scaffold` 显式 `resizeToAvoidBottomInset: false`。键盘动画不再改变平台视图尺寸，
  页面只做位移；
- 壳在 `didChangeMetrics` 里对整份视口快照去重（0.1 px），避免输入法动画期间每帧
  重写页面变量；
- bootstrap 在任何应用代码之前设置 `window.__MIO__`（`platform` / `apiVersion` /
  `app`），`@iyexin/mio-api` 据此判断是否初始化：不在 Mio 里时调用立刻以
  `MIO_UNAVAILABLE` 拒绝，并提供 `isMio()` / `environment()` 给应用做平台分支；
- 移除 0.2.9 里刚加、未发布到稳定版的 `platform.keyboard` / `app.keyboard` /
  `--mio-keyboard-inset` / `mio:keyboard`；`platform.insets()` 与 `platform.display()`
  保留但标记弃用，改用 `platform.viewport()`。

## 0.2.9 — 2026-11-17

- **asar 缓存改为内容哈希**：构建时把 `app.asar` 的 SHA-256 写进
  `assets/mio/app.asar.sha256`，壳只在哈希一致时复用已解压的副本。之前按
  `versionName` 判断，同一个版本号重打包会继续用旧页面，改动看起来“没生效”；
- `@iyexin/mio-android-tools` 的 `injectApk` 新增可选 `asarHash`，注入 APK 时一并写入
  哈希 sidecar。

## 0.2.8 — 2026-11-17

- `dialog.openFile()` / `dialog.openFiles()` 与 `media.pickImage(s)` 改用成熟的
  `file_picker`（Android SAF / Windows 原生对话框），不再自己维护原生选择器，
  也不依赖在部分设备上打不开的 `file_selector` 打开路径；
- 选中的文件复制进应用沙箱后再返回路径，Android 上不再出现 `content://` 路径问题；
- 新增错误码 `DIALOG_FAILED`，选择器启动失败时不再静默。

## 0.2.7 — 2026-11-17

- **开屏图**：`window.splash` / `splashBackground` / `splashFit`。构建时把图片打进
  应用归档，启动时由壳直接显示，替换原来的白屏和 Material 转圈；不配置图片时用
  `backgroundColor` 铺纯色；
- **两阶段启动**：先读归档和清单并立刻显示开屏图，再绑定本地端口、创建 WebView。
  开屏图在服务绑定与 WebView 加载期间保持，不会闪白；
- **端口占用重试**：退出后立刻重开时旧进程可能还占着 origin 端口，绑定失败会等
  500 ms 重试，最多 2 次（共 3 次尝试），期间保持开屏图；
- WebView 与窗口背景改用 `window.backgroundColor`，减少页面首帧前的白闪；
- 诊断日志改为批量上报（250 ms 或 40 行为一批），减少启动/运行时的 RPC 与磁盘写入。

## 0.2.6 — 2026-11-17

- 补齐 `@iyexin/mio-api` 漏掉的 `platform.display()` / `platform.insets()` /
  `platform.setSystemBars()` 封装与类型（运行时与文档早就有这些方法）；
- Android 启动时主动 `requestApplyInsets()`：只调用 `setDecorFitsSystemWindows(false)`
  不会重新分发 insets，Flutter 的 `viewPadding` 在首帧可能是 0，导致
  `platform.insets()` 在启动阶段返回全 0，要等键盘等事件后才正确；
- `dialog.openFile()` / `dialog.openFiles()` 带上 `file_selector` 的扩展名过滤时，
  Android 的 MimeTypeMap 不认识 `md`、`py` 这类扩展名会让选择器在启动前抛错；
  失败时自动退回「所有文件」，格式交给应用校验。

## 0.2.5 — 2026-11-15

- 修复 `platform.setSystemBars` 无效/相反：图标明暗改用 `WindowInsetsController`
  （`light` = 浅色图标，适合深色背景；之前语义写反了），Android 15+ 也能生效；
- Android 15+ 强制 edge-to-edge，不再假装能改状态栏颜色：`statusBarColor` /
  `navigationBarColor` 在 15+ 被忽略，方法返回 `{ icons, colors }` 说明实际生效的部分；
- harness 的 `platform.setSystemBars` 检查改为显示 `icons` / `colors`。
## 0.2.4 — 2026-11-14

- **固定页面 origin**：本地服务端口改为按应用 id 派生（`http://127.0.0.1:<port>`），
  同一应用每次启动的 origin 不变，localStorage / IndexedDB / Service Worker 不再丢失；
  页面仍是 secure context，桥与页面同源；
- 端口被占用时启动失败并提示，避免静默换端口导致存储再次失效；
- 新增 `origin` 测试与 harness 检查（origin / isSecureContext / localStorage 持久化）。
## 0.2.3 — 2026-11-14

- 修复 0.2.2 只去掉了外层 `SafeArea`、WebView 内部仍在 `SafeArea` 里导致页面没有真正铺满的问题；
  现在页面确实延伸到状态栏与导航栏下方，`platform.insets()` / `--mio-inset-*` 决定是否留边距。
## 0.2.2 — 2026-11-13

- **应用占满画面**：Android 常驻 edge-to-edge，WebView 延伸到状态栏、刘海和导航栏下方，
  不再由壳统一加安全边距；
- 新增 `platform.insets()`，并在 `<html>` 上维护 `--mio-inset-{top,right,bottom,left}`
  CSS 变量（随旋转/刘海变化更新）；页面可以自行决定是否留边距，也可以继续用
  `env(safe-area-inset-*)`；
- `platform.display()` 的结果多了 `insets`。
## 0.2.1 — 2026-11-08

- 模板改为按需下载：AAB 只取 universal，APK 只取配置的 ABI，Windows 模板单独取；
  0.2.0 的 `tools install --format aab` 会把所有模板一次拉下来，已修正。
## 0.2.0 — 2026-11-08

- **AAB 构建**：`mio build --platform android --format aab`。流程是
  `APK 注入 → aapt2 convert（proto）→ 组装 module → bundletool build-bundle →
  bundletool validate → jarsigner 签名/校验`，产物在 `build/mio/android/*.aab`；
- AAB 强制 universal 模板（Play 按 ABI 拆分），并要求配置发布证书；不能直接安装，
  本地验证用 `bundletool build-apks`；
- **按需下载**：工具包新增 `bundle` 组件（`aapt2` + `bundletool`，约 37 MB），
  只有 `--format aab` 才会下载；APK 构建不需要；JRE 增加 `jdk.jartool` 以提供
  `jarsigner`（约 +0.4 MB）；
- 新增 `mio tools` / `mio tools install [--format aab] [--abi …] [--platform …]`，
  可以按目标预下载工具与模板；`mio doctor` 显示 AAB 工具链状态；
- linux-arm64 暂不提供 `bundle` 组件（没有可用的 arm64 aapt2），AAB 构建会返回
  `BUNDLE_NOT_AVAILABLE`。
## 0.1.12 — 2026-11-08

- `mio create` 遇到非空目录不再报错，也不再覆盖内容：转为在原目录初始化，保留已有
  `package.json` 的字段、脚本和依赖；
- 新增 `mio init`：给已有项目补 `mio.config.json`、`@iyexin/mio-*` 依赖和 npm 脚本，
  已存在的东西一律不覆盖；重复执行是 no-op；
- 新增 `mio upgrade [version]`：只更新项目里 `@iyexin/mio-*` 的版本范围；
- 新增合并逻辑的单元测试（已有脚本/依赖/配置/`.gitignore` 保持不变、二次执行无改动）。
## 0.1.11 — 2026-11-08

- 工具包组装改为按依赖白名单拷贝，并显式保留 `libc++.dylib` / `libc++.so`；
  macOS 包会校验 `lib64/libc++.dylib` 是否存在，缺失直接让构建失败；
- 修掉 0.1.10 macOS 包里误把 `zipalign` 自身复制进 `lib64/`、却没有 C++ 运行时的问题。
## 0.1.10 — 2026-11-08

- **返回键完全交给应用**：框架不再弹“再按一次退出”的 SnackBar。页面在
  `app.backPressed` 里决定是否 `app.consumeBack()`；没消费时按“历史后退 → 退出”走，
  需要确认退出的应用自己实现提示；
- 修复 macOS 工具包缺 `libc++.dylib`：`zipalign` 通过 `@rpath` 加载它，现在按依赖名
  从 build-tools 的 `lib64` 里挑出来一起打包（仍不带 LLVM 库，包体约 1.5 MB）；
- linux-x64 同样只带 `libc++.so`，包体 1.6 MB；
- 文档改成先 `npm install -D @iyexin/mio-cli`，再用 `npx mio ...`；`create` 生成的
  项目把 CLI 写进 devDependencies 并提供 `npm run dev` / `build:android` 等脚本。
## 0.1.9 — 2026-11-08

- 工具包只打包 `zipalign` 真正需要的共享库，不再把整个 build-tools `lib64`
  （近 50 MB 的 LLVM 库）塞进去：linux-x64 从 19.7 MB 降到约 3 MB，
  darwin-arm64 从 33.3 MB 降到约 1.5 MB；arm64 仍带发行版 `zipalign` 的依赖。
## 0.1.8 — 2026-11-08

- **Android 返回键不再一次退出**：壳先询问页面（`app.backPressed` + `app.consumeBack`），
  再走 WebView 历史；到入口页后要连按两次（2 秒内）才退出。Android 15+ 走
  `OnBackInvokedDispatcher`，不再依赖已废弃的 `onBackPressed`；
- **相册保存**：新增 `media.saveImage({ path, album? })`，用 MediaStore 写入
  `Pictures/<album>`，Android 10+ 不需要存储权限；
- **存储权限**：新增 `storage.status()` / `storage.request()`（Android 13+ 用
  `READ_MEDIA_*`，旧系统用 `READ/WRITE_EXTERNAL_STORAGE`），`features.storage` 可探测；
- harness 增加 `storage.request`、`media.saveImage`、返回键验证。
## 0.1.7 — 2026-11-07

- 修复内置 `zipalign` 缺少共享库的问题：工具包现在带上 `lib64/`（`libc++.so` 等），
  运行时通过 `LD_LIBRARY_PATH` / `DYLD_LIBRARY_PATH` 指向它；
- linux-arm64 的工具包同时打包了发行版 `zipalign` 依赖的 `libziparchive` / `libutils` /
  `liblog` / `libzopfli`；
- `zipalign` 失败时的错误信息会带上第一行 stderr（例如缺库的 loader 报错），不再只有
  “zipalign failed”；
- 安装工具包时保留 `lib64/` 目录（之前只移动三个文件，会丢掉依赖）。
## 0.1.6 — 2026-11-07

来自早期体验反馈的一组修复：

- **Windows WebView2 右键菜单恢复**：之前被显式关闭；现在右键、选中文本菜单可用。
  “检查”入口由新配置 `devtools` 控制（不设置时开发模式开、打包产物关）；
- **页面日志**：`console.*`、未捕获异常和 unhandled rejection 转发到 `logs/mio.log`；
  启动时记录一次 `platform.display()`（屏幕、工作区、缩放比、窗口状态）；
- **fs 外部路径授权**：通过 `dialog.openFile/openFiles/saveFile/openDirectory` 选过的
  路径在本次运行内可被 `fs.*` 与 blob 端点直接使用，绝对路径不再一律拒绝；
- **windows.exe 语义修正**：配置项现在表示输出文件名，CLI 自动找到模板 exe 改名；
  非法值（带路径、不是 .exe）在加载配置时就报错；
- **Android 系统栏**：新增 `platform.setSystemBars`，Android 15+ 走 edge-to-edge，
  状态栏底色由壳绘制，深色模式不再割裂；
- `platform.display()`（缩放比、屏幕、工作区）与 `windowApi.fitToWorkArea()`；
- `window.title` 现在真正覆盖 Windows 标题栏（之前被 `app.name` 覆盖）；
- 脚手架 Vite 监听忽略 `artifacts/`、`.cache/`、`*.apk`、`*.zip`，避免大文件触发 EBUSY；
- 工具包新增 **linux-arm64**，并为不支持 `-P` 的旧版 zipalign 加了 4 KiB 回退；
- 修复模板安装签名不一致时 `adb install -r` 静默失败（文档补充先卸载）。
## 0.1.5 — 2026-11-07

- 工具包下载也遵循 `git config http.proxy`（与模板下载一致），没有代理环境变量时
  仍可拉取工具；
- `mio keystore` 支持用 `MIO_TOOLS_FORCE_DOWNLOAD=1` 刷新工具缓存。
## 0.1.4 — 2026-11-07

- 工具包里的 Java 运行时加入 `keytool`（`jdk.crypto.ec`），没有 JDK 也能生成证书；
- 新增 `mio keystore`：用自带 keytool 生成 PKCS12 证书，密码只从环境变量读取
  （`-storepass:env`），并打印可直接使用的 `android` 配置；
- 脚手架 `.gitignore` 覆盖 `.mio/*.p12`。
## 0.1.3 — 2026-11-07

- **Android 构建不再要求预装 Java / Android Studio**：缺少签名与对齐工具时按需下载，
  已有部分会跳过。工具约 1.4 MB（apksigner.jar + zipalign），jlink 裁剪的 Java 运行时
  约 18 MB，两者都缺时约 19 MB；
- 工具包按组件缓存（`~/.mio/tools/android/`），校验 sha256，支持 `MIO_TOOLS_CACHE_DIR`、
  `MIO_TOOLS_MANIFEST_URL`、`MIO_NO_TOOL_DOWNLOAD`、`MIO_TOOLS_FORCE_DOWNLOAD`；
- Release 增加工具包构建（linux-x64 / win32-x64 / darwin-arm64）与 `mio-tools.json` 清单；
- `mio doctor` 会说明工具链缺什么、首次构建是否会自动下载；
- 文档补充工具链段落与真实体积。
## 0.1.2 — 2026-11-07

- 新增 `fs.copy(from, to)`：复制文件或目录，文件流式写临时文件再改名；
- 新增 `dialog.openFiles(extensions?)`：多选文件，取消返回空数组；
- 新增 `platform.keepAwake(enabled)`：Android 保持屏幕常亮，Windows 用
  `SetThreadExecutionState`；
- 新增 `platform.orientation(mode)`：Android 锁定 `auto` / `portrait` / `landscape`；
- `mio create` 不再自动执行 `npm install`，只输出后续命令。

## 0.1.2 — 2026-11-07

- `mio create` 不再自动执行 `npm install`：装依赖由用户决定，输出里只给出下一步命令；
- 新 API：
  - `http.request` / `http.download`：由 Dart 发起请求，不受 CORS 限制，支持自定义方法、
    请求头和请求体；响应上限 32 MB，大文件走 `http.download` 流式写盘；
  - `http.serve` / `http.stop` / `http.respond` / `http.onRequest`：应用内 HTTP 服务，
    默认绑定 loopback，可显式开放到局域网；请求以 `http.request` 事件推到页面；
  - `notify.send`：Android 系统通知（Android 13+ 按需请求权限）；
  - `media.pickImage`：Android 相册 / Windows 文件选择器，图片复制到沙箱 `media/`；
  - `foreground.start` / `stop` / `info`：Android 前台服务（常驻通知），需要在
    `mio.config.json` 里声明 `android.foregroundService: true`；
- `app.info().features` 新增 `notify` / `media` / `foreground` / `tray` / `share` 五个能力位；
- `http` 重做：请求体不再走 base64（字符串或沙箱文件），响应按 content-type 返回文本或
  写入沙箱；新增 `http.upload`、`http.download` 的 `resume`、`http.progress` 事件、
  `Content-Length` 校验、`proxy` / `HTTPS_PROXY` 与 `caFile`；
- 通知补齐：`notify.progress`、`notify.cancel`；Android 13+ 走系统 Photo Picker，
  新增 `media.pickImages`；
- Windows：托盘（`tray.set/remove` + `tray.click` / `tray.menu` 事件）、窗口外观
  （`window.setDecorations` / `startDragging` / `setResizable` / `setMinimumSize`）
  与 `window.state` 事件；
- 新增 `share.text` / `share.file`（基于 `share_plus`）；
- 窗口初始状态写进 `mio.config.json` 的 `window`（`x`/`y`/`center`/`resizable`/
  `decorations`/`alwaysOnTop`/`minWidth`/`minHeight`），启动时在首帧前应用，避免闪烁；
- 窗口 API 补充：`window.setVisible`、`setHasShadow`（DWM 阴影，无边框时带圆角）、
  `setMenuBarVisible`、`focus` / `blur`，`window.state` 增加 `isVisible` / `isFocused` /
  `hasShadow`；
- 进程 API 补充（Windows）：`process.exec`（`command` 走 `cmd.exe /c`，`path` 直接启动，
  收集 stdout/stderr、超时与截断）、`process.pid`（应用自身 pid）、`process.env`、
  `process.args`（应用自己的启动参数）；
- 模板新增 `POST_NOTIFICATIONS`、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_DATA_SYNC`
  权限与 `MioForegroundService` 声明；
- 新增 `tools/verification/platform` 验证应用。
## 0.1.1 — 2026-11-07

- npm 包改为 `@iyexin` scope：`@iyexin/mio-cli`、`@iyexin/mio-api`、
  `@iyexin/mio-android-tools`。用法 `npx @iyexin/mio-cli ...`，或全局安装后用 `mio`；
- `mio create` 直接依赖发布的 `@iyexin/mio-api`，不再把 API 复制进项目；
- API 收敛（此前没有对外发布，不留兼容层）：
  - 移除 `dialog.message` / `dialog.confirm`（Flutter 控件，不是系统对话框），
    `dialog` 只保留系统选择器；
  - 移除 `fs.readFile` / `fs.writeFile` 的 base64 形态；
  - 二进制统一为 `fs.readBytes` / `fs.writeBytes` / `fs.blobUrl`；
- 文档重组：README 重写，调研/决策/验收记录移出仓库；
- 发布：tag 触发模板构建与 Release，npm 通过 Trusted Publishing 发布（`npm-publish` 环境）。

## 0.1.0 — 2026-11-07

首个可用版本。

### 模板与构建

- Flutter 预编译壳（Android APK / Windows 目录）+ `app.asar` 注入，构建不重新编译 Flutter；
- Android：AXML 包名/版本/label 补丁、图标替换、`zipalign`（4KB/16KB）、`apksigner` v2/v3
  签名与 `verify`，只有 verify 通过才发布产物；
- Android 模板按 ABI 拆分：`universal`（约 54 MB）、`arm64`（约 19 MB）、`x64`（约 20 MB）；
- **模板不再入库**：作为 GitHub Release 资产发布，`mio build` 首次按需下载并校验 sha256，
  也可用 `--template <path>` 显式指定；本地重建见 `scripts/build-templates.ps1`；
- 打标签触发 `.github/workflows/release.yml`：构建模板、生成 `manifest.json`、发布 Release；
- Windows：PE `RT_RCDATA` 注入 `app.asar`、版本信息与图标补丁、`windows.signCommand` 钩子；
- 可选 16KB page size 对齐；模板维护流程见 [docs/template-maintenance.md](docs/template-maintenance.md)。

### 运行时

- 本地 HTTP 静态服务 + WebSocket JSON-RPC 2.0，绑定 `127.0.0.1` 随机端口、每次启动随机 token、
  校验 Origin；
- HTTP blob 端点（`GET|POST /__mio__/blob`）承担二进制，流式、支持 Range，不再 base64 放大；
- 请求**并发处理**：一个慢调用不会堵住整条桥；
- 桥每 5 秒心跳、4 秒无响应即重连，状态以 `bridge.state` 事件暴露；
- 错误对象同时带数字 `code` 与符号 `mioCode`，页面按 `FS_FORBIDDEN` 之类的符号码分支；
- API 版本握手：`mio-manifest.json` 的 `requires.apiVersion` 在启动时校验。

### Web API v1

- `app`：`info`（含 `dev`、`startedAt`、`uptimeMs`、`features`）、`paths`、`log`、`quit`；
- `platform.info`（含 `abi`）；
- `fs`：`readText` / `writeText` / `appendText`、`readBytes` / `writeBytes` / `blobUrl`、`list`、`stat`、`mkdir`、`remove`、`rename`、`exists`；
- `dialog`：`openFile`、`openDirectory`、`saveFile`（系统选择器，UI 由系统提供）；
- `clipboard`、`shell.openExternal`、`shell.openPath` / `shell.reveal`（Windows）；
- `windowApi`：状态、标题、最小化/最大化/还原/关闭、尺寸、移动、居中、全屏、置顶；
- 写文件统一走“临时文件 + 改名”，中断不会留下半截文件。

### 原生能力

- `nativeApi`（Android + Windows）：加载应用自带的 `.so`/`.dll`，固定标量签名调用
  （13 种参数形状 × 4 种返回类型）、可选的 `mio_start` 入口、`mio_event` 反方向事件、
  `mio_stop` 收尾；
- **每个库一个 worker isolate**：调用串行、不卡 UI；但**不是故障边界**，原生段错误会带走整个应用；
- 库从 asar 流式解包到应用数据目录，加载前校验 ELF/PE 头与 ABI，缓存键为归档 mtime + 条目位置；
- `processApi`（仅 Windows）：起进程、写 stdin、读 stdout/stderr、结束、列表；关窗时清理；
- 两者都不是插件机制：没有插件清单、注册表、ABI 兼容承诺或权限模型。

### 工具链

- `@iyexin/mio-cli`：`create` / `build` / `dev` / `doctor`，内置模板与 ABI 选择；
- `@iyexin/mio-android-tools`：APK 注入、AXML 补丁、图标替换、zipalign、apksigner、PE 资源注入、
  工具包下载与校验；
- `@iyexin/mio-api`：零依赖 `bootstrap.js` + 类型化的 ESM 封装（`app`/`fs`/`dialog`/`nativeApi`/…）。

### 文档与验收

- [README](README.md)、[API](docs/api.md)、[架构](docs/architecture.md)、
  [原生边界](docs/native-extensions.md)、[签名](docs/signing.md)、
  [手动验证](docs/manual-testing.md)、[验收记录](docs/mvp-acceptance.md)、
  [模板维护](docs/template-maintenance.md)、[发布流程](docs/release.md)；
- 三份调研记录：[apksigner 必要性](docs/research/apksigner.md)、
  [虚拟源 vs localhost](docs/transport-v2.md)、[进程内加载动态库](docs/research/native-in-process.md)；
- 自动化：`flutter test` 97 项、CLI 8 项、android-tools 15 项，`flutter analyze` 与
  `pnpm -r typecheck` 干净；CI 覆盖 Node 与 Flutter 两条流水线；
- 端到端：18 项检查在 Windows 11 与 Android 12 真机全部通过。

### 已知限制

见 [README「已知限制」](README.md#已知限制)：只出 APK 不出 AAB、Windows 非单文件、
没有原生插件机制、`nativeApi` 只有标量且无卸载、Android 无侧车进程、
16KB 只在模拟器验证、Windows 10 / 缺失 WebView2 未实测。
