# Hermes Bot Native macOS (SwiftUI) — 连续迁移与自测执行手册（Mac Agent Runbook）

> **用途**：供在 macOS 开发机上运行的 AI Coding Agent（或开发者）按**「实现一个小阶段 → 编译 → 跑单测 → 验收 → 提交」**的闭环连续执行，直至将 Electron 版 Hermes Bot 的核心与全量功能平稳转化为原生 SwiftUI 客户端，随后正式切入纯 Swift 开发。

---

## 0. 全局铁律（执行每个阶段前必读）

1. **严格小步闭环**：**禁止**连续跨越多个阶段不编译。每完成一个 Phase（或 Sub-phase），必须依次通过：
   ```sh
   cd native/macos
   swift test
   swift build -c debug --product HermesBotMac
   ```
   只有**零编译错误、全部单测通过**后，才能 `git commit` 并进入下一阶段。
2. **协议以现有 Electron 源码为唯一真值（Single Source of Truth）**：
   - 不要凭空猜测 Hermes Gateway 字段名或 RPC 名称；每个阶段已标出对应的 `src/main/hermes/` 与 `src/renderer/src/` 参考文件，开发前先读对应 TS 实现与 `.test.ts` 反例。
3. **安全与隐私红线**：
   - 凭据（API Key、Dashboard Refresh Token）**只存 macOS Keychain（`KeychainStore`）**，fail-closed，绝不落盘明文、绝不打印到日志或写入测试夹具；
   - 任何错误提示必须过 `HermesValidation.redactSecrets`。
4. **并发与竞态防线（对照 `docs/architecture.md`）**：
   - 所有跨网络异步回调写回 `WorkspaceStore` 前，必须核对 `(accountId, loginVersion)` 与目标 `sessionId`；
   - 会话历史写回必须核对 `historyVersion`（防止 `HISTORY-1` 旧归档覆盖回退结果）；
   - 新建会话必须复用每 Bot 幂等创建锁（`CREATE-1`）。
5. **不破坏现有 Electron 版**：在 Phase 7 正式切换前，**不修改或删除根目录 `src/` 下的 Electron 代码**，确保随时可以对照参考和回退。
6. **保持零重型依赖原则**：优先使用 macOS 14+ 原生框架（`SwiftUI`、`AppKit`、`Foundation`、`CryptoKit`、`Security`、`Network`、`WebKit`、`AVFoundation`、`Charts`、`UniformTypeIdentifiers`）。仅在确有必要时引入轻量 SwiftPM 依赖（如 `GRDB.swift` 用于大规模本地消息索引，或 `SwiftMath` 用于纯原生 LaTeX）。

---

## 1. 阶段执行总表（Phase 0 → Phase 7）

### Phase 0 · 基线编译打通与首包冒烟验证（必先通过）
- **目标**：把当前分支已存在的 `native/macos/` MVP（~6,100 行）在真实 macOS 14+ Xcode/Swift 工具链上修至 **0 error、0 warning、单测全绿、可产出 `.app`**。
- **执行步骤**：
  1. 在 `native/macos/` 运行 `swift test` 与 `swift build --product HermesBotMac`，逐项修复可能存在的 Swift 5.10 / Swift 6 编译器诊断或 macOS SDK 签名差异。
  2. 运行 `./scripts/build-app.sh` 验证能生成 `native/macos/dist/Hermes Bot.app`。
  3. 检查 `HermesBotMac` 进程启动、三栏布局、打开「接入网关」弹窗、打开「42 造型工坊」与「设置」窗口无崩溃。
- **验收门禁**：`swift test` 全绿 + `./scripts/build-app.sh` 成功产出 `.app` + 提交 `fix(macos): verify Phase 0 baseline build and tests`。

---

### Phase 1 · 网关协议对齐与并发状态机加固
- **参考源码**：
  - `src/main/hermes/hermesDashboard.ts`、`hermesDashboardSend.ts`、`hermesDashboardControl.ts`、`hermesDashboardSessionData.ts`、`hermesDashboardApprovals.ts`
  - `src/main/hermes/hermesClientStream.ts`、`hermesTranscriptMapper.ts`
  - `src/renderer/src/store/hermesSendScheduler.ts`、`hermesRewind.ts`、`historyNormalizers.ts`、`replyWatchdog.ts`
- **实现清单**：
  1. **完善会话管理**：补齐会话重命名（`PATCH /api/sessions/:id`）、分页加载更早历史（`offset` / `beforeCursor`）、会话回退（`rewindSession`）与 `historyVersion` 并发防线（参考 `docs/architecture.md` 的 `HISTORY-1` 回归矩阵）。
  2. **完善发送调度**：补齐排队（Queue）、停止并发送（Stop & Send）、断流自动重连续收、失败消息一键重试与 `replyWatchdog` 静音超时检测。
  3. **凭据与连接恢复**：Dashboard Access Token 401 自动刷新重放一次、WS 心跳断线自动重连、从旧版 Electron `~/Library/Application Support/Hermes Bot/hermes-accounts.json` 读取非敏感元数据（`baseUrl`、`displayName`、`dashboardUser`）用于一键预填迁移向导。
  4. **单测补齐**：在 `Tests/HermesCoreTests/` 新增 `HISTORY-1` 竞态测试、`CREATE-1` 并发创建锁测试、发送队列与断流恢复测试、Dashboard/API JSON-RPC 解析测试。
