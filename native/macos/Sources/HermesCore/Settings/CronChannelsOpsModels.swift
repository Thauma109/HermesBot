import Foundation

// MARK: - Cron Jobs & Automation Blueprints Models

public enum CronWriteAction: String, Sendable {
    case create
    case update
    case pause
    case resume
    case run
    case cancel
    case delete
    case blueprint

    public var fallbackMessage: String {
        switch self {
        case .create: return "创建定时任务失败"
        case .update: return "更新定时任务失败"
        case .pause: return "暂停定时任务失败"
        case .resume: return "恢复定时任务失败"
        case .run: return "触发定时任务失败"
        case .cancel: return "停止定时任务失败"
        case .delete: return "删除定时任务失败"
        case .blueprint: return "创建蓝图定时任务失败"
        }
    }
}

public enum CronStateHelper {
    /// Mirrors `cronJobExecution` in `src/main/hermes/hermesCronJobState.ts`.
    public static func executionState(from row: [String: Any]) -> (state: String?, running: Bool) {
        let stateRaw = (row["state"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let state = (stateRaw?.isEmpty == false) ? stateRaw : nil
        func isActiveExecution(_ raw: Any?) -> Bool {
            guard let dict = raw as? [String: Any], let status = dict["status"] as? String else { return false }
            return status == "claimed" || status == "running"
        }
        let running = (row["running"] as? Bool == true)
            || state == "running"
            || isActiveExecution(row["live_execution"])
            || isActiveExecution(row["latest_execution"])
        return (state, running)
    }

    /// Mirrors `cronWriteError` in `src/main/hermes/hermesCronJobState.ts`.
    public static func writeError(
        receipt: [String: Any],
        action: CronWriteAction,
        expectedJobId: String? = nil,
        secrets: [String] = []
    ) -> String? {
        if (receipt["ok"] as? Bool == false) || (receipt["success"] as? Bool == false) {
            let detail = [(receipt["detail"] as? String), (receipt["message"] as? String), (receipt["error"] as? String)]
                .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .first { !$0.isEmpty } ?? ""
            let clean = detail.isEmpty ? "" : HermesValidation.redactSecrets(detail, secrets: secrets)
            return clean.isEmpty ? action.fallbackMessage : clean
        }
        guard let expectedJobId, !expectedJobId.isEmpty else { return nil }
        let job = receipt["job"] as? [String: Any]
        var ids: [Any?] = [receipt["job_id"], receipt["jobId"], job?["id"], job?["job_id"], job?["jobId"]]
        if job == nil && action != .run && action != .cancel {
            ids.append(receipt["id"])
        }
        for candidate in ids {
            if let s = candidate as? String, !s.isEmpty, s != expectedJobId {
                return "网关返回的定时任务 ID 不匹配，请刷新后核对"
            }
        }
        return nil
    }
}

public struct CronJobItem: Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let schedule: String
    public let scheduleInput: String
    public let prompt: String?
    public var enabled: Bool
    public var paused: Bool
    public let state: String?
    public let deliver: String?
    public let repeatValue: String?
    public let lastRunAt: String?
    public let nextRunAt: String?
    public let running: Bool
    public let runningExecutionId: String?
    public let lastStatus: String?
    // v1.0.0 fields
    public let model: String?
    public let provider: String?
    public let skills: [String]?
    public let workdir: String?
    public let timezone: String?
    public let script: String?
    public let noAgent: Bool?
    public let enabledToolsets: [String]?

    public init(
        id: String,
        name: String,
        schedule: String,
        scheduleInput: String = "",
        prompt: String? = nil,
        enabled: Bool = true,
        paused: Bool = false,
        state: String? = nil,
        deliver: String? = nil,
        repeatValue: String? = nil,
        lastRunAt: String? = nil,
        nextRunAt: String? = nil,
        running: Bool = false,
        runningExecutionId: String? = nil,
        lastStatus: String? = nil,
        model: String? = nil,
        provider: String? = nil,
        skills: [String]? = nil,
        workdir: String? = nil,
        timezone: String? = nil,
        script: String? = nil,
        noAgent: Bool? = nil,
        enabledToolsets: [String]? = nil
    ) {
        self.id = id
        self.name = name
        self.schedule = schedule
        self.scheduleInput = scheduleInput
        self.prompt = prompt
        self.enabled = enabled
        self.paused = paused
        self.state = state
        self.deliver = deliver
        self.repeatValue = repeatValue
        self.lastRunAt = lastRunAt
        self.nextRunAt = nextRunAt
        self.running = running
        self.runningExecutionId = runningExecutionId
        self.lastStatus = lastStatus
        self.model = model
        self.provider = provider
        self.skills = skills
        self.workdir = workdir
        self.timezone = timezone
        self.script = script
        self.noAgent = noAgent
        self.enabledToolsets = enabledToolsets
    }
}

public struct CronJobDraft: Equatable, Sendable {
    public var name: String
    public var schedule: String
    public var prompt: String
    public var deliver: String
    public var paused: Bool
    public var repeatValue: String
    public var model: String
    public var provider: String
    public var skills: [String]
    public var workdir: String
    public var timezone: String
    public var script: String
    public var noAgent: Bool
    public var enabledToolsets: [String]?

