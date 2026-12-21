# Hermes Bot 与 Hermes Desktop 的设置对照

Hermes Bot 通过 Dashboard 登录远程 Hermes 网关，自动同步该网关可见的 Bot。连接在「设置 → 网关」管理。各 Bot 的配置在「网关配置」编辑，写入时会限定目标 Bot，且只提交改过的字段。网关未返回的字段不会出现在设置中。网关版本未提供某个接口时，客户端显示读取结果。

| 功能 | 当前支持 | 尚待接入 / 上游状态 |
| --- | --- | --- |
| 模型与供应商 | 读取历史会话模型，按供应商选择会话、默认及辅助模型（支持设置/清除辅助模型 `reasoning_effort`），管理回退模型链（`fallback_providers`）与独立开关本机可选模型。支持模型别名新增/编辑/删除（基于 `/api/config/raw` 保留其他配置与注释）、MoA 预设及参考槽位启停、供应商 OAuth 登录与解绑（含 Nous handoff 状态）、凭据预校验与环境变量管理（展示脱敏元数据）、按槽位新增和删除凭据池条目、自定义兼容端点的创建/编辑与「测试连接」校验（`/api/providers/custom-endpoints/validate`） | 暂无主要缺口 |
| 运行、终端与浏览器 | 推理强度、速度、回复详略、迭代数和重试；子代理委派参数（`delegation.provider`/`model`/`reasoning_effort`/`max_iterations`/`max_concurrent_children`/`child_timeout_seconds`/`inherit_mcp_toolsets`）。终端后端探测与切换（`/api/tools/terminal/backends`）、工作目录、超时、工具输出上限、网关公开的容器镜像与资源、Docker 挂载、Vercel 旧版运行时（`terminal.vercel_runtime`）。Computer Use 驱动与权限状态（`/api/tools/computer-use/status`）。浏览器引擎、超时与网页缓存 | 远程连接凭据 |
| 记忆、人格和审批 | 记忆及上下文压缩、历史保留、审批方式与超时、永久命令白名单（`command_allowlist`）、敏感凭据脱敏（`security.redact_secrets`）与私网地址开关（`security.allow_private_urls`）、文件检查点及保留策略。读取和编辑记忆与人格文件，查看学习节点，切换内置记忆与记忆供应商；支持记忆供应商专用配置（`declared` 表面、`when` 条件显隐）与依赖安装初始化输出查看 | 自定义审批规则（`approvals.deny` 等） |
| Skills、工具集和 MCP | 读取和启停能力，创建、锁定及编辑 Skill，接入 Skills Hub 搜索、预览、安全扫描、安装/卸载/更新。工具集专用配置（供应商切换、模型选择、专用环境变量、触发后置安装）。支持新增、连接测试、移除 MCP 服务，OAuth 授权以及按服务配置 MCP 工具过滤（include / exclude） | MCP 官方目录（`/api/mcp/catalog/install`）已由上游 Hermes Gateway v1.0.0 下线（HTTP 410），桌面端不再展示该入口 |
| 语音与消息渠道 | 网关语音参数、输入框转写、助手回复朗读。支持渠道凭据配置（热加载/重启反馈）、WhatsApp / Telegram 扫码引导（QR onboarding）、连接测试详情与 `deny_all` 安全提示、首次配对与撤销 | 实时语音通话 |
| 运维与自动化 | 系统资源监控、配置校验告警（`/api/config/issues`）、记忆整理器 Curator 状态/暂停开关/立即整理（`/api/curator*`）、环境诊断（Doctor）、安全审计、备份创建与下载、网关重启、在线更新完整闭环（检查、立即更新、等待空闲 `active-work`、安全取消、更新回执 `receipt`）、日志来源/级别/模块/关键词筛选、Webhook 订阅管理；工作区托管文件流式下载（回退 `/api/files/read`）与新建目录/重命名/删除；定时任务创建/编辑/启停/运行/取消（含 v1.0.0 `model`/`provider`/`skills`/`workdir`/`timezone`/`script`/`no_agent`/`enabled_toolsets`）及自动化蓝图实例化 | 暂无主要缺口 |
| 聊天 | 渲染 LaTeX、Markdown，支持发送和回读图片及文件。等待回复时显示短状态，右栏「进度」显示工具动作及详情。支持追加、排队、停止并发送与侧边时间线 | 轻量客户端聚焦流式对话与时间线，不提供会话分支树；单条历史消息的网关端删除待上游支持 |

实现参考 Hermes Agent 官方仓库的 [Desktop 设置定义](https://github.com/NousResearch/hermes-agent/blob/caafe5389ae585ef77387a962aee05b1bcf17029/apps/desktop/src/app/settings/constants.ts)、[设置归属](https://github.com/NousResearch/hermes-agent/blob/caafe5389ae585ef77387a962aee05b1bcf17029/apps/desktop/src/store/settings-scope.ts)、[消息渠道接口](https://github.com/NousResearch/hermes-agent/blob/main/hermes_cli/web_routers/messaging.py)、[文件接口](https://github.com/NousResearch/hermes-agent/blob/main/hermes_cli/web_routers/files.py)和[记忆管理接口](https://github.com/NousResearch/hermes-agent/blob/main/hermes_cli/web_routers/ops.py)。
