import Foundation

// MARK: - Phase 6B Validation Helpers

public enum SkillsToolsMCPValidation {
    /// Mirrors Electron `assertSafeSegment`: non-empty, <= 256, no path separators, no control chars, not `.` or `..`.
    public static func assertSafeSegment(_ raw: String, label: String) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 256 else {
            throw HermesError(message: "\(label)无效")
        }
        if trimmed == "." || trimmed == ".." {
            throw HermesError(message: "\(label)无效")
        }
        if trimmed.contains("/") || trimmed.contains("\\") {
            throw HermesError(message: "\(label)不能包含路径分隔符")
        }
        if trimmed.unicodeScalars.contains(where: { $0.value <= 0x1F || $0.value == 0x7F }) {
            throw HermesError(message: "\(label)包含非法控制字符")
        }
        return trimmed
    }

    /// Skills may contain `category/name` (matches Electron `setProfileCapability` & `getSkillContent`),
    /// but must be non-empty, <= 256, and free of control characters.
    public static func assertValidSkillName(_ raw: String) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 256 else {
            throw HermesError(message: "Skill 名称无效")
        }
        if trimmed.unicodeScalars.contains(where: { $0.value <= 0x1F || $0.value == 0x7F }) {
            throw HermesError(message: "Skill 名称无效")
        }
        return trimmed
    }

    /// Mirrors Electron `ENV_KEY_RE = /^[A-Z0-9_]{1,128}$/`.
    public static func isValidEnvKey(_ raw: String) -> Bool {
        guard !raw.isEmpty, raw.count <= 128 else { return false }
        return raw.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 0x41 && scalar.value <= 0x5A) || // A-Z
            (scalar.value >= 0x30 && scalar.value <= 0x39) || // 0-9
            scalar == "_"
        }
    }

    /// Validates an HTTP/HTTPS MCP server URL.
    public static func assertValidMCPEndpoint(_ raw: String) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = HermesValidation.safeExternalHTTPURL(trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            throw HermesError(message: "MCP 服务地址必须为有效的 HTTP/HTTPS URL")
        }
        return trimmed
    }
}

// MARK: - Skills & Skills Hub Models

public struct GatewaySkillItem: Identifiable, Codable, Equatable, Sendable {
    public var id: String { name }
    public let name: String
    public let description: String
    public let category: String
    public var enabled: Bool
    public var locked: Bool

    public init(name: String, description: String = "", category: String = "", enabled: Bool = true, locked: Bool = false) {
        self.name = name
        self.description = description
        self.category = category
        self.enabled = enabled
        self.locked = locked
    }
}

public struct SkillContentView: Equatable, Sendable {
    public let name: String
    public let content: String
    public let path: String?

    public init(name: String, content: String, path: String? = nil) {
        self.name = name
        self.content = content
        self.path = path
    }
}

public struct SkillHubSource: Identifiable, Equatable, Sendable {
    public let id: String
    public let label: String
    public let available: Bool?
    public let rateLimited: Bool?
    public let searchable: Bool?

    public init(id: String, label: String, available: Bool? = nil, rateLimited: Bool? = nil, searchable: Bool? = nil) {
        self.id = id
        self.label = label
        self.available = available
        self.rateLimited = rateLimited
        self.searchable = searchable
    }
}

public struct SkillHubItem: Identifiable, Equatable, Sendable {
    public var id: String { identifier.isEmpty ? name : identifier }
    public let name: String
    public let description: String
    public let source: String
    public let identifier: String
    public let trustLevel: String
    public let repo: String?
    public let tags: [String]

    public init(
        name: String,
        description: String = "",
        source: String = "",
        identifier: String,
        trustLevel: String = "community",
        repo: String? = nil,
        tags: [String] = []
    ) {
        self.name = name
        self.description = description
        self.source = source
        self.identifier = identifier
        self.trustLevel = trustLevel
        self.repo = repo
        self.tags = tags
    }
}

public struct SkillHubInstalledEntry: Equatable, Sendable {
    public let name: String?
    public let trustLevel: String?
    public let scanVerdict: String?

    public init(name: String? = nil, trustLevel: String? = nil, scanVerdict: String? = nil) {
        self.name = name
        self.trustLevel = trustLevel
        self.scanVerdict = scanVerdict
    }
}

public struct SkillHubSourcesView: Equatable, Sendable {
    public let sources: [SkillHubSource]
    public let indexAvailable: Bool
    public let featured: [SkillHubItem]
    public let installed: [String: SkillHubInstalledEntry]

    public init(
        sources: [SkillHubSource],
        indexAvailable: Bool,
        featured: [SkillHubItem],
        installed: [String: SkillHubInstalledEntry]
    ) {
        self.sources = sources
        self.indexAvailable = indexAvailable
        self.featured = featured
        self.installed = installed
    }
}

public struct OfficialSkillInfo: Identifiable, Equatable, Sendable {
    public var id: String { item.id }
    public let item: SkillHubItem
    public let category: String
    public let installed: Bool

    public init(item: SkillHubItem, category: String = "", installed: Bool = false) {
        self.item = item
        self.category = category
        self.installed = installed
    }
}

public struct SkillHubSearchView: Equatable, Sendable {
    public let results: [SkillHubItem]
    public let sourceCounts: [String: Int]
    public let timedOut: [String]
    public let installed: [String: SkillHubInstalledEntry]

    public init(
        results: [SkillHubItem],
        sourceCounts: [String: Int],
        timedOut: [String],
        installed: [String: SkillHubInstalledEntry]
    ) {
        self.results = results
        self.sourceCounts = sourceCounts
        self.timedOut = timedOut
        self.installed = installed
    }
}

public struct SkillHubPreview: Equatable, Sendable {
    public let item: SkillHubItem
    public let skillMd: String
    public let files: [String]

    public init(item: SkillHubItem, skillMd: String, files: [String]) {
        self.item = item
        self.skillMd = skillMd
        self.files = files
    }
}

public enum SkillHubScanPolicy: String, Equatable, Sendable {
    case allow
    case ask
    case block
}

public struct SkillHubScanFinding: Identifiable, Equatable, Sendable {
    public let id: String
    public let severity: String
    public let category: String
    public let file: String
    public let line: Int?
    public let description: String

    public init(severity: String, category: String, file: String, line: Int? = nil, description: String) {
        self.id = "\(severity):\(category):\(file):\(line ?? -1):\(description.prefix(40))"
        self.severity = severity
        self.category = category
        self.file = file
        self.line = line
        self.description = description
    }
}

public struct SkillHubTier1Finding: Identifiable, Equatable, Sendable {
    public let id: String
    public let check: String
    public let validator: String
    public let severity: String
    public let message: String
    public let file: String?
    public let line: Int?
    public let secretsClass: Bool?

