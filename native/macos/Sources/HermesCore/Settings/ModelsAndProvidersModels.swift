import Foundation

// MARK: - Reasoning Effort & Model Catalog

public enum ReasoningEffort: String, CaseIterable, Codable, Sendable, Identifiable {
    case none
    case minimal
    case low
    case medium
    case high
    case xhigh
    case max

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .none: return "Off"
        case .minimal: return "Minimal"
        case .low: return "Low"
        case .medium: return "Medium"
        case .high: return "High"
        case .xhigh: return "X-High"
        case .max: return "Max"
        }
    }

    public static func parse(_ raw: Any?) -> ReasoningEffort? {
        if let dict = raw as? [String: Any] {
            if let enabled = dict["enabled"] as? Bool, !enabled {
                return ReasoningEffort.none
            }
            if let effort = dict["effort"] {
                return parse(effort)
            }
            return nil
        }
        if let flag = raw as? Bool {
            return flag ? nil : ReasoningEffort.none
        }
        guard let str = raw as? String else { return nil }
        let normalized = str.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalized == "false" || normalized == "disabled" || normalized == "off" {
            return ReasoningEffort.none
        }
        return ReasoningEffort(rawValue: normalized)
    }
}

public struct ModelOption: Codable, Equatable, Hashable, Sendable, Identifiable {
    public var id: String { "\(provider)::\(model)" }
    public let model: String
    public let provider: String
    public let providerName: String

    public init(model: String, provider: String, providerName: String) {
        self.model = model
        self.provider = provider
        self.providerName = providerName
    }
}

public struct ModelCatalog: Codable, Equatable, Sendable {
    public let profileModel: String?
    public let profileProvider: String?
    public let options: [ModelOption]

    public init(profileModel: String? = nil, profileProvider: String? = nil, options: [ModelOption] = []) {
        self.profileModel = profileModel
        self.profileProvider = profileProvider
        self.options = options
    }
}

public struct SessionModelState: Codable, Equatable, Sendable {
    public var model: String
    public var provider: String
    public var reasoningEffort: ReasoningEffort?

    public init(model: String, provider: String = "", reasoningEffort: ReasoningEffort? = nil) {
        self.model = model
        self.provider = provider
        self.reasoningEffort = reasoningEffort
    }
}

public struct ModelSaveResult: Codable, Equatable, Sendable {
    public let applied: Bool
    public let warning: String?
    public let provider: String?
    public let model: String?

    public init(applied: Bool, warning: String? = nil, provider: String? = nil, model: String? = nil) {
        self.applied = applied
        self.warning = warning
        self.provider = provider
        self.model = model
    }
}

public struct AuxiliaryModelEntry: Codable, Equatable, Sendable, Identifiable {
    public var id: String { task }
    public let task: String
    public let label: String?
    public var provider: String
    public var model: String
    public var reasoningEffort: String?
    public let baseUrl: String?
    public let localEndpoint: Bool?
    public let hint: String?
    public let plugin: String?
    public let inheritFrom: String?

    public init(
        task: String,
        label: String? = nil,
        provider: String,
        model: String,
        reasoningEffort: String? = nil,
        baseUrl: String? = nil,
        localEndpoint: Bool? = nil,
        hint: String? = nil,
        plugin: String? = nil,
        inheritFrom: String? = nil
    ) {
        self.task = task
        self.label = label
        self.provider = provider
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.baseUrl = baseUrl
        self.localEndpoint = localEndpoint
        self.hint = hint
        self.plugin = plugin
        self.inheritFrom = inheritFrom
    }
}

public struct FallbackProviderEntry: Codable, Equatable, Hashable, Sendable, Identifiable {
    public var id: String { "\(provider)/\(model)" }
    public var provider: String
    public var model: String

    public init(provider: String, model: String) {
        self.provider = provider
        self.model = model
    }
}

// MARK: - Model Aliases

public enum ModelAliasSource: String, Codable, Equatable, Sendable {
    case modelAliases = "model_aliases"
    case modelDotAliases = "model.aliases"
}

public struct ModelAliasItem: Codable, Equatable, Sendable, Identifiable {
    public var id: String { "\(source.rawValue)::\(alias)" }
    public let alias: String
    public let source: ModelAliasSource
    public let model: String
    public let provider: String?
    public let baseUrl: String?
    public let hasApiKey: Bool
    public let keyEnv: String?

    public init(
        alias: String,
        source: ModelAliasSource = .modelAliases,
        model: String,
        provider: String? = nil,
        baseUrl: String? = nil,
        hasApiKey: Bool = false,
        keyEnv: String? = nil
    ) {
        self.alias = alias
        self.source = source
        self.model = model
        self.provider = provider
        self.baseUrl = baseUrl
        self.hasApiKey = hasApiKey
        self.keyEnv = keyEnv
    }
}