    public init(
        name: String = "",
        schedule: String = "0 9 * * *",
        prompt: String = "",
        deliver: String = "local",
        paused: Bool = false,
        repeatValue: String = "",
        model: String = "",
        provider: String = "",
        skills: [String] = [],
        workdir: String = "",
        timezone: String = "",
        script: String = "",
        noAgent: Bool = false,
        enabledToolsets: [String]? = nil
    ) {
        self.name = name
        self.schedule = schedule
        self.prompt = prompt
        self.deliver = deliver
        self.paused = paused
        self.repeatValue = repeatValue
        self.model = model
        self.provider = provider
        self.skills = skills
        self.workdir = workdir
        self.timezone = timezone
        self.script = script
        self.noAgent = noAgent
        self.enabledToolsets = enabledToolsets
    }
}

public struct CronDeliveryTarget: Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let homeTargetSet: Bool
    public let homeEnvVar: String?

    public init(id: String, name: String, homeTargetSet: Bool = true, homeEnvVar: String? = nil) {
        self.id = id
        self.name = name
        self.homeTargetSet = homeTargetSet
        self.homeEnvVar = homeEnvVar
    }
}

public struct CronJobRun: Identifiable, Equatable, Sendable {
    public let id: String
    public let startedAt: String?
    public let finishedAt: String?
    public let status: String
    public let summary: String?
    public let error: String?
    public let durationMs: Double?

    public init(
        id: String,
        startedAt: String? = nil,
        finishedAt: String? = nil,
        status: String,
        summary: String? = nil,
        error: String? = nil,
        durationMs: Double? = nil
    ) {
        self.id = id
        self.startedAt = startedAt
        self.finishedAt = finishedAt
        self.status = status
        self.summary = summary
        self.error = error
        self.durationMs = durationMs
    }
}

public struct CronCancelResult: Equatable, Sendable {
    public let cancelled: Bool
    public let detail: String?
    public let executionId: String?
    public let jobId: String

    public init(cancelled: Bool, detail: String? = nil, executionId: String? = nil, jobId: String) {
        self.cancelled = cancelled
        self.detail = detail
        self.executionId = executionId
        self.jobId = jobId
    }
}

public struct CronBlueprintField: Identifiable, Equatable, Sendable {
    public var id: String { name }
    public let name: String
    public let type: String
    public let label: String
    public let defaultValue: String?
    public let options: [String]
    public let optional: Bool
    public let strict: Bool?
    public let help: String

    public init(
        name: String,
        type: String = "text",
        label: String,
        defaultValue: String? = nil,
        options: [String] = [],
        optional: Bool = false,
        strict: Bool? = nil,
        help: String = ""
    ) {
        self.name = name
        self.type = type
        self.label = label
        self.defaultValue = defaultValue
        self.options = options
        self.optional = optional
        self.strict = strict
        self.help = help
    }
}