- **验收门禁**：`swift test` 全绿（新增测试 ≥ 15 个用例）+ 提交 `feat(macos): harden Phase 1 gateway protocol and concurrency guards`。

---

### Phase 2 · 聊天体验完全体（时间线、LaTeX、附件预览、跨块选择）
- **参考源码**：
  - `src/renderer/src/components/chat/HermesTimelineRail.tsx`、`timelineScroll.ts`
  - `src/renderer/src/components/chat/RenderMath.tsx`、`markdownRenderer.tsx`、`ImageLightbox.tsx`、`ChatFileCard.tsx`
  - `src/renderer/src/components/chat/MessageBubble.tsx`、`ShareConversationDialog.tsx`
- **实现清单**：
  1. **侧边时间线导轨（`HermesTimelineRail`）**：1:1 极简右侧时间线，点击锚点秒跳对应用户提问，悬停显示预览。
  2. **富媒体与附件**：内嵌图片加载（Dashboard `/api/chat/image` 鉴权拉取 + 缓存）、点击图片打开原生灯箱（缩放/保存）、附件通过 `NSSavePanel` 原子下载保存。
  3. **Markdown & LaTeX 增强**：补齐表格渲染、行内/块级公式（引入 `SwiftMath` 或轻量本地渲染）、合并连续文本段落为单一 `AttributedString` / 只读 `NSTextView` 以改善跨段落框选复制体验。
  4. **消息交互**：消息菜单（复制、引用回复、回退到此条、分享导出 HTML/Markdown）。
- **验收门禁**：`swift test`（含 Markdown 表格/公式/时间线索引单测）全绿 + `swift build` 绿灯 + 提交 `feat(macos): complete Phase 2 chat UX (timeline, math, attachments)`。

---

### Phase 3 · 多 Bot 群聊（Multi-Bot Group Chats）
- **参考源码**：
  - `src/main/hermes/hermesGroupChats.ts`、`hermesClassicGroups.ts`
  - `src/renderer/src/store/hermesGroupChats.ts`
  - `src/renderer/src/components/group/`（6 个文件）
  - `src/renderer/src/components/sidebar/GroupChats.tsx`
- **实现清单**：
  1. 在 `HermesCore` 接入群聊全部 RPC：`listGroupChats`、`getGroupChatCapabilities`、`getGroupChatState`、`getGroupChatLog`、`sendGroupChatMessage`、`uploadGroupChatAttachment`、`downloadGroupChatAttachment`、`stopGroupChat`、`continueGroupChat`、`retryGroupChatTask`、`approveGroupChatAction`、`createGroupChat`、`renameGroupChat`、`updateGroupChatMembers`、`updateGroupChatContext`、`disbandGroupChat`。
  2. 在 `SidebarView` 增加群聊分区与创建群聊入口。
  3. 新增 `GroupChatView` 与 `GroupInspectorView`：多 Bot 发言流（带各成员 42 造型头像）、成员管理、暂停/继续/重试任务与群聊内审批。
  4. 补充群聊状态机与日志合并单测。
- **验收门禁**：`swift test` + `swift build` 绿灯 + 提交 `feat(macos): add Phase 3 multi-bot group chats`。

---

### Phase 4 · Hybrid Intelligent UI（原生微件 + `WKWebView` 安全沙箱）
- **参考源码**：
  - `src/main/iuiSandboxProtocol.ts`
  - `src/renderer/src/components/iui/`（`iuiParser.ts`、`iuiEval.ts`、`iuiWidgets.tsx`、`iuiChart.tsx`、`IntelligentUiBlock.tsx`、`IntelligentUiHtmlFrame.tsx`）
- **实现清单**：
  1. **HTML 沙箱轨（`IUIWebSandboxView`）**：
     - 封装 `WKWebView`（`NSViewRepresentable`）；
     - 注册 `WKURLSchemeHandler` 仅响应 `hermes-iui://sandbox/frame`；
     - 启用 `WKWebsiteDataStore.nonPersistent()`、禁用外链导航（`WKNavigationDelegate` 拒绝所有外部跳转）、注入严格 CSP（`connect-src 'none'; form-action 'none'`）；
     - 通过 `WKScriptMessageHandler` 实现 `window.hermesUI.sendPrompt` 与 `resize` 自适应高度，并同步亮暗主题 CSS Token。
  2. **原生微件轨**：
     - 移植受限 JSX AST 解析与求值器至 `HermesCore/IUI/`；
     - 将基础微件（Card、Metric、Table、Tabs、Diff、Form/Action）映射为 SwiftUI 原生组件，图表使用 Apple 原生 **Swift Charts**。
  3. **安全单测**：覆盖非法 URL 拦截、危险表达式拒绝、流式未闭合 `iui` 代码块防闪烁。
- **验收门禁**：`swift test` + `swift build` 绿灯 + 提交 `feat(macos): add Phase 4 Hybrid Intelligent UI and WKWebView sandbox`。

