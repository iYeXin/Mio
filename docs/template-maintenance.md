# 模板维护

模板是**预编译产物**，不入库（`packages/cli/templates/{android,windows}` 被
`.gitignore` 忽略）。它们作为 GitHub Release 资产分发，`mio build` 需要时下载并缓存。

改壳（`shell/` 下的 Dart/Kotlin/C++）之后必须重建模板，否则用户拿到的还是旧壳。

## 本地重建

```powershell
./scripts/build-templates.ps1                 # Android（universal + arm64）+ Windows
./scripts/build-templates.ps1 -Platform android -SkipUniversal
```

壳的依赖带了一条 Gradle 配置：`flutter_local_notifications` 需要 core library desugaring，
所以 `shell/android/app/build.gradle.kts` 里有 `isCoreLibraryDesugaringEnabled` 与
`coreLibraryDesugaring("com.android.tools:desugar_jdk_libs")`。再加插件时先确认它的
`compileSdk` 要求不高于模板当前值（37），否则构建会被 `checkDebugAarMetadata` 拦下。
当前 `simple_pip_mode` 2.0.0 需要 compileSdk 37（Android 平台 37）；升级 Flutter/插件前
先确认 CI 能装到对应平台。

模板还依赖 `flutter_blue_plus` 2.3.17（Android + Windows）。Android 模板清单显式声明
`BLUETOOTH_SCAN` / `BLUETOOTH_CONNECT` 以及 Android 11 及以下的旧 BLE 权限和
`ACCESS_FINE_LOCATION`（`maxSdkVersion=30`）；重建模板后 `capabilities.bluetooth`
才能正确保留它们。该插件 2.x 采用 FlutterBluePlus License；发版前确认项目的用途与
许可证选择，Mio 的 BLE `connect` 强制调用方声明 `nonprofit` 或 `commercial`。

脚本做的是：

```text
flutter build apk --release -t lib/main_android.dart --target-platform android-arm,android-arm64,android-x64
flutter build apk --release -t lib/main_android.dart --target-platform android-arm64
flutter build windows --release -t lib/main_windows.dart
→ packages/cli/templates/android/mio-shell-{universal,arm64}.apk
→ packages/cli/templates/windows/（整个 Release 目录）
```

需要 Flutter 3.47+；Android 需要 SDK/JDK，Windows 需要 Visual Studio。x64 模板默认不发布，
需要时用 `--target-platform android-x64` 单独构建。

### Flutter SDK：WebView 滚动优化（2026-12-27 核对）

