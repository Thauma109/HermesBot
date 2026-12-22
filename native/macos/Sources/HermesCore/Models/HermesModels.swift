import Foundation

// MARK: - Language & Preferences

public enum AppLanguage: String, Codable, CaseIterable, Sendable, Identifiable {
    case system
    case zhHans = "zh"
    case english = "en"

    public var id: String { rawValue }
}

public enum BubbleStylePreset: String, Codable, CaseIterable, Sendable, Identifiable {
    case classic
    case ocean
    case graphite
    case forest

    public var id: String { rawValue }
}

public enum BusySendMode: String, Codable, CaseIterable, Sendable, Identifiable {
    case steer
    case queue
    case stopAndSend = "stop_and_send"

    public var id: String { rawValue }
}

public struct AppPreferences: Codable, Equatable, Sendable {
    public var language: AppLanguage
    public var bubbleStyle: BubbleStylePreset
    public var smoothStreaming: Bool
    public var sendOnEnter: Bool
    public var showToolProgressInInspector: Bool
    public var busySendMode: BusySendMode
    public var intelligentUIEnabled: Bool
    public var intelligentUIHtmlSandboxEnabled: Bool
    public var pinnedBotId: String?

    public init(
        language: AppLanguage = .system,
        bubbleStyle: BubbleStylePreset = .classic,
        smoothStreaming: Bool = true,
        sendOnEnter: Bool = true,
        showToolProgressInInspector: Bool = true,
        busySendMode: BusySendMode = .queue,
        intelligentUIEnabled: Bool = true,
        intelligentUIHtmlSandboxEnabled: Bool = true,
        pinnedBotId: String? = nil
    ) {
        self.language = language
        self.bubbleStyle = bubbleStyle
        self.smoothStreaming = smoothStreaming
        self.sendOnEnter = sendOnEnter
        self.showToolProgressInInspector = showToolProgressInInspector
        self.busySendMode = busySendMode
        self.intelligentUIEnabled = intelligentUIEnabled
        self.intelligentUIHtmlSandboxEnabled = intelligentUIHtmlSandboxEnabled
        self.pinnedBotId = pinnedBotId
    }

    private enum CodingKeys: String, CodingKey {
        case language, bubbleStyle, smoothStreaming, sendOnEnter, showToolProgressInInspector, busySendMode
        case intelligentUIEnabled, intelligentUIHtmlSandboxEnabled, pinnedBotId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.language = try c.decodeIfPresent(AppLanguage.self, forKey: .language) ?? .system
        self.bubbleStyle = try c.decodeIfPresent(BubbleStylePreset.self, forKey: .bubbleStyle) ?? .classic
        self.smoothStreaming = try c.decodeIfPresent(Bool.self, forKey: .smoothStreaming) ?? true
        self.sendOnEnter = try c.decodeIfPresent(Bool.self, forKey: .sendOnEnter) ?? true
        self.showToolProgressInInspector = try c.decodeIfPresent(Bool.self, forKey: .showToolProgressInInspector) ?? true
        self.busySendMode = try c.decodeIfPresent(BusySendMode.self, forKey: .busySendMode) ?? .queue
        self.intelligentUIEnabled = try c.decodeIfPresent(Bool.self, forKey: .intelligentUIEnabled) ?? true
        self.intelligentUIHtmlSandboxEnabled = try c.decodeIfPresent(Bool.self, forKey: .intelligentUIHtmlSandboxEnabled) ?? true
        self.pinnedBotId = try c.decodeIfPresent(String.self, forKey: .pinnedBotId)
    }
}

// MARK: - Accounts & Gateways

public enum AuthMode: String, Codable, Sendable {
    case dashboard
    case apiKey = "api-key"
}

public enum ProxyMode: String, Codable, Sendable, CaseIterable {
    case direct
    case custom
}

public struct ProxyConfig: Codable, Equatable, Sendable {
    public var mode: ProxyMode
    public var url: String

