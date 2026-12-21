type Field = { key: string; label: string } & (
  | { kind: 'boolean' }
  | { kind: 'text' }
  | { kind: 'string-list'; placeholder?: string }
  | { kind: 'number'; min: number; max?: number; whole?: boolean; nullable?: boolean }
  | { kind: 'choice'; choices: ReadonlyArray<readonly [string, string]> }
)

export const HERMES_REASONING_CHOICES = [
  ['none', '关闭'], ['minimal', '最低'], ['low', '低'], ['medium', '中'],
  ['high', '高'], ['xhigh', '很高'], ['max', '最大'], ['ultra', '超高']
] as const

export type HermesReasoningEffort = (typeof HERMES_REASONING_CHOICES)[number][0]

export const HERMES_SPEAK_TEXT_LIMIT = 12_000
export const HERMES_APPROVAL_MODE_KEY = 'approvals.mode'
export const HERMES_APPROVAL_MODES = [['manual', 'Manual'], ['smart', 'Smart'], ['off', 'YOLO']] as const

export function isHermesReasoningEffort(value: unknown): value is HermesReasoningEffort {
  return HERMES_REASONING_CHOICES.some(([effort]) => effort === value)
}

export const HERMES_PROFILE_SETTINGS: ReadonlyArray<{ title: string; fields: readonly Field[] }> = [
  {
    title: '模型与运行',
    fields: [
      { key: 'agent.reasoning_effort', label: '默认推理强度', kind: 'choice', choices: [
        ['', '继承'], ...HERMES_REASONING_CHOICES
      ] },
      { key: 'agent.service_tier', label: '响应速度', kind: 'choice', choices: [
        ['', '继承'], ['normal', '标准'], ['fast', '快速'], ['auto', '自动'], ['cold', '首轮快速']
      ] },
      { key: 'agent.max_turns', label: '每次请求最大迭代数', kind: 'number', whole: true, min: 1, nullable: true },
      { key: 'agent.api_max_retries', label: '模型请求重试次数', kind: 'number', whole: true, min: 0 },
      { key: 'agent.fast_auto_seconds', label: '自动快速模式时长（秒）', kind: 'number', whole: true, min: 0 },
      { key: 'agent.text_verbosity', label: '回复详略', kind: 'choice', choices: [
        ['', '默认'], ['low', '简洁'], ['medium', '适中'], ['high', '详细']
      ] }
    ]
  },
  {
    title: '终端与工作区',
    fields: [
      { key: 'terminal.cwd', label: '网关默认工作目录', kind: 'text' },
      { key: 'terminal.backend', label: '终端后端', kind: 'choice', choices: [
        ['local', '本机'], ['docker', 'Docker'], ['singularity', 'Singularity'], ['modal', 'Modal'],
        ['daytona', 'Daytona'], ['ssh', 'SSH'], ['vercel_sandbox', 'Vercel Sandbox']
      ] },
      { key: 'terminal.timeout', label: '终端超时（秒）', kind: 'number', whole: true, min: 1 },
      { key: 'terminal.persistent_shell', label: '保留 Shell 状态', kind: 'boolean' },
      { key: 'file_read_max_chars', label: '单次文件读取字符数上限', kind: 'number', whole: true, min: 1 },
      { key: 'tool_output.max_bytes', label: '工具输出字节数上限', kind: 'number', whole: true, min: 1 },
      { key: 'tool_output.max_lines', label: '工具输出行数上限', kind: 'number', whole: true, min: 1 },
      { key: 'tool_output.max_line_length', label: '工具输出单行字符数上限', kind: 'number', whole: true, min: 1 }
    ]
  },
  {
    title: '终端镜像与容器',
    fields: [
      { key: 'terminal.docker_image', label: 'Docker 镜像', kind: 'text' },
      { key: 'terminal.singularity_image', label: 'Singularity 镜像', kind: 'text' },
      { key: 'terminal.modal_image', label: 'Modal 镜像', kind: 'text' },
      { key: 'terminal.daytona_image', label: 'Daytona 镜像', kind: 'text' },
      { key: 'terminal.vercel_image', label: 'Vercel Sandbox 镜像', kind: 'text' },
      { key: 'terminal.vercel_runtime', label: 'Vercel Sandbox 运行时（旧版）', kind: 'choice', choices: [
        ['', '使用镜像（默认）'], ['node24', 'Node 24'], ['node22', 'Node 22'], ['python3.13', 'Python 3.13']
      ] },
      { key: 'terminal.container_cpu', label: '容器 CPU 核数（0 为不限）', kind: 'number', min: 0 },
      { key: 'terminal.container_memory', label: '容器内存（MB，0 为不限）', kind: 'number', min: 0, whole: true },
      { key: 'terminal.container_disk', label: '容器磁盘（MB）', kind: 'number', min: 0, whole: true },
      { key: 'terminal.container_persistent', label: '保留容器文件', kind: 'boolean' },
      { key: 'terminal.lifetime_seconds', label: '终端闲置回收时间（秒）', kind: 'number', min: 0, whole: true },
      { key: 'terminal.docker_volumes', label: 'Docker 挂载（每行一条）', kind: 'string-list',
        placeholder: '/host/project:/workspace/project:ro' }
    ]
  },
  {
    title: '记忆与上下文',
    fields: [
      { key: 'memory.memory_enabled', label: '长期记忆（MEMORY.md）', kind: 'boolean' },
      { key: 'memory.user_profile_enabled', label: '用户记忆（USER.md）', kind: 'boolean' },
      { key: 'memory.memory_char_limit', label: '长期记忆字符上限', kind: 'number', whole: true, min: 0 },
      { key: 'memory.user_char_limit', label: '用户记忆字符上限', kind: 'number', whole: true, min: 0 },
      { key: 'compression.enabled', label: '自动压缩上下文', kind: 'boolean' },
      { key: 'compression.threshold', label: '压缩阈值（0–1）', kind: 'number', min: 0, max: 1 },
      { key: 'compression.target_ratio', label: '压缩目标比例（0–1）', kind: 'number', min: 0, max: 1 },
      { key: 'compression.protect_last_n', label: '压缩时保留的最近消息数', kind: 'number', whole: true, min: 0 }
    ]
  },
  {
    title: '聊天',
    fields: [
      { key: 'display.personality', label: '网关默认人格', kind: 'text' },
      { key: 'agent.image_input_mode', label: '图像输入模式', kind: 'choice', choices: [
        ['auto', '自动'], ['native', '原生图像'], ['text', '转换为文本']
      ] },
      { key: 'display.show_reasoning', label: '其他 Hermes 界面显示思考过程', kind: 'boolean' },
      { key: 'sessions.show_subagents', label: '在会话列表显示子代理', kind: 'boolean' },
      { key: 'timezone', label: '网关时区', kind: 'text' }
    ]
  },
  {
    title: '安全与审批',
    fields: [
      { key: HERMES_APPROVAL_MODE_KEY, label: '危险命令审批', kind: 'choice', choices: HERMES_APPROVAL_MODES },
      { key: 'approvals.timeout', label: '审批超时（秒）', kind: 'number', whole: true, min: 1 },
      { key: 'approvals.mcp_reload_confirm', label: '重新加载 MCP 时请求确认', kind: 'boolean' },
      { key: 'command_allowlist', label: '永久放行命令白名单（每行一条）', kind: 'string-list', placeholder: 'docker restart *' },
      { key: 'security.redact_secrets', label: '输出与日志自动脱敏凭据', kind: 'boolean' },
      { key: 'security.allow_private_urls', label: '允许访问私网地址', kind: 'boolean' },
      { key: 'checkpoints.enabled', label: '文件修改前创建检查点', kind: 'boolean' },
      { key: 'checkpoints.max_snapshots', label: '每个工作目录的检查点数量上限', kind: 'number', whole: true, min: 1 },
      { key: 'checkpoints.max_total_size_mb', label: '检查点存储上限（MB，0 为不限）', kind: 'number', whole: true, min: 0 },
      { key: 'checkpoints.retention_days', label: '检查点保留天数', kind: 'number', whole: true, min: 0 }
    ]
  },
  {
    title: '网页与浏览器',
    fields: [
      { key: 'web.extract_char_limit', label: '单页提取字符数上限', kind: 'number', whole: true, min: 1 },
      { key: 'web.cache_enabled', label: '缓存网页搜索和提取结果', kind: 'boolean' },
      { key: 'web.cache_ttl_minutes', label: '网页缓存有效期（分钟）', kind: 'number', whole: true, min: 0 },
      { key: 'browser.inactivity_timeout', label: '浏览器空闲超时（秒）', kind: 'number', whole: true, min: 1 },
      { key: 'browser.command_timeout', label: '浏览器命令超时（秒）', kind: 'number', whole: true, min: 1 },
      { key: 'browser.engine', label: '网关浏览器引擎', kind: 'choice', choices: [
        ['auto', '自动'], ['lightpanda', 'Lightpanda']
      ] }
    ]
  },
  {
    title: '语音',
    fields: [
      { key: 'stt.enabled', label: '语音转文字', kind: 'boolean' },
      { key: 'stt.provider', label: '转录供应商', kind: 'choice', choices: [
        ['', '自动选择'], ['local', '本机'], ['groq', 'Groq'], ['openai', 'OpenAI'],
        ['mistral', 'Mistral'], ['xai', 'xAI'], ['elevenlabs', 'ElevenLabs'], ['deepinfra', 'DeepInfra']
      ] },
      { key: 'stt.language', label: '转录语言代码', kind: 'text' },
      { key: 'stt.echo_transcripts', label: '在消息中附带转录文本', kind: 'boolean' },
      { key: 'stt.streaming', label: '实时转录', kind: 'boolean' },
      { key: 'tts.provider', label: '语音合成供应商', kind: 'choice', choices: [
        ['edge', 'Microsoft Edge'], ['openai', 'OpenAI'], ['elevenlabs', 'ElevenLabs'], ['gemini', 'Gemini'],
        ['xai', 'xAI'], ['minimax', 'MiniMax'], ['mistral', 'Mistral'], ['kittentts', 'KittenTTS'],
        ['neutts', 'NeuTTS'], ['piper', 'Piper'], ['deepinfra', 'DeepInfra']
      ] },
      { key: 'tts.edge.voice', label: 'Edge 音色', kind: 'text' },
      { key: 'tts.openai.voice', label: 'OpenAI 音色', kind: 'text' },
      { key: 'tts.openai.model', label: 'OpenAI 语音模型', kind: 'text' },
      { key: 'tts.elevenlabs.voice_id', label: 'ElevenLabs 音色 ID', kind: 'text' },
      { key: 'tts.xai.voice_id', label: 'xAI 音色 ID', kind: 'text' },
      { key: 'tts.gemini.voice', label: 'Gemini 音色', kind: 'text' },
      { key: 'voice.auto_tts', label: '自动语音回复', kind: 'boolean' },
      { key: 'voice.max_recording_seconds', label: '录音时长上限（秒）', kind: 'number', whole: true, min: 1 }
    ]
  },
  {
    title: '子代理委派',
    fields: [
      { key: 'delegation.provider', label: '子代理供应商（留空继承）', kind: 'text' },
      { key: 'delegation.model', label: '子代理模型（留空继承）', kind: 'text' },
      { key: 'delegation.reasoning_effort', label: '子代理推理强度', kind: 'choice', choices: [
        ['', '继承'], ...HERMES_REASONING_CHOICES
      ] },
      { key: 'delegation.max_iterations', label: '子代理最大迭代数', kind: 'number', whole: true, min: 1, nullable: true },
      { key: 'delegation.max_concurrent_children', label: '最大并发子代理数', kind: 'number', whole: true, min: 1 },
      { key: 'delegation.child_timeout_seconds', label: '子代理无进展超时（秒，0 为不限）', kind: 'number', whole: true, min: 0 },
      { key: 'delegation.inherit_mcp_toolsets', label: '子代理继承 MCP 工具集', kind: 'boolean' }
    ]
  }
]