    public init(
        check: String,
        validator: String,
        severity: String,
        message: String,
        file: String? = nil,
        line: Int? = nil,
        secretsClass: Bool? = nil
    ) {
        self.id = "\(check):\(validator):\(file ?? ""):\(line ?? -1):\(message.prefix(40))"
        self.check = check
        self.validator = validator
        self.severity = severity
        self.message = message
        self.file = file
        self.line = line
        self.secretsClass = secretsClass
    }
}

public struct SkillHubTier1Result: Equatable, Sendable {
    public let passed: Bool
    public let incompleteChecks: Bool?
    public let findings: [SkillHubTier1Finding]

    public init(passed: Bool, incompleteChecks: Bool? = nil, findings: [SkillHubTier1Finding] = []) {
        self.passed = passed
        self.incompleteChecks = incompleteChecks
        self.findings = findings
    }
}

public struct SkillHubScanResult: Equatable, Sendable {
    public let name: String
    public let identifier: String
    public let source: String
    public let trustLevel: String
    public let verdict: String
    public let summary: String
    public let policy: SkillHubScanPolicy
    public let policyReason: String?
    public let findings: [SkillHubScanFinding]
    public let severityCounts: [String: Int]
    public let tier1: SkillHubTier1Result?

    public init(
        name: String,
        identifier: String,
        source: String,
        trustLevel: String,
        verdict: String,
        summary: String,
        policy: SkillHubScanPolicy,
        policyReason: String? = nil,
        findings: [SkillHubScanFinding] = [],
        severityCounts: [String: Int] = [:],
        tier1: SkillHubTier1Result? = nil
    ) {
        self.name = name
        self.identifier = identifier
        self.source = source
        self.trustLevel = trustLevel
        self.verdict = verdict
        self.summary = summary
        self.policy = policy
        self.policyReason = policyReason
        self.findings = findings
        self.severityCounts = severityCounts
        self.tier1 = tier1
    }
}

public struct SkillHubUpdateItem: Identifiable, Equatable, Sendable {
    public var id: String { identifier.isEmpty ? name : identifier }
    public let name: String
    public let identifier: String
    public let source: String

    public init(name: String, identifier: String, source: String) {
        self.name = name
        self.identifier = identifier
        self.source = source
    }
}

// MARK: - Gateway Background Action Status (Shared by Phase 6B & 6D)

public struct GatewayActionSpawnResult: Equatable, Sendable {
    public let ok: Bool
    public let name: String
    public let pid: Int?
    public let actionId: String?
    public let alreadyRunning: Bool

    public init(ok: Bool = true, name: String, pid: Int? = nil, actionId: String? = nil, alreadyRunning: Bool = false) {
        self.ok = ok
        self.name = name
        self.pid = pid
        self.actionId = actionId
        self.alreadyRunning = alreadyRunning
    }
}

public struct GatewayActionFollowup: Identifiable, Equatable, Sendable {
    public var id: String { step }
    public let step: String
    public let reason: String

    public init(step: String, reason: String) {
        self.step = step
        self.reason = reason
    }
}

public struct GatewayActionReceipt: Equatable, Sendable {
    public let outcome: String?
    public let startedAt: String?
    public let finishedAt: String?
    public let actionId: String?
    public let preSha: String?
    public let postSha: String?
    public let postVersion: String?
    public let fleetStates: [String]
    public let followups: [GatewayActionFollowup]
    public let userActionSummary: String?

    public init(
        outcome: String? = nil,
        startedAt: String? = nil,
        finishedAt: String? = nil,
        actionId: String? = nil,
        preSha: String? = nil,
        postSha: String? = nil,
        postVersion: String? = nil,
        fleetStates: [String] = [],
        followups: [GatewayActionFollowup] = [],
        userActionSummary: String? = nil
    ) {
        self.outcome = outcome
        self.startedAt = startedAt
        self.finishedAt = finishedAt
        self.actionId = actionId
        self.preSha = preSha
        self.postSha = postSha
        self.postVersion = postVersion
        self.fleetStates = fleetStates
        self.followups = followups
        self.userActionSummary = userActionSummary
    }
}

public struct GatewayActionStatus: Equatable, Sendable {
    public let name: String
    public let running: Bool
    public let exitCode: Int?
    public let pid: Int?
    public let lines: [String]
    public let actionId: String?
    public let archive: String?
    public let waitingForIdle: Bool?
    public let canCancel: Bool?
    public let cancelling: Bool?
    public let cancelled: Bool?
    public let waitRemainingSeconds: Double?
    public let activeWorkSummary: [String]
    public let receipt: GatewayActionReceipt?

    public init(
        name: String,
        running: Bool,
        exitCode: Int? = nil,
        pid: Int? = nil,
        lines: [String] = [],
        actionId: String? = nil,
        archive: String? = nil,
        waitingForIdle: Bool? = nil,
        canCancel: Bool? = nil,
        cancelling: Bool? = nil,
        cancelled: Bool? = nil,
        waitRemainingSeconds: Double? = nil,
        activeWorkSummary: [String] = [],
        receipt: GatewayActionReceipt? = nil
    ) {
        self.name = name
        self.running = running
        self.exitCode = exitCode
        self.pid = pid
        self.lines = lines
        self.actionId = actionId
        self.archive = archive
        self.waitingForIdle = waitingForIdle
        self.canCancel = canCancel
        self.cancelling = cancelling
        self.cancelled = cancelled
        self.waitRemainingSeconds = waitRemainingSeconds
        self.activeWorkSummary = activeWorkSummary
        self.receipt = receipt
    }
}

// MARK: - Toolsets, Terminal & Computer Use Models

public struct GatewayToolsetItem: Identifiable, Codable, Equatable, Sendable {
    public var id: String { name }
    public let name: String
    public let label: String
    public let description: String
    public var enabled: Bool
    public let configured: Bool
    public let tools: [String]

    public init(
        name: String,
        label: String = "",
        description: String = "",
        enabled: Bool = false,
        configured: Bool = false,
        tools: [String] = []
    ) {
        self.name = name
        self.label = label
        self.description = description
        self.enabled = enabled
        self.configured = configured
        self.tools = tools
    }
}

public struct ToolsetEnvVar: Identifiable, Equatable, Sendable {
    public var id: String { key }
    public let key: String
    public let prompt: String
    public let url: String?
    public let defaultValue: String?
    public var isSet: Bool

    public init(key: String, prompt: String, url: String? = nil, defaultValue: String? = nil, isSet: Bool = false) {
        self.key = key
        self.prompt = prompt
        self.url = url
        self.defaultValue = defaultValue
        self.isSet = isSet
    }
}

