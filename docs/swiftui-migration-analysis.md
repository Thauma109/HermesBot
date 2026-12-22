# Hermes Bot：从 Electron 迁移至原生 macOS SwiftUI 技术分析与实施方案

> 基线提交：`bee6855`（v0.1.0）
> 定位：基于当前仓库真实代码结构、依赖面与并发契约，分析将 Hermes Bot 从 Electron + React 迁移为原生 macOS（SwiftUI + Swift 6）应用的可行路线、逐模块映射方案、高风险踩坑点与分阶段落地计划。

---

## 1. 当前项目现状盘点（为什么比一般 Electron 项目更适合迁移）

Hermes Bot 当前是 Electron 45 + React 19 + Tailwind CSS 4 + Zustand 5 架构，产品首版已明确聚焦 macOS。全仓代码规模与模块分布如下（统计不含 `.test.*`）：

| 模块层 | 目录 | 文件数 | 生产代码行数 | 核心职责 |
| --- | --- | ---: | ---: | --- |
| 主进程（Electron Main） | `src/main/` | 47 | ~25,831 | Dashboard REST/WS、API Server SSE、代理池、加密凭据存储、Transcript 映射、MCP OAuth 回调、IUI 沙箱协议、窗口/下载/休眠恢复 |
| 共享契约与校验 | `src/shared/` | 24 | ~7,193 | **211 个唯一 RPC 操作**类型定义与运行时校验器、URL/审批/Markdown Span/子代理/设置 Schema |
| 预加载与适配器 | `src/preload/` + `src/adapters/` | 7 | ~901 | `contextBridge` 边界、`HermesAdapter`、登录回执对齐 |
| 状态与本地服务 | `src/renderer/src/{store,services,lib,hooks}` | 68 | ~21,790 | Zustand 状态机、登录版本隔离、发送调度与 Outbox、历史合并/回退并发控制、工作区持久化、中英双语 |
| 聊天与群聊 UI | `src/renderer/src/components/{chat,group}` | 54 | ~20,627 | 自研 Markdown + KaTeX 公式、流式向下羽化渐现、审批/提问卡片、侧边时间线、语音采集/朗读、多 Bot 群聊 |
| 网关配置与管理 UI | `src/renderer/src/components/hermes/` | 49 | ~16,865 | 模型/供应商/OAuth/MCP/Skills Hub/Cron/渠道/Webhooks/MoA/工作区文件/配额/用量 |
| 混合智能 UI（IUI） | `src/renderer/src/components/iui/` | 7 | ~3,987 | 自研受限 JSX AST 解析与求值 + 原生微件/图表 + `hermes-iui://` HTML 沙箱 iframe |
| 壳层与原创基础组件 | `src/renderer/src/components/{layout,sidebar,info,settings,palette,add-bot,ui}` | 44 | ~8,278 | 三栏可拖拽布局、`⌘K` 命令面板、42 种原创 Bot 造型（Canvas 2D + 眼球跟随） |
| **合计（生产代码）** | `src/` | **306** | **~106,856** | 另附 **246 个单测文件（约 92,881 行）** 守护协议与并发边界 |

### 对迁移极其有利的三个结构性前提

1. **Electron 直接依赖面极窄**：全仓 306 个生产文件中，**只有 10 个文件直接 `import 'electron'`**（`src/main/index.ts`、`src/main/safeStorage.ts`、`src/main/startupWindow.ts`、`src/main/iuiSandboxProtocol.ts`、`src/main/proxyTransport.ts`、`src/main/appIcon.ts`、`src/main/hermes/hermesStore.ts`、`src/main/hermes/hermesIpc.ts`、`src/main/hermes/hermesMcpOAuth.ts`、`src/preload/index.ts`）。渲染层开启了 `contextIsolation: true` + `sandbox: true` + `nodeIntegration: false`，没有任何 Node/Electron 直接耦合。
2. **协议边界已收口为显式 RPC 契约**：所有前后端交互都收口在 `src/shared/ipc/`（`HERMES_CHANNELS` 与 `MUSE_CHANNELS`）和 `HermesMainEvent` 事件流中，天然适合做“先换壳/换前端，再渐进替换后端核心”或“以契约为基准做 Swift 重写”。
3. **目标平台单一（macOS）**：无须兼顾 Windows/Linux 的原生 UI 维护，SwiftUI + AppKit 可以直接发挥 macOS 原生能力（安装包体积预计从 ~180MB 降至 ~15–25MB，常驻内存从 250–500MB 降至 40–80MB，启动耗时降至毫秒级，同时可移除 Electron 必需的 JIT/未签名内存豁免权限）。

