# Hermes Bot — Native macOS (SwiftUI)

原生 macOS 14+（Sonoma 及以上）SwiftUI 客户端，采用零第三方依赖的 Swift Package 结构，旨在以极低内存占用与安装包体积提供流畅的 Hermes Agent 日常多 Bot 对话体验。

## 环境要求

- **macOS 14.0+**（Apple Silicon / Intel）
- **Xcode 15.3+** 或 **Command Line Tools**（含 Swift 5.10 / Swift 6）

## 快速运行与打包

```sh
cd native/macos

# 1. 运行核心协议与算法单元测试
swift test

# 2. 直接调试运行原生窗口
swift run HermesBotMac

# 3. 编译 Release 并打包标准 Hermes Bot.app + .dmg（无需 Apple 开发者账号）
./scripts/build-app.sh --dmg
```

也可以直接用 Xcode 打开工程目录进行可视化调试与 SwiftUI Preview：

```sh
open native/macos/Package.swift
```

## 当前 MVP 能力范围

- **双模式网关接入**：
  - **Hermes Dashboard**：PKCE 密码登录、Access/Refresh Token 续期、WebSocket 实时事件流、自动同步全部可见 Bot；
  - **Hermes API Server（API Key）**：支持本机 `~/.hermes/.env` 自动探测、`/api/sessions/:id/chat/stream` 与 `/v1/chat/completions` 双 SSE 流式兼容。
- **原生安全与网络**：
  - macOS Keychain（`Security.framework`）fail-closed 加密保存凭据，绝不落盘明文；
  - `URLSession` 原生自动遵循系统代理（Clash / Surge 等），支持按账号配置 HTTP/HTTPS/SOCKS5 代理（macOS 14 `ProxyConfiguration`）。
- **原生三栏界面与招牌体验**：
  - `NavigationSplitView` + `.inspector` 原生三栏布局、隐藏标题栏、点击关闭按钮隐藏不断连、休眠/解锁唤醒自动重连；
  - **42 种原创 Bot 造型**、11 套配色、独立黑白眼色、7 种状态动画与鼠标凝视跟随（SwiftUI `Canvas` + 减弱动态效果适配）；
  - 丝滑流式向下羽化渐现（移植自 `streamingReveal.ts`）、自研 Markdown 渲染与代码块一键复制、内联审批（Approval）与提问（Clarify）卡片、右栏工具进度与会话管理、图片/文件附件发送、`⌘K` 命令面板、中英文双语切换。
- **高级网关配置**：MVP 阶段在「设置 → 网关」提供一键在浏览器打开对应 Hermes Dashboard 管理页，后续全量分阶段转化与连续测试清单见 [MIGRATION_RUNBOOK.md](./MIGRATION_RUNBOOK.md)（架构总览见 [docs/swiftui-migration-analysis.md](../../docs/swiftui-migration-analysis.md)）。