public struct ToolsetProviderRow: Identifiable, Equatable, Sendable {
    public var id: String { name }
    public let name: String
    public let badge: String?
    public let tag: String?
    public let envVars: [ToolsetEnvVar]
    public let postSetup: String?
    public let requiresNousAuth: Bool
    public let managedNousFeature: String?
    public let isActive: Bool
    public let status: String?
    public let webBackend: String?
    public let capabilities: [String]?
    public let ttsProvider: String?

    public init(
        name: String,
        badge: String? = nil,
        tag: String? = nil,
        envVars: [ToolsetEnvVar] = [],
        postSetup: String? = nil,
        requiresNousAuth: Bool = false,
        managedNousFeature: String? = nil,
        isActive: Bool = false,
        status: String? = nil,
        webBackend: String? = nil,
        capabilities: [String]? = nil,
        ttsProvider: String? = nil
    ) {
        self.name = name
        self.badge = badge
        self.tag = tag
        self.envVars = envVars
        self.postSetup = postSetup
        self.requiresNousAuth = requiresNousAuth
        self.managedNousFeature = managedNousFeature
        self.isActive = isActive
        self.status = status
        self.webBackend = webBackend
        self.capabilities = capabilities
        self.ttsProvider = ttsProvider
    }
}

public struct ToolsetConfigView: Equatable, Sendable {
    public let name: String
    public let hasCategory: Bool
    public let providers: [ToolsetProviderRow]
    public let activeProvider: String?
    public let activeSearchBackend: String?
    public let activeExtractBackend: String?
    public let searchViaNous: Bool?
    public let extractViaNous: Bool?

    public init(
        name: String,
        hasCategory: Bool,
        providers: [ToolsetProviderRow],
        activeProvider: String? = nil,
        activeSearchBackend: String? = nil,
        activeExtractBackend: String? = nil,
        searchViaNous: Bool? = nil,
        extractViaNous: Bool? = nil
    ) {
        self.name = name
        self.hasCategory = hasCategory
        self.providers = providers
        self.activeProvider = activeProvider
        self.activeSearchBackend = activeSearchBackend
        self.activeExtractBackend = activeExtractBackend
        self.searchViaNous = searchViaNous
        self.extractViaNous = extractViaNous
    }
}

public struct ToolsetModelOption: Identifiable, Equatable, Sendable {
    public let id: String
    public let display: String
    public let speed: String?
    public let strengths: String?
    public let price: String?

    public init(id: String, display: String, speed: String? = nil, strengths: String? = nil, price: String? = nil) {
        self.id = id
        self.display = display
        self.speed = speed
        self.strengths = strengths
        self.price = price
    }
}

public struct ToolsetModelsView: Equatable, Sendable {
    public let name: String
    public let hasModels: Bool
    public let provider: String?
    public let plugin: String?
    public let models: [ToolsetModelOption]
    public let current: String?
    public let defaultModel: String?

    public init(
        name: String,
        hasModels: Bool,
        provider: String? = nil,
        plugin: String? = nil,
        models: [ToolsetModelOption] = [],
        current: String? = nil,
        defaultModel: String? = nil
    ) {
        self.name = name
        self.hasModels = hasModels
        self.provider = provider
        self.plugin = plugin
        self.models = models
        self.current = current
        self.defaultModel = defaultModel
    }
}

public struct ToolsetModelSaveResult: Equatable, Sendable {
    public let ok: Bool
    public let name: String
    public let model: String
    public let plugin: String?

    public init(ok: Bool = true, name: String, model: String, plugin: String? = nil) {
        self.ok = ok
        self.name = name
        self.model = model
        self.plugin = plugin
    }
}

public struct ToolsetProviderSaveResult: Equatable, Sendable {
    public let ok: Bool
    public let name: String
    public let provider: String
    public let capability: String?
    public let needsNousAuth: Bool?
    public let feature: String?

    public init(
        ok: Bool = true,
        name: String,
        provider: String,
        capability: String? = nil,
        needsNousAuth: Bool? = nil,
        feature: String? = nil
    ) {
        self.ok = ok
        self.name = name
        self.provider = provider
        self.capability = capability
        self.needsNousAuth = needsNousAuth
        self.feature = feature
    }
}

public struct ToolsetEnvSaveResult: Equatable, Sendable {
    public let ok: Bool
    public let name: String
    public let saved: [String]
    public let skipped: [String]
    public let isSet: [String: Bool]

    public init(ok: Bool = true, name: String, saved: [String] = [], skipped: [String] = [], isSet: [String: Bool] = [:]) {
        self.ok = ok
        self.name = name
        self.saved = saved
        self.skipped = skipped
        self.isSet = isSet
    }
}

public struct ToolsetPostSetupResult: Equatable, Sendable {
    public let ok: Bool
    public let name: String
    public let pid: Int?
    public let actionId: String?
    public let alreadyRunning: Bool
    public let key: String

    public init(ok: Bool = true, name: String, pid: Int? = nil, actionId: String? = nil, alreadyRunning: Bool = false, key: String) {
        self.ok = ok
        self.name = name
        self.pid = pid
        self.actionId = actionId
        self.alreadyRunning = alreadyRunning
        self.key = key
    }
}

public struct TerminalBackendRow: Identifiable, Equatable, Sendable {
    public var id: String { name }
    public let name: String
    public let label: String
    public let description: String
    public let active: Bool
    public let status: String
    public let detail: String

    public init(name: String, label: String, description: String = "", active: Bool = false, status: String = "unavailable", detail: String = "") {
        self.name = name
        self.label = label
        self.description = description
        self.active = active
        self.status = status
        self.detail = detail
    }
}

public struct TerminalBackendsView: Equatable, Sendable {
    public let active: String
    public let backends: [TerminalBackendRow]

    public init(active: String, backends: [TerminalBackendRow]) {
        self.active = active
        self.backends = backends
    }
}

public struct ComputerUseCheck: Identifiable, Equatable, Sendable {
    public var id: String { label }
    public let label: String
    public let status: String
    public let message: String

    public init(label: String, status: String, message: String) {
        self.label = label
        self.status = status
        self.message = message
    }
}

public struct ComputerUseStatus: Equatable, Sendable {
    public let platform: String
    public let platformSupported: Bool
    public let installed: Bool
    public let version: String?
    public let ready: Bool?
    public let canGrant: Bool
    public let checks: [ComputerUseCheck]
    public let error: String?
    public let accessibility: Bool?
    public let screenRecording: Bool?
    public let screenRecordingCapturable: Bool?

