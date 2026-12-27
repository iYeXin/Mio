---
layout: home

hero:
  name: MIO
  text: 轻量的跨平台开发框架
  tagline: 用 Web 技术写界面，构建成 Android 与 Windows 应用。预编译的运行时、类型化的 API、需要时可以加载自己的原生库。
  actions:
    - theme: brand
      text: 开始使用
      link: /quickstart
    - theme: alt
      text: API 参考
      link: /api

features:
  - title: 一份代码，两端应用
    details: 同一套 Web 代码构建成 Android APK 与 Windows 桌面应用；界面和业务逻辑复用，平台差异由能力检测处理。
  - title: 构建不需要原生工具链
    details: Mio 提供预编译运行时，构建只需打包资源、处理清单与签名；开发应用无需安装 Flutter、Android Studio 或 Visual Studio。
  - title: 完整的应用 API
    details: 文件、网络、通知、权限、托盘、窗口、蓝牙、画中画与前台服务等，按平台能力直接暴露。
  - title: TypeScript 优先
    details: 类型化的 @iyexin/mio-api、Vite 脚手架、Promise 调用与结构化错误码，编辑器可以直接补全。
  - title: 可以与原生代码协作
    details: 可以把计算、编解码等任务交给自己的 .so / .dll，通过稳定的标量接口调用函数与传递事件。
  - title: 面向发布的构建
    details: Android 自动对齐、签名并校验，Windows 可通过 signCommand 接入 Authenticode，产物可以直接用于分发。
---
