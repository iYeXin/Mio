# 画中画（PiP）

PiP 窗口由 Android 的 `simple_pip_mode` 插件管理。显示内容来自应用写入二进制数据通道的
RGBA 帧（画布、视频或手动提交的像素），由壳在 Flutter 根节点上用 `RawImage` 渲染并
覆盖在 WebView 上方；退出 PiP 后恢复 WebView。

当前仅支持 Android 8.0（API 26）及以上、支持 `FEATURE_PICTURE_IN_PICTURE` 的设备，
帧格式为 RGBA8888。Windows 上 `pip.supported()` 返回 `false`，`pip.start()` 抛
`PIP_UNSUPPORTED`。音频播放、进度条/拖动控件和可变帧尺寸暂未提供。

## 方法

| 方法 | 说明 |
|---|---|
| `pip.supported()` | 系统是否支持 PiP（Android 设备能力检查） |
| `pip.info()` | `{ supported, active, width, height, fps, frameBytes, aspectRatio, seamlessResize, controls, playing }` |
| `pip.start(options)` | 进入系统 PiP，返回带帧通道的 `PipSession` |
| `pip.update(options)` | 会话存在时更新画中画比例、无缝缩放、系统操作按钮与播放状态 |
| `pip.stop()` | 退出 PiP 并释放帧通道 |
| `pip.onState(handler)` | 订阅 `pip.state`：`{ state: "entered" \| "exited", width, height }` |
| `pip.onAction(handler)` | 订阅系统 PiP 操作按钮：`{ action: "play" \| "pause" \| "previous" \| "next" \| "live" \| "rewind" \| "forward" }` |
| `pip.onError(handler)` | 订阅壳侧帧解码/尺寸错误：`{ code?, message }` |

`pip.start` 参数：

| 字段 | 说明 |
|---|---|
| `width`、`height` | 应用输出的 RGBA 帧尺寸，16×16 到 1920×1080，总像素不超过 1920×1080 |
| `fps?` | 自动采样频率，1–60，默认 15 |
| `aspectRatio?` | 系统 PiP 窗口比例，例如 `[16, 9]`；默认使用帧尺寸 |
| `seamlessResize?` | Android 12+ 的无缝缩放，默认 `true` |
| `controls?` | 系统操作按钮布局：`none`（默认）、`media`、`mediaOnlyPause`、`mediaLive`、`mediaWithSeek10` |
| `playing?` | 当前是否在播放，决定显示播放还是暂停图标，默认 `false` |
| `source?` | 可选的连续画面源：`HTMLCanvasElement`、`HTMLVideoElement`、`MediaStream`（如 `canvas.captureStream()`） |
| `onError?` | 自动采样源的异步错误回调；手动 `writeFrame` 仍通过 Promise 拒绝报错 |

`start` 返回 `PipSession`：

| 成员 | 说明 |
|---|---|
| `width` / `height` / `fps` / `frameBytes` | 当前会话的帧契约；RGBA 字节数 = `width * height * 4` |
| `update(options)` | 传入 `aspectRatio`、`seamlessResize`、`controls`、`playing` 的任意子集来更新当前会话 |
| `writeFrame(source)` | 写入一帧。支持字节缓冲（必须正好是一帧）、`ImageData`、画布、视频、`ImageBitmap` 等 |
| `stop()` | 停止自动采样、释放帧通道并调用 `pip.stop()` |

`pip.update` 与 `session.update` 参数：`aspectRatio?`、`seamlessResize?`、`controls?`、
`playing?`。返回 `{ controls, playing, aspectRatio, seamlessResize }`。

## 自动画面源

```ts
import { pip } from "@iyexin/mio-api";

if (await pip.supported()) {
  const canvas = document.querySelector("canvas")!;
  const video = document.querySelector("video")!;
  const session = await pip.start({
    width: 480,
    height: 270,
    fps: 15,
    aspectRatio: [16, 9],
    source: canvas, // 自动每帧 drawImage(canvas)
    controls: "mediaOnlyPause",
    playing: true,
    onError: (error) => console.warn("PiP frame pump", error),
  });

  const off = await pip.onState(({ state }) => {
    console.log("PiP", state);
  });
  const offAction = await pip.onAction(({ action }) => {
    if (action === "pause") {
      video.pause();
      void session.update({ playing: false }); // 同步系统播放/暂停图标
    } else if (action === "play") {
      void video.play();
      void session.update({ playing: true });
    }
  });

  // 之后可主动退出
  await session.stop();
  offAction();
  off();
}
```