    public init(mode: ProxyMode = .direct, url: String = "") {
        self.mode = mode
        self.url = url
    }
}

public struct AccountRecord: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var baseURL: String
    public var authMode: AuthMode
    public var displayName: String
    public var dashboardUser: String?
    public var dashboardGroup: String?
    public var dashboardProfile: String?
    public var model: String?
    public var modelProvider: String?
    public var proxy: ProxyConfig
    public var signedIn: Bool
    public var authExpired: Bool
    public var lastError: String?
    public var updatedAt: Date

    public init(
        id: String = UUID().uuidString.lowercased(),
        baseURL: String,
        authMode: AuthMode,
        displayName: String,
        dashboardUser: String? = nil,
        dashboardGroup: String? = nil,
        dashboardProfile: String? = nil,
        model: String? = nil,
        modelProvider: String? = nil,
        proxy: ProxyConfig = ProxyConfig(),
        signedIn: Bool = true,
        authExpired: Bool = false,
        lastError: String? = nil,
        updatedAt: Date = Date()
    ) {
        self.id = id
        self.baseURL = baseURL
        self.authMode = authMode
        self.displayName = displayName
        self.dashboardUser = dashboardUser
        self.dashboardGroup = dashboardGroup
        self.dashboardProfile = dashboardProfile
        self.model = model
        self.modelProvider = modelProvider
        self.proxy = proxy
        self.signedIn = signedIn
        self.authExpired = authExpired
        self.lastError = lastError
        self.updatedAt = updatedAt
    }

    public var hostDisplay: String {
        guard let u = URL(string: baseURL), let host = u.host else { return baseURL }
        if let port = u.port {
            return "\(host):\(port)"
        }
        return host
    }
}

public struct LocalHermesEnvInfo: Equatable, Sendable {
    public var baseURL: String
    public var host: String
    public var port: Int
    public var hasAPIKey: Bool
    public var apiKey: String?

    public init(baseURL: String, host: String, port: Int, hasAPIKey: Bool, apiKey: String?) {
        self.baseURL = baseURL
        self.host = host
        self.port = port
        self.hasAPIKey = hasAPIKey
        self.apiKey = apiKey
    }
}

// MARK: - Bot Profiles & Avatar

public enum BotEyeStyle: String, Codable, CaseIterable, Sendable {
    case auto
    case black
    case white
}

public struct BotAvatarConfig: Codable, Equatable, Hashable, Sendable {
    public var shape: String
    public var color: String
    public var eyes: BotEyeStyle

    public init(shape: String = "squircle", color: String = "violet", eyes: BotEyeStyle = .auto) {
        self.shape = shape
        self.color = color
        self.eyes = eyes
    }
}

public enum BotFaceState: String, Codable, Sendable {
    case idle
    case thinking
    case working
    case streaming
    case blocked
    case happy
    case sleeping
}

public struct BotProfile: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var accountId: String
    public var profileName: String
    public var title: String
    public var groupName: String
    public var model: String?
    public var provider: String?
    public var avatar: BotAvatarConfig
    public var activeSessionId: String?
    public var lastPreview: String?
    public var lastActivityAt: Date?
    public var unreadCount: Int

    public init(
        id: String,
        accountId: String,
        profileName: String = "default",
        title: String,
        groupName: String = "Hermes",
        model: String? = nil,
        provider: String? = nil,
        avatar: BotAvatarConfig = BotAvatarConfig(),
        activeSessionId: String? = nil,
        lastPreview: String? = nil,
        lastActivityAt: Date? = nil,
        unreadCount: Int = 0
    ) {
        self.id = id
        self.accountId = accountId
        self.profileName = profileName
        self.title = title
        self.groupName = groupName
        self.model = model
        self.provider = provider
        self.avatar = avatar
        self.activeSessionId = activeSessionId
        self.lastPreview = lastPreview
        self.lastActivityAt = lastActivityAt
        self.unreadCount = unreadCount
    }
}