public struct CronBlueprint: Identifiable, Equatable, Sendable {
    public var id: String { key }
    public let key: String
    public let title: String
    public let description: String
    public let category: String
    public let tags: [String]
    public let fields: [CronBlueprintField]
    public let command: String
    public let appUrl: String
    public let source: String?
    public let plugin: String?

    public init(
        key: String,
        title: String,
        description: String = "",
        category: String = "",
        tags: [String] = [],
        fields: [CronBlueprintField] = [],
        command: String = "",
        appUrl: String = "",
        source: String? = nil,
        plugin: String? = nil
    ) {
        self.key = key
        self.title = title
        self.description = description
        self.category = category
        self.tags = tags
        self.fields = fields
        self.command = command
        self.appUrl = appUrl
        self.source = source
        self.plugin = plugin
    }
}

// MARK: - Messaging Channels, QR Onboarding & Pairings Models

public struct GatewayChannelEnvField: Identifiable, Equatable, Sendable {
    public var id: String { key }
    public let key: String
    public let configured: Bool
    public let label: String?

    public init(key: String, configured: Bool, label: String? = nil) {
        self.key = key
        self.configured = configured
        self.label = label
    }
}

public struct GatewayChannelItem: Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public var enabled: Bool
    public let configured: Bool
    public let state: String
    public let canEdit: Bool
    public let envKeys: [GatewayChannelEnvField]

    public init(
        id: String,
        name: String,
        enabled: Bool,
        configured: Bool,
        state: String,
        canEdit: Bool,
        envKeys: [GatewayChannelEnvField] = []
    ) {
        self.id = id
        self.name = name
        self.enabled = enabled
        self.configured = configured
        self.state = state
        self.canEdit = canEdit
        self.envKeys = envKeys
    }
}

public struct MessagingLiveApply: Equatable, Sendable {
    public let applied: Bool
    public let state: String?
    public let detail: String?

    public init(applied: Bool, state: String? = nil, detail: String? = nil) {
        self.applied = applied
        self.state = state
        self.detail = detail
    }
}

public struct MessagingChannelSaveResult: Equatable, Sendable {
    public let ok: Bool
    public let platform: String?
    public let hotServed: Bool?
    public let live: MessagingLiveApply?

    public init(ok: Bool = true, platform: String? = nil, hotServed: Bool? = nil, live: MessagingLiveApply? = nil) {
        self.ok = ok
        self.platform = platform
        self.hotServed = hotServed
        self.live = live
    }
}

public struct MessagingChannelTestResult: Equatable, Sendable {
    public let ok: Bool
    public let state: String?
    public let message: String?
    public let authPosture: String?

    public init(ok: Bool, state: String? = nil, message: String? = nil, authPosture: String? = nil) {
        self.ok = ok
        self.state = state
        self.message = message
        self.authPosture = authPosture
    }
}

public enum ChannelQRPlatform: String, CaseIterable, Identifiable, Equatable, Sendable {
    case whatsapp
    case telegram
    public var id: String { rawValue }
}

public struct ChannelQRStatusResult: Equatable, Sendable {
    public let platform: ChannelQRPlatform
    public let pairingId: String
    public let status: String
    public let qrPayload: String?
    public let expiresAt: String?
    public let botUsername: String?
    public let ownerUserId: String?
    public let mode: String?
    public let allowedUsers: String?
    public let accountId: String?
    public let accountName: String?
    public let accountPhone: String?
    public let error: String?
    public let deepLink: String?
    public let suggestedUsername: String?

    public init(
        platform: ChannelQRPlatform,
        pairingId: String,
        status: String,
        qrPayload: String? = nil,
        expiresAt: String? = nil,
        botUsername: String? = nil,
        ownerUserId: String? = nil,
        mode: String? = nil,
        allowedUsers: String? = nil,
        accountId: String? = nil,
        accountName: String? = nil,
        accountPhone: String? = nil,
        error: String? = nil,
        deepLink: String? = nil,
        suggestedUsername: String? = nil
    ) {
        self.platform = platform
        self.pairingId = pairingId
        self.status = status
        self.qrPayload = qrPayload
        self.expiresAt = expiresAt
        self.botUsername = botUsername
        self.ownerUserId = ownerUserId
        self.mode = mode
        self.allowedUsers = allowedUsers
        self.accountId = accountId
        self.accountName = accountName
        self.accountPhone = accountPhone
        self.error = error
        self.deepLink = deepLink
        self.suggestedUsername = suggestedUsername
    }
}

