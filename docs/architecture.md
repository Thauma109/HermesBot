# Hermes Bot 技术架构与改动边界

开发前先定位一个用户动作，找出谁判断能否执行、谁调用网关、谁能写回结果。把答案和反例填进 [PR 模板](../.github/PULL_REQUEST_TEMPLATE.md)。界面行为按[产品设计规范](./product-design.md)核对。

## 当前调用路径

以下代码入口以 `ef7a9f7` 为基线。渲染层有两种调用方式，排查时还要跟踪独立到达的事件。

| 路径 | 从哪里查起 |
| --- | --- |
| 发送消息 | [发送逻辑](../src/renderer/src/store/botStoreDelivery.ts) 调用 [HermesAdapter.sendMessage](../src/adapters/hermes/HermesAdapter.ts)，适配器把发送参数转换为 `sendMessage` RPC。 |
| 查询与变更会话 | [会话逻辑](../src/renderer/src/store/botStoreHermesSessions.ts) 直接通过桥接发起 RPC。[会话管理组件](../src/renderer/src/components/hermes/HermesSessionsSection.tsx) 也直接执行部分更新、删除和列表回滚。 |
| 跨进程 | 两条路径都经过 [preload](../src/preload/index.ts) 与[主进程 IPC](../src/main/hermes/hermesIpc.ts)。主进程校验请求，根据账号连接方式和操作分派到对应实现。 |
| 回执与事件 | RPC 返回结果之外，适配器和 [adapterBridge](../src/renderer/src/services/adapterBridge.ts) 还订阅主进程事件。[sessionEvents](../src/renderer/src/services/sessionEvents.ts) 帮助匹配目标会话。 |

代码里仍有反向依赖。例如 [botStoreTypes](../src/renderer/src/store/botStoreTypes.ts) 从聊天展示模块导入发送判断。下面是新增和改动代码的约束，沿触及的路径逐步应用。

## 一个动作由谁负责

| 范围 | 负责的决定与复用位置 |
| --- | --- |
| 界面与交互 | [组件](../src/renderer/src/components/) 展示操作是否可用、原因和结果，管理输入、展开、焦点与滚动。命令和按钮调用同一业务操作。 |
| 身份与连接 | [账号逻辑](../src/renderer/src/store/botStoreAccounts.ts) 协调连接状态，[登录版本](../src/renderer/src/store/hermesLogin.ts) 区分同一账号的不同登录。主进程掌握连接和凭据。 |
| 会话与历史 | [会话逻辑](../src/renderer/src/store/botStoreHermesSessions.ts) 判定新建、切换、删除、回退与读取是否合法。[运行时](../src/renderer/src/store/botStoreRuntime.ts) 维护选中状态、请求与缓存，[历史合并](../src/renderer/src/store/historyNormalizers.ts) 处理本地和远端消息。 |
| 消息与运行 | 发送逻辑与[发送调度](../src/renderer/src/store/hermesSendScheduler.ts) 管理发送、排队、取消和重试。[会话活动](../src/renderer/src/store/hermesSessionActivity.ts) 记录网关轮次。显示动画或提示的变化不能改变业务判断。 |
| 配置与运维 | 读取和写入前区分网关、账号、Profile、会话与本机偏好。设置页和右栏管理区的列表先查 [useGatewayData](../src/renderer/src/components/hermes/useGatewayData.ts)，独立查询可复用[按登录隔离的查询](../src/renderer/src/components/hermes/hermesGatewayData.ts)。跨入口共享的变更由业务操作统一处理写入、回滚与刷新。 |
| 网关与协议 | [Dashboard 分派](../src/main/hermes/hermesDashboardAccount.ts) 与 [API 客户端](../src/main/hermes/hermesClient.ts) 处理各自能力和错误。按连接方式验证支持范围，例如服务端回退仅适用于支持该操作的 Dashboard。 |
| 存储与恢复 | [工作区快照](../src/renderer/src/store/botStorePersistence.ts) 负责可恢复数据。[主进程凭据存储](../src/main/hermes/hermesStore.ts) 负责加密。新增持久化字段需定义旧数据默认值、重启恢复与删除行为。 |

### 跨层改动怎么选位置

- UI 可以读取状态和调用操作。多个入口共同依赖的判断放在执行模块或共享纯函数中，执行前再用最新状态复核。业务逻辑不要新增对组件目录的依赖。
- 通用发送和事件转换沿用适配器。Hermes 专有操作可从业务模块直接调用类型化桥接，避免在各组件分别处理同一请求的并发、权限和错误。
- 跨进程先核对[桥接接口](../src/shared/bridge.ts)、[IPC 类型](../src/shared/ipc/)与[校验器](../src/shared/ipc/validators.ts)。沿用已有通道，只暴露必要操作。主进程验证调用来源、参数、账号归属与操作能力。
- 凭据输入仅用于本次配置。禁止把已保存的明文凭据回传给界面或写入工作区、日志和测试数据。加密不可用时报告失败，不能退回明文存储。
- 为事件订阅指定清理位置。重连后先核对账号和目标会话，再恢复订阅、刷新缺口。按请求或轮次标识核对在途发送，避免把连接恢复当成发送失败并自动重发。