    public init(
        platform: String,
        platformSupported: Bool,
        installed: Bool,
        version: String? = nil,
        ready: Bool? = nil,
        canGrant: Bool = false,
        checks: [ComputerUseCheck] = [],
        error: String? = nil,
        accessibility: Bool? = nil,
        screenRecording: Bool? = nil,
        screenRecordingCapturable: Bool? = nil
    ) {
        self.platform = platform
        self.platformSupported = platformSupported
        self.installed = installed
        self.version = version
        self.ready = ready
        self.canGrant = canGrant
        self.checks = checks
        self.error = error
        self.accessibility = accessibility
        self.screenRecording = screenRecording
        self.screenRecordingCapturable = screenRecordingCapturable
    }
}

// MARK: - MCP Servers & OAuth Models (No deprecated /api/mcp/catalog/install)

public struct MCPToolsFilter: Codable, Equatable, Sendable {
    public var include: [String]?
    public var exclude: [String]?

    public init(include: [String]? = nil, exclude: [String]? = nil) {
        self.include = include
        self.exclude = exclude
    }
}

public struct GatewayMCPServer: Identifiable, Codable, Equatable, Sendable {
    public var id: String { name }
    public let name: String
    public var enabled: Bool
    public let plugin: String?
    public let url: String?
    public let command: String?
    public let args: [String]
    public let auth: String?
    public let envKeys: [String]
    public var tools: MCPToolsFilter?

    public init(
        name: String,
        enabled: Bool = true,
        plugin: String? = nil,
        url: String? = nil,
        command: String? = nil,
        args: [String] = [],
        auth: String? = nil,
        envKeys: [String] = [],
        tools: MCPToolsFilter? = nil
    ) {
        self.name = name
        self.enabled = enabled
        self.plugin = plugin
        self.url = url
        self.command = command
        self.args = args
        self.auth = auth
        self.envKeys = envKeys
        self.tools = tools
    }
}

public struct MCPServerDraft: Equatable, Sendable {
    public var name: String
    public var url: String
    public var command: String
    public var args: [String]
    public var env: [String: String]
    public var auth: String?
    public var bearerToken: String

    public init(
        name: String = "",
        url: String = "",
        command: String = "",
        args: [String] = [],
        env: [String: String] = [:],
        auth: String? = nil,
        bearerToken: String = ""
    ) {
        self.name = name
        self.url = url
        self.command = command
        self.args = args
        self.env = env
        self.auth = auth
        self.bearerToken = bearerToken
    }
}

public struct MCPTestResult: Equatable, Sendable {
    public let ok: Bool
    public let message: String?
    public let tools: [String]
    public let latencyMs: Double?

    public init(ok: Bool, message: String? = nil, tools: [String] = [], latencyMs: Double? = nil) {
        self.ok = ok
        self.message = message
        self.tools = tools
        self.latencyMs = latencyMs
    }
}

public struct MCPToolsFilterResult: Equatable, Sendable {
    public let ok: Bool
    public let name: String
    public let tools: MCPToolsFilter?

    public init(ok: Bool = true, name: String, tools: MCPToolsFilter? = nil) {
        self.ok = ok
        self.name = name
        self.tools = tools
    }
}

public enum MCPOAuthStatus: String, Equatable, Sendable {
    case pending
    case approved
    case error
}

public struct MCPOAuthStartResult: Equatable, Sendable {
    public let ok: Bool
    public let sessionId: String
    public let authUrl: String
    public let flow: String
    public let status: MCPOAuthStatus

    public init(ok: Bool, sessionId: String, authUrl: String, flow: String = "oauth", status: MCPOAuthStatus) {
        self.ok = ok
        self.sessionId = sessionId
        self.authUrl = authUrl
        self.flow = flow
        self.status = status
    }
}

public struct MCPOAuthToolSummary: Identifiable, Equatable, Sendable {
    public var id: String { name }
    public let name: String
    public let description: String?

    public init(name: String, description: String? = nil) {
        self.name = name
        self.description = description
    }
}

public struct MCPOAuthPollResult: Equatable, Sendable {
    public let ok: Bool
    public let sessionId: String
    public let status: MCPOAuthStatus
    public let errorMessage: String?
    public let authUrl: String?
    public let tools: [MCPOAuthToolSummary]?

    public init(
        ok: Bool,
        sessionId: String,
        status: MCPOAuthStatus,
        errorMessage: String? = nil,
        authUrl: String? = nil,
        tools: [MCPOAuthToolSummary]? = nil
    ) {
        self.ok = ok
        self.sessionId = sessionId
        self.status = status
        self.errorMessage = errorMessage
        self.authUrl = authUrl
        self.tools = tools
    }
}

// MARK: - Profile Settings Schema & Diff Codec (Mirrors hermesSettings.ts + hermesProfileSettings.ts)

public enum ProfileSettingValue: Equatable, Sendable {
    case bool(Bool)
    case text(String)
    case number(Double?)
}

public struct ProfileSettingChoice: Identifiable, Equatable, Sendable {
    public var id: String { value }
    public let value: String
    public let labelZh: String
    public let labelEn: String

    public init(_ value: String, _ labelZh: String, _ labelEn: String? = nil) {
        self.value = value
        self.labelZh = labelZh
        self.labelEn = labelEn ?? labelZh
    }
}

public enum ProfileSettingFieldKind: Equatable, Sendable {
    case boolean
    case text
    case stringList(placeholder: String)
    case number(min: Double, max: Double?, whole: Bool, nullable: Bool)
    case choice([ProfileSettingChoice])
}

public struct ProfileSettingFieldSpec: Identifiable, Equatable, Sendable {
    public var id: String { key }
    public let key: String
    public let labelZh: String
    public let labelEn: String
    public let kind: ProfileSettingFieldKind

    public init(key: String, labelZh: String, labelEn: String, kind: ProfileSettingFieldKind) {
        self.key = key
        self.labelZh = labelZh
        self.labelEn = labelEn
        self.kind = kind
    }
}

public struct ProfileSettingSectionSpec: Identifiable, Equatable, Sendable {
    public let id: String
    public let titleZh: String
    public let titleEn: String
    public let fields: [ProfileSettingFieldSpec]

    public init(id: String, titleZh: String, titleEn: String, fields: [ProfileSettingFieldSpec]) {
        self.id = id
        self.titleZh = titleZh
        self.titleEn = titleEn
        self.fields = fields
    }
}

public enum ProfileSettingsSchema {
    public static let reasoningChoices: [ProfileSettingChoice] = [
        ProfileSettingChoice("none", "关闭", "Off"),
        ProfileSettingChoice("minimal", "最低", "Minimal"),
        ProfileSettingChoice("low", "低", "Low"),
        ProfileSettingChoice("medium", "中", "Medium"),
        ProfileSettingChoice("high", "高", "High"),
        ProfileSettingChoice("xhigh", "很高", "XHigh"),
        ProfileSettingChoice("max", "最大", "Max"),
        ProfileSettingChoice("ultra", "超高", "Ultra")
    ]

