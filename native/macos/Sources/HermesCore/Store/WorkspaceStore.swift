import Foundation
import Observation

/// Central `@MainActor @Observable` workspace coordinator for the native macOS Hermes Bot app.
/// Enforces login-version fencing (`loginVersions`), per-bot session creation locks (`creatingSessionBots`),
/// and non-blocking atomic workspace persistence (without ever writing raw secrets to disk).
@MainActor
@Observable
public final class WorkspaceStore {
    public var accounts: [AccountRecord] = []
    public var bots: [BotProfile] = []
    public var selectedBotId: String?
    public var sessionsByBot: [String: [SessionSummary]] = [:]
    public var messagesByScope: [String: [ChatMessage]] = [:]
    public var preferences: AppPreferences = AppPreferences()

    // Live per-bot runtime state (not persisted)
    public var streamingBotIds: Set<String> = []
    public var activityTextByBot: [String: String] = [:]
    public var liveToolsByBot: [String: [ToolCallView]] = [:]
    public var approvalsByBot: [String: [ApprovalRequest]] = [:]
    public var clarifiesByBot: [String: [ClarifyRequest]] = [:]
    public var sessionDetailsByBot: [String: SessionDetails] = [:]
    public var bannerError: String?
    public var isSyncingGateways: Bool = false

    // Concurrency guards (mirrors docs/architecture.md CREATE-1 & loginVersion fencing)
    private var loginVersions: [String: UInt64] = [:]
    private var creatingSessionBots: Set<String> = []
    private var activeTasksByBot: [String: Task<Void, Never>] = [:]
    private var activeRunIdByBot: [String: String] = [:]
    private var saveTask: Task<Void, Never>?

    private let dashboardClient: HermesDashboardClient
    private let apiClient: HermesAPIClient
    private let keychain: KeychainStore
    private let persistence: WorkspacePersistence

    public init(
        dashboardClient: HermesDashboardClient = HermesDashboardClient(),
        apiClient: HermesAPIClient = HermesAPIClient(),
        keychain: KeychainStore = .shared,
        persistence: WorkspacePersistence = WorkspacePersistence()
    ) {
        self.dashboardClient = dashboardClient
        self.apiClient = apiClient
        self.keychain = keychain
        self.persistence = persistence
    }

    public var l10n: L10n { L10n(language: preferences.language) }

    public var selectedBot: BotProfile? {
        guard let id = selectedBotId else { return bots.first }
        return bots.first { $0.id == id } ?? bots.first
    }

    public func account(for bot: BotProfile) -> AccountRecord? {
        accounts.first { $0.id == bot.accountId }
    }

    public func conversationScope(botId: String, sessionId: String?) -> String {
        if let sid = sessionId, !sid.isEmpty {
            return "\(botId)::\(sid)"
        }
        return "\(botId)::default"
    }

    public func currentMessages(for bot: BotProfile) -> [ChatMessage] {
        messagesByScope[conversationScope(botId: bot.id, sessionId: bot.activeSessionId)] ?? []
    }

    public func currentSessions(for bot: BotProfile) -> [SessionSummary] {
        sessionsByBot[bot.id] ?? []
    }

    public func faceState(for bot: BotProfile) -> BotFaceState {
        if let approvals = approvalsByBot[bot.id], !approvals.isEmpty { return .blocked }
        if let clarifies = clarifiesByBot[bot.id], !clarifies.isEmpty { return .blocked }
        if streamingBotIds.contains(bot.id) {
            if let tools = liveToolsByBot[bot.id], tools.contains(where: { $0.status == .running }) {
                return .working
            }
            if let last = currentMessages(for: bot).last, last.role == .assistant, !last.text.isEmpty {
                return .streaming
            }
            return .thinking
        }
        if let acc = account(for: bot), !acc.signedIn || acc.authExpired {
            return .sleeping
        }
        return .idle
    }

    // MARK: - Hydration & Persistence

    public func hydrate() async {
        let snapshot = await persistence.load()
        self.accounts = snapshot.accounts
        self.bots = snapshot.bots
        self.selectedBotId = snapshot.selectedBotId ?? snapshot.bots.first?.id
        self.messagesByScope = snapshot.messagesByScope
        self.sessionsByBot = snapshot.sessionsByBot
        self.preferences = snapshot.preferences
        for acc in accounts {
            loginVersions[acc.id] = 1
        }
        // Refresh active sessions in the background for the selected bot
        if let bot = selectedBot {
            await refreshSessions(for: bot)
        }
    }