public struct ModelAliasDraft: Equatable, Sendable {
    public var alias: String
    public var previousAlias: String?
    public var source: ModelAliasSource?
    public var model: String
    public var provider: String?
    public var baseUrl: String?
    public var apiKey: String?
    public var keyEnv: String?
    public var clearApiKey: Bool

    public init(
        alias: String,
        previousAlias: String? = nil,
        source: ModelAliasSource? = nil,
        model: String,
        provider: String? = nil,
        baseUrl: String? = nil,
        apiKey: String? = nil,
        keyEnv: String? = nil,
        clearApiKey: Bool = false
    ) {
        self.alias = alias
        self.previousAlias = previousAlias
        self.source = source
        self.model = model
        self.provider = provider
        self.baseUrl = baseUrl
        self.apiKey = apiKey
        self.keyEnv = keyEnv
        self.clearApiKey = clearApiKey
    }
}

// MARK: - Provider Env, Credential Pools, Custom Endpoints, OAuth & Quota

public struct ProviderEnvKeyItem: Codable, Equatable, Sendable, Identifiable {
    public var id: String { key }
    public let key: String
    public let label: String?
    public let provider: String?
    public let providerLabel: String?
    public let description: String?
    public let category: String?
    /// Server-side masked preview ONLY — never stores or returns raw secrets.
    public let redactedValue: String?
    public let channelManaged: Bool?
    public let custom: Bool?
    public let configured: Bool

    public init(
        key: String,
        label: String? = nil,
        provider: String? = nil,
        providerLabel: String? = nil,
        description: String? = nil,
        category: String? = nil,
        redactedValue: String? = nil,
        channelManaged: Bool? = nil,
        custom: Bool? = nil,
        configured: Bool
    ) {
        self.key = key
        self.label = label
        self.provider = provider
        self.providerLabel = providerLabel
        self.description = description
        self.category = category
        self.redactedValue = redactedValue
        self.channelManaged = channelManaged
        self.custom = custom
        self.configured = configured
    }
}

public struct ProviderValidateResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let reachable: Bool
    public let message: String
    public let models: [String]
    public let resolvedBaseUrl: String?

    public init(ok: Bool, reachable: Bool, message: String, models: [String] = [], resolvedBaseUrl: String? = nil) {
        self.ok = ok
        self.reachable = reachable
        self.message = message
        self.models = models
        self.resolvedBaseUrl = resolvedBaseUrl
    }
}

public struct CredentialPoolEntry: Codable, Equatable, Sendable, Identifiable {
    public let index: Int
    public let id: String
    public let label: String
    public let authType: String
    public let requestCount: Int?

    public init(index: Int, id: String, label: String, authType: String, requestCount: Int? = nil) {
        self.index = index
        self.id = id
        self.label = label
        self.authType = authType
        self.requestCount = requestCount
    }
}

public struct CredentialPool: Codable, Equatable, Sendable, Identifiable {
    public var id: String { provider }
    public let provider: String
    public let entries: [CredentialPoolEntry]

    public init(provider: String, entries: [CredentialPoolEntry]) {
        self.provider = provider
        self.entries = entries
    }
}

public struct CustomEndpointItem: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let baseUrl: String
    public let model: String
    public let models: [String]?
    public let apiMode: String?
    public let contextLength: Int?
    public let discoverModels: Bool?
    public let active: Bool
    public let hasApiKey: Bool
    public let apiKeyPreview: String?
    public let source: String?

    public init(
        id: String,
        name: String,
        baseUrl: String,
        model: String,
        models: [String]? = nil,
        apiMode: String? = nil,
        contextLength: Int? = nil,
        discoverModels: Bool? = nil,
        active: Bool = false,
        hasApiKey: Bool = false,
        apiKeyPreview: String? = nil,
        source: String? = nil
    ) {
        self.id = id
        self.name = name
        self.baseUrl = baseUrl
        self.model = model
        self.models = models
        self.apiMode = apiMode
        self.contextLength = contextLength
        self.discoverModels = discoverModels
        self.active = active
        self.hasApiKey = hasApiKey
        self.apiKeyPreview = apiKeyPreview
        self.source = source
    }
}

public struct CustomEndpointDraft: Equatable, Sendable {
    public var id: String?
    public var name: String
    public var baseUrl: String
    public var model: String
    public var models: [String]?
    public var apiKey: String?
    public var clearApiKey: Bool
    public var apiMode: String?
    public var contextLength: Int?
    public var discoverModels: Bool?
    public var makeDefault: Bool

    public init(
        id: String? = nil,
        name: String,
        baseUrl: String,
        model: String,
        models: [String]? = nil,
        apiKey: String? = nil,
        clearApiKey: Bool = false,
        apiMode: String? = nil,
        contextLength: Int? = nil,
        discoverModels: Bool? = nil,
        makeDefault: Bool = false
    ) {
        self.id = id
        self.name = name
        self.baseUrl = baseUrl
        self.model = model
        self.models = models
        self.apiKey = apiKey
        self.clearApiKey = clearApiKey
        self.apiMode = apiMode
        self.contextLength = contextLength
        self.discoverModels = discoverModels
        self.makeDefault = makeDefault
    }
}