---

## 2. 三种迁移技术路线对比

面对 10.6 万行代码、211 个 RPC 和大量并发边界测试，**技术选型的核心问题不是“SwiftUI 能不能画出来”，而是“25.8k 行网关协议层 + 14.8k 行防竞态状态机怎么平稳过渡”**。

| 维度 | 路线 A：纯 Swift 一次性重写 | 路线 B：渐进双核（SwiftUI 原生端 + 无头 TS Core Sidecar → 逐步 Swift 化） | 路线 C：SwiftUI 壳 + 局部 `WKWebView` 混合 |
| --- | --- | --- | --- |
| 架构形态 | SwiftUI + Swift Package（`HermesCore`）全栈原生，零 Node/Electron | SwiftUI 原生界面通过 Unix Socket / JSON-RPC 调用剥离 Electron 后的无头 Core，再按模块迁移到 `HermesCore` | 最终形态的 SwiftUI 原生主体，仅对 HTML 沙箱（IUI）等极少数场景内嵌原生 `WKWebView` |
| 首版可用周期 | 较长（3–6 个月才能恢复主流程 + 网关配置） | **最快（2–4 周跑通原生聊天 MVP，直接复用 211 个 RPC）** | 与路线 A/B 组合使用，不是互斥项 |
| 协议回归风险 | 高（需重写 Dashboard WS/REST、SSE、代理池、Transcript 映射与 246 份测试） | **极低（初期零协议重写，直接复用现有 `src/main/hermes/` 测试资产）** | 低（避免在 Swift 里重造浏览器引擎） |
| 最终包体 / 内存 | 最优（~15–25 MB，~40–80 MB 内存） | 过渡期需携带轻量运行时（~50–80 MB），完成后与路线 A 一致 | 接近纯原生（`WKWebView` 复用系统 WebKit，**零额外包体**） |
| 推荐度 | 适合决心重写且接受较长空窗期的独立新仓 | **推荐作为落地过渡路径（与路线 C 结合）** | **必须采纳（用于 Hybrid IUI HTML 沙箱）** |

### 推荐架构演进路径（路线 B + 路线 C → 最终纯原生）

```mermaid
flowchart LR
    subgraph Now["当前（Electron 45）"]
        EUI["React 19 + Zustand (80k 行)"] -->|IPC / Preload| EMain["Node Main Process (25.8k 行)"]
    end

    subgraph Phase1["阶段 1–2：SwiftUI 原生端 + Headless Core（快速验证）"]
        SUI["SwiftUI App + @Observable Store"] -->|Unix Socket JSON-RPC| HCore["Headless TS Core\n(剥离 10 个 Electron 导入)"]
        SUI -.->|"hermes-iui:// 沙箱"| WKV1["WKWebView\n(系统 WebKit)"]
    end

    subgraph Phase2["阶段 3–4：全原生 macOS 应用"]
        SUI2["SwiftUI + AppKit App"] --> SCore["HermesCore (Swift Package)\nURLSession / WS / Keychain / GRDB"]
        SUI2 -.->|"仅 IUI HTML 沙箱"| WKV2["WKWebView\n(WKURLSchemeHandler)"]
    end

    Now --> Phase1 --> Phase2
```

> [!TIP]
> **如果你希望跳过双核过渡、直接开启纯 Swift 仓库**：依然建议按本文第 5 节的 5 个里程碑推进，**先做「聊天 + 多 Bot 侧栏 + 账号连接」的纯 Swift 核心（覆盖约 25 个核心 RPC）**，把 180+ 个低频运维/配置 RPC 留在后续阶段逐步补齐，或者在过渡期对低频设置页临时提供“在浏览器打开 Hermes Dashboard”兜底入口。

