# TCP

页面直接控制一条到 `host:port` 的原始 TCP 连接。控制调用（连接、选项、关闭、流控）走
JSON-RPC 桥；**字节不走**：每条连接有自己的 WebSocket，两边都是二进制帧，没有 base64、没有
逐块 JSON。

```ts
import { tcp } from "@iyexin/mio-api";

const conn = await tcp.connect({ host: "127.0.0.1", port: 9000 });

conn.onData((chunk) => console.log("got", chunk.length, "bytes"));
conn.onClose(({ code, reason }) => console.log("closed", code, reason));

conn.send("hello");                    // 字符串按 UTF-8 编码
conn.send(new Uint8Array([1, 2, 3]));  // 二进制视图直接发送，不复制
conn.send(arrayBuffer);

await conn.finish(); // 只关闭发送方向（FIN），仍然可以继续接收
// 或者
await conn.close();  // 两端都关
```

## 方法

| 方法 | 说明 |
|---|---|
| `tcp.connect(options)` | 建立 TCP 连接并打开数据通道，返回 `TcpConnection` |
| `tcp.list()` | 壳当前保留的所有连接 `TcpInfo[]` |
| `tcp.info(id)` | 单条连接的状态与计数 |
| `conn.send(data)` | 写数据：`string`（UTF-8）、`ArrayBuffer` 或 TypedArray 视图 |
| `conn.onData(handler)` | 收到远端数据，`handler(chunk: Uint8Array)`；返回取消函数 |
| `conn.onClose(handler)` | 数据通道关闭，`handler({ code, reason })`；返回取消函数 |
| `conn.closed` | `Promise<{ code, reason }>`，通道关闭时兑现 |
| `conn.state` | `"open"` / `"closed"` |
| `conn.bufferedAmount` | 浏览器侧待发送的字节数（发送背压用） |
| `conn.pause()` / `conn.resume()` | 暂停 / 恢复壳从 TCP 套接字读取 |
| `conn.finish()` | 半关闭：冲刷写缓冲并发送 FIN，仍可接收 |
| `conn.close()` | 优雅关闭：冲刷后关闭两端 |
| `conn.destroy()` | 立即关闭：丢弃未发送数据并重置连接 |
| `conn.setOption({ noDelay? })` | 运行时修改套接字选项 |
| `conn.info()` | 当前 `TcpInfo` |

`TcpConnection` 的属性：`id`、`host`、`port`。

`tcp.connect` 的选项：

| 选项 | 默认 | 说明 |
|---|---|---|
| `host`、`port` | 必填 | 目标地址和端口（1–65535；主机名会解析） |
| `timeoutMs` | `10000` | 连接超时；`0` 交给操作系统 |
| `noDelay` | `true` | 关闭 Nagle 算法（低延迟优先） |
| `localAddress`、`localPort` | OS 选择 | 绑定本地地址 / 端口再连接 |
| `idleTimeoutMs` | `0` | 双向都无流量这么多久后自动关闭；`0` 不启用 |
| `windowBytes` | `262144` | 下游流控窗口，见下文 |

## 底层 RPC

`TcpConnection` 的每个方法对应一个桥方法；直接调用 `Mio.invoke` 也可以，但通常不需要：

| 桥方法 | 参数 | 说明 |
|---|---|---|
| `tcp.connect` | 见上表 | 建立连接，返回 `TcpInfo` 加一次性通道 `url` |
| `tcp.list` | — | 所有连接 |
| `tcp.info` | `{ id }` | 单条连接状态与计数 |
| `tcp.pause` | `{ id }` | 暂停读取 |
| `tcp.resume` | `{ id }` | 恢复读取 |
| `tcp.finish` | `{ id }` | 半关闭（发 FIN，继续接收） |
| `tcp.close` | `{ id, force? }` | 关闭两端；`force: true` 立即丢弃未发送数据 |
| `tcp.setOption` | `{ id, noDelay? }` | 修改套接字选项 |
| `tcp.ack` | `{ id, bytes }` | 确认已收到 `bytes` 字节（`TcpConnection` 自动调用） |

## 关闭原因

`onClose` / `closed` 的 `reason`：