// MARK: - Sessions, Messages & Attachments

public struct SessionSummary: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var title: String
    public var model: String?
    public var updatedAt: Date
    public var messageCount: Int?
    public var toolCallCount: Int?
    public var preview: String?
    public var pinned: Bool
    public var archived: Bool
    public var isDraft: Bool
    public var rootId: String?
    public var source: String?

    public var isCanonicalBotChat: Bool {
        guard !archived, !isDraft, title == "Bot Chat" else { return false }
        let src = (source ?? "").lowercased()
        return src != "tool" && src != "kanban" && src != "cron"
    }

    public init(
        id: String,
        title: String,
        model: String? = nil,
        updatedAt: Date = Date(),
        messageCount: Int? = nil,
        toolCallCount: Int? = nil,
        preview: String? = nil,
        pinned: Bool = false,
        archived: Bool = false,
        isDraft: Bool = false,
        rootId: String? = nil,
        source: String? = nil
    ) {
        self.id = id
        self.title = title
        self.model = model
        self.updatedAt = updatedAt
        self.messageCount = messageCount
        self.toolCallCount = toolCallCount
        self.preview = preview
        self.pinned = pinned
        self.archived = archived
        self.isDraft = isDraft
        self.rootId = rootId
        self.source = source
    }

    private enum CodingKeys: String, CodingKey {
        case id, title, model, updatedAt, messageCount, toolCallCount, preview, pinned, archived, isDraft, rootId, source
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.title = try c.decode(String.self, forKey: .title)
        self.model = try c.decodeIfPresent(String.self, forKey: .model)
        self.updatedAt = try c.decodeIfPresent(Date.self, forKey: .updatedAt) ?? Date()
        self.messageCount = try c.decodeIfPresent(Int.self, forKey: .messageCount)
        self.toolCallCount = try c.decodeIfPresent(Int.self, forKey: .toolCallCount)
        self.preview = try c.decodeIfPresent(String.self, forKey: .preview)
        self.pinned = try c.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
        self.archived = try c.decodeIfPresent(Bool.self, forKey: .archived) ?? false
        self.isDraft = try c.decodeIfPresent(Bool.self, forKey: .isDraft) ?? false
        self.rootId = try c.decodeIfPresent(String.self, forKey: .rootId)
        self.source = try c.decodeIfPresent(String.self, forKey: .source)
    }
}

public enum MessageRole: String, Codable, Sendable {
    case user
    case assistant
    case system
}

public enum DeliveryState: String, Codable, Sendable {
    case sent
    case queued
    case sending
    case streaming
    case failed
    case interrupted
    case noReply = "no-reply"
}

public struct AttachmentItem: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var name: String
    public var mimeType: String
    public var isImage: Bool
    public var localPath: String?
    public var remotePath: String?
    public var byteSize: Int?
    public var base64Data: String?

    public init(
        id: String = UUID().uuidString.lowercased(),
        name: String,
        mimeType: String = "application/octet-stream",
        isImage: Bool = false,
        localPath: String? = nil,
        remotePath: String? = nil,
        byteSize: Int? = nil,
        base64Data: String? = nil
    ) {
        self.id = id
        self.name = name
        self.mimeType = mimeType
        self.isImage = isImage
        self.localPath = localPath
        self.remotePath = remotePath
        self.byteSize = byteSize
        self.base64Data = base64Data
    }
}

public enum ToolStatus: String, Codable, Sendable {
    case running
    case completed
    case errored
    case unknown
}

public struct ToolCallView: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var name: String
    public var status: ToolStatus
    public var summary: String?

    public init(id: String, name: String, status: ToolStatus = .running, summary: String? = nil) {
        self.id = id
        self.name = name
        self.status = status
        self.summary = summary
    }
}

public struct ReplyQuote: Codable, Equatable, Sendable {
    public var messageId: String
    public var role: MessageRole
    public var snippet: String

    public init(messageId: String, role: MessageRole, snippet: String) {
        self.messageId = messageId
        self.role = role
        self.snippet = snippet
    }
}

