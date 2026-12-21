/** English translations for renderer store, services, and backend/IPC error patterns. */
export const EN_STORE: Record<string, string> = {
  // --- Renderer store & services ---
  'Hermes Dashboard 尚未登录': 'Hermes Dashboard is not signed in',
  'Hermes 桌面桥接不可用': 'Hermes desktop bridge is unavailable',
  'Hermes 连接已更改，请重试': 'Hermes connection changed. Please try again',
  '{used} / {limit} tokens · 剩余 {remaining}': '{used} / {limit} tokens · {remaining} left',
  '约 {used} / {limit} tokens · 剩余 {remaining}': '~{used} / {limit} tokens · {remaining} left',
  '上一条消息正在发送中': 'The previous message is still sending',
  '上一条用户消息没有可重新发送的文本内容': 'The previous user message has no text content to resend',
  '上一轮仍在运行，完成后自动发送': 'Previous turn is still running; will send automatically when done',
  '上一轮尚未准备好接收追加，请稍后再试': 'Previous turn is not ready for follow-ups yet. Please try again shortly',
  '上一轮正在等待操作，完成后自动发送': 'Previous turn is waiting for action; will send automatically when done',
  '上传已中断，请移除后重新添加': 'Upload was interrupted. Remove and add the attachment again',
  '创建分支会话失败，网关未返回新会话 ID': 'Failed to branch conversation: gateway did not return a new session ID',
  '创建分支会话失败，请重试': 'Failed to branch conversation. Please try again',
  '包含附件的消息暂不支持直接重新生成/编辑重发，请先回退或重新发送':
    'Messages with attachments cannot be regenerated or edited directly. Rewind or send a new message instead',
  '原主控成员已离开，请重新选择 Lead 成员': 'The previous lead member has left. Please select a new Lead member',
  '原网关连接已移除': 'The original gateway connection has been removed',
  '发送结果未确认，请重试原消息': 'Send result is unconfirmed. Please retry the original message',
  '发送超时或连接中断，结果待确认': 'Send timed out or connection dropped; delivery is unconfirmed',
  '发送超时，可能已经送达；正在等待原发送完成':
    'Send timed out and may have been delivered; waiting for the original send to finish',
  '发送超时，可能已经送达；重试前先确认对方是否收到':
    'Send timed out and may have been delivered; check before retrying',
  '只能重新生成此 Bot 对你的回复': 'Only replies from this Bot to you can be regenerated',
  '同一网关的其他会话正在运行，消息保留在原队列':
    'Another conversation on the same gateway is running; message stays in queue',
  '回退会话失败，请重试': 'Failed to rewind conversation. Please try again',
  '回退目标消息行号无效': 'Invalid target message row ID for rewind',
  '图片或附件': 'Image or attachment',
  '对话同步失败，正在等待下次重试。': 'Conversation sync failed. Waiting for next retry.',
  '导出会话失败': 'Failed to export conversation',
  '已回退 {count} 条消息': 'Rewound {count} messages',
  '已回退到所选位置': 'Rewound to selected point',
  '已回退，切换会话后消息未发出，可重试': 'Rewound; message was not sent after switching conversations. You can retry',
  '已回退，消息未发出。{reason}': 'Rewound; message was not sent. {reason}',
  '已回退，消息未发出。恢复连接后可重试': 'Rewound; message was not sent. Retry after reconnecting',
  '已在发送前停止，可重试': 'Stopped before sending. You can retry',
  '已强制停止当前会话，可能同时中止了同会话的其他任务':
    'Force-stopped this conversation. Other tasks in the same conversation may also have been aborted',
  '已送达，但应用关闭时回复还没收完': 'Delivered, but the app closed before the reply finished',
  '已送达，但没有收到回复': 'Delivered, but no reply received',
  '已送达，但等待回复时出错；重发前先确认对方是否已回复':
    'Delivered, but an error occurred while waiting for a reply; check if the other side replied before resending',
  '已送达，但等待回复时出错；重发前先确认对方是否已回复（{detail}）':
    'Delivered, but an error occurred while waiting for a reply; check if the other side replied before resending ({detail})',
  '应用关闭时还没确认送达，可能已经发出；重试前先确认':
    'Delivery was not confirmed before the app closed; check before retrying',
  '应用关闭时，这条排队消息尚未发送': 'This queued message was not sent before the app closed',
  '强制停止失败，请重试': 'Force stop failed. Please try again',
  '当前会话仍在回复，请先停止后再回退': 'This conversation is still replying. Stop it before rewinding',
  '当前会话正在压缩上下文，追加尚未发送': 'Context is being compressed; follow-up was not sent',
  '当前会话正在等待审批，消息保留在原队列':
    'This conversation is awaiting approval; message stays in queue',
  '当前会话没有可重新发送的服务端历史消息': 'No server-side message history available to resend in this conversation',
  '当前回合已结束': 'Current turn has already ended',
  '当前回复已结束，追加未发送': 'Current reply has ended; follow-up was not sent',
  '当前消息之前没有可分支的文本对话': 'No text conversation available to branch before this message',
  '当前网关不支持服务端拷贝历史，已新建空白分支会话':
    'Gateway does not support server-side history copy; created an empty branched conversation',
  '很久没有收到回复，已停止等待；可以刷新会话或再发一次':
    'No reply received for a long time; stopped waiting. Refresh the conversation or send again',
  '思考深度预设已失效，请重新选择思考深度或确认按当前设置重试':
    'Reasoning effort preset is no longer valid. Select a reasoning effort again or retry with current settings',
  '恢复队列失败，请重试': 'Failed to resume queue. Please try again',
  '找不到带服务端行号的上一条用户消息，无法重新生成':
    'Could not find the previous user message with a server row ID to regenerate',
  '找不到所选消息，请刷新会话后重试': 'Selected message not found. Refresh the conversation and try again',
  '找不到要重新生成的回复消息': 'Could not find the reply message to regenerate',
  '操作失败，请重试': 'Operation failed. Please try again',
  '无效的分支消息锚点': 'Invalid branch message anchor',
  '无法下载工作区文件': 'Unable to download workspace file',
  '无法下载网关附件': 'Unable to download gateway attachment',
  '无法加载指定位置的消息': 'Unable to load messages around this position',
  '无法加载更多上下文消息': 'Unable to load more context messages',
  '无法确认当前回复，未发送停止请求': 'Could not identify the current reply; stop request was not sent',
  '无法确认当前轮次，消息保留在原队列': 'Could not identify the current turn; message stays in queue',
  '无法确认点击时的轮次，消息未发送': 'Could not confirm the turn when clicked; message was not sent',
  '无法确认能只停止本轮，未发送停止请求':
    'Could not confirm stopping only the current turn; stop request was not sent',
  '无法读取供应商额度': 'Unable to load provider quota',
  '无法读取工作区文件': 'Unable to read workspace file',
  '无法读取网关附件': 'Unable to read gateway attachment',
  '暂时无法加载更早的消息': 'Temporarily unable to load older messages',
  '暂时无法连接 Hermes 网关': 'Temporarily unable to connect to the Hermes gateway',
  '更新会话失败': 'Failed to update conversation',
  '有消息发送失败。请先重试，或在失败消息的菜单中选择「在本机隐藏」后再回退。':
    'There is a failed message. Retry it or choose "Hide locally" from its menu before rewinding.',
  '有消息发送失败，附件已失效。请在失败消息的菜单中选择「在本机隐藏」后再回退。':
    'There is a failed message with expired attachments. Choose "Hide locally" from its menu before rewinding.',
  '有消息尚未同步到会话历史，请等同步完成后再试':
    'Some messages have not synced to conversation history yet. Please wait and try again',
  '有消息正在发送或排队，请等消息发送完成或取消排队后再回退。':
    'A message is currently sending or queued. Wait for it to finish or cancel it before rewinding.',
  '未命名 Bot': 'Unnamed Bot',
  '未收到网关回执，消息可能已送达。请先核对会话记录，避免重复发送。':
    'No gateway receipt received; the message may have been delivered. Check the conversation history to avoid duplicates.',
  '未能确认停止 Hermes 运行': 'Could not confirm that the Hermes run stopped',
  '未能确认强制停止当前会话': 'Could not confirm force-stopping this conversation',
  '未能读取主对话，请重试。': 'Could not load the main conversation. Please try again.',
  '本地凭据清理失败，请重试。': 'Failed to clear local credentials. Please try again.',
  '本轮已结束，追加尚未发送': 'This turn has ended; follow-up was not sent',
  '本轮未接收这条追加消息': 'This turn did not accept the follow-up message',
  '模型预设已失效，请重新选择模型或确认按当前设置重试':
    'Model preset is no longer valid. Select a model again or retry with current settings',
  '正在停止本轮，追加尚未发送': 'Stopping the current turn; follow-up was not sent',
  '正在新建会话…': 'Creating new conversation…',
  '正在等待审批，追加尚未发送': 'Waiting for approval; follow-up was not sent',
  '消息仍在队列。暂时无法确认网关状态，恢复后会继续检查':
    'Message is still queued. Unable to check gateway status; will resume checking once recovered',
  '消息尚未发送。此网关无法查询上一轮是否结束，请在会话空闲后重试。':
    'Message was not sent. This gateway cannot check whether the previous turn finished; retry when idle.',
  '消息已送达，但回复未收完。已保留收到的内容。':
    'Message delivered, but the reply was incomplete. Received content has been kept.',
  '消息已送达，回复暂未完整同步。请查看会话历史。':
    'Message delivered, but the reply has not fully synced yet. Check conversation history.',
  '消息正文和引用合计最多 200000 个字符，请缩短后再发送':
    'Message text and quote combined cannot exceed 200,000 characters. Shorten and try again',
  '消息未被群聊受理': 'Message was not accepted by the group chat',
  '消息未送达': 'Message not delivered',
  '登录已过期，消息未发送，请重新登录后重试':
    'Session expired; message was not sent. Sign in again and retry',
  '登录状态已变更，请重试': 'Sign-in state changed. Please try again',
  '经典镜像群聊暂不支持发送消息': 'Sending messages is not supported in classic mirrored group chats',
  '网关已将追加排入队列，请查看下轮回复':
    'Gateway queued the follow-up for the next turn. Check the next reply',
  '网关未列出此 Bot，消息未发送。': 'This Bot is not listed on the gateway; message was not sent.',
  '网关未确认停止，消息未发送': 'Gateway did not confirm stop; message was not sent',
  '网关未确认更新会话，请刷新后重试':
    'Gateway did not confirm the conversation update. Refresh and try again',
  '网关未确认该群聊消息发送结果，请重试':
    'Gateway did not confirm group chat message delivery. Please retry',
  '网关未确认这条追加消息是否送达，请核对当前会话':
    'Gateway did not confirm whether this follow-up was delivered. Please check the conversation',
  '网关未返回可导出的会话内容': 'Gateway did not return exportable conversation content',
  '网关未返回可用的工作区文件': 'Gateway did not return a usable workspace file',
  '网关未返回可用的附件': 'Gateway did not return a usable attachment',
  '网关未返回更多上下文，请重新定位消息':
    'Gateway returned no additional context. Re-locate the message and try again',
  '网关连接已变更，排队消息未发送': 'Gateway connection changed; queued message was not sent',
  '网关连接已变更，消息未发送': 'Gateway connection changed; message was not sent',
  '网关连接已变更，消息未发送，请重连后重试':
    'Gateway connection changed; message was not sent. Reconnect and try again',
  '群消息暂时无法读取': 'Temporarily unable to load group messages',
  '群聊信息已更新，请重新打开成员列表后再保存。':
    'Group chat details changed. Reopen the member list before saving.',
  '群聊已更新，发送结果待确认': 'Group chat updated; delivery result is unconfirmed',
  '群聊已更新，请核对后重试': 'Group chat updated. Please review and try again',
  '群聊已更新，请核对设置后重试': 'Group chat updated. Please review settings and try again',
  '群聊状态加载失败': 'Failed to load group chat state',
  '群聊记录分页未推进，请刷新后重试': 'Group chat log pagination did not advance. Refresh and try again',
  '该会话在网关端已不存在，请切换其他会话或新建对话':
    'This conversation no longer exists on the gateway. Switch conversations or start a new one',
  '请先处理当前会话的待办事项': 'Resolve pending actions in this conversation first',
  '请先恢复连接': 'Reconnect first',
  '请先等待或停止当前回复': 'Wait for or stop the current reply first',
  '请先选择可用的 Bot': 'Select an available Bot first',
  '请等当前消息发送完成后再重发': 'Wait for the current message to finish sending before resending',
  '请等待上下文压缩完成': 'Wait for context compression to finish',
  '请等待当前任务完成': 'Wait for the current task to finish',
  '请等待当前消息送达': 'Wait for the current message to be delivered',
  '请输入有效的消息内容': 'Please enter a valid message',
  '账号正在清理，请稍后再试。': 'Account is being cleaned up. Please try again shortly.',
  '运行中只能追加文字': 'Only text follow-ups can be sent while running',
  '这个 Bot 还没有主对话。': 'This Bot does not have a main conversation yet.',
  '连接已变更': 'Connection changed',
  '连接已变更，消息未发送，请重试': 'Connection changed; message was not sent. Please retry',
  '连接已恢复，发送结果待确认': 'Connection restored; delivery result is unconfirmed',
  '连接已断开，消息未发送': 'Connection lost; message was not sent',
  '连接超时，消息未发送，请重试': 'Connection timed out; message was not sent. Please retry',
  '追加发送失败，请重试': 'Failed to send follow-up. Please retry',
  '追加已取消，消息未发送，请重试': 'Follow-up cancelled; message was not sent. Please retry',
  '重新生成失败，请重试': 'Regeneration failed. Please try again',
  '重试未被受理，原消息发送结果待确认':
    'Retry was not accepted; delivery of the original message is unconfirmed',
  '附件在重启后已不在内存中，请重新添加后再发送':
    'Attachments are no longer in memory after restart. Please re-attach and send again',
  '需要 Hermes Bot 桌面端': 'Hermes Bot desktop app is required',

  // --- Shared / Adapters ---
  '网关未确认回退，请刷新会话后再试': 'Gateway did not confirm rewind. Refresh the conversation and try again',
  '连续多次追加打断已达单轮重定向上限，本轮已停止；请核对当前会话后再继续发送':
    'Too many consecutive follow-up redirects in one turn; this turn has stopped. Check the conversation before sending again',
  '需要 Electron': 'Electron is required',
  '未连接 Hermes 服务': 'Not connected to Hermes service',
  '此网关的 Bot 仍在回复，请在原会话追加指示或等它完成':
    'A Bot on this gateway is still replying. Send a follow-up in that conversation or wait for it to finish',
  'Nous 开源智能体 · 直连本机或远程网关，支持流式与审批':
    'Nous open-source agent · Direct local or remote gateway with streaming & approvals',
  'Hermes API Server 地址格式无效': 'Invalid Hermes API Server URL format',
  '请在单独的 API Key 字段填写凭据': 'Enter credentials in the separate API Key field',
  'Hermes API Server 需要 HTTPS，仅本机 127.0.0.1 或 [::1] 可用 HTTP':
    'Hermes API Server requires HTTPS (HTTP is only allowed for local 127.0.0.1 or [::1])',
  '请输入 Hermes API Server 地址': 'Please enter the Hermes API Server URL',
  '单张图片大小不能超过 25 MB': 'Each image cannot exceed 25 MB',
  '单个附件大小不能超过 100 MB': 'Each attachment cannot exceed 100 MB',
  '单次最多附加 10 个文件': 'You can attach up to 10 files at once',

  // --- Backend / Main Process (hermesClient, Stream, Transport, Store, IPC) ---
  'API Key 无效，请检查 Hermes 的 API_SERVER_KEY': 'Invalid API Key. Please check Hermes API_SERVER_KEY',
  '该 Hermes 服务需要 API_SERVER_KEY 鉴权': 'This Hermes server requires API_SERVER_KEY authentication',
  'Hermes 未能验证模型与鉴权接口': 'Hermes could not verify the model and authentication endpoints',
  'Hermes 未返回可验证的 API 响应': 'Hermes did not return a verifiable API response',
  '代理配置无法读取': 'Unable to read proxy configuration',
  '此审批已结束或不属于当前会话': 'This approval has ended or does not belong to the current conversation',
  '未找到对应的 Hermes 运行任务（审批可能已过期）':
    'Matching Hermes run was not found (approval may have expired)',
  'Hermes 审批正在处理': 'Hermes approval is already being processed',
  '原回复已不在运行，停止未确认': 'The original reply is no longer running; stop was not confirmed',
  'Hermes 未提供运行 ID，无法确认远端已停止':
    'Hermes did not provide a run ID; cannot confirm remote stop',
  '原回复已结束，停止未执行': 'The original reply has already ended; stop was not executed',
  'Hermes 未确认停止请求': 'Hermes did not confirm the stop request',
  '连接 Hermes 流式接口超时，请重试': 'Timed out connecting to the Hermes streaming endpoint. Please retry',
  '等待 Hermes 流式响应超时，请先查看会话历史':
    'Timed out waiting for Hermes streaming response. Check conversation history first',
  '读取 Hermes 错误响应超时': 'Timed out reading Hermes error response',
  'Hermes 流式响应体为空': 'Hermes streaming response body was empty',
  'Hermes 已取消运行': 'Hermes run was cancelled',
  'Hermes 流式连接在运行完成前关闭': 'Hermes stream closed before the run completed',
  'Hermes OpenAI 流式响应体为空': 'Hermes OpenAI streaming response body was empty',
  'Hermes 响应内容超过大小上限': 'Hermes response exceeded the size limit',
  '读取 Hermes 响应超时，请先查看会话历史':
    'Timed out reading Hermes response. Check conversation history first',
  'Hermes 返回的回复格式无效': 'Hermes returned an invalid reply format',
  '消息内容无效或超过长度上限': 'Message content is invalid or exceeds the length limit',
  '消息内容不能为空': 'Message content cannot be empty',
  'Hermes 请求超时，请重试': 'Hermes request timed out. Please retry',
  'Hermes 请求已取消': 'Hermes request was cancelled',
  'Hermes 网络请求失败': 'Hermes network request failed',
  'Hermes 连接已更改，请刷新': 'Hermes connection changed. Please refresh',
  'Hermes 连接已更改': 'Hermes connection changed',
  'Hermes 连接已更新，请重试': 'Hermes connection updated. Please retry',
  'Hermes 账号尚未配置': 'Hermes account is not configured',
  'Hermes 返回的会话 ID 为空': 'Hermes returned an empty session ID',
  'Hermes 请求失败': 'Hermes request failed',

  // --- Cron ---
  '创建定时任务失败': 'Failed to create scheduled task',
  '更新定时任务失败': 'Failed to update scheduled task',
  '暂停定时任务失败': 'Failed to pause scheduled task',
  '恢复定时任务失败': 'Failed to resume scheduled task',
  '触发定时任务失败': 'Failed to run scheduled task',
  '停止定时任务失败': 'Failed to stop scheduled task',
  '删除定时任务失败': 'Failed to delete scheduled task',
  '创建蓝图定时任务失败': 'Failed to create blueprint scheduled task',
  '网关返回的定时任务 ID 不匹配，请刷新后核对':
    'Gateway returned a mismatched scheduled task ID. Refresh to verify',
  '请填写定时周期': 'Please enter a schedule',
  '仅脚本模式需要填写脚本路径或命令': 'Script-only mode requires a script path or command',
  '请填写定时周期与任务提示词': 'Please enter both a schedule and a task prompt',
  '网关未返回有效的定时任务 ID': 'Gateway did not return a valid scheduled task ID',

  // --- Dashboard HTTP / WS / Auth / Session ---
  '请输入 Hermes Dashboard 地址': 'Please enter the Hermes Dashboard URL',
  'Hermes Dashboard 地址无效': 'Invalid Hermes Dashboard URL',
  'Hermes Dashboard 地址不能包含凭据、查询参数或特殊路径':
    'Hermes Dashboard URL cannot include credentials, query parameters, or special paths',
  '账号密码登录需要 HTTPS；仅本机 127.0.0.1 或 [::1] 可用 HTTP':
    'Password sign-in requires HTTPS (HTTP is only allowed for local 127.0.0.1 or [::1])',
  '网关未保存凭据配置': 'Gateway did not save credential configuration',
  '请输入不含登录信息或锚点的 HTTP/HTTPS 地址':
    'Please enter an HTTP/HTTPS URL without credentials or fragments',
  'Profile 名称无效（仅支持字母、数字、下划线或连字符）':
    'Invalid Profile name (only letters, numbers, underscores, and hyphens are allowed)',
  '无法解析 Hermes Dashboard 域名，请检查地址与 DNS':
    'Could not resolve Hermes Dashboard hostname. Check the URL and DNS',
  'Hermes Dashboard 拒绝连接，请确认服务已启动':
    'Hermes Dashboard refused the connection. Verify the service is running',
  '无法连接 Hermes Dashboard；请检查地址、TLS 和网络':
    'Unable to connect to Hermes Dashboard. Check the URL, TLS, and network',
  '已取消发送': 'Send cancelled',
  '等待 Hermes Dashboard 响应超时，请重试': 'Timed out waiting for Hermes Dashboard response. Please retry',
  '响应内容超过大小上限': 'Response exceeded size limit',
  '错误响应超过大小上限': 'Error response exceeded size limit',
  'Hermes 登录尝试过多，请稍后重试': 'Too many Hermes sign-in attempts. Please try again later',
  'Hermes 验证失败或登录已过期，请重新登录':
    'Hermes authentication failed or session expired. Please sign in again',
  '该地址没有返回 Hermes Dashboard API 数据':
    'This URL did not return Hermes Dashboard API data',
  'Hermes Dashboard 响应超过大小上限': 'Hermes Dashboard response exceeded size limit',
  '读取 Hermes Dashboard 响应超时，请重试': 'Timed out reading Hermes Dashboard response. Please retry',
  'Hermes Dashboard 返回的数据无效': 'Hermes Dashboard returned invalid data',
  'Hermes Dashboard 未返回可续期的有效会话':
    'Hermes Dashboard did not return a renewable valid session',
  '请输入有效的 Hermes 用户名和密码': 'Please enter a valid Hermes username and password',
  'Hermes Profile 名称无效': 'Invalid Hermes Profile name',
  '该服务器没有唯一可用的 Hermes Dashboard 密码登录方式':
    'No single password sign-in provider is available on this Hermes Dashboard',
  '该 Hermes Dashboard 不支持此客户端的原生密码登录':
    'This Hermes Dashboard does not support native password sign-in from this client',
  'Hermes 登录响应无法验证': 'Hermes sign-in response could not be verified',
  'Hermes Dashboard 返回的列表格式无效': 'Hermes Dashboard returned an invalid list format',
  '网关只返回了部分文件内容，请重新下载': 'Gateway returned only partial file content. Please download again',
  '图片超过内联预览大小上限': 'Image exceeds the inline preview size limit',
  '文件较大，无法直接预览，请下载查看完整文件':
    'File is too large for inline preview. Download it to view the full file',
  '附件超过 100 MB 大小上限': 'Attachment exceeds the 100 MB size limit',
  '网关没有返回文件数据': 'Gateway did not return file data',
  '网关返回的文件数据无效': 'Gateway returned invalid file data',
  '网关未返回文件内容': 'Gateway did not return file content',
  '附件超过 100 MB 下载上限': 'Attachment exceeds the 100 MB download limit',
  '附件超过 Hermes 网关单文件大小上限，请压缩后重试':
    'Attachment exceeds the Hermes gateway single-file size limit. Compress and retry',
  '当前 Hermes 网关版本不支持大附件直传接口':
    'Current Hermes gateway version does not support direct large attachment uploads',
  'Hermes 请求过多，请稍后重试': 'Too many Hermes requests. Please try again later',
  '导出内容超过大小上限': 'Exported content exceeds the size limit',
  '读取 Hermes Dashboard 响应失败': 'Failed to read Hermes Dashboard response',
  '无法建立 Hermes 流式语音连接': 'Unable to establish Hermes streaming voice connection',
  'Hermes 流式语音连接已关闭': 'Hermes streaming voice connection closed',
  '网关未找到此会话或请求': 'Gateway could not find this conversation or request',
  '当前网关登录没有读取或操作此请求的权限':
    'Current gateway sign-in does not have permission for this request',
  '网关不接受本次请求的数据格式': 'Gateway rejected the data format of this request',
  '网关正在重启，请稍后再试': 'Gateway is restarting. Please try again shortly',
  '当前运行尚不能接收改向，请稍候': 'Current run cannot accept redirection yet. Please wait',
  '当前运行不支持此改向方式': 'Current run does not support this redirection mode',
  '当前运行轮次已结束，请查看最新消息': 'Current turn has ended. Check the latest messages',
  '会话状态刚刚更新，请重试': 'Conversation state was just updated. Please retry',
  '当前会话正在处理上一轮请求，请稍候': 'This conversation is still processing the previous turn. Please wait',
  'Hermes 登录已过期，请重新登录': 'Hermes sign-in expired. Please sign in again',
  'Hermes 请求过于频繁，请稍后再试': 'Too many Hermes requests. Please try again later',
  '当前会话正在整理上下文，请稍后再试': 'This conversation is compacting context. Please try again shortly',
  '网关未找到该角色档案': 'Gateway could not find that profile',
  '所选模型当前不可用': 'Selected model is currently unavailable',
  '所选模型不可用': 'Selected model is unavailable',
  '模型服务异常，请稍后重试': 'Model service error. Please try again later',
  'Hermes Dashboard 操作失败': 'Hermes Dashboard operation failed',
  'Hermes Dashboard 未返回 WebSocket 连接票据':
    'Hermes Dashboard did not return a WebSocket connection ticket',
  '无法建立 Hermes Dashboard 会话连接': 'Unable to establish Hermes Dashboard session connection',
  'Hermes Dashboard 会话连接已关闭': 'Hermes Dashboard session connection closed',
  'Hermes Dashboard 请求超时': 'Hermes Dashboard request timed out',
  'Hermes Dashboard 请求内容超过大小上限': 'Hermes Dashboard request payload exceeded size limit',
  'Hermes Dashboard 发送失败': 'Hermes Dashboard send failed',
  'Hermes Dashboard 连接中断': 'Hermes Dashboard connection interrupted',
  'Dashboard 密码模式暂不支持 Hermes Bot 代理；请先清除该账户的代理或另建连接':
    'Dashboard password mode does not support Hermes Bot proxy yet. Clear this account proxy or add a separate connection',
  'Hermes 会话 ID 无效': 'Invalid Hermes session ID',
  'Hermes 登录已更改，请重试': 'Hermes sign-in changed. Please retry',
  'Hermes 登录已更改，请刷新': 'Hermes sign-in changed. Please refresh',
  'Hermes 登录已更改，消息尚未发送': 'Hermes sign-in changed; message was not sent',
  'Hermes 登录已更改，追加尚未发送': 'Hermes sign-in changed; follow-up was not sent',
  'Hermes 登录已更改': 'Hermes sign-in changed',
  'Hermes 状态连接已关闭': 'Hermes status connection closed',
  'Hermes 会话已更改，请刷新': 'Hermes conversation changed. Please refresh',
  'Hermes 返回的会话列表格式无效': 'Hermes returned an invalid session list format',
  'Hermes 返回的会话分页格式无效': 'Hermes returned an invalid session page format',
  'Hermes 返回了重复的会话页': 'Hermes returned a duplicate session page',
  'Hermes 返回的会话消息格式无效': 'Hermes returned an invalid message history format',
  'Hermes 返回的会话运行状态格式无效': 'Hermes returned an invalid session status format',
  'Hermes 返回的后台进程列表格式无效': 'Hermes returned an invalid background process list format',
  'Hermes 返回的后台进程名册格式无效': 'Hermes returned an invalid background process roster format',
  'Hermes 返回的后台进程数无效': 'Hermes returned an invalid background process count',
  'Hermes 返回的子代理列表格式无效': 'Hermes returned an invalid subagent list format',
  'Hermes 返回的审批列表格式无效': 'Hermes returned an invalid approval list format',
  'Hermes 返回的模型目录格式无效': 'Hermes returned an invalid model catalog format',
  'Hermes 返回的辅助模型格式无效': 'Hermes returned an invalid auxiliary model format',
  '后台命令所属的会话已更改，请刷新': 'The conversation for this background command changed. Please refresh',
  '无法核对后台进程所属会话': 'Unable to verify which conversation owns the background process',
  '无法核对子代理所属会话': 'Unable to verify which conversation owns the subagent',

  // --- Approvals / Clarify / Turn Control / Queue / Background Processes ---
  '无法解析此会话附件': 'Unable to resolve this conversation attachment',
  '缺少文件所属回复': 'Missing the reply that owns this file',
  '未在此会话的原回复中找到该文件': 'File was not found in the original reply of this conversation',
  '网关返回的图片格式无法内联预览': 'Gateway returned an image format that cannot be previewed inline',
  '需要桌面端保存附件': 'Desktop app is required to save attachments',
  '此渠道目前不可在客户端修改': 'This channel cannot be edited in the desktop app yet',
  '此渠道目前不可在客户端测试': 'This channel cannot be tested in the desktop app yet',
  '请先在 Hermes Dashboard 完成此渠道的连接配置':
    'Complete this channel setup in Hermes Dashboard first',
  '网关未保存渠道状态': 'Gateway did not save channel status',
  '工具历史页码无效': 'Invalid tool history page offset',
  '会话历史页码无效': 'Invalid conversation history page offset',
  '会话历史游标无效': 'Invalid conversation history cursor',
  '此审批已结束或无效': 'This approval has ended or is invalid',
  '此审批不支持该选择': 'This approval does not support that option',
  '网关未确认审批结果，请重新检查': 'Gateway did not confirm the approval decision. Please check again',
  '此审批已结束': 'This approval has already ended',
  '此审批已结束或不支持该选择': 'This approval has ended or does not support that option',
  '此审批不属于当前会话': 'This approval does not belong to the current conversation',
  '请输入有效的追加消息': 'Please enter a valid follow-up message',
  '此会话已没有可引导的任务': 'No steerable task is running in this conversation',
  '会话正在压缩，追加尚未发送': 'Conversation is compacting; follow-up was not sent',
  '网关未提供本轮转发的运行归属，追加尚未发送':
    'Gateway did not provide run ownership for this turn; follow-up was not sent',
  '本轮尚未进入可追加阶段，消息尚未发送':
    'This turn is not ready for follow-ups yet; message was not sent',
  '会话已开始本地回复，旧停止请求未执行':
    'A local reply has already started; the stale stop request was not executed',
  '无法确认点击时的本地回复，未发送停止请求':
    'Could not confirm the local reply when clicked; stop request was not sent',
  '当前 Bot 仍在处理任务，请稍后操作': 'This Bot is still busy. Please try again shortly',
  '需要桌面端保存备份文件': 'Desktop app is required to save backup files',
  'Hermes 文件夹访问审批': 'Hermes folder access approval',
  'Hermes 网络访问审批': 'Hermes network access approval',
  'Hermes 文件编辑审批': 'Hermes file edit approval',
  'Hermes 命令审批': 'Hermes command approval',
  '读取和写入': 'Read & write',
  '只读': 'Read-only',
  '编辑文件更改': 'Edit file changes',
  '网关正在等待系统授权。': 'Gateway is waiting for system authorization.',
  '网关正在等待凭据输入。': 'Gateway is waiting for credential input.',
  '网关正在等待权限审批。': 'Gateway is waiting for permission approval.',
  '该问答正在提交中，请勿重复操作': 'This prompt is already being submitted. Please do not repeat',
  '此问答已结束或不属于当前会话': 'This prompt has ended or does not belong to the current conversation',
  '此问答已结束或已失效': 'This prompt has ended or expired',
  '网关未确认问答结果，请重新检查': 'Gateway did not confirm the answer. Please check again',
  '此问答已被替换，请重新检查': 'This prompt was replaced by a newer one. Please check again',
  '网关未接受问答提交，请重试': 'Gateway did not accept the submitted answer. Please retry',
  '上一轮暂时无法接收此操作': 'Previous turn cannot accept this action right now',
  '无法确认当前运行，请刷新会话后重试': 'Could not confirm the current run. Refresh the conversation and retry',
  '上一轮已经结束，追加尚未发送': 'Previous turn has ended; follow-up was not sent',
  '当前回复阶段暂不支持追加改向，可等本轮结束后点重试':
    'Follow-up redirection is not supported at this stage. Wait for the turn to finish and retry',
  '此版本网关不支持本次运行内改向': 'This gateway version does not support mid-turn redirection',
  '本轮已切换或结束，追加尚未发送': 'This turn switched or ended; follow-up was not sent',
  '网关未确认这条追加消息，请先查看当前回复':
    'Gateway did not confirm this follow-up. Check the current reply first',
  '此网关无法锁定当前运行，追加尚未发送':
    'This gateway cannot pin the current run; follow-up was not sent',
  '此网关可能把追加放入下轮队列，请先查看会话':
    'This gateway may have queued the follow-up for the next turn. Check the conversation first',
  '网关未接收这条追加消息。请等本轮结束后重试':
    'Gateway did not accept this follow-up. Retry after this turn finishes',
  '本轮暂时无法接收追加消息': 'This turn cannot accept follow-up messages right now',
  '本轮没有接收这条追加消息': 'This turn did not accept the follow-up message',
  '网关未确认这条追加所属的轮次，请先查看当前回复':
    'Gateway did not confirm which turn owns this follow-up. Check the current reply first',
  '会话已空闲，追加尚未发送': 'Conversation is idle; follow-up was not sent',
  '强制停止需要二次确认': 'Force stop requires confirmation',
  '草稿会话没有服务端排队消息': 'Draft conversations have no server-queued messages',
  '排队消息标识无效': 'Invalid queued message ID',
  '当前网关版本不支持原地编辑排队消息':
    'Current gateway version does not support editing queued messages in place',
  '该排队消息已经开始处理，无法再修改':
    'This queued message is already being processed and can no longer be edited',
  '草稿会话没有运行中的后台脚本': 'Draft conversations have no running background scripts',
  '后台脚本 ID 无效': 'Invalid background script ID',
  '停止后台脚本失败': 'Failed to stop background script',
  '当前 Hermes 网关版本不支持停止后台脚本':
    'Current Hermes gateway version does not support stopping background scripts',

  // --- Send / Model / Reasoning / Provider Errors ---
  '子代理任务': 'Subagent task',
  'Hermes 已收到消息，但回执前的回复数据超过缓存上限。请查看会话历史。':
    'Hermes received the message, but reply data before receipt exceeded buffer limit. Check conversation history.',
  '当前会话正在压缩，请稍后发送': 'Conversation is compacting. Please send shortly',
  '此 Hermes 账户已有消息正在发送': 'Another message is already sending on this Hermes account',
  '思考深度设置无效': 'Invalid reasoning effort setting',
  '网关未确认当前会话版本': 'Gateway did not confirm the current conversation revision',
  '当前会话正在执行上一轮，模型调整已延后，请稍后重试':
    'Previous turn is still running; model change was deferred. Please retry shortly',
  '网关未确认应用会话设置，请稍后重试':
    'Gateway did not confirm applying conversation settings. Please retry shortly',
  '网关返回的会话模型与所选模型不一致，消息尚未发送，请重新选择模型':
    'Gateway returned a different model than selected; message was not sent. Please re-select the model',
  'Hermes 尚未确认会话模型已切换，消息尚未发送，请稍后重试':
    'Hermes has not confirmed the model switch; message was not sent. Please retry shortly',
  '网关要求确认本次模型切换。': 'Gateway requires confirmation for this model switch.',
  '网关要求确认模型变更。': 'Gateway requires confirmation for this model change.',
  '该模型需要在 Hermes Dashboard 中确认': 'This model requires confirmation in Hermes Dashboard',
  'Hermes 未确认切换会话模型，消息尚未发送':
    'Hermes did not confirm switching the conversation model; message was not sent',
  'Hermes 未确认思考深度，消息尚未发送':
    'Hermes did not confirm the reasoning effort; message was not sent',
  '思考深度调整已延后，消息尚未发送，请稍后重试':
    'Reasoning effort update was deferred; message was not sent. Please retry shortly',
  'Hermes 尚未确认思考深度，消息尚未发送，请稍后重试':
    'Hermes has not confirmed the reasoning effort; message was not sent. Please retry shortly',
  '请选择具体的会话模型，消息尚未发送': 'Select a specific conversation model; message was not sent',
  '模型供应商的数据隐私策略拒绝了本次请求':
    'The model provider data privacy policy rejected this request',
  '模型供应商鉴权失败，请检查凭据': 'Model provider authentication failed. Check credentials',
  '账户额度或计费受限，请检查套餐与余额':
    'Account quota or billing limit reached. Check plan and balance',
  '触发频率限制，请稍后重试': 'Rate limit reached. Please try again later',
  '上下文超出模型长度上限，请压缩会话或切换更大上下文模型':
    'Context exceeds model length limit. Compact the conversation or switch to a larger-context model',
  '所选模型不存在或当前不可用，请切换模型':
    'Selected model does not exist or is currently unavailable. Switch models',
  '请求被模型安全或内容策略拦截': 'Request was blocked by the model safety or content policy',
  '当前地区或上游服务拒绝访问': 'Access denied by region or upstream service',
  '网关磁盘空间不足，请清理磁盘后重试': 'Gateway is out of disk space. Free up space and retry',
  '本地模型服务不可用，请检查本地运行状态':
    'Local model service is unavailable. Check its local status',
  '工作区目录不可用，请检查工作区路径': 'Workspace directory is unavailable. Check the workspace path',
  '网关未返回上传后的文件路径': 'Gateway did not return the uploaded file path',
  '网关未返回上传后的图片路径': 'Gateway did not return the uploaded image path',
  '临时对话': 'Temporary chat',
  '未能确认会话是否已创建，消息尚未发送。请先刷新会话列表。':
    'Could not confirm whether the conversation was created; message was not sent. Refresh the conversation list first.',
  '网关返回了其他会话，消息尚未发送。请刷新会话列表。':
    'Gateway returned a different conversation; message was not sent. Refresh the conversation list.',
  '当前会话上一轮仍在运行，本条消息尚未提交。':
    'The previous turn in this conversation is still running; this message was not submitted.',
  'Hermes Dashboard 没有返回可用的会话 ID': 'Hermes Dashboard did not return a usable session ID',
  '请查看附件': 'Please see the attachment',
  '工具': 'Tool',
  '等待 Hermes 回复超时，请先查看会话历史再重试':
    'Timed out waiting for Hermes reply. Check conversation history before retrying',
  'Hermes 连接中断，请先查看会话历史再重试':
    'Hermes connection interrupted. Check conversation history before retrying',
  'Hermes 会话发生错误，请在 Dashboard 查看详情':
    'An error occurred in the Hermes conversation. Check Dashboard for details',
  '网关未确认消息是否送达，请先核对会话记录':
    'Gateway did not confirm message delivery. Check conversation history first',
  'Hermes 未接收消息，请检查会话状态': 'Hermes did not accept the message. Check conversation status',
  'Hermes 未完成回复，请在 Dashboard 查看详情':
    'Hermes did not finish the reply. Check Dashboard for details',
  '会话 ID 无效': 'Invalid session ID',
  '草稿会话尚未创建，发送消息时将自动应用所选模型':
    'Draft conversation has not been created yet; the selected model will apply when you send',
  '请提供要切换的模型或思考深度': 'Specify a model or reasoning effort to switch to',
  '模型切换确认令牌无效': 'Invalid model switch confirmation token',
  '请选择具体的会话模型': 'Please select a specific conversation model',
  '当前会话正在压缩，结束后可切换': 'Conversation is compacting; you can switch once it finishes',
  '当前会话正在回复中，结束后可切换': 'Conversation is replying; you can switch once it finishes',
  '网关返回了其他会话，请刷新会话列表。': 'Gateway returned a different conversation. Refresh the list.',

  // --- Session Data / Parity / Rewind / Branch / Workspace ---
  '模型和提供商须使用有效的 ID': 'Model and provider must use valid IDs',
  '网关未保存此次变更': 'Gateway did not save this change',
  '保存后读回的设置有差异，请刷新查看网关当前值':
    'Saved settings differed when read back. Refresh to check gateway values',
  '模型设置无效': 'Invalid model setting',
  '模型或提供商无效': 'Invalid model or provider',
  '辅助模型任务无效': 'Invalid auxiliary model task',
  '网关未保存模型设置': 'Gateway did not save model settings',
  '插件': 'Plugin',
  '当前 Hermes 网关未提供此列表接口': 'Current Hermes gateway does not provide this list endpoint',
  '能力设置无效': 'Invalid capability setting',
  '网关能力类型无效': 'Invalid gateway capability type',
  '网关没有确认此次变更': 'Gateway did not confirm this change',
  '该供应商有多个账户，暂无统一的剩余额度。':
    'This provider has multiple accounts; no unified remaining quota is available.',
  '来自网关的额度缓存': 'From gateway quota cache',
  '此会话已不存在，请刷新会话列表': 'This conversation no longer exists. Refresh the conversation list',
  '无法确认已读的回复': 'Could not confirm the read reply',
  '已收到更新的会话内容': 'Newer conversation content has arrived',
  '网关未确认删除会话，请刷新后重试':
    'Gateway did not confirm conversation deletion. Refresh and retry',
  '当前会话还没有可压缩的内容': 'This conversation has no content to compact yet',
  '请等当前会话处理完再压缩': 'Wait for the current turn to finish before compacting',
  '会话已不存在，未提交压缩': 'Conversation no longer exists; compaction was not submitted',
  '此会话仍在处理，暂时不能压缩': 'This conversation is still busy and cannot be compacted yet',
  '网关已有压缩在运行，请稍后查看会话': 'Compaction is already running on the gateway. Check back shortly',
  '网关未完成压缩，已保留原上下文': 'Gateway did not complete compaction; original context was preserved',
  '网关没有返回可确认的压缩结果，请先刷新会话':
    'Gateway did not return a verifiable compaction result. Refresh the conversation first',
  '会话记录已更改，请刷新': 'Conversation history changed. Please refresh',
  '无法读取当前会话的工具记录': 'Unable to load tool history for this conversation',
  '工具调用 ID 无效': 'Invalid tool call ID',
  '消息行号无效': 'Invalid message row ID',
  '未找到对应消息位置': 'Message position not found',
  '当前网关缺少历史文本，无法从指定消息创建分支':
    'Gateway lacks history text to branch from the selected message',
  '网关未确认创建分支，请刷新会话后再试':
    'Gateway did not confirm branching. Refresh the conversation and try again',
  '网关未返回分支后的会话 ID': 'Gateway did not return the branched session ID',
  '当前草稿会话还没有可回退的历史消息': 'Draft conversation has no history to rewind',
  '当前会话仍在运行，请先停止当前回复后再回退':
    'This conversation is still running. Stop the current reply before rewinding',
  '当前 Hermes 网关版本不支持会话回退': 'Current Hermes gateway version does not support conversation rewind',
  '该消息已被上下文压缩归档，无法回退到此位置':
    'This message was archived by context compaction and cannot be rewound to',
  '目标用户消息已不在当前活跃历史中，无法回退':
    'Target user message is no longer in active history and cannot be rewound to',
  '会话状态刚刚变化，请刷新后重试回退':
    'Conversation state just changed. Refresh and retry rewinding',
  '工作目录路径无效': 'Invalid working directory path',
  '工作目录须使用绝对路径（如 /path/to/dir 或 ~/project）':
    'Working directory must be an absolute path (e.g. /path/to/dir or ~/project)',
  '工作目录路径不能包含上级目录跳转（..）':
    'Working directory path cannot contain parent directory traversal (..)',
  '请先发送消息创建会话后再切换工作目录':
    'Send a message to create the conversation before changing its working directory',
  '当前会话仍在运行，请等本轮结束后再切换工作目录':
    'Conversation is still running. Wait for this turn to finish before changing working directory',
  '当前 Hermes 网关版本不支持切换会话工作目录':
    'Current Hermes gateway version does not support changing conversation working directory',
  '目标工作目录不存在或网关无法访问该路径':
    'Target working directory does not exist or cannot be accessed by the gateway',
  '会话状态刚刚变化，请重试切换工作目录':
    'Conversation state just changed. Retry changing the working directory',
  '网关未确认切换工作目录，请刷新会话后再试':
    'Gateway did not confirm changing working directory. Refresh and try again',
  '网关返回的批量删除数量无效，请刷新会话列表':
    'Gateway returned an invalid batch delete count. Refresh the conversation list',
  '网关返回的已删除会话与数量不一致，请刷新会话列表':
    'Deleted conversations returned by gateway do not match count. Refresh the conversation list',

  // --- Integrations / MCP / Memory / Ops / Providers / Skills / Tools / Workspace ---
  '目前仅支持 WhatsApp 与 Telegram 扫码引导': 'QR onboarding is currently only supported for WhatsApp and Telegram',
  '请选择 HTTP 地址或 Stdio 命令': 'Choose either an HTTP URL or a Stdio command',
  '删除 MCP 服务失败': 'Failed to delete MCP server',
  '网关连接测试未通过': 'Gateway connection test failed',
  '更新 MCP 工具过滤失败': 'Failed to update MCP tool filters',
  '缺少渠道名称': 'Missing channel name',
  '缺少配对请求编号': 'Missing pairing request ID',
  '配对操作无效': 'Invalid pairing action',
  '缺少用户 ID': 'Missing user ID',
  '网关返回的 MCP 目录格式无效': 'Gateway returned an invalid MCP catalog format',
  '缺少 MCP 目录条目名称': 'Missing MCP catalog entry name',
  '官方 MCP 目录已在网关 v1.0.0 下线，请改用「添加服务」手动配置 MCP 服务':
    'The official MCP catalog was retired in gateway v1.0.0. Use "Add server" to configure MCP servers manually',
  '安装官方 MCP 失败': 'Failed to install official MCP server',
  '网关未返回扫码引导会话 ID': 'Gateway did not return a QR onboarding session ID',
  '请至少填写一个数字形式的 Telegram 用户 ID': 'Enter at least one numeric Telegram user ID',
  '保存扫码引导配置失败': 'Failed to save QR onboarding configuration',
  '取消扫码引导失败': 'Failed to cancel QR onboarding',
  '此网关未提供学习节点接口': 'This gateway does not provide a learning nodes endpoint',
  '暂时无法读取学习节点': 'Temporarily unable to load learning nodes',
  '网关返回的学习节点格式无效': 'Gateway returned an invalid learning nodes format',
  '记忆供应商无效': 'Invalid memory provider',
  '网关未确认记忆供应商变更': 'Gateway did not confirm memory provider change',
  '暂时无法确认网关上的记忆供应商，请刷新后查看':
    'Unable to verify the active memory provider on the gateway. Refresh to check',
  '网关读回的记忆供应商不同，请刷新后查看':
    'Gateway read back a different memory provider. Refresh to check',
  '记忆文件类型无效': 'Invalid memory file type',
  '当前 Profile 使用 SSH 远程终端后端，暂不支持直接写入本地记忆文件':
    'This Profile uses an SSH remote terminal backend and does not support direct local memory file writes',
  '无法读取完整记忆文件，请保留草稿后重新读取':
    'Unable to read the full memory file. Keep your draft and reload',
  '网关记忆已变动，请保留草稿后重新读取':
    'Gateway memory changed. Keep your draft and reload',
  '保存记忆文件失败': 'Failed to save memory file',
  '记忆节点 ID 无效': 'Invalid memory node ID',
  '读取学习节点失败': 'Failed to load learning node',
  '保存记忆节点失败': 'Failed to save memory node',
  '删除记忆节点失败': 'Failed to delete memory node',
  '记忆重置目标无效': 'Invalid memory reset target',
  '重置记忆失败': 'Failed to reset memory',
  '保存人设内容失败': 'Failed to save persona content',
  '保存 Profile 描述失败': 'Failed to save Profile description',
  '默认 Profile 不支持重命名': 'The default Profile cannot be renamed',
  '网关未确认 Profile 改名': 'Gateway did not confirm Profile rename',
  '默认 Profile 不支持删除': 'The default Profile cannot be deleted',
  '网关未确认 Profile 删除': 'Gateway did not confirm Profile deletion',
  '保存记忆供应商配置失败': 'Failed to save memory provider configuration',
  '当前环境无法直接应用更新': 'Updates cannot be applied directly in this environment',
  '无法取消当前更新任务': 'Unable to cancel the current update job',
  '更新记忆整理器状态失败': 'Failed to update memory organizer status',
  '启动记忆整理任务失败': 'Failed to start memory organization task',
  '创建 Webhook 订阅失败': 'Failed to create Webhook subscription',
  '切换 Webhook 状态失败': 'Failed to toggle Webhook status',
  '删除 Webhook 订阅失败': 'Failed to delete Webhook subscription',
  '自定义端点 ID 无效': 'Invalid custom endpoint ID',
  '暂不支持编辑行内流式格式的 model_aliases，请改用标准缩进 YAML':
    'Editing inline flow-style model_aliases is not supported. Use standard block-indented YAML',
  '更改模型别名的 Base URL 需要重新输入 API Key 或明确勾选清除已保存的 API Key':
    'Changing a model alias Base URL requires re-entering the API Key or explicitly clearing the saved API Key',
  '环境变量名无效（仅支持大写字母、数字和下划线）':
    'Invalid environment variable name (only uppercase letters, numbers, and underscores are allowed)',
  '请输入有效的凭据或配置值': 'Please enter a valid credential or value',
  '环境变量名无效': 'Invalid environment variable name',
  '删除环境变量失败': 'Failed to delete environment variable',
  '网关未返回有效的凭据池列表': 'Gateway did not return a valid credential pool list',
  '供应商 ID 无效': 'Invalid provider ID',
  '请输入有效的 API Key': 'Please enter a valid API Key',
  '凭据备注无效': 'Invalid credential label',
  '网关未确认新增凭据，请刷新凭据池':
    'Gateway did not confirm adding the credential. Refresh the credential pool',
  '请填写端点名称、Base URL 和模型 ID': 'Please fill in endpoint name, Base URL, and model ID',
  '未找到该自定义端点，请刷新后重试': 'Custom endpoint not found. Refresh and try again',
  '更改端点地址需要重新填写凭据': 'Changing the endpoint URL requires re-entering credentials',
  '上下文长度须为正整数或留空清除': 'Context length must be a positive integer or left blank to clear',
  '激活自定义端点失败': 'Failed to activate custom endpoint',
  '删除自定义端点失败': 'Failed to delete custom endpoint',
  '网关返回的用量数据格式无效': 'Gateway returned an invalid usage data format',
  '请输入不含空白的有效别名（1-64 个字符）': 'Enter a valid alias without whitespace (1–64 characters)',
  '请输入别名对应的模型 ID': 'Please enter the model ID for this alias',
  '环境变量名仅支持字母、数字和下划线，且不能以数字开头':
    'Environment variable names may only contain letters, numbers, and underscores, and cannot start with a digit',
  '网关未确认保存的模型别名': 'Gateway did not confirm saving the model alias',
  '网关未保存模型别名': 'Gateway did not save the model alias',
  '网关未确认更新后的模型别名': 'Gateway did not confirm updating the model alias',
  '模型别名无效': 'Invalid model alias',
  '未在网关配置文件中找到该模型别名，请刷新后重试':
    'Model alias not found in gateway config. Refresh and try again',
  '网关未删除模型别名': 'Gateway did not delete the model alias',
  '网关未确认删除该模型别名': 'Gateway did not confirm deleting the model alias',
  '推理强度值无效': 'Invalid reasoning effort value',
  '网关未保存辅助模型设置': 'Gateway did not save auxiliary model settings',
  '回退链条目需要有效的供应商与模型 ID': 'Fallback chain entries require valid provider and model IDs',
  '网关未保存回退模型链': 'Gateway did not save the fallback model chain',
  '请先填写端点 Base URL': 'Please enter the endpoint Base URL first',
  '请输入有效的凭据或地址': 'Please enter a valid credential or URL',
  '凭据索引无效': 'Invalid credential index',
  '删除凭据池条目失败': 'Failed to delete credential pool entry',
  '网关未返回 OAuth 会话 ID': 'Gateway did not return an OAuth session ID',
  '请输入有效的授权码或回调链接': 'Please enter a valid authorization code or callback URL',
  '断开供应商 OAuth 授权失败': 'Failed to disconnect provider OAuth',
  '保存 MoA 配置失败': 'Failed to save MoA configuration',
  '网关未启动技能操作任务': 'Gateway did not start the skill operation',
  '请选择有效的工具集模型': 'Please select a valid toolset model',
  '网关未保存工具集模型': 'Gateway did not save toolset model',
  '请选择有效的工具集供应商': 'Please select a valid toolset provider',
  '工具集能力仅支持 search 或 extract': 'Toolset capability only supports search or extract',
  '网关未保存工具集供应商': 'Gateway did not save toolset provider',
  '环境变量值格式无效': 'Invalid environment variable value',
  '请至少填写一个环境变量': 'Please enter at least one environment variable',
  '网关未保存工具集环境变量': 'Gateway did not save toolset environment variables',
  '网关未启动工具集后置安装任务': 'Gateway did not start the toolset post-install task',
  '网关未保存终端后端': 'Gateway did not save terminal backend',
  '文件路径不能为空': 'File path cannot be empty',
  '工作区文件路径无效': 'Invalid workspace file path',
  '工作区文件路径过长': 'Workspace file path is too long',
  '工作区文件路径包含非法字符': 'Workspace file path contains illegal characters',
  '工作区文件路径包含非法字符或协议': 'Workspace file path contains illegal characters or scheme',
  '工作区文件路径不能为目录': 'Workspace file path cannot be a directory',
  '工作区文件路径不能包含无效目录段': 'Workspace file path contains invalid directory segments',
  '语音上传背压过高，已中止流式连接': 'Voice upload backpressure too high; streaming connection aborted',
  '流式语音转写失败': 'Streaming voice transcription failed',
  '网关返回的文件格式无效': 'Gateway returned an invalid file format',
  '后台进程编号无效': 'Invalid background process ID',
  '此后台脚本没有可读取的日志重定向路径': 'This background script has no readable log redirect path',
  '日志预览超过大小限制': 'Log preview exceeds size limit',
  '日志不是可预览的文本': 'Log is not previewable text',
  '网关返回的文件内容不完整，请重新下载':
    'Gateway returned incomplete file content. Please download again',
  '需要桌面端保存文件': 'Desktop app is required to save files',
  '音频数据格式无效或超出大小上限': 'Invalid audio data format or exceeds size limit',
  '音频 MIME 类型无效': 'Invalid audio MIME type',
  '请输入要朗读的文本': 'Please enter text to read aloud',
  '网关未返回有效的语音音频': 'Gateway did not return valid speech audio',
  'Skill 名称无效': 'Invalid Skill name',
  '保存 Skill 内容失败': 'Failed to save Skill content',
  '请填写 Skill 名称和 SKILL.md 内容': 'Please enter a Skill name and SKILL.md content',
  '创建 Skill 失败': 'Failed to create Skill',
  '更新 Skill 锁定状态失败': 'Failed to update Skill lock state',
  '网关返回的目录格式无效': 'Gateway returned an invalid directory listing format',
  '文件内容格式无效': 'Invalid file content format',
  '文件已变更或无法安全编辑，请重新打开文件':
    'File changed or cannot be edited safely. Reopen the file',
  '文件在网关上已有新修改，请重新打开并合并内容':
    'File was modified on the gateway. Reopen and merge your changes',
  '请先读取托管文件再编辑': 'Load the managed file before editing',
  '内容超过托管编辑大小上限': 'Content exceeds the managed edit size limit',
  '网关未保存文件': 'Gateway did not save the file',
  '网关已接收保存请求，回读未能确认。请重新打开文件核对。':
    'Gateway accepted the save request, but read-back could not confirm it. Reopen the file to verify.',
  '创建目录失败': 'Failed to create directory',
  '删除路径失败': 'Failed to delete path',
  '网关托管文件暂不支持重命名': 'Gateway-managed files cannot be renamed yet',
  '新文件名无效': 'Invalid new file name',
  '重命名失败': 'Rename failed',
  '检查点清理进程编号无效': 'Invalid checkpoint cleanup PID',

  // --- Group Chats (Backend) ---
  '当前网关版本不支持群聊操作': 'Current gateway version does not support group chats',
  '群聊 ID 无效': 'Invalid group chat ID',
  '群聊名称无效': 'Invalid group chat name',
  '群聊所属 Bot 参数无效': 'Invalid Bot parameter for group chat',
  '群聊所属的 Bot 未绑定到当前网关': 'The group chat Bot is not bound to this gateway',
  '网关返回的群聊信息无效': 'Gateway returned invalid group chat info',
  '群聊所属的 Bot 已变更，请刷新': 'The group chat Bot changed. Please refresh',
  '群聊列表过长，请刷新后重试': 'Group chat list is too long. Refresh and try again',
  '网关返回的群聊列表无效': 'Gateway returned an invalid group chat list',
  '网关返回的群聊分页位置无效': 'Gateway returned an invalid group chat pagination cursor',
  '群聊同步资料格式无效': 'Invalid group chat sync profile format',
  '网关返回了其他群聊的状态': 'Gateway returned state for a different group chat',
  '网关返回了其他群聊的记录': 'Gateway returned logs for a different group chat',
  '网关返回的群聊记录无效': 'Gateway returned invalid group chat logs',
  '群聊记录不连续，请刷新后重试': 'Group chat log sequence has a gap. Refresh and try again',
  '群聊记录分页没有推进，请刷新后重试': 'Group chat log pagination did not advance. Refresh and try again',
  '群聊记录请求参数无效': 'Invalid group chat log request parameters',
  '附件类型无效': 'Invalid attachment type',
  '附件类型与 MIME 类型不匹配': 'Attachment type does not match MIME type',
  '群聊消息内容无效或超过长度上限': 'Group chat message is invalid or exceeds length limit',
  '附件大小参数无效': 'Invalid attachment size parameter',
  '单条群聊消息附件总大小超过 25 MB 上限': 'Total attachment size per group message cannot exceed 25 MB',
  '请输入群聊消息内容或添加附件': 'Enter a group chat message or add an attachment',
  '网关返回了其他群聊消息的发送结果': 'Gateway returned send result for a different group message',
  '网关未受理该群聊消息，请重试': 'Gateway did not accept the group message. Please retry',
  '网关未确认该群聊消息发送结果': 'Gateway did not confirm group message delivery',
  '附件内容无效': 'Invalid attachment content',
  '附件 Base64 数据无效': 'Invalid attachment Base64 data',
  '群聊附件超过 15 MB 大小上限': 'Group chat attachment exceeds the 15 MB size limit',
  '网关未返回有效的群聊附件 ID': 'Gateway did not return a valid group chat attachment ID',
  '网关返回的群聊附件数据无效': 'Gateway returned invalid group chat attachment data',
  '群聊附件超过 15 MB 下载上限': 'Group chat attachment exceeds the 15 MB download limit',
  '网关未确认群聊停止结果': 'Gateway did not confirm stopping the group chat',
  '任务执行代次无效': 'Invalid task execution generation',
  '审批选项无效': 'Invalid approval option',
  '群聊成员 ID 不能重复': 'Group chat member IDs must be unique',
  '成员代号不能包含空格或 @ 前缀': 'Member handle cannot contain spaces or a leading @',
  '群聊成员代号不能重复': 'Group chat member handles must be unique',
  '成员目标配置无效': 'Invalid member target configuration',
  '跨网关成员能力摘要无效': 'Invalid cross-gateway member capability summary',
  '本地群聊成员缺少所属 Profile': 'Local group chat member is missing its Profile',
  '网关返回的群聊创建结果无效': 'Gateway returned an invalid group chat creation result',
  '网关返回的群聊重命名结果无效': 'Gateway returned an invalid group chat rename result',
  '群聊版本号无效': 'Invalid group chat revision',
  '网关返回的群聊成员更新结果无效': 'Gateway returned an invalid member update result',
  '群聊路由模式无效': 'Invalid group chat routing mode',
  '主责成员 ID 无效': 'Invalid lead member ID',
  '主责路由模式需要指定主责成员': 'Lead routing mode requires a lead member',
  '网关未确认群聊解散结果': 'Gateway did not confirm disbanding the group chat',

  // --- IPC / Store / Profiles / OAuth / Keychain ---
  '网关已从本机移除，代理清理未完成。请重试或重新打开应用。':
    'Gateway was removed locally, but proxy cleanup did not finish. Retry or reopen the app.',
  '网关已从本机移除，删除通知尚未发出。请重试或重新打开应用。':
    'Gateway was removed locally, but the removal notification was not sent. Retry or reopen the app.',
  '网关已断开，请重新登录': 'Gateway disconnected. Please sign in again',
  'Hermes Dashboard 登录已失效': 'Hermes Dashboard sign-in expired',
  '后台脚本日志请求参数无效': 'Invalid background script log request parameters',
  '回退会话 ID 无效': 'Invalid rewind session ID',
  '回退参数 preserveCompactionHandoff 无效': 'Invalid rewind parameter preserveCompactionHandoff',
  '工作目录会话 ID 无效': 'Invalid working directory session ID',
  '排队会话 ID 无效': 'Invalid queue session ID',
  '恢复队列会话 ID 无效': 'Invalid resume-queue session ID',
  '后台脚本会话 ID 无效': 'Invalid background script session ID',
  '桌面通知设置无效': 'Invalid desktop notification setting',
  '无法打开附件保存窗口': 'Unable to open attachment save dialog',
  '群聊功能需要连接 Hermes Dashboard': 'Group chats require connecting to Hermes Dashboard',
  '切换会话模型与思考深度需要连接 Hermes Dashboard':
    'Switching conversation model and reasoning effort requires Hermes Dashboard',
  '新建 Bot 需要连接 Hermes Dashboard': 'Creating a Bot requires Hermes Dashboard',
  '此会话操作需要连接 Hermes Dashboard': 'This conversation action requires Hermes Dashboard',
  '当前为 API Key 模式，需要登录 Hermes Dashboard 才能使用此功能':
    'Currently in API Key mode. Sign in to Hermes Dashboard to use this feature',
  '读取脚本日志需要登录 Hermes Dashboard': 'Viewing script logs requires Hermes Dashboard sign-in',
  '交互问答需要通过 Hermes Dashboard 连接': 'Interactive prompts require a Hermes Dashboard connection',
  '运行中追加需要通过 Hermes Dashboard 连接': 'Mid-run follow-ups require a Hermes Dashboard connection',
  '停止并发送需要通过 Hermes Dashboard 连接': 'Stop & send requires a Hermes Dashboard connection',
  '强制停止需要通过 Hermes Dashboard 连接': 'Force stop requires a Hermes Dashboard connection',
  '这个网关已经添加，可在设置 → 网关中重新登录':
    'This gateway is already added. Sign in again under Settings → Gateways',
  '如需更改此网关的地址，请添加新的网关': 'To change this gateway URL, add a new gateway instead',
  '如需更改此网关的地址或连接方式，请添加新的网关':
    'To change this gateway URL or connection mode, add a new gateway instead',
  '无法确认此次登录的网关账号，请重试': 'Could not confirm the signed-in gateway account. Please retry',
  'Hermes Dashboard 没有这个 Profile，或当前账号无权访问':
    'This Profile does not exist on Hermes Dashboard or the current account lacks access',
  'Hermes Dashboard 登录失败，请检查服务器配置':
    'Hermes Dashboard sign-in failed. Please check server configuration',
  '无法验证 Hermes API Server 连接': 'Unable to verify Hermes API Server connection',
  '请先连接 Hermes Dashboard': 'Please connect to Hermes Dashboard first',
  '网关未连接': 'Gateway is not connected',
  '无法分配本地 MCP OAuth 回调端口': 'Unable to allocate a local MCP OAuth callback port',
  'MCP OAuth 授权已被新的请求取代或取消': 'MCP OAuth authorization was superseded or cancelled',
  '当前 Hermes 网关版本不支持桌面端 MCP OAuth 授权':
    'Current Hermes gateway version does not support desktop MCP OAuth',
  '网关返回的 MCP OAuth 授权会话或地址无效':
    'Gateway returned an invalid MCP OAuth session or URL',
  '网关未公开此设置': 'Gateway does not expose this setting',
  '此设置已在另一处更新，请刷新后再保存':
    'This setting was updated elsewhere. Refresh before saving',
  '请输入 1–40 个字符的 Bot 名称': 'Enter a Bot name between 1 and 40 characters',
  '网关未确认创建': 'Gateway did not confirm creation',
  '此网关版本不支持新建 Bot': 'This gateway version does not support creating Bots',
  '网关拒绝创建，可能已存在同名 Bot': 'Gateway rejected creation; a Bot with this name may already exist',
  '无法确认 Bot 是否已创建，请先同步网关的 Bot 列表':
    'Could not confirm whether the Bot was created. Sync the gateway Bot list first',
  '网关没有返回可导入的 Profile': 'Gateway returned no importable Profiles',
  '网关返回了无效的 Profile 名称': 'Gateway returned an invalid Profile name',
  '网关返回了重复的 Profile 名称': 'Gateway returned duplicate Profile names',
  '系统钥匙串加密（safeStorage）当前不可用，已拒绝明文保存 Hermes API Key':
    'System keychain encryption (safeStorage) is unavailable; refused to store Hermes API Key in plaintext',
  '系统钥匙串加密（safeStorage）不可用，无法解密 Hermes API Key':
    'System keychain encryption (safeStorage) is unavailable; cannot decrypt Hermes API Key',
  'Hermes 登录凭据已失效（钥匙串已切换为 Hermes Bot），请重新登录':
    'Hermes credentials expired (keychain switched to Hermes Bot). Please sign in again',
  '网关已修改 Profile，本机连接已变化，请重新同步网关':
    'Profile changed on the gateway and local connections shifted. Please resync the gateway',
  '网关已改名，本机已有同名 Profile，请检查网关连接':
    'Gateway renamed a Profile that conflicts with a local one. Check your gateway connections',
  'Hermes 登录凭据无效，请重新登录': 'Invalid Hermes credentials. Please sign in again',
  'Hermes 已退出登录': 'Hermes is signed out',
  '验证期间 Hermes 账号配置已更改，请重试':
    'Hermes account configuration changed during verification. Please retry',
  '无法在原账号上切换登录身份': 'Cannot switch sign-in identity on the existing account',
  '当前网关已绑定其他账号，请重新登录以切换账号':
    'This gateway is bound to another account. Sign in again to switch accounts',
  '网关登录信息不可用': 'Gateway sign-in information is unavailable',
  '网关账号已重新登录，已保留新登录。请刷新后确认。':
    'Gateway account signed in again; kept the new session. Refresh to confirm.',
  '网关账号信息无效': 'Invalid gateway account info',
  'Hermes SSE 帧超过大小限制': 'Hermes SSE frame exceeded size limit',
  '思考过程': 'Reasoning',
  '图片': 'Image',
  '附件': 'Attachment',
  '[图片]': '[Image]',
  '[附件]': '[Attachment]',
  '收到媒体或附件': 'Media or attachment received'
}