export type HermesSettingValue = string | number | boolean | null
export type HermesSettingValues = Record<string, HermesSettingValue>

export interface HermesFallbackProviderEntry {
  provider: string
  model: string
}

export function sameFallbackChain(expected: HermesFallbackProviderEntry[], actual: HermesFallbackProviderEntry[]): boolean {
  return Array.isArray(actual) && expected.length === actual.length &&
    expected.every((entry, i) => entry.provider === actual[i]?.provider && entry.model === actual[i]?.model)
}

export interface HermesAuxiliaryModel {
  task: string
  label?: string
  provider: string
  model: string
  reasoningEffort?: string | null
  baseUrl?: string
  localEndpoint?: boolean
  hint?: string
  plugin?: string
  inheritFrom?: string | null
}

export interface HermesProfileModelUpdate {
  slot: 'main' | 'auxiliary'
  task?: string
  provider: string
  model: string
  reasoningEffort?: string | null
  confirmed?: boolean
}

export interface HermesProfileModelSave {
  applied: boolean
  warning?: string
  provider?: string
  model?: string
}

export type HermesCapabilityKind = 'skills' | 'toolsets' | 'mcp'

export interface HermesMcpToolsFilter {
  include?: string[]
  exclude?: string[]
}

export interface HermesGatewayMcp {
  name: string
  enabled: boolean
  plugin?: string
  url?: string
  command?: string
  args?: string[]
  auth?: string
  envKeys?: string[]
  tools?: HermesMcpToolsFilter | null
}

