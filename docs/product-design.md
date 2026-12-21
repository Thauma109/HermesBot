# Hermes Bot 产品与交互设计

改动前先说清用户要完成什么、会影响谁、怎样看出成功。把结论写进现有[任务交接与 PR](../.github/PULL_REQUEST_TEMPLATE.md)，验收沿用同一组场景。

## 先决定入口和影响范围

先找现有操作，盘点按钮、菜单、键盘、命令和折叠布局。优先改好已有入口。只有入口所处的任务确有差异，才保留不同名称、默认值或完成后的焦点。

| 用户正在做什么 | 优先检查的位置 | 说明影响范围 |
| --- | --- | --- |
| 找到或切换 Bot，跨对话搜索 | [左栏](../src/renderer/src/components/sidebar/Sidebar.tsx)、[⌘K 搜索](../src/renderer/src/components/palette/CommandPalette.tsx) | 切换前后标明目标 Bot 与会话，保留原会话草稿 |
| 读写消息、停止回复、处理当前会话 | [聊天区](../src/renderer/src/components/chat/ChatArea.tsx)、顶栏和消息菜单 | 回退等会影响后续消息的操作，确认前说清起点和后果 |
| 查看进度、切换历史、管理当前 Bot | [右栏](../src/renderer/src/components/info/InfoPanel.tsx) | 区分当前会话、当前 Bot 和跨 Profile 的操作，保留进入完整配置的路径 |
| 调整连接、网关配置或本机偏好 | [设置](../src/renderer/src/components/settings/SettingsView.tsx) | 保存前写清影响本机、指定 Profile 或整台网关，注明何时生效 |

同一个动作从不同入口执行时，业务模块给出一致的可用性、原因和结果。界面可以根据所在位置选择就地提示或禁用，执行前仍需复核当前对象。切换后，旧请求不能把用户带回原处。

## 反馈跟着动作走

- **等待**　只限制会冲突的操作。可感知的等待用就近的状态文字解释，避免全屏遮挡。后台同步保留可读内容，不抢焦点。
- **成功**　优先让结果本身可见，例如会话切换后显示新的空对话。短暂提示可用 `role="status"`，同一次操作只提示一次。
- **不可用**　区别能力缺失和暂时受限。没有相应能力时不引导用户反复重试。暂时受限时在可读位置给出原因和恢复方式，不只依赖悬停提示。
- **失败**　保留输入、选择和可恢复的数据。说明失败动作、实际影响与下一步。需立即处理的错误可用 `role="alert"`。不展示原始响应、凭据或用户隐私。
- **重试**　明确失败后恢复入口。结果未确认时先核对已有结果，避免重复创建或发送。过期回包不在新会话报错。

## 沿用现有视觉和键盘行为