const INVALID_FIELD_LABELS: Record<string, string> = {
  'Hermes 任务 ID': 'Hermes job ID',
  'Hermes 会话 ID': 'Hermes session ID',
  '定时任务 ID': 'scheduled task ID',
  'MCP 服务名称': 'MCP server name',
  '扫码引导会话 ID': 'QR onboarding session ID',
  '供应商 ID': 'provider ID',
  'OAuth 会话 ID': 'OAuth session ID',
  '任务名称': 'task name',
  '工具集名称': 'toolset name',
  '后置安装项': 'post-install item',
  '终端后端': 'terminal backend',
  '新文件名': 'new file name',
  '附件类型': 'attachment type',
  '消息事件 ID': 'message event ID',
  '会话线程 ID': 'thread ID',
  '附件 ID': 'attachment ID',
  '附件名称': 'attachment name',
  '附件 MIME 类型': 'attachment MIME type',
  '上传 ID': 'upload ID',
  '取消标识': 'cancel ID',
  '讨论事件 ID': 'discussion event ID',
  '任务 ID': 'task ID',
  '成员 ID': 'member ID',
  '审批请求 ID': 'approval request ID',
  '成员代号': 'member handle',
  '成员目标 Profile': 'member target Profile',
  '跨网关成员 Peer ID': 'cross-gateway member Peer ID',
  '跨网关成员安装 ID': 'cross-gateway member installation ID',
  '成员 Profile': 'member Profile',
  '成员显示名': 'member display name',
  '重命名事件 ID': 'rename event ID',
  '成员变更事件 ID': 'member change event ID',
  '设置更新事件 ID': 'settings update event ID',
  '已登录，但未收到对应的登录通知，请刷新网关状态': 'Signed in, but did not receive the login notification. Please refresh gateway status',
  'Hermes Dashboard 登录需要直连': 'Hermes Dashboard sign-in requires a direct connection',
  '代理地址无效，已拒绝直连发送（请检查账号的代理设置）': 'Invalid proxy URL; refused direct fallback (please check the account proxy settings)',
  '代理地址无效：需要 http://、https:// 或 socks5:// 加 主机:端口': 'Invalid proxy URL: expected http://, https://, or socks5:// followed by host:port'
}