---

## 3. 逐模块迁移映射（Electron → 原生 macOS）

### 3.1 窗口、布局与系统生命周期

| 现有实现 | 原生 macOS（SwiftUI / AppKit）等价方案 | 注意事项 |
| --- | --- | --- |
| `BrowserWindow` `hiddenInset` + 自定义红绿灯偏移（`src/main/index.ts:223`） | `WindowGroup` + `.windowStyle(.hiddenTitleBar)` / `.windowToolbarStyle(.unified)` | macOS 14+ 原生标题栏融合度更好，无需手工硬编码 `trafficLightPosition` |
| 三栏可拖拽布局 + 折叠侧栏 + 阅读面板（`src/renderer/src/components/layout/AppShell.tsx`） | `NavigationSplitView`（左栏 Sidebar + 中栏 Chat）+ `.inspector(isPresented:)`（右栏 InfoPanel / ReadingPane） | 原生 `.inspector` 自带拖拽调宽、快捷键折叠与侧栏毛玻璃（Vibrancy）材质 |
| 点击红叉隐藏窗口不断连、点击 Dock 图标恢复（`src/main/index.ts:235-254`） | `NSApplicationDelegateAdaptor` + `NSWindowDelegate.windowShouldClose`（`orderOut` 而非关闭）+ `applicationShouldHandleReopen` | 注意保留现有全屏退出再隐藏的边界保护（防止留黑屏 Space） |
| 单实例锁 `app.requestSingleInstanceLock()` | macOS Launch Services 默认即单实例；可用 `Window(id: "main")`（macOS 13+ 单窗口场景）强制全应用仅一个主窗 | 无需手写文件锁 |
| 休眠/解锁唤醒重连 `powerMonitor.on('resume' / 'unlock-screen')` | `NSWorkspace.didWakeNotification` + `DistributedNotificationCenter` 监听 `com.apple.screenIsUnlocked` | 保留现有 5 秒防抖（`lastResumeAt`）触发网关状态探测 |
| 附件下载 `will-download` + `dialog.showSaveDialog` + 原子移动（`src/main/index.ts:286-365`） | `NSSavePanel` / SwiftUI `.fileExporter` + 下载至临时目录后 `FileManager.replaceItemAt` | 保留 `sanitizeDownloadFilename`（防路径穿越与 BiDi 控制字符） |
| 外链打开 `shell.openExternal`（仅允许 http/https） | `NSWorkspace.shared.open(_:)` + URL Scheme 白名单校验 | 严禁直接透传 `file://` 或自定义危险 Scheme |
| 系统通知 `electron.Notification`（`src/main/hermes/hermesIpc.ts:180`） | `UserNotifications`（`UNUserNotificationCenter`） | 需在首次需要时请求通知权限并支持点击通知定位到对应 Bot/会话 |

### 3.2 安全存储、凭据与权限（Entitlements）

| 现有实现 | 原生 macOS 等价方案 | 关键变化 |
| --- | --- | --- |
| `electron.safeStorage` 加密 `hermes-accounts.json`（`src/main/safeStorage.ts`、`hermesStore.ts`） | **Security.framework Keychain Services**（直接存凭据项，或用 Keychain 存 256-bit 主密钥 + **CryptoKit `AES.GCM`** 加密本地 JSON 文件） | 沿用 **fail-closed** 原则：钥匙串不可用时直接报错，绝不降级明文。如沿用 `AES.GCM` + `0600` 原子写文件，可与现有 `credentialRef` 共享凭据模型 1:1 对应 |
| 自动探测本机 `~/.hermes/.env`（`src/main/hermes/hermesStore.ts:853`） | 直接 `FileManager` 读取（**非沙箱 Developer ID 分发**）或通过 `NSOpenPanel` + Security-Scoped Bookmark（**若上架 Mac App Store 开 App Sandbox**） | **高优先级架构决策**：见第 4 节坑点 #5 |
| `build/entitlements.mac.plist`（需开启 `allow-jit`、`allow-unsigned-executable-memory`、`disable-library-validation`） | **全部移除上述三条 V8 放宽权限**，仅保留 `com.apple.security.device.audio-input`（麦克风语音输入） | Hardened Runtime 安全性显著提高，Apple 公证（`notarytool`）更快更干净 |