public struct SubagentView: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var subagentId: String
    public var delegationId: String?
    public var goal: String
    public var status: String
    public var model: String?
    public var toolCount: Int?
    public var lastTool: String?
    public var result: String?
    public var context: String?

    public init(
        id: String,
        subagentId: String,
        delegationId: String? = nil,
        goal: String,
        status: String = "running",
        model: String? = nil,
        toolCount: Int? = nil,
        lastTool: String? = nil,
        result: String? = nil,
        context: String? = nil
    ) {
        self.id = id
        self.subagentId = subagentId
        self.delegationId = delegationId
        self.goal = goal
        self.status = status
        self.model = model
        self.toolCount = toolCount
        self.lastTool = lastTool
        self.result = result
        self.context = context
    }

    public var isTerminal: Bool {
        let lower = status.lowercased()
        return lower == "completed" || lower == "failed" || lower == "cancelled" || lower == "error"
    }

    public var isRunning: Bool {
        let lower = status.lowercased()
        return lower == "running" || lower == "working" || lower == "thinking" || lower == "dispatched"
    }
}

public struct BackgroundProcessView: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var command: String
    public var status: String
    public var pid: Int?
    public var startedAt: Date?
    public var logTail: String?

    public init(
        id: String,
        command: String,
        status: String = "running",
        pid: Int? = nil,
        startedAt: Date? = nil,
        logTail: String? = nil
    ) {
        self.id = id
        self.command = command
        self.status = status
        self.pid = pid
        self.startedAt = startedAt
        self.logTail = logTail
    }
}

public struct ChatMessage: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var storedRowId: Int?
    public var role: MessageRole
    public var text: String
    public var reasoning: String?
    public var createdAt: Date
    public var delivery: DeliveryState
    public var attachments: [AttachmentItem]
    public var tools: [ToolCallView]
    public var errorDetail: String?
    public var isSteer: Bool
    public var replyQuote: ReplyQuote?

    public init(
        id: String = UUID().uuidString.lowercased(),
        storedRowId: Int? = nil,
        role: MessageRole,
        text: String,
        reasoning: String? = nil,
        createdAt: Date = Date(),
        delivery: DeliveryState = .sent,
        attachments: [AttachmentItem] = [],
        tools: [ToolCallView] = [],
        errorDetail: String? = nil,
        isSteer: Bool = false,
        replyQuote: ReplyQuote? = nil
    ) {
        self.id = id
        self.storedRowId = storedRowId ?? Self.parseStoredRowId(from: id)
        self.role = role
        self.text = text
        self.reasoning = reasoning
        self.createdAt = createdAt
        self.delivery = delivery
        self.attachments = attachments
        self.tools = tools
        self.errorDetail = errorDetail
        self.isSteer = isSteer
        self.replyQuote = replyQuote
    }

    private enum CodingKeys: String, CodingKey {
        case id, storedRowId, role, text, reasoning, createdAt, delivery, attachments, tools, errorDetail, isSteer, replyQuote
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let id = try c.decode(String.self, forKey: .id)
        self.id = id
        self.storedRowId = try c.decodeIfPresent(Int.self, forKey: .storedRowId) ?? Self.parseStoredRowId(from: id)
        self.role = try c.decode(MessageRole.self, forKey: .role)
        self.text = try c.decode(String.self, forKey: .text)
        self.reasoning = try c.decodeIfPresent(String.self, forKey: .reasoning)
        self.createdAt = try c.decodeIfPresent(Date.self, forKey: .createdAt) ?? Date()
        self.delivery = try c.decodeIfPresent(DeliveryState.self, forKey: .delivery) ?? .sent
        self.attachments = try c.decodeIfPresent([AttachmentItem].self, forKey: .attachments) ?? []
        self.tools = try c.decodeIfPresent([ToolCallView].self, forKey: .tools) ?? []
        self.errorDetail = try c.decodeIfPresent(String.self, forKey: .errorDetail)
        self.isSteer = try c.decodeIfPresent(Bool.self, forKey: .isSteer) ?? false
        self.replyQuote = try c.decodeIfPresent(ReplyQuote.self, forKey: .replyQuote)
    }

    public static func parseStoredRowId(from id: String) -> Int? {
        if let direct = Int(id), direct > 0 { return direct }
        if id.hasPrefix("msg-"), let parsed = Int(id.dropFirst(4)), parsed > 0 { return parsed }
        if id.hasPrefix("hermes-row-"), let parsed = Int(id.dropFirst(11)), parsed > 0 { return parsed }
        return nil
    }
}