public struct ChannelQRApplyResult: Equatable, Sendable {
    public let ok: Bool
    public let platform: ChannelQRPlatform
    public let botUsername: String?
    public let needsRestart: Bool?
    public let restartStarted: Bool?
    public let detail: String?

    public init(
        ok: Bool = true,
        platform: ChannelQRPlatform,
        botUsername: String? = nil,
        needsRestart: Bool? = nil,
        restartStarted: Bool? = nil,
        detail: String? = nil
    ) {
        self.ok = ok
        self.platform = platform
        self.botUsername = botUsername
        self.needsRestart = needsRestart
        self.restartStarted = restartStarted
        self.detail = detail
    }
}

public struct PairingItem: Identifiable, Equatable, Sendable {
    public var id: String { "\(platform):\(requestId ?? code ?? userId)" }
    public let platform: String
    public let userId: String
    public let username: String?
    public let code: String?
    public let requestId: String?
    public let status: String
    public let requestedAt: String?

    public init(
        platform: String,
        userId: String,
        username: String? = nil,
        code: String? = nil,
        requestId: String? = nil,
        status: String,
        requestedAt: String? = nil
    ) {
        self.platform = platform
        self.userId = userId
        self.username = username
        self.code = code
        self.requestId = requestId
        self.status = status
        self.requestedAt = requestedAt
    }
}

// MARK: - Webhooks & MoA Models

public struct WebhookSubscription: Identifiable, Equatable, Sendable {
    public var id: String { name }
    public let name: String
    public let description: String
    public let events: [String]
    public let deliver: String
    public let deliverOnly: Bool
    public let prompt: String
    public let script: String
    public let skills: [String]
    public let createdAt: String?
    public let url: String
    public let signature: String?
    public let secretSet: Bool
    public var enabled: Bool
    public let returnedSecret: String?

    public init(
        name: String,
        description: String = "",
        events: [String] = [],
        deliver: String = "",
        deliverOnly: Bool = false,
        prompt: String = "",
        script: String = "",
        skills: [String] = [],
        createdAt: String? = nil,
        url: String = "",
        signature: String? = nil,
        secretSet: Bool = false,
        enabled: Bool = true,
        returnedSecret: String? = nil
    ) {
        self.name = name
        self.description = description
        self.events = events
        self.deliver = deliver
        self.deliverOnly = deliverOnly
        self.prompt = prompt
        self.script = script
        self.skills = skills
        self.createdAt = createdAt
        self.url = url
        self.signature = signature
        self.secretSet = secretSet
        self.enabled = enabled
        self.returnedSecret = returnedSecret
    }
}

public struct WebhooksView: Equatable, Sendable {
    public let enabled: Bool
    public let baseUrl: String
    public var subscriptions: [WebhookSubscription]

    public init(enabled: Bool, baseUrl: String, subscriptions: [WebhookSubscription]) {
        self.enabled = enabled
        self.baseUrl = baseUrl
        self.subscriptions = subscriptions
    }
}

public struct WebhookDraft: Equatable, Sendable {
    public var name: String
    public var description: String
    public var events: [String]
    public var prompt: String
    public var script: String
    public var skills: [String]
    public var deliver: String
    public var deliverOnly: Bool
    public var deliverChatId: String
    public var secret: String
    public var signature: String

    public init(
        name: String = "",
        description: String = "",
        events: [String] = [],
        prompt: String = "",
        script: String = "",
        skills: [String] = [],
        deliver: String = "local",
        deliverOnly: Bool = false,
        deliverChatId: String = "",
        secret: String = "",
        signature: String = ""
    ) {
        self.name = name
        self.description = description
        self.events = events
        self.prompt = prompt
        self.script = script
        self.skills = skills
        self.deliver = deliver
        self.deliverOnly = deliverOnly
        self.deliverChatId = deliverChatId
        self.secret = secret
        self.signature = signature
    }
}