### 3.3 网络协议、代理与 OAuth

| 现有实现 | 原生 macOS 等价方案 | 关键细节 |
| --- | --- | --- |
| 默认走 `electron.net.fetch` 自动遵循 Clash/Surge 系统代理（`src/main/proxyTransport.ts:198`） | `URLSession.shared` / 默认 `URLSessionConfiguration.default` | macOS `URLSession` **原生自动遵循系统代理（HTTP/SOCKS/PAC）**，无需任何额外适配 |
| 按账号自定义 HTTP/HTTPS/SOCKS5 代理（`undici` `ProxyAgent` / `Socks5ProxyAgent`） | macOS 14+ **`URLSessionConfiguration.proxyConfigurations`**（`Network.framework` `ProxyConfiguration`） | 原生支持 HTTP CONNECT 与 SOCKS5，且按账号隔离独立 `URLSession` 实例（注意处理连接池关闭与凭据变更销毁） |
| Dashboard WebSocket 实时推送与聊天（`ws` in `hermesDashboard.ts`） | `URLSessionWebSocketTask` 或 `NWConnection`（`NWProtocolWebSocket`） | 需要自定义 TLS 校验或精细心跳/断线重连控制时，`URLSessionDelegate` + 指数退避心跳循环最稳健 |
| API Server SSE 流（`hermesClientStream.ts` + `SseParser`） | `URLSession.bytes(for:)` + `AsyncThrowingStream<SseFrame, Error>` | 逐字节/逐行解码，避免一次性缓冲整段响应；配合 Swift `Task.cancel()` 实现 `stopRun` / `AbortController` |
| MCP OAuth 本机回环回调（`src/main/hermes/hermesMcpOAuth.ts` 起 `127.0.0.1` HTTP 服务 + `shell.openExternal`） | **`ASWebAuthenticationSession`**（首选）或 `NWListener` 监听 `127.0.0.1` 临时端口 + `NSWorkspace.shared.open` | 若上游 MCP OAuth 要求固定 `http://127.0.0.1:<port>/callback`，`NWListener` 方案与现网协议 100% 兼容 |

### 3.4 状态管理、并发隔离与持久化（最核心的隐性复杂度）

当前 `src/renderer/src/store/`（34 个文件，14.8k 行）沉淀了大量经过 246 个单测验证的并发规则（详见 [architecture.md](./architecture.md)）：

- **登录代际隔离（`hermesLogin.ts`）**：切换账号、登出、重新登录后，所有在途请求和迟到事件必须被丢弃。
- **创建会话幂等锁（`CREATE-1` / `hermesSessionCreation.ts`）**：5 个入口共用每 Bot 创建锁，防止并发创建重复会话。
- **历史回退竞态防线（`HISTORY-1` / `hermesRewind.ts` + `historyNormalizers.ts`）**：搜索归档、分页加载、预取、时间线跳转与服务端回退并发时，必须校验 `(accountId, loginVersion, sessionId, historyVersion)`。
- **发送调度与断流恢复（`hermesSendScheduler.ts` + `replyWatchdog.ts`）**：支持排队（Queue）、回复中追加（Steer）、停止并发送、断流续收与失败恢复。

**Swift 6 推荐建模方式**：