// MARK: - Pagination, Rewind, Send Queue & Migration Metadata

public struct SessionPaginationState: Equatable, Sendable {
    public var nextOffset: Int?
    public var nextCursor: String?
    public var hasMore: Bool
    public var cursorFallback: Bool

    public init(
        nextOffset: Int? = nil,
        nextCursor: String? = nil,
        hasMore: Bool = false,
        cursorFallback: Bool = false
    ) {
        self.nextOffset = nextOffset
        self.nextCursor = nextCursor
        self.hasMore = hasMore
        self.cursorFallback = cursorFallback
    }
}

public struct SessionMessagesPage: Equatable, Sendable {
    public var messages: [ChatMessage]
    public var pagination: SessionPaginationState

    public init(messages: [ChatMessage], pagination: SessionPaginationState = SessionPaginationState()) {
        self.messages = messages
        self.pagination = pagination
    }
}

public struct SessionMutationFence: Equatable, Sendable {
    public var exists: Bool
    public var expectedRevision: Int
    public var expectedGeneration: Int

    public init(exists: Bool, expectedRevision: Int = 0, expectedGeneration: Int = 0) {
        self.exists = exists
        self.expectedRevision = expectedRevision
        self.expectedGeneration = expectedGeneration
    }
}

public struct RewindSessionResult: Equatable, Sendable {
    public var sessionId: String
    public var rewoundCount: Int
    public var targetMessageId: Int
    public var targetText: String?
    public var revision: Int?
    public var executionGeneration: Int?
    public var newHeadId: Int?

    public init(
        sessionId: String,
        rewoundCount: Int,
        targetMessageId: Int,
        targetText: String? = nil,
        revision: Int? = nil,
        executionGeneration: Int? = nil,
        newHeadId: Int? = nil
    ) {
        self.sessionId = sessionId
        self.rewoundCount = rewoundCount
        self.targetMessageId = targetMessageId
        self.targetText = targetText
        self.revision = revision
        self.executionGeneration = executionGeneration
        self.newHeadId = newHeadId
    }
}

public struct QueuedSendItem: Identifiable, Equatable, Sendable {
    public var id: String
    public var botId: String
    public var accountId: String
    public var sessionId: String?
    public var userMessageId: String
    public var text: String
    public var attachments: [AttachmentItem]
    public var createdAt: Date

    public init(
        id: String = UUID().uuidString.lowercased(),
        botId: String,
        accountId: String,
        sessionId: String?,
        userMessageId: String,
        text: String,
        attachments: [AttachmentItem] = [],
        createdAt: Date = Date()
    ) {
        self.id = id
        self.botId = botId
        self.accountId = accountId
        self.sessionId = sessionId
        self.userMessageId = userMessageId
        self.text = text
        self.attachments = attachments
        self.createdAt = createdAt
    }
}

/// Non-sensitive metadata imported from legacy Electron `hermes-accounts.json`
/// strictly for pre-filling the gateway connection sheet. Never carries encrypted secrets.
public struct ElectronImportedGateway: Identifiable, Equatable, Sendable {
    public var id: String
    public var authMode: AuthMode
    public var baseURL: String
    public var displayName: String
    public var dashboardUser: String?
    public var dashboardProfile: String?
    public var model: String?
    public var modelProvider: String?
    public var updatedAt: Date?

