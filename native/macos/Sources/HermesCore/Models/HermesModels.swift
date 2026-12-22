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

public struct AppPreferences: Codable, Equatable, Sendable {
    public var language: AppLanguage
    public var bubbleStyle: BubbleStylePreset
    public var smoothStreaming: Bool
    public var sendOnEnter: Bool
    public var showToolProgressInInspector: Bool

    public init(
        language: AppLanguage = .system,
        bubbleStyle: BubbleStylePreset = .classic,
        smoothStreaming: Bool = true,
        sendOnEnter: Bool = true,
        showToolProgressInInspector: Bool = true
    ) {
        self.language = language
        self.bubbleStyle = bubbleStyle
        self.smoothStreaming = smoothStreaming
        self.sendOnEnter = sendOnEnter
        self.showToolProgressInInspector = showToolProgressInInspector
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
    public var pinned: Bool
    public var isDraft: Bool

    public init(
        id: String,
        title: String,
        model: String? = nil,
        updatedAt: Date = Date(),
        messageCount: Int? = nil,
        pinned: Bool = false,
        isDraft: Bool = false
    ) {
        self.id = id
        self.title = title
        self.model = model
        self.updatedAt = updatedAt
        self.messageCount = messageCount
        self.pinned = pinned
        self.isDraft = isDraft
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

public struct ChatMessage: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var role: MessageRole
    public var text: String
    public var reasoning: String?
    public var createdAt: Date
    public var delivery: DeliveryState
    public var attachments: [AttachmentItem]
    public var tools: [ToolCallView]
    public var errorDetail: String?
    public var isSteer: Bool

    public init(
        id: String = UUID().uuidString.lowercased(),
        role: MessageRole,
        text: String,
        reasoning: String? = nil,
        createdAt: Date = Date(),
        delivery: DeliveryState = .sent,
        attachments: [AttachmentItem] = [],
        tools: [ToolCallView] = [],
        errorDetail: String? = nil,
        isSteer: Bool = false
    ) {
        self.id = id
        self.role = role
        self.text = text
        self.reasoning = reasoning
        self.createdAt = createdAt
        self.delivery = delivery
        self.attachments = attachments
        self.tools = tools
        self.errorDetail = errorDetail
        self.isSteer = isSteer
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