1. **隔离边界**：使用 **Swift 6 Strict Concurrency**，将协议调度与状态裁决放入独立 `actor`（如 `actor HermesGatewayRuntime`、`actor SendSchedulerActor`、`actor SessionHistoryCoordinator`），将 UI 投影状态放入 `@MainActor @Observable final class WorkspaceStore`。
2. **代际令牌**：用值类型 `struct RequestScope: Sendable { let accountId: String; let loginVersion: UInt64; let sessionId: String?; let historyVersion: UInt64 }` 随每个 `Task` 传递，提交写回前在 Coordinator 内原子校验，替代 JS 的闭包含义与 `Symbol` revision。
3. **本地持久化**：放弃 `localStorage` + 大对象 JSON 序列化（`botStorePersistence.ts`），改用：
   - **SQLite（推荐 [GRDB.swift](https://github.com/groue/GRDB.swift) 或 SwiftData）**：保存 Bot 列表、工作区快照、失败/中断消息 Outbox、草稿、最近会话缓存，支持增量写入与事务，避免大历史卡顿主线程；
   - **`UserDefaults` / `@AppStorage`**：保存界面偏好（语言、气泡主题、栏宽、是否开启 IUI 等）。

### 3.5 特色 UI 与交互组件映射

| 特性 | 现有实现 | SwiftUI / macOS 原生方案 | 工作量评估 |
| --- | --- | --- | --- |
| **42 种原创 Bot 造型与眼球跟随** | `hermesFace.ts` + `faceShell.ts`（`d3-shape` `curveCatmullRomClosed` + Canvas 2D） | SwiftUI **`Canvas`** + **`TimelineView(.animation(paused:))`**。直接复用 `faceShell.ts` 的 100×100 轮廓控制点表，用 ~25 行 Swift 实现闭合 Catmull-Rom → Cubic Bézier 路径；通过 `NSEvent.addLocalMonitorForEvents(matching: .mouseMoved)` 计算全局凝视向量；接入 `@Environment(\.accessibilityReduceMotion)` | 低（1–2 天，效果甚至比 Web 更丝滑且低功耗） |
| **丝滑向下羽化流式渐现（PR #7）** | `StreamingTextReveal.tsx` + `streamingReveal.ts` | 将 `streamingReveal.ts` 的纯数学步进与边界对齐算法直译为 Swift；用 `TimelineView` / `CADisplayLink`（macOS 14+ `NSView.displayLink`）驱动显示长度，配合 SwiftUI `.mask` 渐变实现向下羽化 | 低（2–3 天） |
| **自研 Markdown + LaTeX 公式** | `markdownRenderer.tsx`（1,105 行自研解析）+ `RenderMath.tsx`（KaTeX） | 移植 `src/shared/markdownSpans.ts` 与块级解析器为纯 Swift `HermesMarkdownAST`；普通文本用 `AttributedString` / `NSTextView`（见坑点 #1）；代码块用原生语法高亮视图；LaTeX 用 **`SwiftMath`**（纯 CoreGraphics）渲染，复杂矩阵/宏可按需降级轻量 `WKWebView` 缓存 | 中高（1–2 周） |
| **Hybrid Intelligent UI（PR #6）** | `iuiParser.ts` + `iuiEval.ts` + `iuiWidgets.tsx` + `iuiChart.tsx` + `iuiSandboxProtocol.ts` | **双轨保持一致**：<br>1. 原生微件轨：移植受限 JSX AST 解析器与表达式求值器到 Swift，原语映射为 SwiftUI 组件，图表直接用 **Swift Charts**；<br>2. HTML 沙箱轨：**`WKWebView`** + `WKURLSchemeHandler` 注册 `hermes-iui://` + 严格 CSP + `WKScriptMessageHandler` 替代 `postMessage` | 中高（1–2 周） |
| **语音输入与回复朗读** | `useVoiceInput.tsx`（手写 `AudioWorklet` + Float32→Int16 重采样 + WAV 编码）+ `useHermesSpeech.ts`（`HTMLAudioElement`） | **`AVAudioEngine` + `AVAudioConverter`**（原生硬件采集并直接转 16kHz Int16 PCM 分片推流，支持实时转写与失败本地缓存重试）；朗读用 **`AVAudioPlayer`** 分段接力播放 | 低（2–3 天，比浏览器实现更简洁稳定） |
| **侧边时间线导轨** | `HermesTimelineRail.tsx` + `timelineScroll.ts` | SwiftUI 自定义 `Canvas`/Overlay 导轨 + `ScrollPosition`（macOS 15）或 `ScrollViewReader` 锚点定位 | 低（2–3 天） |
| **`⌘K` 命令面板** | `CommandPalette.tsx` | 自定义无边框悬浮 `NSPanel`（`.nonactivatingPanel` / SwiftUI `.sheet` 或浮层）+ `.keyboardShortcut("k", modifiers: .command)` | 低（2 天） |
| **多 Bot 群聊** | `components/group/`（6 文件，5k 行） | 复用聊天消息流组件 + 成员管理 `Sheet` + 房间事件流订阅 | 中（1 周） |
| **网关设置全景面板** | `components/hermes/`（49 文件，16.8k 行） | SwiftUI `Settings` 场景（`⌘,`）或独立导航视图 + `Form`（`.formStyle(.grouped)`），代码量通常可压缩至 React+Tailwind 的 40–50% | 高（纯界面数量多，建议按高频到低频分批迁，约 3–4 周） |
| **中英双语（`i18n*.ts`）** | 手写 TS 字典 + 系统语言检测 | Xcode **String Catalog（`.xcstrings`）**，写一个脚本把现有 `i18n.en.*.ts` / `i18n.zh.ts` 批量导出为 `.xcstrings`，支持跟随系统或应用内切换 `Locale` | 低（1–2 天） |

---

## 4. macOS 原生开发的 6 个关键踩坑点（提前避雷）

1. **聊天消息跨段落/跨气泡文本框选（SwiftUI 最大痛点）**
   - SwiftUI 原生 `Text` + `.textSelection(.enabled)` 仅支持单个 `Text` 内部选中，**无法像网页那样跨多个段落、列表项或标题连贯拖选复制**。
   - **解法**：对单条助手消息内的连续 Markdown 文本块，合并为一个 `AttributedString` 渲染（甚至用 `NSViewRepresentable` 封装只读 `NSTextView` 托管富文本段，仅在代码块、表格、图片、IUI 卡片处拆分为独立 SwiftUI 视图）；同时保留每条消息和代码块的“一键复制”按钮。
2. **长对话 `LazyVStack` 动态高度与流式滚动抖动**
   - 流式输出期间气泡高度高频增长，加上图片/IUI 卡片异步撑开，纯 SwiftUI `ScrollView` + `LazyVStack` 在快速回滚或加载更早历史（prepend）时容易跳动。
   - **解法**：目标系统建议定在 **macOS 14+（推荐 15+ 用 `defaultScrollAnchor(.bottom)` 与 `onScrollGeometryChange`）**；若历史消息上千条且需极致跟手，核心消息流可用 AppKit `NSTableView`（`View-based` + `NSHostingView` 单元格）承载，兼顾 SwiftUI 开发效率与 AppKit 滚动稳定性。
3. **Hybrid IUI HTML 沙箱的安全隔离**
   - 移植 `src/main/iuiSandboxProtocol.ts` 到 `WKWebView` 时，必须同时配置：
     - 自定义 `WKURLSchemeHandler` 仅响应 `hermes-iui://sandbox/frame`；
     - `WKNavigationDelegate` 拦截一切主帧/子帧外部跳转（拒绝 `decidePolicyFor navigationAction`）；
     - `WKWebsiteDataStore.nonPersistent()`（无痕存储，不落盘 Cookie/LocalStorage）；
     - 严格 CSP（`connect-src 'none'`、`form-action 'none'`）并禁用 `javaScriptCanOpenWindowsAutomatically`。
4. **Electron 旧版用户数据与 Keychain 迁移**
   - 现有用户已在 `~/Library/Application Support/Hermes Bot/` 保存了 `hermes-accounts.json`（使用 Electron `safeStorage` 钥匙串条目 `"Hermes Bot Safe Storage"` 加密）与 Chromium `Local Storage`。
   - **现实限制**：Electron `safeStorage` 在 macOS 上使用 Chromium 的 `OSCrypt`（PBKDF2 + AES-128-CBC + `v10` 前缀）加解密，原生 Swift App 若不实现该兼容解密，**无法直接解开旧版密文**；此外更换 Bundle 签名证书时 macOS Keychain 也会弹出授权提示。
   - **建议**：在原生版首次启动时检测旧目录，明确引导用户一键重新登录 Dashboard（Dashboard 账号本身在服务端，重新登录即可自动同步全部 Bot 与历史会话），同时可读出旧 `hermes-accounts.json` 中的明文元数据（`baseUrl`、`displayName`、`dashboardUser`）自动预填表单，大幅降低迁移摩擦。
5. **App Sandbox 与 `~/.hermes/.env` 本地探测冲突**
   - 现有 `detectLocal` / `useLocalKey` 会直接读取 `~/.hermes/.env`（`src/main/hermes/hermesStore.ts:853`）。
   - 如果未来打算上架 **Mac App Store**（强制开启 `com.apple.security.app-sandbox`），沙箱禁止直接读 `~/.hermes/.env`；若延续当前 **GitHub Releases + Developer ID 公证 DMG** 的分发方式，则**不开启 App Sandbox**，仅开启 Hardened Runtime + `audio-input`，即可无缝保留本机 `.env` 自动探测能力。
6. **在 Linux/CI 上无法编译 SwiftUI**
   - 当前 `.github/workflows/ci.yml` 的默认 `verify` 跑在 `ubuntu-latest`。引入 Swift/SwiftUI 后：
     - 纯 Swift 协议与状态机层（`HermesCore` Swift Package，不依赖 AppKit/SwiftUI）可以在 `ubuntu-latest` 或 `macos-latest` 上跑 `swift test`；
     - SwiftUI 应用本体（`HermesBotMac`）必须在 **macOS（Xcode 16+ / `macos-15` runner）** 上编译与测试。

---

## 5. 建议的工程目录与分阶段实施路线

### 5.1 推荐仓库结构（Monorepo 共存演进）

在迁移完成前，保持现有 Electron 版在根目录正常发版，在 `native/macos/`（或独立仓库）并行演进 SwiftUI 版本：

```text
HermesBot/
├── src/                               # 现有 Electron 版（保持稳定维护）
├── docs/
│   └── swiftui-migration-analysis.md  # 本文档
└── native/
    └── macos/
        ├── Package.swift              # SwiftPM 入口（或 Xcode Workspace + 本地 Package）
        ├── Packages/
        │   ├── HermesCore/            # 纯 Swift 6 协议与并发层（无 UI 依赖，可独立单测）
        │   │   ├── Transport/         # URLSession + ProxyConfiguration + WebSocket + SSE
        │   │   ├── Protocol/          # Dashboard REST/WS + API Server Responses API
        │   │   ├── Store/             # SendScheduler / SessionHistoryCoordinator / LoginVersion
        │   │   ├── Storage/           # Keychain + CryptoKit + GRDB SQLite
        │   │   └── Markdown/          # Markdown AST + IUI JSX AST/Evaluator
        │   └── HermesDesignSystem/    # 颜色 Token、42 种 Bot 造型 Canvas、流式渐现、通用控件
        └── App/                       # macOS SwiftUI App Target（macOS 14+）
            ├── HermesBotApp.swift     # WindowGroup / Settings / MenuBar / AppDelegate
            ├── Features/
            │   ├── Sidebar/           # 多 Bot 侧栏 + 群聊入口 + 分组
            │   ├── Chat/              # 对话流 + 输入框 + 语音 + 审批/提问 + 时间线
            │   ├── GroupChat/         # 多 Bot 群聊
            │   ├── IUI/               # 原生微件 + Swift Charts + WKWebView HTML 沙箱
            │   ├── Inspector/         # 右栏工具进度 + 会话列表 + 记忆/详情
            │   ├── Settings/          # 网关连接 + 网关配置全景表单
            │   └── CommandPalette/    # ⌘K 面板
            ├── Resources/
            │   └── Localizable.xcstrings
            └── HermesBot.entitlements
```

### 5.2 五阶段落地里程碑

| 阶段 | 目标与交付物 | 覆盖范围 | 验收标准 |
| --- | --- | --- | --- |
| **M0：基础解耦与脚手架（1 周）** | 确定最低支持版本（建议 **macOS 14.0+**）与分发方式（Developer ID DMG）；建立 `native/macos/` 工程与 CI `macos-latest` 构建；若选路线 B，将 `src/main` 中 10 个 Electron 导入抽为 `HostPlatform` 适配接口 | 工程骨架、Keychain 封装、基础设计系统 Token | Xcode / `swift test` 绿灯；可启动空白三栏原生窗口 |
| **M1：核心聊天 MVP（2–3 周）** | 接入 Dashboard 登录与 API Key 接入；多 Bot 侧栏同步；单聊会话列表与基础流式文本收发（含断线重连、停止生成、系统代理支持） | ~25 个核心 RPC、`WorkspaceStore`、`SendScheduler` 骨架 | 可在真实 Hermes Gateway 上完成登录、切 Bot、发消息、流式接收与重启恢复 |
| **M2：完整聊天与招牌体验（3–4 周）** | 移植 42 种 Bot 造型与眼球跟随、流式向下羽化渐现、自研 Markdown + KaTeX/SwiftMath、图片/附件上传下载与灯箱、内联审批/提问卡片、Steer/排队/回退竞态防线（`HISTORY-1` / `CREATE-1`）、侧边时间线、原生 `AVAudioEngine` 语音输入与朗读、`⌘K` 面板 | `chat/`、`ui/`、`info/` 核心能力及关键单测移植 | 全量聊天主流程对标 Electron 版；内存/冷启动基准优于 Electron 版 3× 以上 |
| **M3：多 Bot 群聊与 Hybrid IUI（2–3 周）** | 群聊房间列表、实时事件流与成员管理；IUI 原生微件（含 Swift Charts）+ `WKWebView` `hermes-iui://` 安全沙箱 | `group/`、`iui/` | IUI 沙箱通过安全测试（禁外联、禁跳帧、主题同步、自适应高度） |
| **M4：网关配置全景与正式替代（3–5 周）** | 分批迁移模型/供应商/OAuth/MCP（含 `NWListener` 回调）/Skills Hub/Cron/Channels/Webhooks/MoA/Workspace/Usage；补齐中英 `.xcstrings`、Sparkle 自动更新（可选）、Developer ID 签名与 `notarytool` 公证流水线 | 剩余 ~180 个配置运维 RPC；若走路线 B，此阶段移除 Headless TS Core 完成 100% 纯 Swift | 全量功能对标 [hermes-desktop-settings.md](./hermes-desktop-settings.md)，发布原生 DMG |

---

## 6. 立即动手的准备工作清单

1. **硬件与环境**：一台 macOS 开发机（Apple Silicon 推荐），安装 **Xcode 16+**（Swift 6 工具链）。
2. **确认三项产品决策**（决定 M0 的架构走向）：
   - **最低 macOS 版本**：推荐 `macOS 14.0 (Sonoma)`（原生支持 `@Observable`、`.inspector`、`URLSessionConfiguration.proxyConfigurations`），或直接 `macOS 15.0 (Sequoia)`（解锁更完善的 `ScrollPosition` 与窗口控制）。
   - **开发路线选择**：
     - 想 **2–4 周先看到原生界面跑起来** → 选**路线 B（SwiftUI + Headless TS Core）**，先重构 `src/main` 里的 10 处 Electron 依赖；
     - 想 **一步到位追求极简纯 Swift 架构** → 选**路线 A（纯 Swift `HermesCore` + SwiftUI）**，先从 M1 的 25 个核心 RPC 切入。
   - **分发渠道**：继续 **GitHub Releases + Developer ID 公证 DMG**（不启 App Sandbox，保留 `~/.hermes/.env` 自动探测）还是计划上 **Mac App Store**（启 App Sandbox，改为 `NSOpenPanel` 授权导入 `.env`）。
3. **验证基准**：先在当前 Electron 版记录一份基准数据（冷启动到首屏可交互时间、10 个 Bot 加载后常驻内存 RSS、安装包体积），作为 SwiftUI 版本每个里程碑的量化对照目标。
4. **在 Mac 上连续执行全量转化与自测**：直接遵循 [native/macos/MIGRATION_RUNBOOK.md](../native/macos/MIGRATION_RUNBOOK.md) 的 Phase 0 → Phase 7 闭环手册（内置给本地 Mac Agent 的一键启动提示词，每完成一个阶段即执行 `swift test` + `swift build` + `git commit`）。
