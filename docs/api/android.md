# Android 能力

通知、媒体、权限、存储与前台服务。每个能力都同时受 `mio.config.json` 的 `capabilities` 与运行时授权约束。

## notify

| 方法 | 说明 |
|---|---|
| `notify.send({ title, body?, id? })` | 系统通知（Android）；Android 13+ 首次调用请求权限，立即返回 `{ id, requested? }` |
| `notify.progress({ id?, title?, text?, progress, max? })` | 常驻进度通知，同样返回 `{ id, requested? }` |
| `notify.cancel(id)` | 取消通知 |

`requested: true` 表示这条通知会在用户完成系统授权后出现。若用户拒绝，会收到
`notify.denied` 事件：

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

运行时权限的统一入口。名称与 `mio.config.json` 的 `capabilities` 一致，页面无需关心
Android 版本间的权限拆分。

| 名称 | 对应权限 |
|---|---|
| `notifications` | `POST_NOTIFICATIONS`（Android 13+；更低版本视为已授予） |
| `microphone` | `RECORD_AUDIO`、`MODIFY_AUDIO_SETTINGS`（前者需要运行时授权；需声明 `capabilities.microphone`） |
| `media.images` | `READ_MEDIA_IMAGES`（13+）/ `READ_EXTERNAL_STORAGE`（≤12） |
| `media.video` | `READ_MEDIA_VIDEO`（13+）/ `READ_EXTERNAL_STORAGE`（≤12） |
| `media.save` | `WRITE_EXTERNAL_STORAGE`（≤28）；29+ 不需要权限 |

| 方法 | 返回 |
|---|---|
| `permissions.status(name?)` | 单个 `PermissionState`；不传名字时返回 `{ notifications, microphone, "media.images", … }` |
| `permissions.request(name)` | 弹过系统对话框之后的 `PermissionState` |
| `permissions.openSettings()` | 打开本应用的系统设置页 |

`PermissionState`：

| 值 | 含义 |
|---|---|
| `granted` | 已授予 |
| `limited` | Android 14+ 只允许访问用户从系统选择器挑选的照片/视频（仅 `media.images` / `media.video`）；再次 `request` 可申请完整相册访问 |
| `denied` | 被拒绝，还可以再次询问 |
| `permanentlyDenied` | 用户选了"不再询问"，需要到设置页开启；后续 `status`/`request` 会直接返回该状态 |
| `notApplicable` | 应用未声明该能力、APK 清单没有该权限，或平台/当前 Android 版本不需要运行时权限 |

```ts
const state = await permissions.status("notifications");
if (state === "denied") {
  const after = await permissions.request("notifications");
  if (after === "permanentlyDenied") await permissions.openSettings();
}
```

麦克风示例（`mio.config.json` 必须声明 `"capabilities": { "microphone": true }`）：

```ts
if ((await permissions.status("microphone")) === "denied") {
  const state = await permissions.request("microphone");
  if (state === "granted") await navigator.mediaDevices.getUserMedia({ audio: true });
  else if (state === "permanentlyDenied") await permissions.openSettings();
}
```

### 麦克风

在 `mio.config.json` 的 `capabilities` 中声明 `"microphone": true`，构建时才会保留 APK
清单的 `RECORD_AUDIO` 与 `MODIFY_AUDIO_SETTINGS` 权限。未声明时，`permissions.status/request("microphone")`
直接返回 `notApplicable`。

首次采集前可调用 `permissions.request("microphone")` 弹出系统对话框。Android WebView
中的 `getUserMedia({ audio: true })` 会复用同一权限流程：只授权麦克风资源，摄像头等
其它资源会被拒绝；授权后 WebView 即可获得采集权限。

请求按顺序逐个处理。用户拒绝是正常状态，不抛错；未知名称返回 `BAD_REQUEST`，无法识别
的 Android 状态或通道异常返回 `PERMISSION_FAILED`。`permanentlyDenied` 会持久化到
应用存储，`status` 也能直接识别；Activity 在对话框完成前销毁时，待处理请求会以
`PERMISSION_FAILED` 结束。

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

推荐同时用 `capabilities.foreground` 选择真实用途和 Android 14+ 的服务类型：

```json
{ "capabilities": { "foreground": { "type": "dataSync" } } }
```

支持的类型：`dataSync`、`mediaPlayback`、`phoneCall`、`location`、`connectedDevice`、
`mediaProjection`、`camera`、`microphone`、`health`、`remoteMessaging`、`specialUse`。
构建时会把对应 `FOREGROUND_SERVICE_*` 权限和
`<service android:foregroundServiceType>` 位掩码一起写入 APK；未声明 `capabilities`
时仍保持模板默认的 `dataSync`。

| 方法 | 说明 |
|---|---|
| `foreground.start({ title?, text? })` | 请求启动服务并显示/更新常驻通知，返回 `{ running, requested }` |
| `foreground.stop()` | 停止服务 |
| `foreground.info()` | `{ supported, declared, running }` |

未声明时 `start` 返回 `FORBIDDEN`；非 Android 平台返回 `UNSUPPORTED`。`start` 返回的
`running: true` 表示系统已接受启动请求，服务真正启动后 `foreground.info().running`
才反映系统状态；`start` 可以重复调用以更新通知标题和正文。

限制：

- Android 12+ 从后台启动前台服务会受系统限制（`ForegroundServiceStartNotAllowedException`），
  这类失败映射为 `FOREGROUND_FAILED`；应在页面仍可见或由用户操作触发时启动。
- 服务使用 `START_NOT_STICKY`：进程被系统杀掉后不会自动重启。
- Android 15+ 的 `dataSync` 前台服务有每日运行时限；到时系统回调 `onTimeout`，Mio 会
  清理通知并停止服务。长时间媒体播放应使用 `mediaPlayback` 类型。
- Android 13+ 若未授予通知权限，前台服务仍可启动，但通知可能不出现在通知栏；需要
  常驻通知时请同时声明并申请 `notifications` 能力。