[flutter/flutter#195861](https://github.com/flutter/flutter/pull/195861)
（`Defer TLHC PlatformViewWrapper frame post and avoid initial 1x1 buffer resize`，
2026-11-05 合入 master）优化 Android Texture Layer Hybrid Composition 的
`PlatformViewWrapper`：把平台视图的 `unlockCanvasAndPost` 延迟到当前 traversal 后，
避免在 `performTraversals()` 内同步提交 RenderThread 帧；同时先按真实尺寸设置
`ImageReader`，去掉创建时多余的 1×1 分配。PR 作者在 Pixel 9 上测得 WebView 滚动约
70 fps → 120 fps；只影响 Android 的 TLHC 平台视图，对 Windows 无影响。

合入核对：该 commit 不包含在本地固定的 Flutter 3.47.8、3.47.9、3.50.0–3.50.4
稳定版中；当前（2026-12-21 发布的 3.50.4）仍是最新稳定版，包含它的最近预发布是
3.51.0-0.x.pre / 3.52.0-0.x.pre（beta 3.52.0-0.2.pre 也已包含）。升级 Flutter 后可用
`git -C <flutter-sdk> merge-base --is-ancestor 9d41d2b8cbf HEAD` 复核；在它进入
稳定版前不要为这一项把模板发布切到 beta。

本地存在模板时，`mio build` 会**优先使用本地目录**（`source: local`），不会联网。

## 发布

打标签即触发 `.github/workflows/release.yml`：

1. `android` job：在 ubuntu 上构建三份 APK；
2. `windows` job：在 windows 上构建并用 `Compress-Archive` 打成 `mio-windows.zip`
   （归档根目录就是模板目录，CLI 解包后要能直接看到 `data/`）；
3. `publish` job：`scripts/write-template-manifest.mjs` 生成 `manifest.json`
   （sha256、大小、apiVersion、templateVersion），连同五个文件一起挂到 Release。

```powershell
git tag -a v0.1.0 -m "Mio 0.1.0"
git push --follow-tags
```

## 用户侧解析顺序

1. 显式指定：`--template <path>`、`mio.config.json` 的 `android.template` /
   `windows.templateDir`、环境变量 `MIO_ANDROID_TEMPLATE` / `MIO_WINDOWS_TEMPLATE`；
2. 本地模板目录（仓库 checkout 里由上面脚本生成）；
3. 缓存：`%LOCALAPPDATA%\mio\templates\<cli版本>\`（Linux/macOS 用 `$XDG_CACHE_HOME` 或 `~/.cache`）；
4. 从 `https://github.com/iYeXin/Mio/releases/download/v<cli版本>/` 下载并校验 sha256。

校验规则：

- 模板 manifest 的 `apiVersion` 主版本必须与 CLI 一致，否则拒绝使用；
- 单 ABI 模板必须真的包含 `arm64-v8a` / `x86_64`；不匹配会提示用哪个 `--target-platform` 重建；
- 显式指定单个 APK 时，CLI 校验 zip 结构（`AndroidManifest.xml` + `libapp.so`）。

## 实验模板（上游引擎对比）

正式模板固定用 stable 渠道的 Flutter（见 `.github/workflows/release.yml`），
但有些引擎性能改动只在 master 上。验证这类改动时用手动触发的
`.github/workflows/experimental.yml`：

- 输入 `channel`（默认 `master`）、可选的 `flutter_version`、`label`（写进
  `MIO_TEMPLATE_VERSION`，便于在诊断里区分）和 `abis`（默认只打 `arm64`）；
- 产物是 workflow 工件 `android-experimental-templates`，**不发布 Release、不发 npm**，
  不会影响正式模板的 `v<version>` 资产；
- 本地用它构建实验包：先 `gh run download <run-id> -R iYeXin/Mio -n
  android-experimental-templates -D /tmp/mio-exp`，再设
  `MIO_ANDROID_TEMPLATE=/tmp/mio-exp/mio-shell-arm64.apk` 跑 `mio build`；
- master 引擎每夜在变，实验包只用于对比测试，确认收益后再等包含该改动的 stable
  并把 `release.yml` 里的 `flutter-version` 提上去。
- 已知坑：master 的 AGP 最低版本会高于本项目，工作流用
  `--android-skip-build-dependency-validation` 宽过；`nativeapi` 0.5.10 的入口库会导出
  只给独立运行时用的 `run_native_app.dart`（依赖 Dart 3.13 的 `Isolate.create`），
  在 Dart 3.14+ 上编不过，工作流在 `pub get` 之后把那条条件导出删掉再构建。

## Web 模板

`templates/web` 是脚手架源；`packages/cli/templates/web` 是 CLI 内置副本（**这份入库**）。
修改后同步：

```powershell
Remove-Item packages/cli/templates/web -Recurse -Force
New-Item packages/cli/templates/web -ItemType Directory
Copy-Item templates/web/* packages/cli/templates/web -Recurse
Remove-Item packages/cli/templates/web/{node_modules,dist,build,.mio} -Recurse -Force
```

## 同步后验证

1. `pnpm -r test` + `cd shell && flutter analyze && flutter test`；
2. 用临时 app 走 CLI 全流程：`mio build --platform windows --skip-web`，启动产物确认页面加载；
3. 桥协议改动时跑 `tools/verification/process`（进程 API）与 `tools/verification/native`
   （原生 API，18 项检查）；
4. 打标签后确认 Release 里五个资产齐全，`manifest.json` 的 apiVersion 与 CLI 一致。