    public func scheduleSave() {
        saveTask?.cancel()
        let snapshot = PersistedWorkspace(
            accounts: accounts,
            bots: bots,
            selectedBotId: selectedBotId,
            messagesByScope: sanitizeMessagesForPersistence(messagesByScope),
            sessionsByBot: sessionsByBot,
            preferences: preferences
        )
        saveTask = Task { [persistence] in
            try? await Task.sleep(nanoseconds: 350_000_000)
            guard !Task.isCancelled else { return }
            try? await persistence.save(snapshot)
        }
    }

    private func sanitizeMessagesForPersistence(_ source: [String: [ChatMessage]]) -> [String: [ChatMessage]] {
        var out: [String: [ChatMessage]] = [:]
        for (scope, list) in source {
            // Keep up to the most recent 120 messages per scope and strip raw base64 blobs
            let trimmed = list.suffix(120).map { msg -> ChatMessage in
                var copy = msg
                if copy.delivery == .streaming || copy.delivery == .sending {
                    copy.delivery = .interrupted
                }
                copy.attachments = copy.attachments.map { att in
                    var a = att
                    a.base64Data = nil
                    return a
                }
                return copy
            }
            out[scope] = Array(trimmed)
        }
        return out
    }

    // MARK: - Login Version Fencing

    public func currentLoginVersion(for accountId: String) -> UInt64 {
        loginVersions[accountId] ?? 0
    }

    @discardableResult
    public func bumpLoginVersion(for accountId: String) -> UInt64 {
        let next = (loginVersions[accountId] ?? 0) &+ 1
        loginVersions[accountId] = next
        return next
    }

    private func isLoginCurrent(accountId: String, version: UInt64) -> Bool {
        loginVersions[accountId] == version && accounts.contains(where: { $0.id == accountId })
    }

    // MARK: - Gateway Connection (Dashboard & API Key)

    public func connectDashboard(
        baseURL: String,
        username: String,
        password: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        bannerError = nil
        let result = try await dashboardClient.login(baseURL: baseURL, username: username, password: password, proxy: proxy)

        let existingIndex = accounts.firstIndex {
            $0.authMode == .dashboard && $0.baseURL == result.baseURL && $0.dashboardUser?.lowercased() == result.user.lowercased()
        }
        let accountId = existingIndex.map { accounts[$0].id } ?? UUID().uuidString.lowercased()

        try keychain.saveDashboardCredential(result.credential, for: accountId)
        await dashboardClient.setAccess(result.access, for: accountId)
        let version = bumpLoginVersion(for: accountId)

        let hostName = URL(string: result.baseURL)?.host ?? result.baseURL
        let resolvedProxy = proxy.mode == .custom ? proxy : (existingIndex.map { accounts[$0].proxy } ?? proxy)
        let record = AccountRecord(
            id: accountId,
            baseURL: result.baseURL,
            authMode: .dashboard,
            displayName: hostName,
            dashboardUser: result.user,
            dashboardGroup: hostName,
            proxy: resolvedProxy,
            signedIn: true,
            authExpired: false,
            lastError: nil,
            updatedAt: Date()
        )
        if let idx = existingIndex {
            accounts[idx] = record
        } else {
            accounts.append(record)
        }

        try await syncDashboardProfiles(accountId: accountId, expectedVersion: version)
        scheduleSave()
    }

    public func connectAPIKey(
        baseURL: String,
        apiKey: String?,
        useLocalEnvKey: Bool,
        displayName: String,
        model: String,
        proxy: ProxyConfig
    ) async throws {
        bannerError = nil
        var resolvedKey = apiKey?.trimmingCharacters(in: .whitespacesAndNewlines)
        var resolvedBase = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)

        if useLocalEnvKey, let local = HermesValidation.detectLocalHermesEnv() {
            if resolvedBase.isEmpty { resolvedBase = local.baseURL }
            if resolvedKey == nil || resolvedKey?.isEmpty == true {
                resolvedKey = local.apiKey
            }
        }

        let probe = try await apiClient.probe(baseURL: resolvedBase, apiKey: resolvedKey, proxy: proxy)
        let accountId = UUID().uuidString.lowercased()
        if let key = resolvedKey, !key.isEmpty {
            try keychain.saveAPIKey(key, for: accountId)
        }
        _ = bumpLoginVersion(for: accountId)

