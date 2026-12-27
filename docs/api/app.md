# 应用与系统集成

应用自身（信息、路径、日志、退出、返回键）与系统对话框、剪贴板、外部程序、分享。文件读写见[文件与存储](files.md)，屏幕与键盘见[平台与视口](platform.md)。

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
| `features.native` | `nativeApi` 可用 |
| `features.process` | `processApi` 可用（Windows） |
| `features.window` | 窗口控制可用 |
| `features.notify` | 通知可用（Android，且构建时声明了 `notifications` 能力） |
| `features.media` | 相册/文件选择可用 |
| `features.foreground` | 前台服务可用（Android 且配置声明 `android.foregroundService` 或 `capabilities.foreground`） |
| `features.storage` | 存储权限查询可用（Android，且声明了 `media.read`） |
| `features.tray` | 托盘可用（Windows） |
| `features.tcp` | 原始 TCP 连接可用（Android、Windows） |
| `features.dataPlane` | 二进制数据通道可用 |
| `features.pip` | 画中画能力可用（Android；实际设备支持还需 `pip.supported()`） |
| `features.bluetooth` | BLE API 可用（Android、Windows；仍需 `ble.supported()` 与实际适配器状态） |
| `features.share` | 系统分享可用 |

顶层的 `dev` 表示页面来自 dev server、没有应用归档（此时 `nativeApi` 不可用）。

`capabilities` 是构建时写进归档的能力声明（`mio.config.json` 的 `capabilities`）：

- 不写该字段时它不出现，`features` 报告平台默认能力；
- 写了该字段时以声明为准：未声明的能力会从 APK 清单中裁掉，对应的 feature 为 `false`。
  例如 `capabilities: {}` 会让 `features.notify` 与 `features.storage` 都是 `false`。

## 返回键

Android 的返回键由应用决定，顺序是：

1. 壳发 `app.backPressed`（带 `canGoBack`），页面在 400 ms 内调用 `app.consumeBack()`
   表示已处理，壳跳过后续默认处理；
2. 未处理时，如果当前地址不是应用入口，壳在 WebView 历史里后退；
3. 两者都不成立，壳退出应用。

框架不提供“再按一次退出”提示；需要的应用可以自行实现：

```ts
Mio.on("app.backPressed", () => {
  if (closeDialog()) void app.consumeBack();
});
```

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

- Android 上保存文件通过 Storage Access Framework 完成，只支持当场写入：
  `saveFile` 抛 `UNSUPPORTED`，请使用 `saveBytes`；
- `saveBytes` 的字节经桥以 base64 传输，**上限 32 MB**，适合文档和图片。大文件先
  `fs.save` 进沙箱，再用 `share.file` 交给系统；
- Android 上 `openDirectory` 抛 `UNSUPPORTED`；需要多个文件时用 `openFiles`；
- 对话框失败统一抛 `DIALOG_FAILED`。

`openFile` / `openFiles` 返回的路径自动获得 `fs` 读写授权；`saveBytes` 桌面端写入的
文件同样会获得授权。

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

## share

| 方法 | 说明 |
|---|---|
| `share.text({ text, subject? })` | 分享文本 |
| `share.file({ path, mimeType?, subject? })` | 分享沙箱文件 |

Android 走 `Intent.ACTION_SEND`，Windows 走系统分享面板。