    public static let sections: [ProfileSettingSectionSpec] = [
        ProfileSettingSectionSpec(
            id: "runtime",
            titleZh: "模型与运行",
            titleEn: "Model & Runtime",
            fields: [
                ProfileSettingFieldSpec(key: "agent.reasoning_effort", labelZh: "默认推理强度", labelEn: "Default Reasoning Effort", kind: .choice([ProfileSettingChoice("", "继承", "Inherit")] + reasoningChoices)),
                ProfileSettingFieldSpec(key: "agent.service_tier", labelZh: "响应速度", labelEn: "Service Tier", kind: .choice([
                    ProfileSettingChoice("", "继承", "Inherit"),
                    ProfileSettingChoice("normal", "标准", "Normal"),
                    ProfileSettingChoice("fast", "快速", "Fast"),
                    ProfileSettingChoice("auto", "自动", "Auto"),
                    ProfileSettingChoice("cold", "首轮快速", "Cold")
                ])),
                ProfileSettingFieldSpec(key: "agent.max_turns", labelZh: "每次请求最大迭代数", labelEn: "Max Turns per Request", kind: .number(min: 1, max: nil, whole: true, nullable: true)),
                ProfileSettingFieldSpec(key: "agent.api_max_retries", labelZh: "模型请求重试次数", labelEn: "API Max Retries", kind: .number(min: 0, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "agent.fast_auto_seconds", labelZh: "自动快速模式时长（秒）", labelEn: "Fast Auto Seconds", kind: .number(min: 0, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "agent.text_verbosity", labelZh: "回复详略", labelEn: "Text Verbosity", kind: .choice([
                    ProfileSettingChoice("", "默认", "Default"),
                    ProfileSettingChoice("low", "简洁", "Low"),
                    ProfileSettingChoice("medium", "适中", "Medium"),
                    ProfileSettingChoice("high", "详细", "High")
                ]))
            ]
        ),
        ProfileSettingSectionSpec(
            id: "terminal",
            titleZh: "终端与工作区",
            titleEn: "Terminal & Workspace",
            fields: [
                ProfileSettingFieldSpec(key: "terminal.cwd", labelZh: "网关默认工作目录", labelEn: "Default Working Directory", kind: .text),
                ProfileSettingFieldSpec(key: "terminal.backend", labelZh: "终端后端", labelEn: "Terminal Backend", kind: .choice([
                    ProfileSettingChoice("local", "本机", "Local"),
                    ProfileSettingChoice("docker", "Docker", "Docker"),
                    ProfileSettingChoice("singularity", "Singularity", "Singularity"),
                    ProfileSettingChoice("modal", "Modal", "Modal"),
                    ProfileSettingChoice("daytona", "Daytona", "Daytona"),
                    ProfileSettingChoice("ssh", "SSH", "SSH"),
                    ProfileSettingChoice("vercel_sandbox", "Vercel Sandbox", "Vercel Sandbox")
                ])),
                ProfileSettingFieldSpec(key: "terminal.timeout", labelZh: "终端超时（秒）", labelEn: "Terminal Timeout (s)", kind: .number(min: 1, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "terminal.persistent_shell", labelZh: "保留 Shell 状态", labelEn: "Persistent Shell", kind: .boolean),
                ProfileSettingFieldSpec(key: "file_read_max_chars", labelZh: "单次文件读取字符数上限", labelEn: "File Read Max Chars", kind: .number(min: 1, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "tool_output.max_bytes", labelZh: "工具输出字节数上限", labelEn: "Tool Output Max Bytes", kind: .number(min: 1, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "tool_output.max_lines", labelZh: "工具输出行数上限", labelEn: "Tool Output Max Lines", kind: .number(min: 1, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "tool_output.max_line_length", labelZh: "工具输出单行字符数上限", labelEn: "Tool Output Max Line Length", kind: .number(min: 1, max: nil, whole: true, nullable: false))
            ]
        ),
        ProfileSettingSectionSpec(
            id: "containers",
            titleZh: "终端镜像与容器",
            titleEn: "Terminal Images & Containers",
            fields: [
                ProfileSettingFieldSpec(key: "terminal.docker_image", labelZh: "Docker 镜像", labelEn: "Docker Image", kind: .text),
                ProfileSettingFieldSpec(key: "terminal.singularity_image", labelZh: "Singularity 镜像", labelEn: "Singularity Image", kind: .text),
                ProfileSettingFieldSpec(key: "terminal.modal_image", labelZh: "Modal 镜像", labelEn: "Modal Image", kind: .text),
                ProfileSettingFieldSpec(key: "terminal.daytona_image", labelZh: "Daytona 镜像", labelEn: "Daytona Image", kind: .text),
                ProfileSettingFieldSpec(key: "terminal.vercel_image", labelZh: "Vercel Sandbox 镜像", labelEn: "Vercel Sandbox Image", kind: .text),
                ProfileSettingFieldSpec(key: "terminal.vercel_runtime", labelZh: "Vercel Sandbox 运行时（旧版）", labelEn: "Vercel Sandbox Runtime (Legacy)", kind: .choice([
                    ProfileSettingChoice("", "使用镜像（默认）", "Use Image (Default)"),
                    ProfileSettingChoice("node24", "Node 24", "Node 24"),
                    ProfileSettingChoice("node22", "Node 22", "Node 22"),
                    ProfileSettingChoice("python3.13", "Python 3.13", "Python 3.13")
                ])),
                ProfileSettingFieldSpec(key: "terminal.container_cpu", labelZh: "容器 CPU 核数（0 为不限）", labelEn: "Container CPU (0 = unlimited)", kind: .number(min: 0, max: nil, whole: false, nullable: false)),
                ProfileSettingFieldSpec(key: "terminal.container_memory", labelZh: "容器内存（MB，0 为不限）", labelEn: "Container Memory (MB, 0 = unlimited)", kind: .number(min: 0, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "terminal.container_disk", labelZh: "容器磁盘（MB）", labelEn: "Container Disk (MB)", kind: .number(min: 0, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "terminal.container_persistent", labelZh: "保留容器文件", labelEn: "Keep Container Files", kind: .boolean),
                ProfileSettingFieldSpec(key: "terminal.lifetime_seconds", labelZh: "终端闲置回收时间（秒）", labelEn: "Terminal Idle Lifetime (s)", kind: .number(min: 0, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "terminal.docker_volumes", labelZh: "Docker 挂载（每行一条）", labelEn: "Docker Volumes (one per line)", kind: .stringList(placeholder: "/host/project:/workspace/project:ro"))
            ]
        ),
        ProfileSettingSectionSpec(
            id: "memory",
            titleZh: "记忆与上下文",
            titleEn: "Memory & Context",
            fields: [
                ProfileSettingFieldSpec(key: "memory.memory_enabled", labelZh: "长期记忆（MEMORY.md）", labelEn: "Long-term Memory (MEMORY.md)", kind: .boolean),
                ProfileSettingFieldSpec(key: "memory.user_profile_enabled", labelZh: "用户记忆（USER.md）", labelEn: "User Profile Memory (USER.md)", kind: .boolean),
                ProfileSettingFieldSpec(key: "memory.memory_char_limit", labelZh: "长期记忆字符上限", labelEn: "Memory Char Limit", kind: .number(min: 0, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "memory.user_char_limit", labelZh: "用户记忆字符上限", labelEn: "User Profile Char Limit", kind: .number(min: 0, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "compression.enabled", labelZh: "自动压缩上下文", labelEn: "Auto Context Compression", kind: .boolean),
                ProfileSettingFieldSpec(key: "compression.threshold", labelZh: "压缩阈值（0–1）", labelEn: "Compression Threshold (0–1)", kind: .number(min: 0, max: 1, whole: false, nullable: false)),
                ProfileSettingFieldSpec(key: "compression.target_ratio", labelZh: "压缩目标比例（0–1）", labelEn: "Compression Target Ratio (0–1)", kind: .number(min: 0, max: 1, whole: false, nullable: false)),
                ProfileSettingFieldSpec(key: "compression.protect_last_n", labelZh: "压缩时保留的最近消息数", labelEn: "Protect Last N Messages", kind: .number(min: 0, max: nil, whole: true, nullable: false))
            ]
        ),
        ProfileSettingSectionSpec(
            id: "chat",
            titleZh: "聊天",
            titleEn: "Chat",
            fields: [
                ProfileSettingFieldSpec(key: "display.personality", labelZh: "网关默认人格", labelEn: "Default Personality", kind: .text),
                ProfileSettingFieldSpec(key: "agent.image_input_mode", labelZh: "图像输入模式", labelEn: "Image Input Mode", kind: .choice([
                    ProfileSettingChoice("auto", "自动", "Auto"),
                    ProfileSettingChoice("native", "原生图像", "Native"),
                    ProfileSettingChoice("text", "转换为文本", "Text")
                ])),
                ProfileSettingFieldSpec(key: "display.show_reasoning", labelZh: "其他 Hermes 界面显示思考过程", labelEn: "Show Reasoning in Other UIs", kind: .boolean),
                ProfileSettingFieldSpec(key: "sessions.show_subagents", labelZh: "在会话列表显示子代理", labelEn: "Show Subagents in Session List", kind: .boolean),
                ProfileSettingFieldSpec(key: "timezone", labelZh: "网关时区", labelEn: "Gateway Timezone", kind: .text)
            ]
        ),
        ProfileSettingSectionSpec(
            id: "security",
            titleZh: "安全与审批",
            titleEn: "Security & Approvals",
            fields: [
                ProfileSettingFieldSpec(key: "approvals.mode", labelZh: "危险命令审批", labelEn: "Dangerous Command Approval", kind: .choice([
                    ProfileSettingChoice("manual", "Manual", "Manual"),
                    ProfileSettingChoice("smart", "Smart", "Smart"),
                    ProfileSettingChoice("off", "YOLO", "YOLO")
                ])),
                ProfileSettingFieldSpec(key: "approvals.timeout", labelZh: "审批超时（秒）", labelEn: "Approval Timeout (s)", kind: .number(min: 1, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "approvals.mcp_reload_confirm", labelZh: "重新加载 MCP 时请求确认", labelEn: "Confirm MCP Reload", kind: .boolean),
                ProfileSettingFieldSpec(key: "command_allowlist", labelZh: "永久放行命令白名单（每行一条）", labelEn: "Permanent Command Allowlist (one per line)", kind: .stringList(placeholder: "docker restart *")),
                ProfileSettingFieldSpec(key: "security.redact_secrets", labelZh: "输出与日志自动脱敏凭据", labelEn: "Auto-redact Secrets in Output & Logs", kind: .boolean),
                ProfileSettingFieldSpec(key: "security.allow_private_urls", labelZh: "允许访问私网地址", labelEn: "Allow Private Network URLs", kind: .boolean),
                ProfileSettingFieldSpec(key: "checkpoints.enabled", labelZh: "文件修改前创建检查点", labelEn: "Create File Checkpoints Before Edits", kind: .boolean),
                ProfileSettingFieldSpec(key: "checkpoints.max_snapshots", labelZh: "每个工作目录的检查点数量上限", labelEn: "Max Snapshots per Directory", kind: .number(min: 1, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "checkpoints.max_total_size_mb", labelZh: "检查点存储上限（MB，0 为不限）", labelEn: "Max Checkpoint Storage (MB, 0 = unlimited)", kind: .number(min: 0, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "checkpoints.retention_days", labelZh: "检查点保留天数", labelEn: "Checkpoint Retention Days", kind: .number(min: 0, max: nil, whole: true, nullable: false))
            ]
        ),
        ProfileSettingSectionSpec(
            id: "browser",
            titleZh: "网页与浏览器",
            titleEn: "Web & Browser",
            fields: [
                ProfileSettingFieldSpec(key: "web.extract_char_limit", labelZh: "单页提取字符数上限", labelEn: "Web Extract Char Limit", kind: .number(min: 1, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "web.cache_enabled", labelZh: "缓存网页搜索和提取结果", labelEn: "Cache Web Search & Extract", kind: .boolean),
                ProfileSettingFieldSpec(key: "web.cache_ttl_minutes", labelZh: "网页缓存有效期（分钟）", labelEn: "Web Cache TTL (min)", kind: .number(min: 0, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "browser.inactivity_timeout", labelZh: "浏览器空闲超时（秒）", labelEn: "Browser Inactivity Timeout (s)", kind: .number(min: 1, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "browser.command_timeout", labelZh: "浏览器命令超时（秒）", labelEn: "Browser Command Timeout (s)", kind: .number(min: 1, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "browser.engine", labelZh: "网关浏览器引擎", labelEn: "Browser Engine", kind: .choice([
                    ProfileSettingChoice("auto", "自动", "Auto"),
                    ProfileSettingChoice("lightpanda", "Lightpanda", "Lightpanda")
                ]))
            ]
        ),
        ProfileSettingSectionSpec(
            id: "voice",
            titleZh: "语音",
            titleEn: "Voice",
            fields: [
                ProfileSettingFieldSpec(key: "stt.enabled", labelZh: "语音转文字", labelEn: "Speech to Text", kind: .boolean),
                ProfileSettingFieldSpec(key: "stt.provider", labelZh: "转录供应商", labelEn: "STT Provider", kind: .choice([
                    ProfileSettingChoice("", "自动选择", "Auto"),
                    ProfileSettingChoice("local", "本机", "Local"),
                    ProfileSettingChoice("groq", "Groq", "Groq"),
                    ProfileSettingChoice("openai", "OpenAI", "OpenAI"),
                    ProfileSettingChoice("mistral", "Mistral", "Mistral"),
                    ProfileSettingChoice("xai", "xAI", "xAI"),
                    ProfileSettingChoice("elevenlabs", "ElevenLabs", "ElevenLabs"),
                    ProfileSettingChoice("deepinfra", "DeepInfra", "DeepInfra")
                ])),
                ProfileSettingFieldSpec(key: "stt.language", labelZh: "转录语言代码", labelEn: "STT Language Code", kind: .text),
                ProfileSettingFieldSpec(key: "stt.echo_transcripts", labelZh: "在消息中附带转录文本", labelEn: "Echo Transcripts in Messages", kind: .boolean),
                ProfileSettingFieldSpec(key: "stt.streaming", labelZh: "实时转录", labelEn: "Streaming Transcription", kind: .boolean),
                ProfileSettingFieldSpec(key: "tts.provider", labelZh: "语音合成供应商", labelEn: "TTS Provider", kind: .choice([
                    ProfileSettingChoice("edge", "Microsoft Edge", "Microsoft Edge"),
                    ProfileSettingChoice("openai", "OpenAI", "OpenAI"),
                    ProfileSettingChoice("elevenlabs", "ElevenLabs", "ElevenLabs"),
                    ProfileSettingChoice("gemini", "Gemini", "Gemini"),
                    ProfileSettingChoice("xai", "xAI", "xAI"),
                    ProfileSettingChoice("minimax", "MiniMax", "MiniMax"),
                    ProfileSettingChoice("mistral", "Mistral", "Mistral"),
                    ProfileSettingChoice("kittentts", "KittenTTS", "KittenTTS"),
                    ProfileSettingChoice("neutts", "NeuTTS", "NeuTTS"),
                    ProfileSettingChoice("piper", "Piper", "Piper"),
                    ProfileSettingChoice("deepinfra", "DeepInfra", "DeepInfra")
                ])),
                ProfileSettingFieldSpec(key: "tts.edge.voice", labelZh: "Edge 音色", labelEn: "Edge Voice", kind: .text),
                ProfileSettingFieldSpec(key: "tts.openai.voice", labelZh: "OpenAI 音色", labelEn: "OpenAI Voice", kind: .text),
                ProfileSettingFieldSpec(key: "tts.openai.model", labelZh: "OpenAI 语音模型", labelEn: "OpenAI TTS Model", kind: .text),
                ProfileSettingFieldSpec(key: "tts.elevenlabs.voice_id", labelZh: "ElevenLabs 音色 ID", labelEn: "ElevenLabs Voice ID", kind: .text),
                ProfileSettingFieldSpec(key: "tts.xai.voice_id", labelZh: "xAI 音色 ID", labelEn: "xAI Voice ID", kind: .text),
                ProfileSettingFieldSpec(key: "tts.gemini.voice", labelZh: "Gemini 音色", labelEn: "Gemini Voice", kind: .text),
                ProfileSettingFieldSpec(key: "voice.auto_tts", labelZh: "自动语音回复", labelEn: "Auto Voice Reply", kind: .boolean),
                ProfileSettingFieldSpec(key: "voice.max_recording_seconds", labelZh: "录音时长上限（秒）", labelEn: "Max Recording Seconds", kind: .number(min: 1, max: nil, whole: true, nullable: false))
            ]
        ),
        ProfileSettingSectionSpec(
            id: "delegation",
            titleZh: "子代理委派",
            titleEn: "Subagent Delegation",
            fields: [
                ProfileSettingFieldSpec(key: "delegation.provider", labelZh: "子代理供应商（留空继承）", labelEn: "Delegation Provider (empty = inherit)", kind: .text),
                ProfileSettingFieldSpec(key: "delegation.model", labelZh: "子代理模型（留空继承）", labelEn: "Delegation Model (empty = inherit)", kind: .text),
                ProfileSettingFieldSpec(key: "delegation.reasoning_effort", labelZh: "子代理推理强度", labelEn: "Delegation Reasoning Effort", kind: .choice([ProfileSettingChoice("", "继承", "Inherit")] + reasoningChoices)),
                ProfileSettingFieldSpec(key: "delegation.max_iterations", labelZh: "子代理最大迭代数", labelEn: "Delegation Max Iterations", kind: .number(min: 1, max: nil, whole: true, nullable: true)),
                ProfileSettingFieldSpec(key: "delegation.max_concurrent_children", labelZh: "最大并发子代理数", labelEn: "Max Concurrent Children", kind: .number(min: 1, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "delegation.child_timeout_seconds", labelZh: "子代理无进展超时（秒，0 为不限）", labelEn: "Child Timeout (s, 0 = unlimited)", kind: .number(min: 0, max: nil, whole: true, nullable: false)),
                ProfileSettingFieldSpec(key: "delegation.inherit_mcp_toolsets", labelZh: "子代理继承 MCP 工具集", labelEn: "Inherit MCP Toolsets", kind: .boolean)
            ]
        )
    ]

    public static let fieldsByKey: [String: ProfileSettingFieldSpec] = {
        var map: [String: ProfileSettingFieldSpec] = [:]
        for section in sections {
            for field in section.fields {
                map[field.key] = field
            }
        }
        return map
    }()
}

public enum ProfileSettingsCodec {
    private static let reasoningKey = "display.show_reasoning"
    private static let cliReasoningKey = "display.platforms.cli.show_reasoning"

    private static func readPath(_ config: [String: Any], _ path: String) -> (exists: Bool, value: Any?) {
        let parts = path.split(separator: ".").map(String.init)
        var current: Any = config
        for (idx, part) in parts.enumerated() {
            guard let dict = current as? [String: Any], dict.keys.contains(part) else {
                return (false, nil)
            }
            let next = dict[part]
            if idx == parts.count - 1 {
                return (true, next)
            }
            guard let nextObj = next else {
                return (false, nil)
            }
            current = nextObj
        }
        return (false, nil)
    }

    private static func isBoolean(_ value: Any?) -> Bool? {
        guard let num = value as? NSNumber else { return nil }
        if CFGetTypeID(num) == CFBooleanGetTypeID() {
            return num.boolValue
        }
        return nil
    }

    private static func isNumber(_ value: Any?) -> Double? {
        guard let num = value as? NSNumber else { return nil }
        if CFGetTypeID(num) == CFBooleanGetTypeID() { return nil }
        let d = num.doubleValue
        return d.isFinite ? d : nil
    }

    /// Mirrors `profileSettingsFrom` in `src/main/hermes/hermesProfileSettings.ts`.
    public static func extract(from config: [String: Any]) -> [String: ProfileSettingValue] {
        var settings: [String: ProfileSettingValue] = [:]
        let vercelRuntime = (readPath(config, "terminal.vercel_runtime").value as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        for section in ProfileSettingsSchema.sections {
            for field in section.fields {
                if field.key == "terminal.vercel_image" && !vercelRuntime.isEmpty {
                    continue
                }
                let lookup: (exists: Bool, value: Any?)
                if field.key == reasoningKey {
                    let cli = readPath(config, cliReasoningKey)
                    if cli.exists && !(cli.value is NSNull) {
                        lookup = cli
                    } else {
                        lookup = readPath(config, reasoningKey)
                    }
                } else {
                    lookup = readPath(config, field.key)
                }
                let rawValue = lookup.value
                let isNull = rawValue == nil || rawValue is NSNull

                switch field.kind {
                case .boolean:
                    if let b = isBoolean(rawValue) {
                        settings[field.key] = .bool(b)
                    }
                case .text:
                    if let s = rawValue as? String {
                        settings[field.key] = .text(s)
                    }
                case .stringList:
                    if let arr = rawValue as? [Any] {
                        var items: [String] = []
                        var valid = true
                        for elem in arr {
                            guard let s = elem as? String,
                                  !s.contains("\r"), !s.contains("\n"), !s.contains("\u{0}") else {
                                valid = false
                                break
                            }
                            items.append(s)
                        }
                        if valid {
                            settings[field.key] = .text(items.joined(separator: "\n"))
                        }
                    }
                case .choice(let choices):
                    if let s = rawValue as? String {
                        settings[field.key] = .text(s)
                    } else if lookup.exists && isNull && choices.contains(where: { $0.value == "" }) {
                        settings[field.key] = .text("")
                    }
                case .number(_, _, _, let nullable):
                    if let n = isNumber(rawValue) {
                        settings[field.key] = .number(n)
                    } else if lookup.exists && nullable && isNull {
                        settings[field.key] = .number(nil)
                    }
                }

                if field.key == "agent.reasoning_effort" || field.key == "delegation.reasoning_effort" {
                    if isBoolean(rawValue) == false {
                        settings[field.key] = .text("none")
                    }
                    if field.key == "agent.reasoning_effort" && isNull && config.keys.contains("agent") {
                        settings[field.key] = .text("")
                    }
                }
                if field.key == "stt.provider" && isNull && config.keys.contains("stt") {
                    settings[field.key] = .text("")
                }
                if field.key == "agent.max_turns" {
                    if let n = isNumber(rawValue), n == 0 || n == -1 {
                        settings[field.key] = .number(nil)
                    } else if let s = rawValue as? String, ["none", "unlimited", "inf"].contains(s.lowercased()) {
                        settings[field.key] = .number(nil)
                    }
                }
            }
        }
        return settings
    }

    /// Mirrors `makeProfileSettingsPatch` in `src/main/hermes/hermesProfileSettings.ts`.
    public static func makePatch(
        before: [String: ProfileSettingValue],
        changes: [String: ProfileSettingValue],
        live: [String: ProfileSettingValue]
    ) throws -> [String: Any] {
        var patch: [String: Any] = [:]

        func writeNested(_ path: String, value: Any) {
            let parts = path.split(separator: ".").map(String.init)
            guard !parts.isEmpty else { return }
            func insert(_ dict: inout [String: Any], index: Int) {
                let key = parts[index]
                if index == parts.count - 1 {
                    dict[key] = value
                    return
                }
                var sub = dict[key] as? [String: Any] ?? [:]
                insert(&sub, index: index + 1)
                dict[key] = sub
            }
            insert(&patch, index: 0)
        }

        for (key, value) in changes {
            guard let field = ProfileSettingsSchema.fieldsByKey[key], let liveVal = live[key] else {
                throw HermesError(message: "网关未公开此设置", statusCode: 400)
            }
            if value == liveVal { continue }
            if before[key] != liveVal {
                throw HermesError(message: "此设置已在另一处更新，请刷新后再保存", statusCode: 409)
            }
            switch field.kind {
            case .boolean:
                guard case .bool(let b) = value else {
                    throw HermesError(message: "\(field.labelZh)的值无效", statusCode: 400)
                }
                writeNested(key, value: b)
                if key == reasoningKey {
                    writeNested(cliReasoningKey, value: b)
                }
            case .text:
                guard case .text(let s) = value,
                      s.count <= 4096,
                      !s.contains("\r"), !s.contains("\n"), !s.contains("\u{0}") else {
                    throw HermesError(message: "\(field.labelZh)的值无效", statusCode: 400)
                }
                writeNested(key, value: s)
            case .stringList:
                guard case .text(let raw) = value, raw.count <= 32_768, !raw.contains("\u{0}") else {
                    throw HermesError(message: "\(field.labelZh)的值无效", statusCode: 400)
                }
                let entries = raw
                    .replacingOccurrences(of: "\r\n", with: "\n")
                    .replacingOccurrences(of: "\r", with: "\n")
                    .split(separator: "\n", omittingEmptySubsequences: false)
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                let normalized = entries.joined(separator: "\n")
                if case .text(let liveStr) = liveVal, normalized == liveStr {
                    continue
                }
                writeNested(key, value: entries)
            case .choice(let choices):
                guard case .text(let s) = value, choices.contains(where: { $0.value == s }) else {
                    throw HermesError(message: "\(field.labelZh)的值无效", statusCode: 400)
                }
                writeNested(key, value: s)
            case .number(let minVal, let maxVal, let whole, let nullable):
                guard case .number(let opt) = value else {
                    throw HermesError(message: "\(field.labelZh)的值无效", statusCode: 400)
                }
                if let n = opt {
                    guard n.isFinite, n >= minVal, (maxVal == nil || n <= maxVal!) else {
                        throw HermesError(message: "\(field.labelZh)的值无效", statusCode: 400)
                    }
                    if whole {
                        guard n.rounded(.towardZero) == n else {
                            throw HermesError(message: "\(field.labelZh)的值无效", statusCode: 400)
                        }
                        writeNested(key, value: Int(n))
                    } else {
                        writeNested(key, value: n)
                    }
                } else {
                    guard nullable else {
                        throw HermesError(message: "\(field.labelZh)的值无效", statusCode: 400)
                    }
                    writeNested(key, value: NSNull())
                }
            }
        }
        return patch
    }
}