public struct WebhookEnableResult: Equatable, Sendable {
    public let ok: Bool
    public let enabled: Bool
    public let needsRestart: Bool
    public let restartStarted: Bool

    public init(ok: Bool, enabled: Bool, needsRestart: Bool, restartStarted: Bool) {
        self.ok = ok
        self.enabled = enabled
        self.needsRestart = needsRestart
        self.restartStarted = restartStarted
    }
}

public struct MoAModelSlot: Identifiable, Equatable, Sendable {
    public let id: UUID
    public var provider: String
    public var model: String
    public var reasoningEffort: String
    public var enabled: Bool

    public init(id: UUID = UUID(), provider: String = "", model: String = "", reasoningEffort: String = "", enabled: Bool = true) {
        self.id = id
        self.provider = provider
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.enabled = enabled
    }
}

public struct MoAPreset: Equatable, Sendable {
    public var referenceModels: [MoAModelSlot]
    public var aggregator: MoAModelSlot
    public var referenceTemperature: Double?
    public var aggregatorTemperature: Double?
    public var referenceTimeout: Double?
    public var degradedReferencePolicy: String?
    public var fanout: String?
    public var enabled: Bool

    public init(
        referenceModels: [MoAModelSlot] = [],
        aggregator: MoAModelSlot = MoAModelSlot(),
        referenceTemperature: Double? = nil,
        aggregatorTemperature: Double? = nil,
        referenceTimeout: Double? = nil,
        degradedReferencePolicy: String? = nil,
        fanout: String? = nil,
        enabled: Bool = false
    ) {
        self.referenceModels = referenceModels
        self.aggregator = aggregator
        self.referenceTemperature = referenceTemperature
        self.aggregatorTemperature = aggregatorTemperature
        self.referenceTimeout = referenceTimeout
        self.degradedReferencePolicy = degradedReferencePolicy
        self.fanout = fanout
        self.enabled = enabled
    }
}

public struct MoAConfig: Equatable, Sendable {
    public var defaultPreset: String
    public var activePreset: String
    public var presets: [String: MoAPreset]
    public var topLevel: MoAPreset

    public init(defaultPreset: String = "", activePreset: String = "", presets: [String: MoAPreset] = [:], topLevel: MoAPreset = MoAPreset()) {
        self.defaultPreset = defaultPreset
        self.activePreset = activePreset
        self.presets = presets
        self.topLevel = topLevel
    }
}

public enum MoAConfigCodec {
    public static func parseSlot(_ raw: Any?) -> MoAModelSlot {
        let s = JSONHelper.dict(raw)
        return MoAModelSlot(
            provider: JSONHelper.str(s["provider"]).trimmingCharacters(in: .whitespacesAndNewlines),
            model: JSONHelper.str(s["model"]).trimmingCharacters(in: .whitespacesAndNewlines),
            reasoningEffort: JSONHelper.str(s["reasoning_effort"] ?? s["reasoningEffort"]).trimmingCharacters(in: .whitespacesAndNewlines),
            enabled: JSONHelper.bool(s["enabled"]) ?? true
        )
    }

