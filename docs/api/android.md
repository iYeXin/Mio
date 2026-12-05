# Android 能力

通知、媒体、权限、存储与前台服务。每个能力都同时受 `mio.config.json` 的 `capabilities` 与运行时授权约束。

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
