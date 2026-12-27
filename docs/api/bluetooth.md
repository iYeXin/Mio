# 蓝牙低功耗（BLE）

`ble` 基于 **flutter_blue_plus 2.3.17**，覆盖适配器状态、扫描、连接、GATT 服务发现、
特征读写、通知/指示、MTU 与 RSSI。Android 使用该插件的 Android 后端，Windows 使用
WinRT 后端。

> **许可证**：flutter_blue_plus 2.x 使用 FlutterBluePlus License 1.6。个人、非营利、
> 教育机构等非商业用途免费；**营利性使用需要向插件作者购买商业许可**。调用
> `ble.connect` 时需显式传入 `license: "nonprofit" | "commercial"`；请按实际用途选择。
> 详见 flutter_blue_plus 的 LICENSE / NOTICE 及插件主页。

## 配置

Android 上 BLE 权限属于可选能力；在 `mio.config.json` 显式声明：

```json
{ "capabilities": { "bluetooth": true } }
```

模板 APK 包含 Android 12+ 的 `BLUETOOTH_SCAN`（`neverForLocation`）和
`BLUETOOTH_CONNECT`，以及 Android 11 及以下的 `BLUETOOTH`、`BLUETOOTH_ADMIN`、
`ACCESS_FINE_LOCATION`（`maxSdkVersion=30`）。声明了 `capabilities` 但没有
`bluetooth: true` 时，这些权限会在构建时被裁掉；不写 `capabilities` 时保留模板默认
权限。Android 的运行时权限弹窗由 flutter_blue_plus 在扫描/连接时触发；Windows 无需
清单权限。

`app.info().features.bluetooth` 在 Android/Windows 为 `true`；实际使用前请通过
`await ble.supported()` 检查平台支持，并监听 `onAdapterState` 获取适配器状态。

## 方法

| 方法 | 说明 |
|---|---|
| `ble.supported()` | 当前平台/设备是否支持 BLE |
| `ble.info()` | `{ supported, state, scanning }`，`state` 见下表 |
| `ble.startScan(options?)` | 开始扫描；选项：`services?`、`names?`、`timeoutMs?`（1–300000）、`continuousUpdates?` |
| `ble.stopScan()` | 停止扫描 |
| `ble.devices()` | 当前/上次扫描缓存的设备列表，按 id |
| `ble.connected()` | 当前已连接设备 `{ id, name }[]` |
| `ble.connect(id, options)` | 连接；`options` 必填 `license`，另有 `timeoutMs?`（1000–120000，默认 20000）、`mtu?`（23–517，默认 512） |
| `ble.disconnect(id, options?)` | 断开连接；`timeoutMs?` 默认 20000 |
| `ble.discover(id)` | 发现 GATT 服务/特征/描述符，返回服务、属性与实例 id |
| `ble.read(id, service, characteristic, { instanceId? })` | 读取特征值，返回 `Uint8Array` |
| `ble.write(id, service, characteristic, data, options?)` | 写特征；`data` 为 `Uint8Array`/`ArrayBuffer`/字符串；默认带响应，`withoutResponse?`、`allowLongWrite?`、`instanceId?` |
| `ble.setNotify(id, service, characteristic, enabled, { instanceId? })` | 启用/关闭通知或指示；开启后值通过 `ble.value` 事件到达 |
| `ble.requestMtu(id, mtu)` | Android 协商 ATT MTU（23–517），返回实际 `{ mtu }` |
| `ble.readRssi(id)` | 读取已连接设备 RSSI，返回 `{ rssi }` |

适配器状态：`unknown`、`unsupported`、`unauthorized`、`turnedOn`、`turnedOff`、
`turningOn`、`turningOff`。Android 上首次使用可能先得到 `unauthorized`/`turnedOff`，
在用户授权或打开蓝牙后通过 `ble.adapterState` 事件更新。

### 蓝牙事件

事件通过控制 WebSocket 的 `Mio.on(name, handler)` 送达；SDK 提供类型化订阅函数，
均返回取消订阅函数：