## 系统操作按钮与运行时更新

`controls` 使用 Android PiP 的预设 RemoteAction 布局，按钮由系统绘制，包括上一首、
播放/暂停、下一首、直播、后退/前进 10 秒等。按钮点击只触发 `pip.action`；页面处理
动作后调用 `pip.update({ playing })` 或 `session.update({ playing })` 同步播放/暂停
图标。播放状态由页面其它按钮改变时，也可以用 `pip.update({ playing })` 更新图标。

在 Android 12+ 上，`controls`、`aspectRatio`、`seamlessResize` 的更新会立即作用于
当前 PiP 窗口。Android 11 及以下，比例和无缝缩放在下一次 `pip.start()` 时生效，
包含播放/暂停按钮的布局可立即刷新图标。

布局预设：

| `controls` | 按钮 |
|---|---|
| `none` | 无按钮（默认） |
| `mediaOnlyPause` | 播放/暂停 |
| `media` | 上一首、播放/暂停、下一首 |
| `mediaLive` | 直播、播放/暂停 |
| `mediaWithSeek10` | 后退 10 秒、播放/暂停、前进 10 秒 |

`pip.onError` 接收壳侧的帧错误，例如 `PIP_FRAME_SIZE_MISMATCH`、
`PIP_FRAME_DECODE_FAILED`。自动采样源的错误通过 `pip.start({ onError })` 回调；
手动 `writeFrame` 的错误由返回的 Promise 拒绝。

`canvas.captureStream()` 返回的 `MediaStream` 也可直接作为 `source`：SDK 在后台创建
一个隐藏的 `<video>` 接收该流，按 `fps` 把当前帧画到目标尺寸的离屏画布，再把 RGBA
字节写入帧通道。PiP 期间 WebView 仍在底层运行，可继续产生画布或媒体流帧。

`HTMLVideoElement` 作为 `source` 时同样按 `fps` 读取当前播放帧；`HTMLCanvasElement`
则自动采样其最新内容。没有 `source` 时由应用自行调用 `writeFrame`：

```ts
const session = await pip.start({ width: 320, height: 180, fps: 10 });
const image = ctx.getImageData(0, 0, 320, 180);
await session.writeFrame(image);       // ImageData 可以不是目标尺寸，会被缩放
await session.writeFrame(rgbaBytes);   // 也可直接提供 320*180*4 字节
```

## 数据面与背压

`pip.start` 在壳侧创建一条 `kind = pip.frames`、`lane = bulk` 的单向数据通道。每帧
恰好是 `width * height * 4` 个 RGBA8888 字节，帧内按顺序分片（单块 ≤ 64 KiB）；
`channel.done` 之前不会积压超过 credit 窗口的数据。解码后的旧帧会被替换并 `dispose`，
页面停止写入或释放通道时壳会重置会话并退出 PiP。

帧通道与其它数据通道使用同一套协议、`credit`、`reset` 和取消语义，控制 WebSocket
只传 `pip.start` / `pip.stop` 等小消息和 `pip.state` 事件。

## 生命周期

- `pip.start` 成功返回表示系统接受了进入请求；实际进入以 `pip.state` 的
  `entered` 为准（Android 的 PiP 状态回调由插件转发）。
- 用户点系统 PiP 的关闭/展开按钮时，壳收到 `exited` 后会释放帧通道并移除帧画面。
- `pip.stop()` 会让 Activity 回到前台，然后清理壳侧会话；重复调用是安全的。
- 进程被系统杀掉后，PiP 窗口随之结束，不保留最后一张帧。
- PiP 仅通过 `pip.start()` 显式进入；离开应用时自动进入系统 PiP 不在当前 API 范围内。

## 平台说明

- **Android**：`simple_pip_mode` 插件负责 `PictureInPictureParams`、系统窗口尺寸比例
  和进入/退出回调；Mio 在 `AndroidManifest.xml` 中声明 `supportsPictureInPicture`。
  Mio 的 Flutter 壳模板已包含所需 Android 配置。
- **Windows**：暂未提供。`pip.supported()` 为 `false`，不启动帧通道。
- **iOS/macOS/Linux**：当前 Mio 应用目标不包含这些平台，未提供。

错误码：`PIP_UNSUPPORTED`（设备/平台/插件不支持）、`PIP_ALREADY_ACTIVE`（会话已准备或
正在 PiP）、`PIP_FAILED`（系统拒绝进入或帧渲染失败）、`PIP_STOPPED`（会话已停止后
再写帧）。
