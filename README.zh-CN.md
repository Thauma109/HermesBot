<div align="center">
  <img src="build/hermes-face.png" alt="Hermes Bot" width="88" height="88" />
  <h1>Hermes Bot</h1>
  <p><strong>面向轻量用户的类 Grok Bot 风格 Hermes Agent macOS 桌面客户端</strong></p>
  <p>
    <a href="README.md">English</a> · <strong>简体中文</strong>
  </p>
</div>

---

**Hermes Bot** 是一款本地优先、轻快克制的 **Hermes Agent** macOS 桌面客户端。它围绕多 Bot 侧栏切换、流畅对话与常用网关配置打磨体验，刻意保持轻量，不堆叠会话分支树等重度工程化视图。

<p align="center">
  <img src="docs/screenshots/chat-dark-zh.png" alt="Hermes Bot — 暗色模式（中文界面）" width="100%" />
</p>

<details>
  <summary><strong>查看更多截图（浅色英文界面 · 42 种原创纯色 Bot 造型）</strong></summary>
  <br />
  <p align="center">
    <img src="docs/screenshots/chat-light-en.png" alt="Hermes Bot — 浅色模式（英文界面）" width="100%" />
  </p>
  <p align="center">
    <img src="docs/screenshots/avatar-studio-light.png" alt="Hermes Bot — 42 种原创纯色 Bot 造型与配色" width="100%" />
  </p>
</details>

## 为什么做 Hermes Bot

- **为日常轻量用户设计**：接入 Hermes Dashboard（或 API Server）即可在清爽的三栏界面里和所有 Bot 对话。
- **多 Bot 侧栏与原创造型**：Dashboard 登录自动同步网关下可见的全部 Bot 并定期发现新 Bot；内置 42 种原创纯色造型、11 套配色与独立黑白眼色，支持指针跟随与系统「减弱动态效果」。
- **稳健的流式聊天体验**：支持断流自动续收、右侧工具进度追踪、内联审批与提问卡片、回复中追加（Steer）/ 排队 / 停止并发送、1:1 极简侧边时间线、Markdown + LaTeX、内嵌图片与文件预览。
- **多 Bot 群聊**：侧栏直接查看和参与 Hermes Agent 多 Bot 群聊，支持成员管理与历史消息加载。
- **常用网关配置一站管理**：切换会话模型、默认/辅助模型与推理强度，管理供应商、回退链、模型别名、Skills、工具集、MCP、消息渠道、定时任务、记忆/人格与工作区文件。
- **完整中英文双语界面**：首次启动自动跟随 macOS 系统语言，可随时在「设置」中切换。
- **本地优先与安全隔离**：零遥测、渲染进程 `contextIsolation` + `sandbox`，凭据通过 Electron `safeStorage`（macOS 钥匙串）本地加密保存。

## 支持平台与网关版本

- **系统**：macOS（Apple Silicon `arm64` 与 Intel `x64`）。
- **网关**：兼容 **Hermes Agent v1.0.0+**（Dashboard 须使用 HTTPS；API Key 模式远程使用 HTTPS，本机 `127.0.0.1` / `[::1]` 可用 HTTP）。

## 下载与安装（macOS）

1. 前往 [GitHub Releases](https://github.com/Thauma109/HermesBot/releases/latest) 下载对应芯片的 `.dmg` 安装包（Apple Silicon 选 `arm64`，Intel 选 `x64`），可对照 `SHA256SUMS.txt` 校验。
2. 将 **Hermes Bot.app** 拖入「应用程序（`/Applications`）」。
3. **首次打开（未签名开源构建）**：开源社区版暂未做 Apple 公证，macOS 首次启动会拦截。任选其一放行即可：
   - **终端一键放行（推荐）**：
     ```sh
     xattr -cr "/Applications/Hermes Bot.app"
     ```
     之后正常双击打开即可。
   - **系统设置放行**：先尝试打开一次，关闭提示后进入 **系统设置 → 隐私与安全性 → 安全性**，点击 **仍要打开**。

## 快速上手

1. 打开 **Hermes Bot**，点击 **接入网关**。
2. 选择 **Hermes Dashboard**（填写 HTTPS 地址与登录信息）自动同步该网关下的全部 Bot，或使用 **API Key（Hermes API Server）** 接入单节点。
3. 在侧栏点击任意 Bot 即可继续当前 `Bot Chat`，或在右侧详情切换其他历史会话。
4. 在 **设置 → 网关** 可重新登录、同步、断开或删除网关；在 **设置 → 网关配置** 可按 Bot 调整各项运行参数。

与官方 Hermes Desktop 的设置对照见 [Mac 客户端设置差异](docs/hermes-desktop-settings.md)。

## 定位边界与已知限制

Hermes Bot 刻意保持轻量定位：

- **暂不提供会话分支树视图**：聚焦线性日常对话与侧边时间线快速定位。
- **首版聚焦 macOS（`v0.1.0`）**：当前仅构建并验证 macOS 安装包。
- **上游与范围边界**：不包含单条消息的网关端删除和实时语音通话。

## 从源码构建与验证

需要 **Node.js 24** 与 `npm`。

```sh
npm ci
npm run dev
```

运行完整本机验证（全量 Vitest 单测、Node/Web 类型检查与应用构建）：

```sh
npm run verify:local
```

在 Mac 上生成本地安装目录（`release/mac-arm64/Hermes Bot.app`，关闭自动更新与发布源）：

```sh
npm run dist:dir -- --publish never
```

## 参与贡献与安全

- 贡献指南与架构说明：[CONTRIBUTING.md](CONTRIBUTING.md)、[docs/README.md](docs/README.md)
- 安全与隐私策略：[SECURITY.md](SECURITY.md)
- 更新日志：[CHANGELOG.md](CHANGELOG.md)

## 许可证与致谢

本项目基于 [MIT 许可证](LICENSE) 开源，第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
Hermes Bot 基于 [BotArk](https://github.com/qybaihe/botark)（MIT）演进。
