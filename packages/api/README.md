# @iyexin/mio-api

Web 侧 Mio API 与 bootstrap bridge。

```bash
npm install @iyexin/mio-api
```

```ts
import { Mio, app, fs, clipboard, nativeApi, processApi } from "@iyexin/mio-api";

await Mio.ready;
console.log(await app.info());
await fs.writeText("notes/hello.txt", "hello");
await clipboard.writeText("Hello from the shell");

// Binary I/O uses the standard web types: streams, Range and AbortSignal.
const res = await fs.open("video/clip.mp4");
for await (const chunk of res.body!) hash.update(chunk);
el.src = await fs.url("media/cover.png"); // short-lived URL, no bridge token
await fs.save("backup.zip", await (await fetch(zipUrl)).blob());

// Native library with a small scalar ABI (Android + Windows).
const lib = await nativeApi.load("demo");
const sum = await nativeApi.call(lib.handle, "mio_add", "i32(i32,i32)", [2, 3]);

// Windows only: start a sidecar; stdio are standard Web streams over binary channels.
const child = await processApi.spawn({ path: "sidecar/helper.exe" });
const reader = child.stdout.getReader();
await child.stdin.write("ping\n");
await child.stdin.close();
const { value } = await reader.read();

// Android PiP: frames are RGBA bytes; system action buttons arrive as events.
// import { pip } from "@iyexin/mio-api";
// const pipSession = await pip.start({ width: 480, height: 270, source: canvas, controls: "mediaOnlyPause" });

// BLE (Android + Windows): scanning, GATT read/write and notifications.
// import { ble } from "@iyexin/mio-api";
// await ble.startScan({ services: ["180d"] });
// await ble.connect(id, { license: "nonprofit" }); // or "commercial" with a license
```

- `bootstrap.js` 是零依赖的 classic script，由运行时注入，也可被打包器 import；
- `index.ts` 是类型封装，所有调用返回 Promise；
- `window.Mio` 与 `Mio` 共用同一个 bridge；
- 错误带符号码 `code`（`FS_FORBIDDEN` 等）与数字 `rpcCode`。

完整 API 见仓库 `docs/api.md`。
