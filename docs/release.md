# 发布流程

## 版本模型

Mio 有三个独立演进的版本号：

| 版本 | 位置 | 含义 |
|---|---|---|
| `MIO_CLI_VERSION` | 各 `package.json`（`packages/cli/src/constants.ts` 从它派生） | CLI 与 npm 包的版本，当前 `3.0.1` |
| `MIO_API_VERSION` | `packages/cli/src/constants.ts`、`shell/lib/src/api.dart`、`@iyexin/mio-api` | 桥契约版本，当前 `3.0.0` |
| `mioTemplateVersion` | `shell/lib/src/api.dart` | 壳模板版本 |

规则：

- CLI 版本按 SemVer 递增；
- **桥契约的 major 只在破坏性变更时提升**。壳启动时会拒绝 `requires.apiVersion` 更高的
  应用，所以提升 major 等于宣布旧模板不再兼容新应用；
- 模板是二进制产物，改壳就要重发模板（见 [template-maintenance.md](template-maintenance.md)）。
  只改 CLI、不改壳时，模板可以不动。

## 发布前检查清单

按顺序做完再打标签。能自动化的部分跑 `scripts/verify-release.ps1`。

1. **版本一致**
   - 根 `package.json`、`packages/*/package.json` 的 `version` 相同；
   - `MIO_CLI_VERSION` 由 CLI 自己的 `package.json` 派生，不需要手改；
   - `MIO_API_VERSION` 在 `constants.ts`、`api.dart`、`@iyexin/mio-api`、
     `scripts/write-template-manifest.mjs` 四处一致；
   - 以上全部由 `scripts/check-versions.mjs` 校验（CI 每次都跑）。
2. **许可证**
   - 根目录有 `LICENSE`；
   - `packages/android-tools/THIRD_PARTY_NOTICES.md` 覆盖新增依赖。
3. **文档**
   - [API 参考](api.md)（`docs/api/` 下的分页）覆盖壳与 SDK 暴露的每个方法（`verify-release.ps1` 按
     `namespace.method` 精确匹配，`native` / `process` / `window` 映射到
     `nativeApi` / `processApi` / `windowApi`）；
   - 错误码表覆盖代码里出现的所有 `MIO/ FS_/PROCESS_/NATIVE_` 码；
   - [CHANGELOG](https://github.com/iYeXin/Mio/blob/main/CHANGELOG.md) 有本次条目。
4. **模板（只在本地重建之后存在）**
   - `packages/cli/templates/android/*.apk` 与 `packages/cli/templates/windows/` 是
     `scripts/build-templates.ps1` 的产物，两者都在 `.gitignore` 里，普通 checkout 没有；
   - 没有重建时，`mio build` 会按 ABI 从 Release 下载（第 5 条），不需要本地模板；
   - 重建后核对 `libapp.so` / `app.so` 与 `shell/build` 的最新构建一致。
5. **模板资产**
   - 模板不入库；Release 需要 `manifest.json` + `mio-shell-universal.apk` +
     `mio-shell-arm64.apk` + `mio-shell-x64.apk` + `mio-windows.zip`；
   - 打标签后由 `.github/workflows/release.yml` 自动构建并挂到 Release；
   - 本地重建用 `./scripts/build-templates.ps1`（会被 `mio build` 优先使用）。
6. **测试**
   - `pnpm -r typecheck && pnpm -r build && pnpm -r test`
   - `cd shell && flutter analyze && flutter test`
   - 端到端：`tools/verification/native` 的 18 项检查在 Windows 与 Android 真机通过。
7. **手动验证**
   - 至少一台 Android 真机安装、启动、调用；
   - 至少一台 Windows 机器启动、WebView 加载。

## 打标签

```powershell
git status --short           # 必须干净
git tag -a v0.1.0 -m "Mio 0.1.0"
git push --follow-tags
```

标签名与 CLI 版本一致（当前是 `v3.0.1`），CHANGELOG 用同一节。

## 当前状态（3.0.1）

- 版本：CLI / npm 包 `3.0.1`，桥契约 `3.0.0`；
- 通信层：控制 WebSocket（JSON-RPC）+ 二进制数据 WebSocket lane；进程 stdio、`http.serve`
  请求/响应体和沙箱文件正文走统一的 `MIO1` 通道；
- 模板：universal ≈ 54 MB、arm64 ≈ 19 MB、Windows 目录 ≈ 29 MB，全部由 release 工作流同批构建；
- 测试：`flutter test` 249；Node 侧 API 29、CLI 47（3 个缺本地模板时跳过）、
  android-tools 36（9 个缺 Android SDK 时跳过）。Android 17 x64 AVD 验证 11/11
  （2026-12-27）：数据通道、流式 HTTP、麦克风授权与 `getUserMedia`、前台服务、
  PiP 进入/更新/退出、BLE 能力与扫描启动；
- npm 包：`@iyexin/mio-cli`、`@iyexin/mio-api`、`@iyexin/mio-android-tools`，均已去掉
  `private`、补齐 `files` / `license` / `repository`；CLI 包只含 `dist` 与 web 脚手架，
  模板作为 Release 资产不随包分发。

## npm 发布

首次版本需要手动发（npm 的 2FA 策略只在网页/CLI 允许一次），之后交给 Trusted
Publishing。

1. 手动发第一版（本地有 2FA 时用 npm 网页或 `npm publish --otp`）：

   ```powershell
   pnpm -r build
   pnpm --filter @iyexin/mio-android-tools publish --access public --no-git-checks
   pnpm --filter @iyexin/mio-api publish --access public --no-git-checks
   pnpm --filter @iyexin/mio-cli publish --access public --no-git-checks
   ```

2. 在 npmjs.com 每个包的 Settings → Trusted Publishing 里登记：
   仓库 `iYeXin/Mio`，工作流 `npm-publish.yml`，环境留空。

3. 之后发版：GitHub Releases 里发布一个 release（或手动触发 `Publish npm`），
   工作流用 OIDC 拿短期令牌，`npm publish --provenance` 自动完成，不需要 `NPM_TOKEN`。

   `Publish npm` 也支持 `dry_run`，只打包不上传。

## 未随本次发布的事

- Google Play AAB / 商店合规；
- Windows 安装包（MSIX / Inno）与 CA 证书签名；
- Windows 上把原生库放进独立进程（崩溃隔离）；
- 自动更新。