public struct CustomEndpointValidateResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let reachable: Bool
    public let message: String
    public let models: [String]
    public let transportChecked: String?
    public let resolvedBaseUrl: String?

    public init(
        ok: Bool,
        reachable: Bool,
        message: String,
        models: [String] = [],
        transportChecked: String? = nil,
        resolvedBaseUrl: String? = nil
    ) {
        self.ok = ok
        self.reachable = reachable
        self.message = message
        self.models = models
        self.transportChecked = transportChecked
        self.resolvedBaseUrl = resolvedBaseUrl
    }
}

public struct ProviderOAuthStatus: Codable, Equatable, Sendable {
    public let loggedIn: Bool
    public let sourceLabel: String?
    public let tokenPreview: String?
    public let expiresAt: String?
    public let accountTier: String?
    public let error: String?

    public init(
        loggedIn: Bool,
        sourceLabel: String? = nil,
        tokenPreview: String? = nil,
        expiresAt: String? = nil,
        accountTier: String? = nil,
        error: String? = nil
    ) {
        self.loggedIn = loggedIn
        self.sourceLabel = sourceLabel
        self.tokenPreview = tokenPreview
        self.expiresAt = expiresAt
        self.accountTier = accountTier
        self.error = error
    }
}

public struct ProviderOAuthItem: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let flow: String
    public let subtitle: String?
    public let cliCommand: String
    public let docsUrl: String
    public let disconnectable: Bool
    public let status: ProviderOAuthStatus

    public init(
        id: String,
        name: String,
        flow: String,
        subtitle: String? = nil,
        cliCommand: String = "",
        docsUrl: String = "",
        disconnectable: Bool = false,
        status: ProviderOAuthStatus
    ) {
        self.id = id
        self.name = name
        self.flow = flow
        self.subtitle = subtitle
        self.cliCommand = cliCommand
        self.docsUrl = docsUrl
        self.disconnectable = disconnectable
        self.status = status
    }
}

public struct ProviderOAuthStartResult: Codable, Equatable, Sendable {
    public let sessionId: String
    public let flow: String
    public let userCode: String?
    public let verificationUrl: String?
    public let authUrl: String?
    public let expiresIn: Int
    public let pollInterval: Int

    public init(
        sessionId: String,
        flow: String,
        userCode: String? = nil,
        verificationUrl: String? = nil,
        authUrl: String? = nil,
        expiresIn: Int = 300,
        pollInterval: Int = 5
    ) {
        self.sessionId = sessionId
        self.flow = flow
        self.userCode = userCode
        self.verificationUrl = verificationUrl
        self.authUrl = authUrl
        self.expiresIn = expiresIn
        self.pollInterval = pollInterval
    }
}

public struct ProviderOAuthPollResult: Codable, Equatable, Sendable {
    public let sessionId: String
    public let status: String
    public let errorMessage: String?
    public let accountEmail: String?
    public let model: String?

    public init(
        sessionId: String,
        status: String,
        errorMessage: String? = nil,
        accountEmail: String? = nil,
        model: String? = nil
    ) {
        self.sessionId = sessionId
        self.status = status
        self.errorMessage = errorMessage
        self.accountEmail = accountEmail
        self.model = model
    }
}

public struct ProviderOAuthSubmitResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let status: String
    public let message: String?
    public let accountEmail: String?

    public init(ok: Bool, status: String, message: String? = nil, accountEmail: String? = nil) {
        self.ok = ok
        self.status = status
        self.message = message
        self.accountEmail = accountEmail
    }
}

public struct ProviderQuotaWindow: Codable, Equatable, Sendable, Identifiable {
    public var id: String { label }
    public let label: String
    public let remainingPercent: Double
    public let reset: String?

    public init(label: String, remainingPercent: Double, reset: String? = nil) {
        self.label = label
        self.remainingPercent = remainingPercent
        self.reset = reset
    }
}

public struct ProviderQuota: Codable, Equatable, Sendable, Identifiable {
    public var id: String { provider }
    public let provider: String
    public let providerName: String?
    public let plan: String?
    public let windows: [ProviderQuotaWindow]
    public let notes: [String]

    public init(
        provider: String,
        providerName: String? = nil,
        plan: String? = nil,
        windows: [ProviderQuotaWindow] = [],
        notes: [String] = []
    ) {
        self.provider = provider
        self.providerName = providerName
        self.plan = plan
        self.windows = windows
        self.notes = notes
    }
}

public struct AccountQuotaOverview: Codable, Equatable, Sendable {
    public let profileProvider: String?
    public let providers: [ProviderQuota]
    public let providersFailed: Bool