export interface HermesGatewayChannelEnvField {
  key: string
  configured: boolean
  label?: string
}

export interface HermesGatewayChannel {
  id: string
  name: string
  enabled: boolean
  configured: boolean
  state: string
  canEdit: boolean
  envKeys?: HermesGatewayChannelEnvField[]
}

// Only present when the write succeeded but no fresh channel row was available.
export type HermesChannelToggleResult = HermesGatewayChannel & { verificationPending?: true }

export interface HermesModelAliasItem {
  alias: string
  source: 'model_aliases' | 'model.aliases'
  model: string
  provider?: string
  baseUrl?: string
  hasApiKey: boolean
  keyEnv?: string
}

export interface HermesModelAliasInput {
  alias: string
  model: string
  provider?: string
  baseUrl?: string
  apiKey?: string
  keyEnv?: string
}

export interface HermesModelAliasUpdateInput extends HermesModelAliasInput {
  previousAlias?: string
  source?: 'model_aliases' | 'model.aliases'
  clearApiKey?: boolean
}

export interface HermesMcpCatalogEnvRequirement {
  name: string
  prompt?: string
  required: boolean
}

export interface HermesMcpCatalogEntry {
  name: string
  description?: string
  connectorSlug?: string
  source?: string
  transport: string
  authType?: string
  requiredEnv: HermesMcpCatalogEnvRequirement[]
  command?: string
  args?: string[]
  url?: string
  installUrl?: string
  installRef?: string
  bootstrap?: string[]
  defaultEnabled?: string[]
  postInstall?: string
  needsInstall: boolean
  installed: boolean
  enabled: boolean
}

export interface HermesMcpCatalogView {
  entries: HermesMcpCatalogEntry[]
  diagnostics: Array<{ name: string; kind: string; message: string }>
}