| reason | 场景 |
|---|---|
| `remote closed` | 远端关闭了连接（FIN/RST） |
| `closed` | 页面调用 `close()` |
| `destroyed` | 页面调用 `destroy()` |
| `idle` | 超过 `idleTimeoutMs` 没有流量 |
| `socket error` | 套接字出错 |
| `write after finish` | `finish()` 之后还在写；通道以 `1008` 关闭 |
| `no channel` | `connect` 之后 15 秒内页面没有接上数据通道 |
| `shutdown` | 壳退出，所有连接被关闭 |

`code` 是 WebSocket 关闭码：`1000` 正常、`1003` 只接受二进制帧、`1008` 违反协议、
`1011` 套接字或通道错误、`1006` 浏览器报告的异常关闭。

## 错误码

| 错误码 | 场景 |
|---|---|
| `TCP_CONNECT_FAILED` | 连接被拒绝 / 地址不可达 / 解析失败 |
| `TCP_TIMEOUT` | 连接超时 |
| `TCP_LIMIT` | 并发连接数达到上限（64） |
| `TCP_NOT_FOUND` | `id` 不存在或已关闭 |
| `TCP_ERROR` | 其它套接字错误（例如无法生成通道 URL） |
| `TCP_CLOSED` | 在已关闭的连接上 `send()`（页面侧） |
| `TCP_WRITE_CLOSED` | 在 `finish()` 之后 `send()`（页面侧） |
| `TCP_CHANNEL_FAILED` | 数据通道没能打开（页面侧） |
| `BAD_REQUEST` | 参数缺失或非法（端口、窗口大小等） |

## 流控与效率

数据通路完全不经过 JSON 或 base64，且两个方向都不会无限缓冲：

- **壳 → 页面**：壳最多允许 `windowBytes` 字节处于"已发但未确认"状态（`TcpInfo.inFlight`）。
  页面在把消息交给 `onData` 回调之后确认（攒到窗口的 1/4 或 4 ms 发一次，走 `tcp.ack`）；
  确认到达前 TCP 套接字保持暂停（对端窗口随之关闭）。`onData` 处理得慢，壳就不会继续读套接字。
- **页面 → 壳**：壳写 TCP 套接字时若积压超过同一窗口，就暂停读取 WebSocket；浏览器侧的
  `conn.bufferedAmount` 随之增长，页面可以据此节流自己的 `send()`。
- **显式控制**：`conn.pause()` / `conn.resume()` 直接停 / 启壳对套接字的读取，用于应用层的
  背压（例如消费端在渲染一帧之前不希望再来数据）。
- **零拷贝视图**：`send()` 接受 TypedArray 视图直接交给浏览器；`onData` 收到的是 `Uint8Array`
  视图（若要在回调之外保留数据，需要自己复制）。
- **分块**：套接字读到的每块数据直接作为一个二进制帧发出，不做二次拆分。发送大量小数据时，
  自行合并成较大的块（例如 64 KB–1 MB）可以显著减少帧开销。
- 默认开启 `TCP_NODELAY`；默认没有空闲定时器（只有配置了 `idleTimeoutMs` 才会有）。

本机环回实测（Windows，8 MB，Dart 测试进程）：壳→页面约 80 MB/s、页面→壳约 110 MB/s、
echo 往返约 58 MB/s；打包后的应用（WebView 页面，16 MB echo）约 174 ms。

数据通道的线协议（只有在绕过 `TcpConnection` 直接写 `/__mio__/tcp` 时才需要关心）：

```text
页面 → 壳   二进制帧   写入 TCP 套接字的字节
壳 → 页面   二进制帧   从 TCP 套接字读到的字节
```

确认不在这条通道上，而是 `tcp.ack { id, bytes }` 走 JSON-RPC 桥：壳在 TCP 写缓冲满时会
暂停数据通道，如果确认排在暂停的数据后面，两个方向会互相卡死。

通道 URL 由 `tcp.connect` 返回，里面是一个一次性、30 秒有效的 ticket；升级请求必须带上
应用自己的 `Origin`，ticket 用一次即失效。

> 与 `http` 一样，`tcp.connect` 可以连任意主机和端口，不受额外的权限限制：页面就是应用
> 本身。不要在页面里执行来自不可信来源的脚本。

## 与 `http` 的关系

`http` 是"发一个请求、读一个响应"的封装；`tcp` 是原始字节流：没有协议解析、没有请求头，
什么时候发、发多少、什么时候半关闭都由页面决定。需要 TLS 时用 `http`（它带证书与代理
配置），`tcp` 只做明文 TCP。