| 设计点 | 实现与验收 |
| --- | --- |
| 控件 | 先用[共享控件](../src/renderer/src/components/ui)的 `Button`、`IconButton`、`Menu`、`Dialog` 和表单组件。每个操作区突出一个主动作。图标按钮填写具体的 `label`，装饰图标对读屏隐藏。 |
| 字号与色彩 | 依据[全局样式](../src/renderer/src/styles/globals.css)，常规界面文字用 `text-ui`，辅助说明用 `text-caption`。优先复用 `text-ink`、`text-ink-secondary`、`bg-surface` 和状态色。浅色与深色都要能凭文字或图标识别状态。 |
| 布局 | 沿用相邻控件的尺寸、间距和圆角。从[窗口最小尺寸](../src/main/index.ts#L84-L85)（当前 960 × 620）到宽屏，搭配展开与折叠侧栏、长 Bot 名验证主操作始终可达。长代码和公式在内容块内横滚，消息定位不移动输入框。 |
| 动效 | 复用控件开合与按压反馈。滚轮或再次定位应能中断[时间线滚动](../src/renderer/src/components/chat/timelineScroll.ts)。系统开启减少动态效果时直接呈现目标，仍能辨认选中状态。 |
| 键盘与焦点 | Tab 和 Shift+Tab 可达并看清焦点，菜单用方向键选择、Enter 确认、Esc 关闭。输入法组词期间不截获确认键。全局快捷键避免干扰可编辑区域的输入。 |
| 弹窗 | 标题明确对象，破坏性操作优先聚焦取消。关闭时由 [Dialog](../src/renderer/src/components/ui/Dialog.tsx) 恢复触发点。触发点已移除时，为下一步选择仍存在的焦点目标。 |

## 共享设置的反馈

在[右栏「管理」](../src/renderer/src/components/hermes/HermesInfoSections.tsx#L387-L437)查看或刷新工具集。在[设置 → 网关配置 → 工具集](../src/renderer/src/components/hermes/HermesGatewaySettingsPanel.tsx#L630-L636)选择同一个 Bot 并修改开关。保存后回到右栏刷新，两处应显示一致的启用状态。保存期间只锁冲突项，保存失败时解释哪项未生效并恢复可信状态。切换 Bot 后，原操作的反馈留在原对象。若存在更新的操作，迟到的失败不能撤销新选择。

## 示例 · 新建会话

### 现有入口

以下为 `ef7a9f7` 的源码核对，复现范围见多入口创建一致性规则（CREATE-1）。对照条件为 Dashboard 账号在线、目标有效、本地空闲且未创建会话，网关报告当前会话正在工作或等待。各入口均无其他限制。

| 入口 | 现有判断 | 这一条件下的表现 |
| --- | --- | --- |
| [左栏「新建 → 临时对话」](../src/renderer/src/components/sidebar/Sidebar.tsx#L47-L85) | 选中 Bot、账号可用、本地未忙 | 可发起创建，指定标题「临时对话」 |
| [聊天顶栏「会话操作 → 开启新对话」](../src/renderer/src/components/chat/ChatHeader.tsx#L264-L274) | 账号可用、本地未忙 | 可发起创建 |
| [右栏「管理 → 会话 → 新建会话」](../src/renderer/src/components/hermes/HermesSessionsSection.tsx#L780-L795) | 账号可用、本地未忙、管理操作空闲 | 可发起创建，成功后刷新列表 |
| [输入框「＋ → 新会话」](../src/renderer/src/components/hermes/HermesSessionCommands.tsx#L22-L55) | 依据 [Bot 状态](../src/renderer/src/hooks/useHermesBotStatus.ts)判断忙碌或需处理 | 菜单项禁用 |
| 输入框 [`/new`](../src/renderer/src/components/chat/hermesSlash.ts#L69-L72) | [输入框](../src/renderer/src/components/chat/Composer.tsx#L256-L266)将网关轮次计入忙碌 | 拒绝执行，提示等待或停止当前回复 |

前三处共用的[本地判断](../src/renderer/src/store/botStoreTypes.ts#L335-L337)覆盖创建、发送和本地回复。现有[创建方法](../src/renderer/src/store/botStoreHermesSessions.ts#L2026-L2070)会拦截重复创建，重复请求、旧回执和真实失败均可能返回 `false`。

### 建议目标与验收矩阵

下表是设计建议，五个入口尚未统一。按每种连接方式支持的能力分别验证。

| 状态或操作 | 五个入口应有的共同结果 |
| --- | --- |
| 在线、空闲，发起一次创建 | 仅创建一次，进入空对话，原会话及草稿可找回 |
| 正在创建，从另一入口再试 | 仍只有一次创建，显示正在创建，不把重复操作报成失败 |
| 本地发送中或正在回复 | 暂不创建，提示等待送达或等待回复结束，支持停止时提供相应路径 |
| Dashboard 正在工作或等待处理，本地空闲 | 沿用命令保护，暂不创建。工作中说明如何等待或停止，等待处理时指向待处理事项 |
| 离线、连接受限或目标已不可用 | 不发请求，按实际原因提示恢复连接或选择有效 Bot |
| 明确失败后再试 | 留在原对话，保留草稿，说明失败原因并允许重试，重试成功只打开一个新会话 |
| 创建后切换 Bot、会话或重新登录，旧回执才返回 | 当前画面、输入和焦点不被旧回执覆盖，新登录不采纳旧结果 |

- 保留「临时对话」的指定标题。成功且仍选中原 Bot 时关闭设置并聚焦输入框。这个名称不承诺无痕或自动删除。右栏入口保留成功后的列表刷新。
- [Dashboard](../src/main/hermes/hermesDashboardSessionData.ts#L48-L54) 可先返回草稿，打开空对话不等于已经写入网关历史。[API Key](../src/main/hermes/hermesIpc.ts#L750-L751) 走 API Server 创建路径，保留旧服务的会话键兼容行为。缺少 Dashboard 轮次信息不能单独成为禁用理由。
- QA 用同一组状态逐入口试验，再跨入口连点，检查创建次数、所选会话、提示和焦点。另测键盘、输入法、窄窗口与折叠侧栏。按[贡献指南](../CONTRIBUTING.md)分开记录本机测试、隔离桌面和真实网关证据。

历史并发也从用户结果验收。搜索后回退最后两条消息，搜索结果无论早到还是晚到，已回退的消息都不应重新出现。回退失败时原消息仍可见。数据归属与写入规则见[技术架构](./architecture.md)。
