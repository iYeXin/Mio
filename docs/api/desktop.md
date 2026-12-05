# 桌面（Windows）

托盘、窗口控制与子进程。这些接口在 Android 上不存在，调用会返回 `UNSUPPORTED`。

## tray（Windows）

| 方法 | 说明 |
|---|---|
| `tray.set({ icon?, tooltip?, menu? })` | 设置托盘图标、提示与菜单；`icon` 是沙箱内的 PNG |
| `tray.remove()` | 移除托盘 |
| `tray.onClick(handler)` | `{ button: "left" \| "right" }` |
| `tray.onMenu(handler)` | `{ id, label }` |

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
