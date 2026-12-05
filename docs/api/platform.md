# 平台与视口

运行平台信息、视口与输入法契约、系统栏。视口是 `layout` / `visual` / `insets` / `ime` 四段式，CSS 变量只镜像这些数字。

## platform

| 方法 | 返回 |
|---|---|
| `platform.info()` | `{ os, osVersion, locale, processors, platform, abi }` |
| `platform.viewport()` | 视口快照 `{ layout, visual, insets, ime, scale }`，逻辑像素；见「视口与键盘」 |
| `platform.display()` | 已弃用，用 `platform.viewport()`；`{ scaleFactor, bounds, workArea?, window? }` |
| `platform.insets()` | 已弃用，用 `viewport().insets`；安全边距 `{ top, right, bottom, left }` |
| `platform.setSystemBars({ statusBar?, navigationBar?, statusBarColor?, statusBarIcons?, navigationBarColor?, navigationBarIcons? })` | Android 系统栏：显示/隐藏、图标明暗、颜色；返回实际生效的状态 |
| `platform.systemBars()` | 当前状态 `{ statusBar: { visible, mode, icons }, navigationBar: {...}, colors }` |
| `platform.keepAwake(enabled)` | 保持屏幕常亮（Android、Windows） |
| `platform.orientation(mode)` | 锁定方向：`auto` / `portrait` / `landscape`（Android） |

## 视口与键盘

Android 16（targetSdk 36）起系统强制 edge-to-edge：窗口就是整块屏幕，页面画到状态栏、刘海
和导航栏下面，应用无法退出这个模式。窗口**不会**因为输入法弹出而改变大小
（`adjustNothing`——否则平台视图每帧重排，键盘动画就会卡），所以页面需要自己知道
"窗口多大、现在能看见多少、被系统盖住多少、键盘多高"。

`platform.viewport()` / `app.viewport` 把四件事**分开**给：

```js
{
  layout: { width: 412, height: 892 },          // 窗口；键盘弹出时不变
  visual: { width: 412, height: 592, top: 0 },  // 可见区域；高度已扣掉键盘
  insets: { top: 24, right: 0, bottom: 16, left: 0 },  // 系统栏与刘海，不含键盘
  ime: { height: 300, visible: true },          // 键盘；收起时 height 为 0
  scale: 2.625                                  // devicePixelRatio
}
```

- `layout` 用来铺背景：整块屏幕都归页面，背景要画到系统栏下面才不出现色块；
- `visual` 用来定内容高度、算滚动区域，键盘弹出时它变小；
- `insets` 只描述系统栏和刘海遮住的量，**不含键盘**；
- `ime` 只描述键盘，收起时为 0。

不再有"高度里已经偷偷扣掉键盘"这种隐式行为，也不需要自己把 `insets` 和键盘高度相减。
`visual.top` 恒为 0：壳不做平移（`adjustNothing`），保留该字段是为了和浏览器的
`visualViewport.offsetTop` 对齐。

桥把这些数字镜像成 `<html>` 上的 CSS 变量（只在真正变化时写，一帧最多写一次）：

| 变量 | 来自 |
|---|---|
| `--mio-layout-width` / `--mio-layout-height` | `layout` |
| `--mio-visual-width` / `--mio-visual-height` | `visual` |
| `--mio-inset-top` / `-right` / `-bottom` / `-left` | `insets` |
| `--mio-ime-height` | `ime.height` |

变量只表达数据，不表达策略：要"键盘把底部元素顶起来"，自己写公式。

### 三种常见布局

**整屏背景**（背景铺到系统栏下，内容各管各的）：

```css
html, body { margin: 0; height: 100%; }
.app-shell { min-height: var(--mio-layout-height, 100dvh); }
```

**内容避开键盘**（列表、表单；键盘出现时容器变矮）：

```css
.screen {
  height: var(--mio-visual-height, 100dvh);
  overflow: auto;
  padding-bottom: max(var(--mio-ime-height, 0px), var(--mio-inset-bottom, 0px));
}
```