    public init(
        id: String,
        authMode: AuthMode,
        baseURL: String,
        displayName: String,
        dashboardUser: String? = nil,
        dashboardProfile: String? = nil,
        model: String? = nil,
        modelProvider: String? = nil,
        updatedAt: Date? = nil
    ) {
        self.id = id
        self.authMode = authMode
        self.baseURL = baseURL
        self.displayName = displayName
        self.dashboardUser = dashboardUser
        self.dashboardProfile = dashboardProfile
        self.model = model
        self.modelProvider = modelProvider
        self.updatedAt = updatedAt
    }
}

// MARK: - Approvals, Clarifications & Session Details

public enum ApprovalDecision: String, Codable, CaseIterable, Sendable {
    case allowOnce = "allow_once"
    case allowSession = "allow_session"
    case allowAlways = "allow_always"
    case deny = "deny"
    case denyAlways = "deny_always"

    public var hermesChoice: String {
        switch self {
        case .allowOnce: return "once"
        case .allowSession: return "session"
        case .allowAlways: return "always"
        case .deny: return "deny"
        case .denyAlways: return "deny_always"
        }
    }
}

public struct ApprovalRequest: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var sessionId: String
    public var runId: String?
    public var toolName: String
    public var command: String
    public var description: String?
    public var riskLevel: String?
    public var choices: [ApprovalDecision]

    public init(
        id: String,
        sessionId: String,
        runId: String? = nil,
        toolName: String,
        command: String,
        description: String? = nil,
        riskLevel: String? = nil,
        choices: [ApprovalDecision] = [.allowOnce, .allowSession, .deny]
    ) {
        self.id = id
        self.sessionId = sessionId
        self.runId = runId
        self.toolName = toolName
        self.command = command
        self.description = description
        self.riskLevel = riskLevel
        self.choices = choices
    }
}

public struct ClarifyRequest: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var sessionId: String
    public var question: String
    public var options: [String]
    public var allowCustom: Bool

    public init(
        id: String,
        sessionId: String,
        question: String,
        options: [String] = [],
        allowCustom: Bool = true
    ) {
        self.id = id
        self.sessionId = sessionId
        self.question = question
        self.options = options
        self.allowCustom = allowCustom
    }
}

public struct ContextUsage: Codable, Equatable, Sendable {
    public var used: Int
    public var limit: Int
    public var estimated: Bool

    public init(used: Int, limit: Int, estimated: Bool = false) {
        self.used = used
        self.limit = limit
        self.estimated = estimated
    }

    public var ratio: Double {
        guard limit > 0 else { return 0 }
        return min(1.0, max(0.0, Double(used) / Double(limit)))
    }
}

public struct SessionDetails: Codable, Equatable, Sendable {
    public var usage: ContextUsage?
    public var title: String?
    public var cwd: String?
    public var model: String?
    public var tokensPerSecond: Double?

    public init(
        usage: ContextUsage? = nil,
        title: String? = nil,
        cwd: String? = nil,
        model: String? = nil,
        tokensPerSecond: Double? = nil
    ) {
        self.usage = usage
        self.title = title
        self.cwd = cwd
        self.model = model
        self.tokensPerSecond = tokensPerSecond
    }
}

// MARK: - Unified Stream Event

public enum GatewayStreamEvent: Sendable {
    case sessionResolved(sessionId: String)
    case runStarted(runId: String)
    case textDelta(String)
    case textReplace(String)
    case reasoningDelta(String)
    case toolUpdate(ToolCallView)
    case subagentUpdate(SubagentView)
    case backgroundProcessCount(Int)
    case activity(code: String, text: String?)
    case approvalRequired(ApprovalRequest)
    case approvalSettled(id: String)
    case clarifyRequired(ClarifyRequest)
    case clarifySettled(id: String)
    case sessionDetails(SessionDetails)
    case sessionTitle(String)
    case completed(finalText: String?)
    case failed(String)
}