### 共享设置的写入与回滚

以工具集开关为例，设置页和右栏可能同时读取同一账号的列表。查阅 [设置缓存](../src/renderer/src/components/hermes/gatewaySettingsCache.ts) 的键和登录失效规则，以及 `useGatewayData` 中的写入版本。组件各自判断是否还挂载，无法排除另一入口发起的旧读取。

验收时先挂起同一账号在右栏的读取，再从[设置页修改开关](../src/renderer/src/components/hermes/HermesGatewaySettingsPanel.tsx#L505-L531)。成功后释放旧读取，它不能把缓存改回去。右栏刷新后两处都应显示新值。若写入明确失败，只在目标和写入版本仍匹配时回滚，无法确认时重新读取。换账号或重新登录后，旧结果不能覆盖当前配置。

## 示例一 · 新建会话

`CREATE-1` 的五个入口与反馈见[产品设计规范](./product-design.md)。当前 [创建锁测试](../src/renderer/src/store/hermesSessionCreateOnce.test.ts) 覆盖重复创建和旧登录回执。目标是让所有入口共用创建条件和执行结果。

- 业务层在执行前检查连接、本地发送与网关轮次，复用每个 Bot 的创建锁。入口只传入必要差异，如临时对话的标题。
- 区分已在创建、旧回执、真实失败与成功。旧回执不能切换当前会话，重复触发不能产生第二个创建请求。
- 用同一组输入比较各入口的可用性、实际 RPC 次数、最后选中的会话与提示。单独验证不支持某项网关能力时的行为。

## 示例二 · 搜索旧历史与回退并发

历史回退竞态（HISTORY-1） 已在模拟 RPC 下复现。以下规则是修复和评审依据，尚不能据此认定产品已修复。

1. [⌘K 搜索](../src/renderer/src/components/palette/CommandPalette.tsx) 通过 `loadEarlierHermesChat(botId, true)` 读取归档。关掉搜索时，请求可能已经发出。
2. 用户在[消息菜单](../src/renderer/src/components/chat/MessageBubble.tsx) 执行回退。[主进程回退实现](../src/main/hermes/hermesDashboardSessionParity.ts) 与网关协商变更，客户端在成功后清理缓存并刷新。
3. 同一会话仍被选中。旧归档通过原有选中检查，可能经 `commitHistory` 把旧内容写回消息列表与内存缓存。现有预取失效检查没有覆盖这一写入路径。

### 历史写入目标

读取时记录其归属，提交前由会话逻辑统一核对。对当前视图和后台缓存分别判断，不能因视图切走而遗漏对原会话已确认变更的清理。

| 必须回答的问题 | 处理规则 |
| --- | --- |
| 谁的历史 | 以 Bot、账号、登录版本和会话标识限定范围。临时会话沿用原有草稿标识，取得正式 ID 后核对归属再迁移。 |
| 哪一版历史 | 对目标会话维护历史版本。回退确认后先让旧版读取失效，再清理派生状态、刷新。失败保留原历史。删除后拒绝旧读取恢复已删会话。 |
| 谁还能写入 | 刷新、翻页、搜索归档、预取和时间线定位都核对同一归属与历史版本。更新当前视图还要校验选中记录。消息、缓存、分页偏移、游标和预览须一起检查。 |
| 在途请求怎么收尾 | 登出、重登、换网关时废弃旧登录的请求和缓存。新请求不得复用过期任务。旧任务结束时只能释放自己的占位，不能清掉新任务。 |
| 怎么保留新消息 | 按发送与历史合并规则保留回退后产生的本地消息。取到旧快照或收到迟到事件，均不能覆盖新一轮状态。 |

### 回归矩阵

用可控的模拟 RPC 暂停和释放归档请求，固定初始 32 条消息，回退第 31、32 条。用消息 ID 核对顺序和完整内容，不能只比较条数。

| 场景 | 可核验结果 |
| --- | --- |
| 旧归档先到，回退成功 | 列表、缓存末条均为 30。 |
| 回退和刷新成功，旧归档后到 | 末条仍为 30，31、32 不再出现，分页位置不被旧结果覆盖。 |
| 回退失败 | 31、32 仍在，出现可操作的错误反馈。 |
| 回退未完成时切到会话 B | 成功后清理原会话，不改 B 的消息、焦点和草稿。切回原会话核对最新历史。 |
| 重登、换网关或删除会话后收到旧结果 | 新登录的数据不变，删除的会话不会重新出现。 |
| 回退后立即发送或断线再恢复 | 新消息保留且不重复，旧归档不能覆盖新消息，其他会话仍可刷新。 |

可从[预取测试](../src/renderer/src/store/sessionPrefetch.test.ts)与[回退测试](../src/renderer/src/store/postV1StoreCorrectness.test.ts)扩展。按[贡献指南](../CONTRIBUTING.md)分别记录本机验证、隔离 macOS 与真实网关证据，真实网关需要单独授权。