    public static func parsePreset(_ raw: Any?) -> MoAPreset {
        let p = JSONHelper.dict(raw)
        let rawPolicy = JSONHelper.str(p["degraded_reference_policy"] ?? p["degradedReferencePolicy"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let policy = (rawPolicy == "loud" || rawPolicy == "silent") ? rawPolicy : nil
        let fanout = JSONHelper.str(p["fanout"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return MoAPreset(
            referenceModels: JSONHelper.array(p["reference_models"] ?? p["referenceModels"]).map(parseSlot),
            aggregator: parseSlot(p["aggregator"]),
            referenceTemperature: JSONHelper.double(p["reference_temperature"] ?? p["referenceTemperature"]),
            aggregatorTemperature: JSONHelper.double(p["aggregator_temperature"] ?? p["aggregatorTemperature"]),
            referenceTimeout: JSONHelper.double(p["reference_timeout"] ?? p["referenceTimeout"]),
            degradedReferencePolicy: policy,
            fanout: fanout.isEmpty ? nil : fanout,
            enabled: JSONHelper.bool(p["enabled"]) ?? false
        )
    }

    public static func parseConfig(_ raw: Any?) -> MoAConfig {
        let c = JSONHelper.dict(raw)
        var presets: [String: MoAPreset] = [:]
        for (k, v) in JSONHelper.dict(c["presets"]) {
            let trimmed = k.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, trimmed != "__proto__", trimmed != "constructor", trimmed != "prototype" else { continue }
            presets[trimmed] = parsePreset(v)
        }
        return MoAConfig(
            defaultPreset: JSONHelper.str(c["default_preset"] ?? c["defaultPreset"]),
            activePreset: JSONHelper.str(c["active_preset"] ?? c["activePreset"]),
            presets: presets,
            topLevel: parsePreset(c)
        )
    }

    public static func serializeSlot(_ slot: MoAModelSlot) -> [String: Any] {
        var out: [String: Any] = ["enabled": slot.enabled]
        if !slot.provider.isEmpty { out["provider"] = slot.provider }
        if !slot.model.isEmpty { out["model"] = slot.model }
        if !slot.reasoningEffort.isEmpty { out["reasoning_effort"] = slot.reasoningEffort }
        return out
    }

    public static func serializePreset(_ preset: MoAPreset) -> [String: Any] {
        var out: [String: Any] = [
            "reference_models": preset.referenceModels.map(serializeSlot),
            "aggregator": serializeSlot(preset.aggregator),
            "enabled": preset.enabled
        ]
        if let v = preset.referenceTemperature { out["reference_temperature"] = v }
        if let v = preset.aggregatorTemperature { out["aggregator_temperature"] = v }
        if let v = preset.referenceTimeout { out["reference_timeout"] = v }
        if let v = preset.degradedReferencePolicy, !v.isEmpty { out["degraded_reference_policy"] = v }
        if let v = preset.fanout, !v.isEmpty { out["fanout"] = v }
        return out
    }

    public static func serializeConfig(_ cfg: MoAConfig) -> [String: Any] {
        var presets: [String: Any] = [:]
        for (k, p) in cfg.presets {
            let trimmed = k.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, trimmed != "__proto__", trimmed != "constructor", trimmed != "prototype" else { continue }
            presets[trimmed] = serializePreset(p)
        }
        var body: [String: Any] = [
            "default_preset": cfg.defaultPreset,
            "active_preset": cfg.activePreset,
            "presets": presets,
            "reference_models": cfg.topLevel.referenceModels.map(serializeSlot),
            "aggregator": serializeSlot(cfg.topLevel.aggregator),
            "enabled": cfg.topLevel.enabled
        ]
        if let v = cfg.topLevel.referenceTemperature { body["reference_temperature"] = v }
        if let v = cfg.topLevel.aggregatorTemperature { body["aggregator_temperature"] = v }
        if let v = cfg.topLevel.referenceTimeout { body["reference_timeout"] = v }
        if let v = cfg.topLevel.degradedReferencePolicy, !v.isEmpty { body["degraded_reference_policy"] = v }
        if let v = cfg.topLevel.fanout, !v.isEmpty { body["fanout"] = v }
        return body
    }
}

// MARK: - Operations, Logs & Online Update Models

public struct SystemMemoryStats: Equatable, Sendable {
    public let total: Int
    public let available: Int
    public let used: Int
    public let percent: Double

    public init(total: Int, available: Int, used: Int, percent: Double) {
        self.total = total
        self.available = available
        self.used = used
        self.percent = percent
    }
}

public struct SystemDiskStats: Equatable, Sendable {
    public let total: Int
    public let used: Int
    public let free: Int
    public let percent: Double

    public init(total: Int, used: Int, free: Int, percent: Double) {
        self.total = total
        self.used = used
        self.free = free
        self.percent = percent
    }
}

public struct SystemProcessStats: Equatable, Sendable {
    public let pid: Int
    public let rss: Int
    public let createTime: Double
    public let numThreads: Int

    public init(pid: Int, rss: Int, createTime: Double, numThreads: Int) {
        self.pid = pid
        self.rss = rss
        self.createTime = createTime
        self.numThreads = numThreads
    }
}

public struct SystemStats: Equatable, Sendable {
    public let platform: String
    public let release: String
    public let version: String
    public let platformLabel: String?
    public let arch: String
    public let hostname: String
    public let pythonVersion: String
    public let hermesVersion: String
    public let cpuCount: Int
    public let cpuPercent: Double?
    public let loadAvg: [Double]
    public let uptimeSeconds: Double?
    public let memory: SystemMemoryStats?
    public let disk: SystemDiskStats?
    public let process: SystemProcessStats?

    public init(
        platform: String,
        release: String = "",
        version: String = "",
        platformLabel: String? = nil,
        arch: String = "",
        hostname: String = "",
        pythonVersion: String = "",
        hermesVersion: String = "",
        cpuCount: Int = 0,
        cpuPercent: Double? = nil,
        loadAvg: [Double] = [],
        uptimeSeconds: Double? = nil,
        memory: SystemMemoryStats? = nil,
        disk: SystemDiskStats? = nil,
        process: SystemProcessStats? = nil
    ) {
        self.platform = platform
        self.release = release
        self.version = version
        self.platformLabel = platformLabel
        self.arch = arch
        self.hostname = hostname
        self.pythonVersion = pythonVersion
        self.hermesVersion = hermesVersion
        self.cpuCount = cpuCount
        self.cpuPercent = cpuPercent
        self.loadAvg = loadAvg
        self.uptimeSeconds = uptimeSeconds
        self.memory = memory
        self.disk = disk
        self.process = process
    }
}

public struct ConfigIssue: Identifiable, Equatable, Sendable {
    public let id: String
    public let severity: String
    public let message: String
    public let hint: String?

    public init(severity: String, message: String, hint: String? = nil) {
        self.id = "\(severity):\(message)"
        self.severity = severity
        self.message = message
        self.hint = hint
    }
}

public struct CuratorStatus: Equatable, Sendable {
    public let enabled: Bool
    public var paused: Bool
    public let intervalHours: Double?
    public let lastRunAt: String?
    public let minIdleHours: Double?
    public let staleAfterDays: Double?
    public let archiveAfterDays: Double?

    public init(
        enabled: Bool,
        paused: Bool,
        intervalHours: Double? = nil,
        lastRunAt: String? = nil,
        minIdleHours: Double? = nil,
        staleAfterDays: Double? = nil,
        archiveAfterDays: Double? = nil
    ) {
        self.enabled = enabled
        self.paused = paused
        self.intervalHours = intervalHours
        self.lastRunAt = lastRunAt
        self.minIdleHours = minIdleHours
        self.staleAfterDays = staleAfterDays
        self.archiveAfterDays = archiveAfterDays
    }
}

public struct OpsActionRunResult: Equatable, Sendable {
    public let ok: Bool
    public let name: String
    public let pid: Int?
    public let actionId: String?
    public let archive: String?
    public let alreadyRunning: Bool
    public let message: String?
    public let error: String?

    public init(
        ok: Bool,
        name: String,
        pid: Int? = nil,
        actionId: String? = nil,
        archive: String? = nil,
        alreadyRunning: Bool = false,
        message: String? = nil,
        error: String? = nil
    ) {
        self.ok = ok
        self.name = name
        self.pid = pid
        self.actionId = actionId
        self.archive = archive
        self.alreadyRunning = alreadyRunning
        self.message = message
        self.error = error
    }
}

public struct GatewayLogsView: Equatable, Sendable {
    public let file: String
    public let lines: [String]

    public init(file: String, lines: [String]) {
        self.file = file
        self.lines = lines
    }
}

public struct BackendUpdateCommit: Identifiable, Equatable, Sendable {
    public var id: String { sha.isEmpty ? summary : sha }
    public let sha: String
    public let summary: String
    public let author: String?
    public let at: String?

    public init(sha: String, summary: String, author: String? = nil, at: String? = nil) {
        self.sha = sha
        self.summary = summary
        self.author = author
        self.at = at
    }
}

public struct BackendUpdateCheck: Equatable, Sendable {
    public let installMethod: String
    public let currentVersion: String
    public let behind: Int?
    public let updateAvailable: Bool
    public let rollbackTo: String?
    public let held: String?
    public let channel: String?
    public let branch: String?
    public let sourceVersion: String?
    public let aheadOfRelease: Bool?
    public let canApply: Bool
    public let updateCommand: String?
    public let message: String?
    public let commits: [BackendUpdateCommit]

    public init(
        installMethod: String,
        currentVersion: String,
        behind: Int? = nil,
        updateAvailable: Bool,
        rollbackTo: String? = nil,
        held: String? = nil,
        channel: String? = nil,
        branch: String? = nil,
        sourceVersion: String? = nil,
        aheadOfRelease: Bool? = nil,
        canApply: Bool,
        updateCommand: String? = nil,
        message: String? = nil,
        commits: [BackendUpdateCommit] = []
    ) {
        self.installMethod = installMethod
        self.currentVersion = currentVersion
        self.behind = behind
        self.updateAvailable = updateAvailable
        self.rollbackTo = rollbackTo
        self.held = held
        self.channel = channel
        self.branch = branch
        self.sourceVersion = sourceVersion
        self.aheadOfRelease = aheadOfRelease
        self.canApply = canApply
        self.updateCommand = updateCommand
        self.message = message
        self.commits = commits
    }
}

public struct UpdateStartResult: Equatable, Sendable {
    public let ok: Bool
    public let name: String
    public let pid: Int?
    public let actionId: String?
    public let alreadyRunning: Bool
    public let forced: Bool?

    public init(ok: Bool = true, name: String, pid: Int? = nil, actionId: String? = nil, alreadyRunning: Bool = false, forced: Bool? = nil) {
        self.ok = ok
        self.name = name
        self.pid = pid
        self.actionId = actionId
        self.alreadyRunning = alreadyRunning
        self.forced = forced
    }
}

public struct UpdateCancelResult: Equatable, Sendable {
    public let ok: Bool
    public let cancelled: Bool
    public let pendingExit: Bool

    public init(ok: Bool = true, cancelled: Bool, pendingExit: Bool) {
        self.ok = ok
        self.cancelled = cancelled
        self.pendingExit = pendingExit
    }
}

public struct UpdateActiveWorkView: Equatable, Sendable {
    public let count: Int
    public let summaries: [String]

    public init(count: Int, summaries: [String]) {
        self.count = count
        self.summaries = summaries
    }
}

public struct UpdateReceiptView: Equatable, Sendable {
    public let summary: GatewayActionReceipt?
    public let rawPrettyJSON: String

    public init(summary: GatewayActionReceipt?, rawPrettyJSON: String) {
        self.summary = summary
        self.rawPrettyJSON = rawPrettyJSON
    }
}

public enum BackupArchiveFilenameValidator {
    /// Mirrors `downloadBackup` filename sanitization in `hermesDashboardAccount.ts`.
    public static func sanitizeBackupFilename(_ rawArchive: String) -> String {
        let normalized = rawArchive.replacingOccurrences(of: "\\", with: "/")
        let base = (normalized as NSString).lastPathComponent
        let safe = String(base.unicodeScalars.map { scalar -> Character in
            let v = scalar.value
            let allowed = (v >= 0x30 && v <= 0x39)
                || (v >= 0x41 && v <= 0x5A)
                || (v >= 0x61 && v <= 0x7A)
                || scalar == "." || scalar == "_" || scalar == "-"
            return allowed ? Character(scalar) : "_"
        })
        if safe.isEmpty || safe == "." || safe == ".." || safe.allSatisfy({ $0 == "." || $0 == "_" }) {
            return "hermes-backup.zip"
        }
        return safe.lowercased().hasSuffix(".zip") ? safe : "\(safe).zip"
    }
}