**贴底输入区**（安全区用 padding，键盘只做位移——合成器动画，不重排）：

```css
.composer {
  position: fixed;
  right: 0;
  bottom: 0;
  left: 0;
  padding-bottom: var(--mio-inset-bottom, env(safe-area-inset-bottom, 0px));
  transform: translateY(calc(-1 * max(var(--mio-ime-height, 0px) - var(--mio-inset-bottom, 0px), 0px)));
  will-change: transform;
}
```

`padding` / `height` 不要跟着键盘每帧变：那是布局，会重排；只有 `transform` 和 `opacity`
是合成器动画。

在壳里**不要**再混用 `visualViewport`：它的时序和壳上报的不一致。真实浏览器里
（`mio dev` 的预览，或没有视口桥的旧壳），bootstrap 退回到 `visualViewport` 填
`--mio-ime-height` / `--mio-visual-*` / `--mio-layout-*`；安全区在浏览器里读不到，
`--mio-inset-*` 保持未设置，由使用处的 `env()` 兜底。

### 系统栏

`statusBar` / `navigationBar` 控制显示方式：

| 值 | 行为 |
|---|---|
| `visible` | 正常显示 |
| `hidden` | 隐藏；从屏幕边缘划出后保持显示，直到再次设置 |
| `immersive` | 隐藏（沉浸）；划出时短暂显示，随后自动隐藏 |

`statusBarIcons` / `navigationBarIcons`：`light` 表示浅色图标（适合深色背景），`dark` 表示
深色图标（适合浅色背景）。

启动时的默认值来自配置：`android.statusBar` 决定状态栏行为，`window.theme` 决定图标明暗
（深色主题用浅色图标），页面不需要在加载后再补一次。运行时修改：

```ts
await platform.setSystemBars({ statusBar: "immersive" });
```

**状态不会被保存**：`setSystemBars` 只作用于当前这次前台会话。应用退到后台再回到前台
（或 Activity 因配置变化被重建）后，系统栏会回到启动配置，需要**重新调用一次**。
做法：把设置抽成一个函数，在 `app.onLifecycle` 收到 `resumed` 时调用它。

```ts
async function applyBars() {
  await platform.setSystemBars({ statusBar: "immersive", statusBarIcons: "light" });
}

platform.onLifecycle((state) => {
  if (state === "resumed") void applyBars();
});
```

查询当前状态，以及监听用户把隐藏的状态栏划出来：

```ts
const bars = await platform.systemBars();
// { statusBar: { visible: true, mode: "visible", icons: "dark" },
//   navigationBar: { ... }, colors: false }

platform.onSystemBars((state) => {
  // 用户划出/收回隐藏的系统栏时触发
  console.log(state.statusBar.visible, state.statusBar.mode);
});
```

`mode` 是当前行为：显示时是 `visible`，隐藏时是 `hidden` 或 `immersive`。`setSystemBars`
返回的也是同一份状态，可以直接当查询用。

**颜色**：`statusBarColor` / `navigationBarColor` 只在 Android 14 及更早生效；Android 15+
强制 edge-to-edge，颜色被系统忽略（`colors: false`），状态栏区域显示的是页面自己的背景。

**图标**：暗色主题下让图标变浅，不依赖系统主题时用 `__MIO__.theme`：

```ts
const dark =
  window.__MIO__?.theme === "dark" ||
  window.matchMedia("(prefers-color-scheme: dark)").matches;
await platform.setSystemBars({
  statusBarIcons: dark ? "light" : "dark",
  navigationBarIcons: dark ? "light" : "dark",
});
```

主题在应用内切换时，用应用自己的主题状态调用同一段，并在切换后重新调用一次；需要跟随系统
主题时监听：

```ts
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", syncBars);
```

`window.theme` 固定为 `dark` / `light` 时，Android 12+ 会切换应用夜间模式，页面里的
`prefers-color-scheme` 与开屏图一致；Android 11 及更早没有按应用切换夜间模式的系统接口，
壳只负责开屏图和状态栏图标，页面要一致时读 `__MIO__.theme`。