---

### Phase 5 · 原生语音输入与助手回复朗读
- **参考源码**：
  - `src/renderer/src/components/chat/useVoiceInput.tsx`、`useHermesSpeech.ts`
  - `src/main/hermes/hermesDashboard.ts`（`openDashboardVoiceSocket` `/api/audio/transcribe-stream`）
- **实现清单**：
  1. **硬件语音采集（`VoiceInputController`）**：使用 `AVAudioEngine` + `AVAudioConverter` 将麦克风输入实时重采样为 `16kHz Int16 PCM` 分片推流至网关 WebSocket，实时回显 `partial` 转写文本，失败时支持本地 WAV 缓存重试。
  2. **助手回复朗读（`SpeechPlaybackController`）**：按段切分文本（对齐 `speechChunks` 逻辑）请求网关 TTS 并用 `AVAudioPlayer` 接力播放，切账号/登出时自动释放音频资源。
  3. **单测**：覆盖 PCM/WAV 编码与文本分块边界测试。
- **验收门禁**：`swift test` + `swift build` 绿灯 + 提交 `feat(macos): add Phase 5 native AVAudioEngine voice input and TTS`。

---

### Phase 6 · 网关配置全景（按高频到低频分 4 批迁移）
- **参考源码**：`docs/hermes-desktop-settings.md`、`src/renderer/src/components/hermes/`、`src/main/hermes/hermesDashboard{Providers,Skills,Tools,Cron,Memory,Workspace,Integrations,Ops,Admin}.ts`、`hermesMcpOAuth.ts`
- **按批次逐批实现与测试**：
  - **Phase 6A · 模型与供应商**：会话模型与推理强度选择器（`HermesModelPicker`）、默认/辅助模型、回退模型链、模型别名、供应商凭据与 OAuth、自定义端点校验、配额徽章（Quota）。
  - **Phase 6B · Skills、工具集与 MCP**：Skills 启停/编辑与 Skills Hub（搜索/预览/扫描/安装/卸载/更新）、工具集开关与专用配置、MCP 服务增删测连与过滤、MCP OAuth 本机 `127.0.0.1` `NWListener` 回调。
  - **Phase 6C · 记忆、人格、审批与工作区文件**：记忆/人格文件编辑器、记忆供应商配置、永久命令白名单与安全开关、工作区托管文件浏览/新建目录/重命名/删除/下载。
  - **Phase 6D · 自动化、渠道与运维**：定时任务（Cron）与蓝图实例化、消息渠道配置与 QR 引导、Webhooks、MoA 预设、系统状态/Doctor/安全审计/Curator/日志筛选/备份下载/在线更新。
- **验收门禁**：每个子批次（6A / 6B / 6C / 6D）单独跑通 `swift test` + `swift build` 并各自提交一个 commit，确保共享设置写入的登录版本失效与回滚逻辑符合 `docs/architecture.md`。

---

### Phase 7 · 正式打包验收与切入纯 Swift 开发
- **执行清单**：
  1. 补齐完整中英文双语（`Localizable.xcstrings`）与全套 macOS 快捷键、菜单栏。
  2. 运行 `./scripts/build-app.sh --dmg` 生成正式 Release 安装包，在 macOS 真机做完整端到端冒烟测试，并记录对比基线：
     - `.dmg` 体积（目标 ≤ 30 MB）
     - 启动至首屏耗时（目标 ≤ 0.5 s）
     - 10 Bot 加载后常驻内存 RSS（目标 ≤ 100 MB）
  3. 确认全部核心与高频场景达到日常主力可用标准后：
     - 合并本 PR 到 `main`；
     - 之后的新功能开发全部直接在 `native/macos/`（Swift）上进行，原 Electron 版进入冻结维护或归档分支。

---

## 2. 给 Mac 本地 Agent 的一键启动提示词（直接复制发送）

当你打开 Mac 并在本仓库中开启本地 Agent（推荐开启 `/goal` 长任务模式）时，直接把下面这段话发给它即可：

```text
请先切到分支 docs/swiftui-migration-analysis（git fetch origin docs/swiftui-migration-analysis && git checkout docs/swiftui-migration-analysis），然后严格按照 native/macos/MIGRATION_RUNBOOK.md 的 Phase 0 到 Phase 7 连续执行原生 macOS SwiftUI 迁移。

执行规则：
1. 从 Phase 0 开始，每完成一个 Phase（或 6A/6B/6C/6D 子阶段），必须在 native/macos/ 下运行 `swift test` 和 `swift build`，确认 0 编译错误且全部测试通过后再提交一个清晰的 git commit，再继续下一阶段。
2. 所有网关协议字段、错误码与并发防线一律以仓库现有 src/main/hermes/ 和 docs/architecture.md 为准，绝不猜测接口。
3. 不修改现有 Electron 版 src/ 目录，保持 Keychain fail-closed，不落盘明文凭据。
4. 全部阶段完成后，运行 `./scripts/build-app.sh --dmg` 生成最终原生安装包并汇报每个阶段的测试结果与产物体积。
```