        let resolvedModel = model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? (probe.defaultModel ?? "hermes-agent")
            : model.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? (URL(string: probe.baseURL)?.host ?? "Hermes API")
            : displayName.trimmingCharacters(in: .whitespacesAndNewlines)

        let record = AccountRecord(
            id: accountId,
            baseURL: probe.baseURL,
            authMode: .apiKey,
            displayName: label,
            model: resolvedModel,
            proxy: proxy,
            signedIn: true,
            authExpired: false,
            updatedAt: Date()
        )
        accounts.append(record)

        let bot = BotProfile(
            id: "\(accountId)::api",
            accountId: accountId,
            profileName: "default",
            title: label,
            groupName: "API Server",
            model: resolvedModel,
            avatar: BotAvatarConfig(shape: "squircle", color: "blue", eyes: .auto)
        )
        bots.append(bot)
        selectedBotId = bot.id
        scheduleSave()
        await refreshSessions(for: bot)
    }

    public func syncDashboardProfiles(accountId: String, expectedVersion: UInt64? = nil) async throws {
        guard let account = accounts.first(where: { $0.id == accountId && $0.authMode == .dashboard }) else { return }
        let version = expectedVersion ?? currentLoginVersion(for: accountId)
        isSyncingGateways = true
        defer { isSyncingGateways = false }

        let fetched = try await dashboardClient.listProfiles(accountId: accountId, baseURL: account.baseURL, proxy: account.proxy)
        guard isLoginCurrent(accountId: accountId, version: version) else { return }

        let existingById = Dictionary(uniqueKeysWithValues: bots.map { ($0.id, $0) })
        let fetchedIds = Set(fetched.map { $0.id })

        // Remove stale bots for this account that disappeared on gateway
        bots.removeAll { $0.accountId == accountId && !fetchedIds.contains($0.id) }

        for var incoming in fetched {
            if let existing = existingById[incoming.id] {
                incoming.avatar = existing.avatar
                incoming.activeSessionId = existing.activeSessionId
                incoming.lastPreview = existing.lastPreview
                incoming.lastActivityAt = existing.lastActivityAt
                if let idx = bots.firstIndex(where: { $0.id == incoming.id }) {
                    bots[idx] = incoming
                }
            } else {
                bots.append(incoming)
            }
        }
        if selectedBotId == nil || !bots.contains(where: { $0.id == selectedBotId }) {
            selectedBotId = bots.first?.id
        }
        scheduleSave()
    }

    public func deleteGateway(accountId: String) async {
        bumpLoginVersion(for: accountId)
        let affectedBotIds = bots.filter { $0.accountId == accountId }.map { $0.id }
        for botId in affectedBotIds {
            activeTasksByBot[botId]?.cancel()
            activeTasksByBot.removeValue(forKey: botId)
            streamingBotIds.remove(botId)
            liveToolsByBot.removeValue(forKey: botId)
            approvalsByBot.removeValue(forKey: botId)
            clarifiesByBot.removeValue(forKey: botId)
            sessionsByBot.removeValue(forKey: botId)
            for key in messagesByScope.keys where key.hasPrefix("\(botId)::") {
                messagesByScope.removeValue(forKey: key)
            }
        }
        bots.removeAll { $0.accountId == accountId }
        accounts.removeAll { $0.id == accountId }
        await dashboardClient.clearAccount(accountId)
        keychain.deleteAllCredentials(for: accountId)
        if let current = selectedBotId, affectedBotIds.contains(current) {
            selectedBotId = bots.first?.id
        }
        scheduleSave()
    }

    public func handleSystemWake() async {
        // Re-validate active dashboard connections after macOS sleep/unlock
        for acc in accounts where acc.authMode == .dashboard && acc.signedIn {
            try? await syncDashboardProfiles(accountId: acc.id)
        }
    }

    // MARK: - Bot Selection, Customization & Sessions

    public func selectBot(_ botId: String) {
        selectedBotId = botId
        if let idx = bots.firstIndex(where: { $0.id == botId }) {
            bots[idx].unreadCount = 0
            let bot = bots[idx]
            Task { await refreshSessions(for: bot) }
        }
        scheduleSave()
    }

    public func updateBotAvatar(botId: String, avatar: BotAvatarConfig) {
        guard let idx = bots.firstIndex(where: { $0.id == botId }) else { return }
        bots[idx].avatar = avatar
        scheduleSave()
    }

    public func refreshSessions(for bot: BotProfile) async {
        guard let acc = account(for: bot), acc.signedIn else { return }
        let version = currentLoginVersion(for: acc.id)
        do {
            let list: [SessionSummary]
            switch acc.authMode {
            case .dashboard:
                list = try await dashboardClient.listSessions(accountId: acc.id, baseURL: acc.baseURL, profile: bot.profileName, proxy: acc.proxy)
            case .apiKey:
                let key = try? keychain.loadAPIKey(for: acc.id)
                list = try await apiClient.listSessions(baseURL: acc.baseURL, apiKey: key, proxy: acc.proxy)
            }
            guard isLoginCurrent(accountId: acc.id, version: version) else { return }
            sessionsByBot[bot.id] = list
            if bot.activeSessionId == nil, let first = list.first {
                await selectSession(botId: bot.id, sessionId: first.id)
            }
            scheduleSave()
        } catch let err as HermesError {
            guard isLoginCurrent(accountId: acc.id, version: version) else { return }
            if err.isAuthExpired { markAuthExpired(accountId: acc.id, message: err.message) }
        } catch {
            // Silently preserve cached session list on transient network errors
        }
    }

    public func createNewSession(for botId: String) {
        // CREATE-1 per-bot creation lock
        guard !creatingSessionBots.contains(botId),
              !streamingBotIds.contains(botId),
              let idx = bots.firstIndex(where: { $0.id == botId }) else { return }
        creatingSessionBots.insert(botId)
        defer { creatingSessionBots.remove(botId) }

        let draftId = "draft-\(UUID().uuidString.lowercased().prefix(8))"
        let draft = SessionSummary(
            id: draftId,
            title: l10n.t("新对话", "New Chat"),
            model: bots[idx].model,
            updatedAt: Date(),
            isDraft: true
        )
        var list = sessionsByBot[botId] ?? []
        list.insert(draft, at: 0)
        sessionsByBot[botId] = list
        bots[idx].activeSessionId = draftId
        liveToolsByBot[botId] = []
        approvalsByBot[botId] = []
        clarifiesByBot[botId] = []
        scheduleSave()
    }

    public func selectSession(botId: String, sessionId: String) async {
        guard let idx = bots.firstIndex(where: { $0.id == botId }) else { return }
        bots[idx].activeSessionId = sessionId
        let bot = bots[idx]
        scheduleSave()

        guard !sessionId.hasPrefix("draft-"),
              let acc = account(for: bot),
              acc.authMode == .dashboard else { return }
        let version = currentLoginVersion(for: acc.id)
        do {
            let remote = try await dashboardClient.getSessionMessages(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                sessionId: sessionId,
                proxy: acc.proxy
            )
            guard isLoginCurrent(accountId: acc.id, version: version) else { return }
            let scope = conversationScope(botId: botId, sessionId: sessionId)
            messagesByScope[scope] = remote
            scheduleSave()
        } catch let err as HermesError where err.isAuthExpired {
            markAuthExpired(accountId: acc.id, message: err.message)
        } catch {
            // Keep existing locally cached messages if offline
        }
    }

    public func deleteSession(botId: String, sessionId: String) async {
        guard let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot) else { return }
        if !sessionId.hasPrefix("draft-"), acc.authMode == .dashboard {
            try? await dashboardClient.deleteSession(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                sessionId: sessionId,
                proxy: acc.proxy
            )
        }
        sessionsByBot[botId]?.removeAll { $0.id == sessionId }
        messagesByScope.removeValue(forKey: conversationScope(botId: botId, sessionId: sessionId))
        if let idx = bots.firstIndex(where: { $0.id == botId }), bots[idx].activeSessionId == sessionId {
            bots[idx].activeSessionId = sessionsByBot[botId]?.first?.id
        }
        scheduleSave()
    }

    // MARK: - Sending, Streaming, Steering & Stopping

    public func sendMessage(botId: String, rawText: String, attachments: [AttachmentItem] = []) {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty,
              let botIdx = bots.firstIndex(where: { $0.id == botId }),
              let acc = account(for: bots[botIdx]) else { return }

        // If already streaming on Dashboard, treat quick follow-up as mid-turn Steer
        if streamingBotIds.contains(botId) {
            if acc.authMode == .dashboard, let sid = bots[botIdx].activeSessionId, !sid.hasPrefix("draft-") {
                let bot = bots[botIdx]
                let scope = conversationScope(botId: botId, sessionId: sid)
                var msgs = messagesByScope[scope] ?? []
                msgs.append(ChatMessage(role: .user, text: trimmed, delivery: .sent, isSteer: true))
                messagesByScope[scope] = msgs
                Task {
                    try? await dashboardClient.steerMessage(
                        accountId: acc.id,
                        baseURL: acc.baseURL,
                        profile: bot.profileName,
                        sessionId: sid,
                        text: trimmed,
                        proxy: acc.proxy
                    )
                }
                scheduleSave()
            }
            return
        }

        let bot = bots[botIdx]
        let initialSessionId = bot.activeSessionId
        let initialScope = conversationScope(botId: botId, sessionId: initialSessionId)
        let loginVersion = currentLoginVersion(for: acc.id)

        let userMsg = ChatMessage(role: .user, text: trimmed, delivery: .sent, attachments: attachments)
        let assistantMsgId = UUID().uuidString.lowercased()
        let assistantPlaceholder = ChatMessage(id: assistantMsgId, role: .assistant, text: "", delivery: .streaming)

        var historySnapshot = messagesByScope[initialScope] ?? []
        let priorHistoryForAPI = historySnapshot
        historySnapshot.append(userMsg)
        historySnapshot.append(assistantPlaceholder)
        messagesByScope[initialScope] = historySnapshot

        bots[botIdx].lastPreview = trimmed.isEmpty ? "[\(attachments.count) 个附件]" : trimmed
        bots[botIdx].lastActivityAt = Date()
        streamingBotIds.insert(botId)
        activityTextByBot[botId] = l10n.t("思考中…", "Thinking…")
        liveToolsByBot[botId] = []
        bannerError = nil
        scheduleSave()

        let task = Task { [weak self] in
            guard let self else { return }
            var currentSessionId = initialSessionId
            var currentScope = initialScope

            let handleEvent: @Sendable (GatewayStreamEvent) -> Void = { [weak self] event in
                Task { @MainActor in
                    guard let self, self.isLoginCurrent(accountId: acc.id, version: loginVersion) else { return }
                    switch event {
                    case .sessionResolved(let resolvedId):
                        if resolvedId != currentSessionId {
                            let oldScope = currentScope
                            let newScope = self.conversationScope(botId: botId, sessionId: resolvedId)
                            if let oldMsgs = self.messagesByScope.removeValue(forKey: oldScope) {
                                self.messagesByScope[newScope] = oldMsgs
                            }
                            if let bIdx = self.bots.firstIndex(where: { $0.id == botId }) {
                                self.bots[bIdx].activeSessionId = resolvedId
                            }
                            // Replace draft entry with resolved session
                            if let oldId = currentSessionId, oldId.hasPrefix("draft-") {
                                self.sessionsByBot[botId]?.removeAll { $0.id == oldId }
                            }
                            if !(self.sessionsByBot[botId]?.contains(where: { $0.id == resolvedId }) ?? false) {
                                let title = String(trimmed.prefix(36))
                                self.sessionsByBot[botId, default: []].insert(
                                    SessionSummary(id: resolvedId, title: title.isEmpty ? "Bot Chat" : title, model: bot.model, updatedAt: Date()),
                                    at: 0
                                )
                            }
                            currentSessionId = resolvedId
                            currentScope = newScope
                        }
                    case .runStarted(let runId):
                        self.activeRunIdByBot[botId] = runId
                    case .textDelta(let chunk):
                        self.activityTextByBot[botId] = self.l10n.t("回复中…", "Responding…")
                        self.mutateAssistantMessage(scope: currentScope, messageId: assistantMsgId) { msg in
                            msg.text += chunk
                            msg.delivery = .streaming
                        }
                    case .textReplace(let full):
                        self.mutateAssistantMessage(scope: currentScope, messageId: assistantMsgId) { msg in
                            msg.text = full
                            msg.delivery = .streaming
                        }
                    case .reasoningDelta(let chunk):
                        self.activityTextByBot[botId] = self.l10n.t("推理中…", "Reasoning…")
                        self.mutateAssistantMessage(scope: currentScope, messageId: assistantMsgId) { msg in
                            msg.reasoning = (msg.reasoning ?? "") + chunk
                        }
                    case .toolUpdate(let tool):
                        self.activityTextByBot[botId] = "\(tool.name)…"
                        var list = self.liveToolsByBot[botId] ?? []
                        if let idx = list.firstIndex(where: { $0.id == tool.id }) {
                            list[idx] = tool
                        } else {
                            list.append(tool)
                        }
                        self.liveToolsByBot[botId] = list
                        self.mutateAssistantMessage(scope: currentScope, messageId: assistantMsgId) { msg in
                            if let idx = msg.tools.firstIndex(where: { $0.id == tool.id }) {
                                msg.tools[idx] = tool
                            } else {
                                msg.tools.append(tool)
                            }
                        }
                    case .activity(_, let text):
                        if let text, !text.isEmpty {
                            self.activityTextByBot[botId] = text
                        }
                    case .approvalRequired(let req):
                        var list = self.approvalsByBot[botId] ?? []
                        if !list.contains(where: { $0.id == req.id }) {
                            list.append(req)
                            self.approvalsByBot[botId] = list
                        }
                    case .approvalSettled(let id):
                        self.approvalsByBot[botId]?.removeAll { $0.id == id }
                    case .clarifyRequired(let req):
                        var list = self.clarifiesByBot[botId] ?? []
                        if !list.contains(where: { $0.id == req.id }) {
                            list.append(req)
                            self.clarifiesByBot[botId] = list
                        }
                    case .clarifySettled(let id):
                        self.clarifiesByBot[botId]?.removeAll { $0.id == id }
                    case .sessionDetails(let details):
                        self.sessionDetailsByBot[botId] = details
                    case .sessionTitle(let title):
                        if let sid = currentSessionId,
                           let sIdx = self.sessionsByBot[botId]?.firstIndex(where: { $0.id == sid }) {
                            self.sessionsByBot[botId]?[sIdx].title = title
                        }
                    case .completed(let finalText):
                        self.mutateAssistantMessage(scope: currentScope, messageId: assistantMsgId) { msg in
                            if let finalText, !finalText.isEmpty, msg.text.isEmpty {
                                msg.text = finalText
                            }
                            msg.delivery = .sent
                        }
                        if let bIdx = self.bots.firstIndex(where: { $0.id == botId }),
                           let lastText = self.messagesByScope[currentScope]?.last?.text, !lastText.isEmpty {
                            self.bots[bIdx].lastPreview = String(lastText.prefix(120))
                            self.bots[bIdx].lastActivityAt = Date()
                            if self.selectedBotId != botId {
                                self.bots[bIdx].unreadCount += 1
                            }
                        }
                        self.finishTurn(botId: botId)
                    case .failed(let message):
                        self.mutateAssistantMessage(scope: currentScope, messageId: assistantMsgId) { msg in
                            msg.delivery = .failed
                            msg.errorDetail = message
                        }
                        self.bannerError = message
                        self.finishTurn(botId: botId)
                    }
                }
            }

            do {
                switch acc.authMode {
                case .dashboard:
                    try await dashboardClient.streamTurn(
                        accountId: acc.id,
                        baseURL: acc.baseURL,
                        profile: bot.profileName,
                        sessionId: initialSessionId,
                        text: trimmed,
                        attachments: attachments,
                        proxy: acc.proxy,
                        onEvent: handleEvent
                    )
                case .apiKey:
                    let key = try? keychain.loadAPIKey(for: acc.id)
                    try await apiClient.streamChat(
                        baseURL: acc.baseURL,
                        apiKey: key,
                        sessionId: initialSessionId,
                        model: bot.model ?? acc.model ?? "hermes-agent",
                        history: priorHistoryForAPI,
                        userText: trimmed,
                        attachments: attachments,
                        proxy: acc.proxy,
                        onEvent: handleEvent
                    )
                }
                guard self.isLoginCurrent(accountId: acc.id, version: loginVersion) else { return }
                if !Task.isCancelled {
                    self.mutateAssistantMessage(scope: currentScope, messageId: assistantMsgId) { msg in
                        if msg.delivery == .streaming { msg.delivery = .sent }
                    }
                    self.finishTurn(botId: botId)
                }
            } catch is CancellationError {
                guard self.isLoginCurrent(accountId: acc.id, version: loginVersion) else { return }
                self.mutateAssistantMessage(scope: currentScope, messageId: assistantMsgId) { msg in
                    if msg.delivery == .streaming { msg.delivery = .interrupted }
                }
                self.finishTurn(botId: botId)
            } catch let err as HermesError {
                guard self.isLoginCurrent(accountId: acc.id, version: loginVersion) else { return }
                if err.isAuthExpired {
                    self.markAuthExpired(accountId: acc.id, message: err.message)
                }
                self.mutateAssistantMessage(scope: currentScope, messageId: assistantMsgId) { msg in
                    msg.delivery = .failed
                    msg.errorDetail = err.message
                }
                self.bannerError = err.message
                self.finishTurn(botId: botId)
            } catch {
                guard self.isLoginCurrent(accountId: acc.id, version: loginVersion) else { return }
                let detail = HermesValidation.redactSecrets(error.localizedDescription)
                self.mutateAssistantMessage(scope: currentScope, messageId: assistantMsgId) { msg in
                    msg.delivery = .failed
                    msg.errorDetail = detail
                }
                self.bannerError = detail
                self.finishTurn(botId: botId)
            }
        }
        activeTasksByBot[botId] = task
    }

    public func stopGeneration(botId: String) {
        activeTasksByBot[botId]?.cancel()
        activeTasksByBot.removeValue(forKey: botId)
        guard let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot) else {
            finishTurn(botId: botId)
            return
        }
        let runId = activeRunIdByBot[botId]
        Task {
            switch acc.authMode {
            case .dashboard:
                if let sid = bot.activeSessionId, !sid.hasPrefix("draft-") {
                    try? await dashboardClient.interruptSession(accountId: acc.id, baseURL: acc.baseURL, profile: bot.profileName, sessionId: sid, proxy: acc.proxy)
                }
            case .apiKey:
                if let runId {
                    let key = try? keychain.loadAPIKey(for: acc.id)
                    await apiClient.stopRun(baseURL: acc.baseURL, apiKey: key, runId: runId, proxy: acc.proxy)
                }
            }
        }
        finishTurn(botId: botId)
    }

    // MARK: - Approval & Clarify Responses

    public func respondToApproval(botId: String, approval: ApprovalRequest, decision: ApprovalDecision) async {
        guard let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot) else { return }
        approvalsByBot[botId]?.removeAll { $0.id == approval.id }
        do {
            switch acc.authMode {
            case .dashboard:
                try await dashboardClient.decideApproval(
                    accountId: acc.id,
                    baseURL: acc.baseURL,
                    profile: bot.profileName,
                    sessionId: approval.sessionId,
                    approvalId: approval.id,
                    decision: decision,
                    proxy: acc.proxy
                )
            case .apiKey:
                if let runId = approval.runId ?? activeRunIdByBot[botId] {
                    let key = try? keychain.loadAPIKey(for: acc.id)
                    try await apiClient.decideApproval(
                        baseURL: acc.baseURL,
                        apiKey: key,
                        runId: runId,
                        approvalId: approval.id,
                        decision: decision,
                        proxy: acc.proxy
                    )
                }
            }
        } catch {
            bannerError = error.localizedDescription
        }
    }

    public func respondToClarify(botId: String, clarify: ClarifyRequest, answer: String) async {
        guard let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot),
              acc.authMode == .dashboard else { return }
        clarifiesByBot[botId]?.removeAll { $0.id == clarify.id }
        do {
            try await dashboardClient.decideClarify(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                sessionId: clarify.sessionId,
                clarifyId: clarify.id,
                answer: answer,
                proxy: acc.proxy
            )
        } catch {
            bannerError = error.localizedDescription
        }
    }

    // MARK: - Internal State Mutations

    private func mutateAssistantMessage(scope: String, messageId: String, mutate: (inout ChatMessage) -> Void) {
        guard var list = messagesByScope[scope],
              let idx = list.firstIndex(where: { $0.id == messageId }) else { return }
        mutate(&list[idx])
        messagesByScope[scope] = list
    }

    private func finishTurn(botId: String) {
        streamingBotIds.remove(botId)
        activityTextByBot.removeValue(forKey: botId)
        activeTasksByBot.removeValue(forKey: botId)
        activeRunIdByBot.removeValue(forKey: botId)
        scheduleSave()
    }

    private func markAuthExpired(accountId: String, message: String) {
        guard let idx = accounts.firstIndex(where: { $0.id == accountId }) else { return }
        accounts[idx].authExpired = true
        accounts[idx].signedIn = false
        accounts[idx].lastError = message
        bannerError = message
        scheduleSave()
    }
}