| 事件 / 订阅 | 数据 |
|---|---|
| `ble.adapterState` / `ble.onAdapterState` | `state: BleAdapterState` |
| `ble.scanResult` / `ble.onScanResult` | `{ id, name, rssi, connectable, services, manufacturerData, serviceData, txPower, timeStamp }` |
| `ble.scanState` / `ble.onScanState` | `scanning: boolean` |
| `ble.connection` / `ble.onConnection` | `{ id, state: "connected" \| "disconnected" }`；流级错误可能带 `error` |
| `ble.value` / `ble.onValue` | `{ id, service, characteristic, instanceId, value: Uint8Array }` |
| `ble.error` / `ble.onError` | `{ message }`：后台流/扫描错误 |

`scanResult` 会按 id 缓存并对未变化的结果去重；`continuousUpdates: true` 时 RSSI/名称
变化会再次发出同一 id。新的一次 `startScan` 会清空旧缓存。扫描的 `timeoutMs` 到期后
适配器停止扫描，`ble.scanState` 发出 `scanning: false`，缓存仍可用 `ble.devices()` 取。

`manufacturerData` 是 `{ companyId, data: Uint8Array }[]`，`serviceData` 是
`{ service, data: Uint8Array }[]`。`ble.connect` 成功只代表链路已连接；读写/通知前
先调用 `ble.discover(id)`。

## 使用示例

```ts
import { ble } from "@iyexin/mio-api";

const offValue = await ble.onValue(({ id, characteristic, value }) => {
  if (id === deviceId && characteristic.toLowerCase().includes("2a37")) {
    console.log("heart rate bytes", value);
  }
});
const offScan = await ble.onScanResult((device) => {
  console.log(device.id, device.name, device.rssi);
});

if (await ble.supported()) {
  await ble.startScan({ services: ["180d"], timeoutMs: 8000 });
  // 假设 deviceId 是之前从 ble.scanResult 得到的设备 id
  await ble.connect(deviceId, {
    license: "nonprofit", // 营利性使用请填写 "commercial" 并取得对应许可
    mtu: 247,
  });
  const { services } = await ble.discover(deviceId);
  console.log(services);

  const heartRateService = services.find((service) =>
    service.uuid.toLowerCase().includes("180d"),
  )!;
  const heartRate = heartRateService.characteristics.find(
    (item) => item.properties.notify,
  )!;

  await ble.setNotify(deviceId, heartRateService.uuid, heartRate.uuid, true, {
    instanceId: heartRate.instanceId,
  });

  await ble.write(deviceId, "180d", "2a39", new Uint8Array([1]));
  const value = await ble.read(deviceId, "180d", "2a38");
  console.log(value);
  await ble.disconnect(deviceId);
}
```

UUID 可使用 16-bit 简写（如 `"180d"`）或 128-bit 字符串，flutter_blue_plus 的 `Guid`
会比较规范化后的值。同一服务和特征可能出现重复 UUID，此时从 `discover` 读取
`instanceId` 并传给 `read`/`write`/`setNotify`。

## 数据与限制

- BLE 特征值受 ATT MTU 约束（通常是 20 字节起，最大 512 字节）；`ble.write` 最多接受
  512 字节，超过时返回 `BAD_REQUEST`。较大数据请自行分片后写入。
- 由于值很小，BLE 特征值和扫描广播数据在控制 WebSocket 上用 base64 承载；SDK 的
  `Uint8Array` 接口会自动编码/解码。大块应用数据请自行分片。
- 扫描过滤 `services`/`names` 为空表示不过滤。后台长期扫描、自动重连、配对/绑定、
  descriptor 读写、Service Changed 订阅和 bonding API 暂未暴露；当前连接为手动连接，
  断开后不会自动重连。
- Windows 通过 `flutter_blue_plus_winrt` 工作，可用协议能力取决于系统 WinRT 蓝牙栈。
- 错误码：`BAD_REQUEST`（参数/base64/长度）、`BLE_FAILED`（插件或系统错误，message
  保留插件描述）、`BLE_CHARACTERISTIC_NOT_FOUND`（未发现对应服务/特征/实例）。