function translateNestedDetail(detail: string): string {
  const exact = EN_STORE[detail]
  if (exact) return exact
  for (const [pattern, formatter] of EN_DYNAMIC_RULES) {
    const match = pattern.exec(detail)
    if (match) return formatter(...match)
  }
  return detail
}

export const EN_DYNAMIC_RULES: ReadonlyArray<readonly [RegExp, (...args: string[]) => string]> = [
  // --- Store & Renderer Dynamic Patterns ---
  [
    /^消息正文和引用合计最多 (\d+) 个字符，请缩短后再发送$/,
    (_m, limit) => `Message text and quote combined cannot exceed ${limit} characters. Shorten and try again`
  ],
  [
    /^已回退 (\d+) 条消息$/,
    (_m, count) => (count === '1' ? 'Rewound 1 message' : `Rewound ${count} messages`)
  ],
  [
    /^已回退，消息未发出。(.+)$/,
    (_m, reason) => `Rewound; message was not sent. ${translateNestedDetail(reason)}`
  ],
  [
    /^已送达，但等待回复时出错；重发前先确认对方是否已回复（(.+)）$/,
    (_m, detail) =>
      `Delivered, but an error occurred while waiting for a reply; check if the other side replied before resending (${translateNestedDetail(detail)})`
  ],
  [
    /^约 ([^\s]+) \/ ([^\s]+) tokens · 剩余 (.+)$/,
    (_m, used, limit, remaining) => `~${used} / ${limit} tokens · ${remaining} left`
  ],
  [
    /^([^\s]+) \/ ([^\s]+) tokens · 剩余 (.+)$/,
    (_m, used, limit, remaining) => `${used} / ${limit} tokens · ${remaining} left`
  ],

  // --- Backend / IPC / Validation Dynamic Patterns ---
  [
    /^无法连接到 (.+)（请确认已运行 hermes gateway 且启用 API_SERVER_ENABLED=true）$/,
    (_m, baseUrl) =>
      `Unable to connect to ${baseUrl} (verify hermes gateway is running with API_SERVER_ENABLED=true)`
  ],
  [
    /^Hermes Dashboard TLS 证书校验失败（(.+)）$/,
    (_m, code) => `Hermes Dashboard TLS certificate verification failed (${code})`
  ],
  [
    /^Hermes Dashboard 请求失败（HTTP (\d+)）$/,
    (_m, status) => `Hermes Dashboard request failed (HTTP ${status})`
  ],
  [
    /^Hermes Dashboard 上传失败（HTTP (\d+)）$/,
    (_m, status) => `Hermes Dashboard upload failed (HTTP ${status})`
  ],
  [
    /^Hermes Dashboard 操作失败（(.+)）$/,
    (_m, context) => `Hermes Dashboard operation failed (${context})`
  ],
  [
    /^Hermes 语音流连接被拒绝（HTTP (\d+)）$/,
    (_m, status) => `Hermes voice stream connection rejected (HTTP ${status})`
  ],
  [
    /^无法建立 Hermes Dashboard 会话连接（HTTP (\d+)）$/,
    (_m, status) => `Unable to establish Hermes Dashboard session connection (HTTP ${status})`
  ],
  [
    /^无法建立 Hermes Dashboard 会话连接（(.+)）$/,
    (_m, detail) => `Unable to establish Hermes Dashboard session connection (${translateNestedDetail(detail)})`
  ],
  [
    /^所选模型当前不可用（(.+)）$/,
    (_m, detail) => `Selected model is currently unavailable (${translateNestedDetail(detail)})`
  ],
  [
    /^所选模型不可用（(.+)）$/,
    (_m, detail) => `Selected model is unavailable (${translateNestedDetail(detail)})`
  ],
  [
    /^模型服务异常（(.+)）$/,
    (_m, detail) => `Model service error (${translateNestedDetail(detail)})`
  ],
  [
    /^Hermes 会话错误（(.+)）$/,
    (_m, detail) => `Hermes conversation error (${translateNestedDetail(detail)})`
  ],
  [
    /^Hermes 未完成回复（(.+)）$/,
    (_m, detail) => `Hermes did not finish replying (${translateNestedDetail(detail)})`
  ],
  [
    /^(.+)（免费模型通常需要开启对应数据策略或切换付费模型）$/,
    (_m, base) =>
      `${translateNestedDetail(base)} (free models usually require enabling the corresponding data policy or switching to a paid model)`
  ],
  [
    /^(.+) 数据隐私策略拒绝了本次请求$/,
    (_m, provider) => `${provider} data privacy policy rejected this request`
  ],
  [
    /^(.+) 鉴权失败，请重新登录或检查凭据$/,
    (_m, provider) => `${provider} authentication failed. Please sign in again or check credentials`
  ],
  [
    /^(.+) 额度或计费受限，请检查套餐与余额$/,
    (_m, provider) => `${provider} quota or billing limit reached. Check plan and balance`
  ],
  [
    /^(.+) 触发频率限制，请稍后重试$/,
    (_m, provider) => `${provider} rate limit reached. Please try again later`
  ],
  [
    /^图片「(.+)」超过 25 MB 上传上限，请压缩后再发送$/,
    (_m, name) => `Image "${name}" exceeds the 25 MB upload limit. Compress it and send again`
  ],
  [
    /^附件「(.+)」超过 100 MB 上传上限，请压缩后再发送$/,
    (_m, name) => `Attachment "${name}" exceeds the 100 MB upload limit. Compress it and send again`
  ],
  [
    /^单次最多附加 (\d+) 个文件$/,
    (_m, count) => `You can attach up to ${count} files at once`
  ],
  [
    /^单条群聊消息最多附带 (\d+) 个附件$/,
    (_m, count) => `Each group message can include up to ${count} attachments`
  ],
  [
    /^群聊成员数量须为 (\d+)[–-](\d+) 人$/,
    (_m, min, max) => `Group chat must have between ${min} and ${max} members`
  ],
  [
    /^成员代号不能使用保留词 (.+)$/,
    (_m, handle) => `Member handle cannot use reserved word ${handle}`
  ],
  [
    /^群聊目标不能超过 (\d+) 字$/,
    (_m, max) => `Group chat purpose cannot exceed ${max} characters`
  ],
  [
    /^群聊共享笔记不能超过 (\d+) 字节$/,
    (_m, max) => `Group chat shared notes cannot exceed ${max} bytes`
  ],
  [
    /^暂不支持编辑行内流式格式的 (.+)，请改用标准缩进 YAML$/,
    (_m, source) => `Editing inline flow-style ${source} is not supported. Use standard block-indented YAML`
  ],
  [
    /^无法启动本地 MCP OAuth 回调监听：(.+)$/,
    (_m, err) => `Unable to start local MCP OAuth callback listener: ${err}`
  ],
  [
    /^无法读取目录：(.+)$/,
    (_m, err) => `Unable to read directory: ${err}`
  ],
  [
    /^外部依赖：(.+)$/,
    (_m, deps) => `External dependencies: ${deps.replace(/；/g, '; ')}`
  ],
  [
    /^编辑文件: (.+)$/,
    (_m, path) => `Edit file: ${path}`
  ],
  [
    /^编辑操作: (.+)$/,
    (_m, action) => `Edit action: ${action}`
  ],
  [
    /^(.+) 等 (\d+) 个文件$/,
    (_m, list, total) => `${list} and ${total} files total`
  ],
  [
    /^\[附件\] (.+)$/,
    (_m, name) => `[Attachment] ${name}`
  ],
  [
    /^(.+)的值无效$/,
    (_m, label) => `Invalid value for ${label}`
  ],
  [
    /^(.+)无效$/,
    (_m, label) => `Invalid ${INVALID_FIELD_LABELS[label] ?? label}`
  ]
]