    public init(profileProvider: String? = nil, providers: [ProviderQuota] = [], providersFailed: Bool = false) {
        self.profileProvider = profileProvider
        self.providers = providers
        self.providersFailed = providersFailed
    }
}

// MARK: - Validation & Quota Parsing

public enum ModelsValidation {
    public static func isModelToken(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 256, !value.hasPrefix("-") else { return false }
        for scalar in value.unicodeScalars {
            if CharacterSet.whitespacesAndNewlines.contains(scalar) { return false }
            if scalar.value <= 0x1F || scalar.value == 0x7F { return false }
            if (0x2012...0x2015).contains(scalar.value) { return false }
        }
        return true
    }

    public static func isSafeRecordKey(_ key: String) -> Bool {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 128 else { return false }
        let forbidden: Set<String> = ["__proto__", "constructor", "prototype"]
        return !forbidden.contains(trimmed)
    }

    public static func isValidEnvKey(_ key: String) -> Bool {
        key.range(of: #"^[A-Z0-9_]{1,128}$"#, options: .regularExpression) != nil
    }

    public static func isValidCustomEndpointId(_ id: String) -> Bool {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != ".", trimmed != ".." else { return false }
        return trimmed.range(of: #"^[a-zA-Z0-9._:-]{1,128}$"#, options: .regularExpression) != nil
    }

    public static func modelCommandArguments(model: String, provider: String?) throws -> String {
        guard isModelToken(model), model.lowercased() != "reset" else {
            throw HermesError(message: "模型 ID 无效")
        }
        if let provider, !provider.isEmpty {
            guard isModelToken(provider) else {
                throw HermesError(message: "供应商 ID 无效")
            }
            return "\(model) --provider \(provider) --session"
        }
        return "\(model) --session"
    }
}

public enum HermesQuotaParser {
    /// Mirrors `parseHermesCatalogQuota` in `src/main/hermes/hermesProviderQuota.ts`.
    public static func parseCatalogQuota(
        provider: String,
        providerName: String? = nil,
        usage: Any?
    ) -> ProviderQuota {
        guard let usageDict = usage as? [String: Any] else {
            return ProviderQuota(provider: provider, providerName: providerName)
        }
        if usageDict["accounts"] is [Any] {
            return ProviderQuota(
                provider: provider,
                providerName: providerName,
                notes: ["该供应商有多个账户，暂无统一的剩余额度。"]
            )
        }
        guard let rawWindows = usageDict["windows"] as? [Any] else {
            return ProviderQuota(provider: provider, providerName: providerName)
        }
        var windows: [ProviderQuotaWindow] = []
        for raw in rawWindows.prefix(40) {
            guard let row = raw as? [String: Any],
                  let rawLabel = row["label"] as? String else { continue }
            let label = String(rawLabel.trimmingCharacters(in: .whitespacesAndNewlines).prefix(120))
            guard !label.isEmpty else { continue }
            let used: Double?
            if let d = row["used_percent"] as? Double {
                used = d
            } else if let n = row["used_percent"] as? NSNumber {
                used = n.doubleValue
            } else {
                used = nil
            }
            guard let used, used.isFinite, used >= 0 else { continue }
            let remaining = max(0.0, 100.0 - used)
            var reset: String?
            if let rawReset = row["resets_at"] as? String,
               rawReset.count <= 40,
               rawReset.range(of: #"^\d{4}-\d{2}-\d{2}T"#, options: .regularExpression) != nil {
                reset = rawReset
            }
            windows.append(ProviderQuotaWindow(label: label, remainingPercent: remaining, reset: reset))
        }
        let notes = windows.isEmpty ? [] : ["来自网关的额度缓存"]
        return ProviderQuota(provider: provider, providerName: providerName, windows: windows, notes: notes)
    }
}

// MARK: - Comment-Preserving Raw YAML Model Alias Editor

/// Swift port of `upsertModelAliasInRawYaml` and `deleteModelAliasFromRawYaml` from
/// `src/main/hermes/hermesDashboardProviders.ts`, preserving YAML comments, blank lines,
/// unknown sibling keys, and preventing silent API-key exfiltration across base_url origin changes.
public enum ModelAliasYAMLHelper {
    private enum ManagedKey: String, CaseIterable {
        case model
        case provider
        case baseUrl = "base_url"
        case apiKey = "api_key"
        case keyEnv = "key_env"
    }

    private enum BodyItem {
        case managed(ManagedKey)
        case preserved([String])
    }

    private struct SectionInfo {
        let headerIndex: Int
        let headerIndent: Int
        let blockEnd: Int
        let rest: String
        let sectionKey: String
    }

    private struct EntryInfo {
        let start: Int
        let end: Int
        let indent: Int
        let propIndent: Int?
        let bodyItems: [BodyItem]
        let preservedApiKeyLine: String?
        let existingBaseUrl: String?
    }

    public static func deleteAlias(
        from rawYaml: String,
        aliasName: String,
        source: ModelAliasSource? = nil
    ) throws -> (yaml: String, removed: Bool) {
        let eol = rawYaml.contains("\r\n") ? "\r\n" : "\n"
        var lines = rawYaml.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        let targets: [ModelAliasSource] = source.map { [$0] } ?? [.modelAliases, .modelDotAliases]
        var removed = false
        for target in targets {
            let res = try removeAliasFromSection(&lines, source: target, aliasName: aliasName)
            if res.removed { removed = true }
        }
        return (lines.joined(separator: eol), removed)
    }

    public static func upsertAlias(
        in rawYaml: String,
        draft: ModelAliasDraft
    ) throws -> String {
        let alias = draft.alias.trimmingCharacters(in: .whitespacesAndNewlines)
        let model = draft.model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !alias.isEmpty, alias.count <= 64, alias.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              ModelsValidation.isSafeRecordKey(alias) else {
            throw HermesError(message: "请输入不含空白的有效别名（1-64 个字符）")
        }
        guard !model.isEmpty else {
            throw HermesError(message: "请输入别名对应的模型 ID")
        }
        if let keyEnv = draft.keyEnv?.trimmingCharacters(in: .whitespacesAndNewlines), !keyEnv.isEmpty {
            guard keyEnv.range(of: #"^[A-Za-z_][A-Za-z0-9_]*$"#, options: .regularExpression) != nil else {
                throw HermesError(message: "环境变量名仅支持字母、数字和下划线，且不能以数字开头")
            }
        }

        let eol = rawYaml.contains("\r\n") ? "\r\n" : "\n"
        let normalized = rawYaml.replacingOccurrences(of: "\r\n", with: "\n")
        var lines = normalized.isEmpty ? [] : normalized.components(separatedBy: "\n")

        var preservedApiKeyLine: String?
        var preservedBaseUrl: String?
        var inheritedBody: ([BodyItem], Int?)?

        let previousName = draft.previousAlias?.trimmingCharacters(in: .whitespacesAndNewlines)
        if draft.source == .modelDotAliases {
            let removed = try removeAliasFromSection(&lines, source: .modelDotAliases, aliasName: (previousName?.isEmpty == false ? previousName! : alias))
            if let keyLine = removed.preservedApiKeyLine {
                preservedApiKeyLine = keyLine
                preservedBaseUrl = removed.existingBaseUrl
            }
            if let items = removed.bodyItems, !items.isEmpty {
                inheritedBody = (items, removed.propIndent)
            }
        }
        if let previousName, !previousName.isEmpty, previousName != alias {
            let removed = try removeAliasFromSection(&lines, source: .modelAliases, aliasName: previousName)
            if let keyLine = removed.preservedApiKeyLine, preservedApiKeyLine == nil {
                preservedApiKeyLine = keyLine
                preservedBaseUrl = removed.existingBaseUrl
            }
            if let items = removed.bodyItems, !items.isEmpty {
                inheritedBody = (items, removed.propIndent)
            }
        }

        let section = findAliasSection(lines: lines, source: .modelAliases)
        var childIndent = 2
        var existingEntry: EntryInfo?
        if let section {
            let restTrimmed = stripInlineComment(section.rest).trimmingCharacters(in: .whitespaces)
            if !restTrimmed.isEmpty && restTrimmed != "{}" && restTrimmed != "null" && restTrimmed != "~" {
                throw HermesError(message: "暂不支持编辑行内流式格式的 model_aliases，请改用标准缩进 YAML")
            }
            if !restTrimmed.isEmpty {
                lines[section.headerIndex] = "model_aliases:"
            }
            existingEntry = findChildEntry(lines: lines, headerIndex: section.headerIndex, blockEnd: section.blockEnd, aliasName: alias)
            if let existing = existingEntry {
                childIndent = existing.indent
                if let keyLine = existing.preservedApiKeyLine, preservedApiKeyLine == nil {
                    preservedApiKeyLine = keyLine
                    preservedBaseUrl = existing.existingBaseUrl
                }
            } else {
                for i in (section.headerIndex + 1)..<section.blockEnd {
                    if !isCommentOrBlank(lines[i]) {
                        childIndent = lineIndent(lines[i])
                        break
                    }
                }
            }
        }

        let cleanApiKey = draft.clearApiKey ? "" : (draft.apiKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
        let cleanBaseUrl = draft.baseUrl?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if preservedApiKeyLine != nil && cleanApiKey.isEmpty && !draft.clearApiKey {
            let existingOrigin = normalizeUrlOrigin(preservedBaseUrl)
            let nextOrigin = normalizeUrlOrigin(cleanBaseUrl.isEmpty ? nil : cleanBaseUrl)
            if existingOrigin != nextOrigin {
                throw HermesError(message: "更改模型别名的 Base URL 需要重新输入 API Key 或明确勾选清除已保存的 API Key")
            }
        }

        let sourceBody: ([BodyItem], Int?)? = (existingEntry?.bodyItems.isEmpty == false)
            ? (existingEntry!.bodyItems, existingEntry!.propIndent)
            : inheritedBody
        let propIndent: Int
        if let existingProp = existingEntry?.propIndent, existingProp > childIndent {
            propIndent = existingProp
        } else {
            propIndent = childIndent + 2
        }
        let keyPad = String(repeating: " ", count: childIndent)
        let propPad = String(repeating: " ", count: propIndent)

        let cleanProvider = draft.provider?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let cleanKeyEnv = draft.keyEnv?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        var desired: [ManagedKey: String] = [
            .model: "\(propPad)model: \(formatScalar(model))"
        ]
        if !cleanProvider.isEmpty {
            desired[.provider] = "\(propPad)provider: \(formatScalar(cleanProvider))"
        }
        if !cleanBaseUrl.isEmpty {
            desired[.baseUrl] = "\(propPad)base_url: \(formatScalar(cleanBaseUrl))"
        }
        if !cleanApiKey.isEmpty {
            desired[.apiKey] = "\(propPad)api_key: \(formatScalar(cleanApiKey))"
        } else if !draft.clearApiKey, let preservedApiKeyLine {
            desired[.apiKey] = "\(propPad)\(preservedApiKeyLine)"
        }
        if !cleanKeyEnv.isEmpty {
            desired[.keyEnv] = "\(propPad)key_env: \(formatScalar(cleanKeyEnv))"
        }

        var bodyLines: [String] = []
        if let (items, oldPropIndent) = sourceBody, !items.isEmpty {
            var written = Set<ManagedKey>()
            var lastManagedPos = -1
            for item in items {
                switch item {
                case .preserved(let raw):
                    bodyLines.append(contentsOf: reindent(raw, from: oldPropIndent, to: propIndent))
                case .managed(let key):
                    if written.contains(key) { continue }
                    written.insert(key)
                    if let line = desired[key] {
                        bodyLines.append(line)
                        lastManagedPos = bodyLines.count
                    }
                }
            }
            var extra: [String] = []
            for key in ManagedKey.allCases where !written.contains(key) {
                if let line = desired[key] { extra.append(line) }
            }
            if !extra.isEmpty {
                let insertAt = lastManagedPos >= 0 ? lastManagedPos : 0
                bodyLines.insert(contentsOf: extra, at: insertAt)
            }
        } else {
            for key in ManagedKey.allCases {
                if let line = desired[key] { bodyLines.append(line) }
            }
        }

        let entryLines = ["\(keyPad)\(formatKey(alias)):"] + bodyLines
        if let existing = existingEntry {
            lines.replaceSubrange(existing.start..<existing.end, with: entryLines)
        } else if let section {
            lines.insert(contentsOf: entryLines, at: section.blockEnd)
        } else {
            while lines.last == "" { lines.removeLast() }
            if !lines.isEmpty { lines.append("") }
            lines.append("model_aliases:")
            lines.append(contentsOf: entryLines)
            lines.append("")
        }
        return lines.joined(separator: eol)
    }

    // MARK: Internal YAML Helpers

    private static func isCommentOrBlank(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        return trimmed.isEmpty || trimmed.hasPrefix("#")
    }

    private static func lineIndent(_ line: String) -> Int {
        var count = 0
        for ch in line {
            if ch == " " { count += 1 } else { break }
        }
        return count
    }

    private static func stripInlineComment(_ rest: String) -> String {
        if let hash = rest.firstIndex(of: "#") {
            return String(rest[..<hash])
        }
        return rest
    }

    private static func parseMappingKey(_ line: String, expectedIndent: Int) -> (key: String, rest: String)? {
        guard !isCommentOrBlank(line), lineIndent(line) == expectedIndent else { return nil }
        let body = String(line.dropFirst(expectedIndent))
        if body.hasPrefix("-") { return nil }
        if body.hasPrefix("\""), let endQuote = findClosingDoubleQuote(body) {
            let after = String(body[body.index(after: endQuote)...])
            let trimmedAfter = after.drop(while: { $0 == " " || $0 == "\t" })
            guard trimmedAfter.hasPrefix(":") else { return nil }
            let rawQuoted = String(body[...endQuote])
            if let data = rawQuoted.data(using: .utf8),
               let unescaped = try? JSONDecoder().decode(String.self, from: data) {
                return (unescaped, String(trimmedAfter.dropFirst()))
            }
            return nil
        }
        if body.hasPrefix("'"), let colonIdx = body.firstIndex(of: ":") {
            let prefix = String(body[..<colonIdx]).trimmingCharacters(in: .whitespaces)
            if prefix.count >= 2, prefix.hasPrefix("'"), prefix.hasSuffix("'") {
                let inner = String(prefix.dropFirst().dropLast()).replacingOccurrences(of: "''", with: "'")
                return (inner, String(body[body.index(after: colonIdx)...]))
            }
        }
        guard let colonIdx = body.firstIndex(of: ":") else { return nil }
        let keyPart = String(body[..<colonIdx]).trimmingCharacters(in: .whitespaces)
        guard !keyPart.isEmpty, !keyPart.contains("#") else { return nil }
        return (keyPart, String(body[body.index(after: colonIdx)...]))
    }

    private static func findClosingDoubleQuote(_ str: String) -> String.Index? {
        var escaped = false
        var idx = str.index(after: str.startIndex)
        while idx < str.endIndex {
            let ch = str[idx]
            if escaped {
                escaped = false
            } else if ch == "\\" {
                escaped = true
            } else if ch == "\"" {
                return idx
            }
            idx = str.index(after: idx)
        }
        return nil
    }

    private static func findBlockEnd(lines: [String], startIndex: Int, blockIndent: Int, limit: Int? = nil) -> Int {
        let maxIndex = limit ?? lines.count
        var end = startIndex + 1
        while end < maxIndex {
            let line = lines[end]
            if !isCommentOrBlank(line) && lineIndent(line) <= blockIndent {
                break
            }
            end += 1
        }
        while end > startIndex + 1 && isCommentOrBlank(lines[end - 1]) {
            end -= 1
        }
        return end
    }

    private static func findAliasSection(lines: [String], source: ModelAliasSource) -> SectionInfo? {
        if source == .modelAliases {
            for i in 0..<lines.count {
                if let parsed = parseMappingKey(lines[i], expectedIndent: 0), parsed.key == "model_aliases" {
                    return SectionInfo(
                        headerIndex: i,
                        headerIndent: 0,
                        blockEnd: findBlockEnd(lines: lines, startIndex: i, blockIndent: 0),
                        rest: parsed.rest,
                        sectionKey: "model_aliases"
                    )
                }
            }
            return nil
        }
        for i in 0..<lines.count {
            guard let modelHeader = parseMappingKey(lines[i], expectedIndent: 0), modelHeader.key == "model" else { continue }
            let modelEnd = findBlockEnd(lines: lines, startIndex: i, blockIndent: 0)
            var childIndent: Int?
            for j in (i + 1)..<modelEnd {
                if isCommentOrBlank(lines[j]) { continue }
                let ind = lineIndent(lines[j])
                if childIndent == nil { childIndent = ind }
                guard ind == childIndent else { continue }
                if let child = parseMappingKey(lines[j], expectedIndent: ind), child.key == "aliases" {
                    return SectionInfo(
                        headerIndex: j,
                        headerIndent: ind,
                        blockEnd: findBlockEnd(lines: lines, startIndex: j, blockIndent: ind, limit: modelEnd),
                        rest: child.rest,
                        sectionKey: "aliases"
                    )
                }
            }
        }
        return nil
    }

    private static func parseScalarValue(_ rest: String) -> String {
        let trimmed = rest.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty || trimmed.hasPrefix("#") { return "" }
        if trimmed.hasPrefix("\""), let end = findClosingDoubleQuote(trimmed) {
            let rawQuoted = String(trimmed[...end])
            if let data = rawQuoted.data(using: .utf8),
               let decoded = try? JSONDecoder().decode(String.self, from: data) {
                return decoded.trimmingCharacters(in: .whitespaces)
            }
            return String(trimmed[trimmed.index(after: trimmed.startIndex)..<end]).trimmingCharacters(in: .whitespaces)
        }
        if trimmed.hasPrefix("'"), let end = trimmed.dropFirst().lastIndex(of: "'") {
            return String(trimmed[trimmed.index(after: trimmed.startIndex)..<end])
                .replacingOccurrences(of: "''", with: "'")
                .trimmingCharacters(in: .whitespaces)
        }
        let plain = stripInlineComment(trimmed).trimmingCharacters(in: .whitespaces)
        if plain.isEmpty || plain == "null" || plain == "~" { return "" }
        return plain
    }

    private static func findChildEntry(
        lines: [String],
        headerIndex: Int,
        blockEnd: Int,
        aliasName: String
    ) -> EntryInfo? {
        var childIndent: Int?
        var i = headerIndex + 1
        while i < blockEnd {
            let line = lines[i]
            if isCommentOrBlank(line) {
                i += 1
                continue
            }
            let ind = lineIndent(line)
            if childIndent == nil { childIndent = ind }
            if ind != childIndent {
                i += 1
                continue
            }
            if let parsed = parseMappingKey(line, expectedIndent: ind), parsed.key == aliasName {
                let entryEnd = findBlockEnd(lines: lines, startIndex: i, blockIndent: ind, limit: blockEnd)
                var preservedApiKeyLine: String?
                var existingBaseUrl: String?
                var propIndent: Int?
                var bodyItems: [BodyItem] = []
                var k = i + 1
                while k < entryEnd {
                    let sub = lines[k]
                    if isCommentOrBlank(sub) {
                        bodyItems.append(.preserved([sub]))
                        k += 1
                        continue
                    }
                    let sInd = lineIndent(sub)
                    if propIndent == nil { propIndent = sInd }
                    if sInd != propIndent {
                        bodyItems.append(.preserved([sub]))
                        k += 1
                        continue
                    }
                    let subParsed = parseMappingKey(sub, expectedIndent: sInd)
                    let subEnd = findBlockEnd(lines: lines, startIndex: k, blockIndent: sInd, limit: entryEnd)
                    if let subParsed, let managed = ManagedKey(rawValue: subParsed.key) {
                        if managed == .apiKey, !parseScalarValue(subParsed.rest).isEmpty {
                            preservedApiKeyLine = sub.trimmingCharacters(in: .whitespaces)
                        } else if managed == .baseUrl {
                            let val = parseScalarValue(subParsed.rest)
                            existingBaseUrl = val.isEmpty ? nil : val
                        }
                        bodyItems.append(.managed(managed))
                    } else {
                        bodyItems.append(.preserved(Array(lines[k..<subEnd])))
                    }
                    k = subEnd
                }
                return EntryInfo(
                    start: i,
                    end: entryEnd,
                    indent: ind,
                    propIndent: propIndent,
                    bodyItems: bodyItems,
                    preservedApiKeyLine: preservedApiKeyLine,
                    existingBaseUrl: existingBaseUrl
                )
            }
            i += 1
        }
        return nil
    }

    private static func removeAliasFromSection(
        _ lines: inout [String],
        source: ModelAliasSource,
        aliasName: String
    ) throws -> (removed: Bool, preservedApiKeyLine: String?, existingBaseUrl: String?, propIndent: Int?, bodyItems: [BodyItem]?) {
        guard let section = findAliasSection(lines: lines, source: source) else {
            return (false, nil, nil, nil, nil)
        }
        let restTrimmed = stripInlineComment(section.rest).trimmingCharacters(in: .whitespaces)
        if !restTrimmed.isEmpty && restTrimmed != "{}" && restTrimmed != "null" && restTrimmed != "~" {
            throw HermesError(message: "暂不支持编辑行内流式格式的 \(source.rawValue)，请改用标准缩进 YAML")
        }
        guard let entry = findChildEntry(lines: lines, headerIndex: section.headerIndex, blockEnd: section.blockEnd, aliasName: aliasName) else {
            return (false, nil, nil, nil, nil)
        }
        lines.removeSubrange(entry.start..<entry.end)
        let newBlockEnd = findBlockEnd(lines: lines, startIndex: section.headerIndex, blockIndent: section.headerIndent)
        var hasRemaining = false
        for i in (section.headerIndex + 1)..<newBlockEnd {
            if !isCommentOrBlank(lines[i]) {
                hasRemaining = true
                break
            }
        }
        if !hasRemaining {
            let pad = String(repeating: " ", count: section.headerIndent)
            lines[section.headerIndex] = "\(pad)\(section.sectionKey): {}"
        }
        return (true, entry.preservedApiKeyLine, entry.existingBaseUrl, entry.propIndent, entry.bodyItems)
    }

    private static func normalizeUrlOrigin(_ rawUrl: String?) -> String? {
        guard let trimmed = rawUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        guard let comps = URLComponents(string: trimmed),
              let scheme = comps.scheme?.lowercased(),
              let host = comps.host?.lowercased() else {
            return "invalid:\(trimmed)"
        }
        if let port = comps.port {
            let isDefault = (scheme == "http" && port == 80) || (scheme == "https" && port == 443)
            return isDefault ? "\(scheme)://\(host)" : "\(scheme)://\(host):\(port)"
        }
        return "\(scheme)://\(host)"
    }

    private static func reindent(_ rawLines: [String], from oldIndent: Int?, to newIndent: Int) -> [String] {
        guard let oldIndent, oldIndent != newIndent else { return rawLines }
        let delta = newIndent - oldIndent
        return rawLines.map { line in
            if line.trimmingCharacters(in: .whitespaces).isEmpty { return line }
            let current = lineIndent(line)
            let next = max(0, current + delta)
            return String(repeating: " ", count: next) + line.dropFirst(current)
        }
    }

    private static func formatKey(_ key: String) -> String {
        if key.range(of: #"^[A-Za-z_][A-Za-z0-9_.-]*$"#, options: .regularExpression) != nil {
            return key
        }
        return formatScalar(key)
    }

    private static func formatScalar(_ value: String) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        if let data = try? encoder.encode(value),
           let encoded = String(data: data, encoding: .utf8) {
            return encoded
        }
        let escaped = value.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
        return "\"\(escaped)\""
    }
}
