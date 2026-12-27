# 原生库

加载共享库并调用其中的 C 符号；库文件必须随应用打包或放在可执行文件旁边。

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

```text
dist/native/
  arm64-v8a/libdemo.so     # Android arm64
  x86_64/libdemo.so        # Android x64（模拟器）
  x64/demo.dll             # Windows
```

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

## 运行时约束

- 每个库有常驻执行上下文，`call` 依次执行，不阻塞界面；
- 库驻留到应用退出，不支持热替换；
- 原生代码崩溃会结束整个应用；需要隔离时可将重活交给独立进程（Windows 可用 `processApi`）；
- `mio dev` 不加载原生库：开发模式没有应用归档，`nativeApi` 返回 `NATIVE_UNAVAILABLE`。
