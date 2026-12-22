import Foundation
import Observation

/// Central `@MainActor @Observable` workspace coordinator for the native macOS Hermes Bot app.
/// Enforces:
/// - Login-version fencing (`loginVersions`)
/// - `HISTORY-1` session history versioning & deletion tombstones (`historyGuard`)
/// - `CREATE-1` unified per-bot session creation guard & lock (`creatingSessionBots`)
/// - Per-bot FIFO send queue, Steer, Stop & Send, retry (preserving attachments), and `ReplyWatchdog`
/// - Non-blocking atomic workspace persistence without ever writing raw secrets to disk
@MainActor
@Observable
public final class WorkspaceStore {
    public var accounts: [AccountRecord] = []
    public var bots: [BotProfile] = []
    public var selectedBotId: String?
    public var groupRooms: [GroupChatRoom] = []
    public var selectedGroupRoomId: String?
    public var groupStatesByRoom: [String: GroupChatState] = [:]
    public var groupEventsByRoom: [String: [GroupChatEvent]] = [:]
    public var groupCursorsByRoom: [String: Int] = [:]
    public var sessionsByBot: [String: [SessionSummary]] = [:]
    public var messagesByScope: [String: [ChatMessage]] = [:]
    public var paginationByScope: [String: SessionPaginationState] = [:]
    public var preferences: AppPreferences = AppPreferences()

    // Live per-bot runtime state (not persisted)
    public var streamingBotIds: Set<String> = []
    public var activityTextByBot: [String: String] = [:]
    public var liveToolsByBot: [String: [ToolCallView]] = [:]
    public var subagentsByBot: [String: [SubagentView]] = [:]
    public var backgroundProcessesByBot: [String: [BackgroundProcessView]] = [:]
    public var approvalsByBot: [String: [ApprovalRequest]] = [:]
    public var clarifiesByBot: [String: [ClarifyRequest]] = [:]
    public var sessionDetailsByBot: [String: SessionDetails] = [:]
    public var queuedSendsByBot: [String: [QueuedSendItem]] = [:]
    public var loadingEarlierScopes: Set<String> = []
    public var syncingSessionScopes: Set<String> = []
    public var syncingBotIds: Set<String> = []
    public var rewindingScopes: Set<String> = []
    public var draftsByScope: [String: String] = [:]
    public var bannerError: String?
    public var isSyncingGateways: Bool = false
    public let voiceController = VoiceInputController()
    public let speechController = SpeechPlaybackController()
    public let gatewaySettingsCache = GatewaySettingsCache()
    public let mcpOAuthCoordinator = MCPOAuthLoopbackCoordinator()
    public var sessionModelByBot: [String: SessionModelState] = [:]

    // Concurrency guards (mirrors docs/architecture.md HISTORY-1, CREATE-1, loginVersion fencing & ReplyWatchdog)
    private var loginVersions: [String: UInt64] = [:]
    private var historyGuard = SessionHistoryGuard()
    private var creatingSessionBots: Set<String> = []
    private var activeTasksByBot: [String: Task<Void, Never>] = [:]
    private var activeRunIdByBot: [String: String] = [:]
    private var activeStreamContextByBot: [String: ActiveTurnContext] = [:]
    private var replyWatchdog = ReplyWatchdog()
    private var watchdogTask: Task<Void, Never>?
    private var saveTask: Task<Void, Never>?
    private var lastForegroundSyncAt: Date = .distantPast

    private struct ActiveTurnContext {
        let accountId: String
        let loginVersion: UInt64
        var sessionId: String?
        var scope: String
        let userMessageId: String
        let assistantMessageId: String
    }

    private let dashboardClient: any DashboardGatewayProtocol
    private let groupClient: (any GroupChatGatewayProtocol)?
    public let modelsClient: (any DashboardModelsGatewayProtocol)?
    public let skillsToolsMCPClient: (any DashboardSkillsToolsMCPGatewayProtocol)?
    public let memoryWorkspaceClient: (any DashboardMemoryApprovalsWorkspaceGatewayProtocol)?
    public let cronChannelsOpsClient: (any DashboardCronChannelsOpsGatewayProtocol)?
    private let apiClient: any APIGatewayProtocol
    private let keychain: KeychainStore
    private let persistence: WorkspacePersistence
    private let mediaStore: AuthenticatedMediaStore

    public var concreteDashboardClient: HermesDashboardClient? {
        dashboardClient as? HermesDashboardClient
    }

    public init(
        dashboardClient: any DashboardGatewayProtocol = HermesDashboardClient(),
        groupClient: (any GroupChatGatewayProtocol)? = nil,
        modelsClient: (any DashboardModelsGatewayProtocol)? = nil,
        skillsToolsMCPClient: (any DashboardSkillsToolsMCPGatewayProtocol)? = nil,
        memoryWorkspaceClient: (any DashboardMemoryApprovalsWorkspaceGatewayProtocol)? = nil,
        cronChannelsOpsClient: (any DashboardCronChannelsOpsGatewayProtocol)? = nil,
        apiClient: any APIGatewayProtocol = HermesAPIClient(),
        keychain: KeychainStore = .shared,
        persistence: WorkspacePersistence = WorkspacePersistence(),
        mediaStore: AuthenticatedMediaStore = AuthenticatedMediaStore(diskDirectory: AuthenticatedMediaStore.defaultDiskCacheDirectory())
    ) {
        self.dashboardClient = dashboardClient
        self.groupClient = groupClient ?? (dashboardClient as? any GroupChatGatewayProtocol)
        self.modelsClient = modelsClient ?? (dashboardClient as? any DashboardModelsGatewayProtocol)
        self.skillsToolsMCPClient = skillsToolsMCPClient ?? (dashboardClient as? any DashboardSkillsToolsMCPGatewayProtocol)
        self.memoryWorkspaceClient = memoryWorkspaceClient ?? (dashboardClient as? any DashboardMemoryApprovalsWorkspaceGatewayProtocol)
        self.cronChannelsOpsClient = cronChannelsOpsClient ?? (dashboardClient as? any DashboardCronChannelsOpsGatewayProtocol)
        self.apiClient = apiClient
        self.keychain = keychain
        self.persistence = persistence
        self.mediaStore = mediaStore
    }

    public var selectedGroupRoom: GroupChatRoom? {
        guard let id = selectedGroupRoomId else { return nil }
        return groupRooms.first { $0.id == id }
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

    public func currentPagination(for bot: BotProfile) -> SessionPaginationState? {
        paginationByScope[conversationScope(botId: bot.id, sessionId: bot.activeSessionId)]
    }

    public func currentSessions(for bot: BotProfile) -> [SessionSummary] {
        sessionsByBot[bot.id] ?? []
    }

    public func queuedSends(for botId: String) -> [QueuedSendItem] {
        queuedSendsByBot[botId] ?? []
    }

    public func historyVersion(accountId: String, sessionId: String) -> UInt64 {
        historyGuard.currentVersion(accountId: accountId, sessionId: sessionId)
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
        self.sessionsByBot = snapshot.sessionsByBot
        self.messagesByScope = snapshot.messagesByScope
        self.preferences = snapshot.preferences

        for acc in accounts {
            loginVersions[acc.id] = 1
        }

        startWatchdogLoop()

        // Silently sync signed-in Dashboard gateways in background
        for acc in accounts where acc.authMode == .dashboard && acc.signedIn && !acc.authExpired {
            let ver = currentLoginVersion(for: acc.id)
            Task { [weak self] in
                try? await self?.syncDashboardProfiles(accountId: acc.id, expectedVersion: ver)
            }
        }
        // Also immediately refresh the selected API-key bot if applicable
        if let selected = selectedBot, let acc = account(for: selected), acc.authMode == .apiKey, acc.signedIn {
            Task { [weak self] in
                await self?.refreshSessions(for: selected)
            }
        }
    }

    public func draftText(for bot: BotProfile) -> String {
        draftsByScope[conversationScope(botId: bot.id, sessionId: bot.activeSessionId)] ?? ""
    }

    public func setDraftText(_ text: String, for bot: BotProfile) {
        let scope = conversationScope(botId: bot.id, sessionId: bot.activeSessionId)
        if text.isEmpty {
            draftsByScope.removeValue(forKey: scope)
        } else {
            draftsByScope[scope] = text
        }
    }

    public func isSyncingCurrentSession(for bot: BotProfile) -> Bool {
        if syncingBotIds.contains(bot.id) { return true }
        let scope = conversationScope(botId: bot.id, sessionId: bot.activeSessionId)
        return syncingSessionScopes.contains(scope)
    }

    public func scheduleSave() {
        saveTask?.cancel()
        let snapshot = makePersistedSnapshot()
        let storage = persistence
        saveTask = Task {
            try? await Task.sleep(nanoseconds: 350_000_000)
            guard !Task.isCancelled else { return }
            try? await storage.save(snapshot)
        }
    }

    public func flushSaveNow() {
        saveTask?.cancel()
        let snapshot = makePersistedSnapshot()
        let storage = persistence
        Task {
            try? await storage.save(snapshot)
        }
    }

    private func makePersistedSnapshot() -> PersistedWorkspace {
        PersistedWorkspace(
            accounts: accounts,
            bots: bots,
            selectedBotId: selectedBotId,
            messagesByScope: trimMessagesForPersistence(messagesByScope),
            sessionsByBot: sessionsByBot,
            preferences: preferences
        )
    }

    private func trimMessagesForPersistence(_ input: [String: [ChatMessage]]) -> [String: [ChatMessage]] {
        var out: [String: [ChatMessage]] = [:]
        for (scope, msgs) in input {
            let trimmed = msgs.suffix(120).map { msg -> ChatMessage in
                var copy = msg
                if copy.delivery == .streaming || copy.delivery == .sending || copy.delivery == .queued {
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
        speechController.handleAccountChanged(accountId: accountId, currentLoginVersion: next)
        gatewaySettingsCache.invalidateAccount(accountId, newLoginVersion: next)
        Task { [mcpOAuthCoordinator] in
            await mcpOAuthCoordinator.cleanupAccount(accountId)
        }
        return next
    }

    private func isLoginCurrent(accountId: String, version: UInt64) -> Bool {
        loginVersions[accountId] == version && accounts.contains(where: { $0.id == accountId })
    }

    // MARK: - Legacy Electron Non-Sensitive Metadata Import

    public func discoverElectronGateways(from url: URL = ElectronMetadataImporter.defaultAccountsFileURL()) -> [ElectronImportedGateway] {
        ElectronMetadataImporter.loadGateways(from: url)
    }

    // MARK: - Gateway Connection (Dashboard & API Key)

    public func connectDashboard(
        baseURL: String,
        username: String,
        password: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        bannerError = nil
        let result = try await dashboardClient.login(
            baseURL: baseURL,
            username: username,
            password: password,
            profile: "",
            proxy: proxy
        )

        let existingIndex = accounts.firstIndex {
            $0.authMode == .dashboard && $0.baseURL == result.baseURL && $0.dashboardUser?.lowercased() == result.user.lowercased()
        }
        let accountId = existingIndex.map { accounts[$0].id } ?? UUID().uuidString.lowercased()

        try keychain.saveDashboardCredential(result.credential, for: accountId)
        await dashboardClient.setAccess(result.access, for: accountId)
        let version = bumpLoginVersion(for: accountId)
        historyGuard.resetAccount(accountId)
        failQueuedSends(forAccount: accountId, reason: l10n.t("网关登录已更新，未发出的排队消息已取消", "Gateway login changed; queued messages were cancelled"))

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
        let accountBots = bots.filter { $0.accountId == accountId }
        let priorityBot = accountBots.first(where: { $0.id == selectedBotId }) ?? accountBots.first
        let otherBots = accountBots.filter { $0.id != priorityBot?.id }
        Task { [weak self] in
            guard let self else { return }
            if let priorityBot {
                await self.refreshSessions(for: priorityBot, refreshActiveMessages: true)
            }
            for other in otherBots {
                guard self.isLoginCurrent(accountId: accountId, version: version) else { break }
                await self.refreshSessions(for: other, refreshActiveMessages: false)
            }
            await self.refreshGroupChats(accountId: accountId)
        }
        scheduleSave()
    }

    public func deleteGateway(accountId: String) async {
        voiceController.cancel()
        speechController.stop()
        bumpLoginVersion(for: accountId)
        historyGuard.resetAccount(accountId)
        failQueuedSends(forAccount: accountId, reason: l10n.t("网关已移除，消息未发送", "Gateway removed; message not sent"))

        let affectedBotIds = bots.filter { $0.accountId == accountId }.map { $0.id }
        for botId in affectedBotIds {
            activeTasksByBot[botId]?.cancel()
            activeTasksByBot.removeValue(forKey: botId)
            activeStreamContextByBot.removeValue(forKey: botId)
            replyWatchdog.forget(botId: botId)
            streamingBotIds.remove(botId)
            liveToolsByBot.removeValue(forKey: botId)
            approvalsByBot.removeValue(forKey: botId)
            clarifiesByBot.removeValue(forKey: botId)
            queuedSendsByBot.removeValue(forKey: botId)
            sessionsByBot.removeValue(forKey: botId)
            for key in messagesByScope.keys where key.hasPrefix("\(botId)::") {
                messagesByScope.removeValue(forKey: key)
                paginationByScope.removeValue(forKey: key)
            }
        }
        bots.removeAll { $0.accountId == accountId }
        let removedRoomIds = Set(groupRooms.filter { $0.accountId == accountId }.map(\.id))
        groupRooms.removeAll { $0.accountId == accountId }
        for rid in removedRoomIds {
            groupStatesByRoom.removeValue(forKey: rid)
            groupEventsByRoom.removeValue(forKey: rid)
            groupCursorsByRoom.removeValue(forKey: rid)
        }
        if let selRoom = selectedGroupRoomId, removedRoomIds.contains(selRoom) {
            selectedGroupRoomId = nil
        }
        accounts.removeAll { $0.id == accountId }
        await mcpOAuthCoordinator.cleanupAccount(accountId)
        await dashboardClient.clearAccount(accountId)
        await mediaStore.clearAccount(accountId)
        keychain.deleteAllCredentials(for: accountId)
        if let current = selectedBotId, affectedBotIds.contains(current) {
            selectedBotId = bots.first?.id
        }
        scheduleSave()
    }

    public func handleSystemWake() async {
        for acc in accounts where acc.authMode == .dashboard && acc.signedIn && !acc.authExpired {
            try? await syncDashboardProfiles(accountId: acc.id)
        }
    }

    /// Triggered when the macOS app regains foreground focus so conversations updated
    /// on Electron / Web UI / Telegram sync automatically without manual clicking.
    public func handleAppDidBecomeActive() async {
        let now = Date()
        guard now.timeIntervalSince(lastForegroundSyncAt) >= 8.0 else { return }
        lastForegroundSyncAt = now
        await syncActiveConversation()
    }

    /// Manually or automatically syncs the currently selected bot's sessions + active transcript,
    /// or the currently selected group room.
    public func syncActiveConversation() async {
        if let roomId = selectedGroupRoomId {
            await refreshGroupRoom(roomKey: roomId)
            return
        }
        guard let bot = selectedBot else { return }
        await refreshSessions(for: bot, refreshActiveMessages: true)
    }

    public func openMainChat(for botId: String) async {
        guard let bot = bots.first(where: { $0.id == botId }) else { return }
        let sessions = sessionsByBot[botId] ?? []
        if let canonical = sessions.first(where: \.isCanonicalBotChat) {
            await selectSession(botId: botId, sessionId: canonical.id)
            return
        }
        await refreshSessions(for: bot, refreshActiveMessages: false)
        if let canonical = (sessionsByBot[botId] ?? []).first(where: \.isCanonicalBotChat) {
            await selectSession(botId: botId, sessionId: canonical.id)
        } else {
            _ = createNewSession(for: botId, title: "Bot Chat")
        }
    }

    // MARK: - Bot Selection, Customization & CREATE-1 Guard

    public func selectBot(_ botId: String) {
        selectedGroupRoomId = nil
        selectedBotId = botId
        if let idx = bots.firstIndex(where: { $0.id == botId }) {
            bots[idx].unreadCount = 0
            let bot = bots[idx]
            Task { await refreshSessions(for: bot) }
        }
        scheduleSave()
    }

    /// Returns the pinned hero leader bot if pinned and present (mirrors Electron `sidebarLeader`).
    public var pinnedLeaderBot: BotProfile? {
        guard let pid = preferences.pinnedBotId else { return nil }
        return bots.first(where: { $0.id == pid })
    }

    public func togglePinBot(_ botId: String) {
        if preferences.pinnedBotId == botId {
            preferences.pinnedBotId = nil
        } else {
            preferences.pinnedBotId = botId
        }
        scheduleSave()
    }

    /// Returns bots in the exact visual sidebar order (pinned leader first, then grouped in display order) for ⌘1–⌘9 & ⌥↑/⌥↓ shortcuts.
    public var sidebarOrderedBots: [BotProfile] {
        let leader = pinnedLeaderBot
        var order: [String] = []
        var grouped: [String: [BotProfile]] = [:]
        for bot in bots {
            if bot.id == leader?.id { continue }
            if grouped[bot.groupName] == nil {
                order.append(bot.groupName)
            }
            grouped[bot.groupName, default: []].append(bot)
        }
        let rest = order.flatMap { grouped[$0] ?? [] }
        return leader.map { [$0] + rest } ?? rest
    }

    @discardableResult
    public func selectBot(atSidebarIndex index: Int) -> Bool {
        let ordered = sidebarOrderedBots
        guard index >= 0, index < ordered.count else { return false }
        selectBot(ordered[index].id)
        return true
    }

    @discardableResult
    public func selectAdjacentBot(delta: Int) -> Bool {
        let ordered = sidebarOrderedBots
        guard !ordered.isEmpty else { return false }
        if let currentId = selectedBotId,
           let currentIdx = ordered.firstIndex(where: { $0.id == currentId }) {
            let nextIdx = (currentIdx + delta + ordered.count) % ordered.count
            selectBot(ordered[nextIdx].id)
            return true
        }
        selectBot(ordered[0].id)
        return true
    }

    // MARK: - Multi-Bot Group Chats (Phase 3)

    public func selectGroupRoom(_ roomKey: String) {
        selectedGroupRoomId = roomKey
        Task { await refreshGroupRoom(roomKey: roomKey) }
    }

    public func refreshGroupChats(accountId: String) async {
        guard let groupClient,
              let acc = accounts.first(where: { $0.id == accountId && $0.authMode == .dashboard && $0.signedIn }) else { return }
        let version = currentLoginVersion(for: accountId)
        let boundProfiles = Set(bots.filter { $0.accountId == accountId }.map(\.profileName))
        let defaultProfile = bots.first(where: { $0.accountId == accountId })?.profileName ?? "default"
        do {
            let fetched = try await groupClient.listGroupChats(
                accountId: accountId,
                baseURL: acc.baseURL,
                defaultProfile: defaultProfile,
                boundProfiles: boundProfiles.isEmpty ? [defaultProfile] : boundProfiles,
                proxy: acc.proxy
            )
            guard isLoginCurrent(accountId: accountId, version: version) else { return }
            groupRooms.removeAll { $0.accountId == accountId }
            groupRooms.append(contentsOf: fetched)
            groupRooms.sort { ($0.updatedAt ?? .distantPast) > ($1.updatedAt ?? .distantPast) }
        } catch {
            // Older gateways without group chats degrade silently
        }
    }

    public func refreshGroupRoom(roomKey: String) async {
        guard let groupClient,
              let room = groupRooms.first(where: { $0.id == roomKey }),
              let acc = accounts.first(where: { $0.id == room.accountId && $0.authMode == .dashboard }) else { return }
        let version = currentLoginVersion(for: acc.id)
        do {
            async let stateTask = groupClient.getGroupChatState(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: room.profile,
                roomId: room.roomId,
                proxy: acc.proxy
            )
            let sinceSeq = groupCursorsByRoom[roomKey] ?? 0
            async let logTask = groupClient.getGroupChatLog(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: room.profile,
                roomId: room.roomId,
                sinceSeq: sinceSeq,
                limit: 100,
                proxy: acc.proxy
            )
            let (state, logPage) = try await (stateTask, logTask)
            guard isLoginCurrent(accountId: acc.id, version: version) else { return }

            groupStatesByRoom[roomKey] = state
            if let idx = groupRooms.firstIndex(where: { $0.id == roomKey }) {
                groupRooms[idx] = state.room
            }
            let merged = GroupChatLogMerger.merge(
                existing: groupEventsByRoom[roomKey] ?? [],
                incoming: logPage.events
            )
            groupEventsByRoom[roomKey] = merged.events
            groupCursorsByRoom[roomKey] = max(logPage.cursor, merged.cursor)
        } catch let err as HermesError {
            guard isLoginCurrent(accountId: acc.id, version: version) else { return }
            if err.isAuthExpired { markAuthExpired(accountId: acc.id, message: err.message) }
            bannerError = err.message
        } catch {
            if isLoginCurrent(accountId: acc.id, version: version) {
                bannerError = HermesValidation.redactSecrets(error.localizedDescription)
            }
        }
    }

    public func sendGroupMessage(roomKey: String, rawText: String, attachments: [AttachmentItem] = []) async {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (!trimmed.isEmpty || !attachments.isEmpty),
              let groupClient,
              let room = groupRooms.first(where: { $0.id == roomKey }),
              let acc = accounts.first(where: { $0.id == room.accountId && $0.authMode == .dashboard }) else { return }
        let version = currentLoginVersion(for: acc.id)
        do {
            var uploaded: [GroupChatAttachment] = []
            for item in attachments {
                guard let b64 = item.base64Data else { continue }
                let kind = item.isImage ? "image" : (item.mimeType.lowercased() == "application/pdf" ? "pdf" : "file")
                let up = try await groupClient.uploadGroupChatAttachment(
                    accountId: acc.id,
                    baseURL: acc.baseURL,
                    profile: room.profile,
                    roomId: room.roomId,
                    name: item.name,
                    mime: item.mimeType,
                    kind: kind,
                    dataBase64: b64,
                    proxy: acc.proxy
                )
                uploaded.append(up)
            }
            let event = try await groupClient.sendGroupChatMessage(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: room.profile,
                roomId: room.roomId,
                eventId: UUID().uuidString.lowercased(),
                text: trimmed,
                attachments: uploaded,
                proxy: acc.proxy
            )
            guard isLoginCurrent(accountId: acc.id, version: version) else { return }
            if let event {
                let merged = GroupChatLogMerger.merge(existing: groupEventsByRoom[roomKey] ?? [], incoming: [event])
                groupEventsByRoom[roomKey] = merged.events
                groupCursorsByRoom[roomKey] = max(groupCursorsByRoom[roomKey] ?? 0, merged.cursor)
            }
            await refreshGroupRoom(roomKey: roomKey)
        } catch {
            if isLoginCurrent(accountId: acc.id, version: version) {
                bannerError = HermesValidation.redactSecrets(error.localizedDescription)
            }
        }
    }

    public func createGroupRoom(accountId: String, name: String, members: [GroupChatMemberInput]) async throws -> GroupChatRoom {
        guard let groupClient,
              let acc = accounts.first(where: { $0.id == accountId && $0.authMode == .dashboard }) else {
            throw HermesError(message: "未找到可用的 Dashboard 网关")
        }
        let version = currentLoginVersion(for: accountId)
        let profile = members.first?.profile ?? bots.first(where: { $0.accountId == accountId })?.profileName ?? "default"
        let roomId = "room-\(UUID().uuidString.lowercased().prefix(12))"
        let created = try await groupClient.createGroupChat(
            accountId: accountId,
            baseURL: acc.baseURL,
            profile: profile,
            roomId: roomId,
            name: name,
            members: members,
            proxy: acc.proxy
        )
        guard isLoginCurrent(accountId: accountId, version: version) else {
            throw HermesError(message: "登录已更改，请重试")
        }
        groupRooms.insert(created, at: 0)
        selectedGroupRoomId = created.id
        await refreshGroupRoom(roomKey: created.id)
        return created
    }

    public func renameGroupRoom(roomKey: String, name: String) async throws {
        guard let groupClient,
              let room = groupRooms.first(where: { $0.id == roomKey }),
              let acc = accounts.first(where: { $0.id == room.accountId }) else { return }
        let version = currentLoginVersion(for: acc.id)
        let updated = try await groupClient.renameGroupChat(
            accountId: acc.id,
            baseURL: acc.baseURL,
            profile: room.profile,
            roomId: room.roomId,
            name: name,
            proxy: acc.proxy
        )
        guard isLoginCurrent(accountId: acc.id, version: version) else { return }
        if let idx = groupRooms.firstIndex(where: { $0.id == roomKey }) {
            groupRooms[idx] = updated
        }
        groupStatesByRoom[roomKey]?.room = updated
    }

    public func updateGroupMembers(roomKey: String, members: [GroupChatMemberInput]) async throws {
        guard let groupClient,
              let room = groupRooms.first(where: { $0.id == roomKey }),
              let acc = accounts.first(where: { $0.id == room.accountId }) else { return }
        let version = currentLoginVersion(for: acc.id)
        let expectedRevision = groupStatesByRoom[roomKey]?.room.revision ?? room.revision
        let updated = try await groupClient.updateGroupChatMembers(
            accountId: acc.id,
            baseURL: acc.baseURL,
            profile: room.profile,
            roomId: room.roomId,
            expectedRevision: expectedRevision,
            members: members,
            proxy: acc.proxy
        )
        guard isLoginCurrent(accountId: acc.id, version: version) else { return }
        if let idx = groupRooms.firstIndex(where: { $0.id == roomKey }) {
            groupRooms[idx] = updated
        }
        groupStatesByRoom[roomKey]?.room = updated
    }

    public func updateGroupContext(
        roomKey: String,
        purpose: String,
        notes: String,
        routing: GroupChatRouting?,
        leadMemberId: String?
    ) async throws {
        guard let groupClient,
              let room = groupRooms.first(where: { $0.id == roomKey }),
              let acc = accounts.first(where: { $0.id == room.accountId }) else { return }
        let version = currentLoginVersion(for: acc.id)
        let ctx = try await groupClient.updateGroupChatContext(
            accountId: acc.id,
            baseURL: acc.baseURL,
            profile: room.profile,
            roomId: room.roomId,
            purpose: purpose,
            notes: notes,
            routing: routing,
            leadMemberId: leadMemberId,
            proxy: acc.proxy
        )
        guard isLoginCurrent(accountId: acc.id, version: version) else { return }
        groupStatesByRoom[roomKey]?.context = ctx
    }

    public func stopGroupRoom(roomKey: String) async {
        guard let groupClient,
              let room = groupRooms.first(where: { $0.id == roomKey }),
              let acc = accounts.first(where: { $0.id == room.accountId }) else { return }
        do {
            _ = try await groupClient.stopGroupChat(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: room.profile,
                roomId: room.roomId,
                proxy: acc.proxy
            )
            await refreshGroupRoom(roomKey: roomKey)
        } catch {
            bannerError = HermesValidation.redactSecrets(error.localizedDescription)
        }
    }

    public func continueGroupRoom(roomKey: String, discussionEventId: String) async {
        guard let groupClient,
              let room = groupRooms.first(where: { $0.id == roomKey }),
              let acc = accounts.first(where: { $0.id == room.accountId }) else { return }
        do {
            _ = try await groupClient.continueGroupChat(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: room.profile,
                roomId: room.roomId,
                discussionEventId: discussionEventId,
                proxy: acc.proxy
            )
            await refreshGroupRoom(roomKey: roomKey)
        } catch {
            bannerError = HermesValidation.redactSecrets(error.localizedDescription)
        }
    }

    public func retryGroupTask(roomKey: String, action: GroupChatPendingAction) async {
        guard let groupClient,
              let room = groupRooms.first(where: { $0.id == roomKey }),
              let acc = accounts.first(where: { $0.id == room.accountId }) else { return }
        do {
            try await groupClient.retryGroupChatTask(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: room.profile,
                roomId: room.roomId,
                taskId: action.taskId,
                memberId: action.memberId,
                executionGeneration: action.executionGeneration,
                proxy: acc.proxy
            )
            await refreshGroupRoom(roomKey: roomKey)
        } catch {
            bannerError = HermesValidation.redactSecrets(error.localizedDescription)
        }
    }

    public func approveGroupAction(roomKey: String, action: GroupChatPendingAction, choice: String) async {
        guard let groupClient,
              let requestId = action.requestId,
              let room = groupRooms.first(where: { $0.id == roomKey }),
              let acc = accounts.first(where: { $0.id == room.accountId }) else { return }
        do {
            try await groupClient.approveGroupChatAction(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: room.profile,
                roomId: room.roomId,
                memberId: action.memberId,
                taskId: action.taskId,
                executionGeneration: action.executionGeneration,
                requestId: requestId,
                choice: choice,
                proxy: acc.proxy
            )
            await refreshGroupRoom(roomKey: roomKey)
        } catch {
            bannerError = HermesValidation.redactSecrets(error.localizedDescription)
        }
    }

    public func disbandGroupRoom(roomKey: String) async throws {
        guard let groupClient,
              let room = groupRooms.first(where: { $0.id == roomKey }),
              let acc = accounts.first(where: { $0.id == room.accountId }) else { return }
        let version = currentLoginVersion(for: acc.id)
        try await groupClient.disbandGroupChat(
            accountId: acc.id,
            baseURL: acc.baseURL,
            profile: room.profile,
            roomId: room.roomId,
            proxy: acc.proxy
        )
        guard isLoginCurrent(accountId: acc.id, version: version) else { return }
        groupRooms.removeAll { $0.id == roomKey }
        groupStatesByRoom.removeValue(forKey: roomKey)
        groupEventsByRoom.removeValue(forKey: roomKey)
        groupCursorsByRoom.removeValue(forKey: roomKey)
        if selectedGroupRoomId == roomKey {
            selectedGroupRoomId = nil
        }
    }

    public func downloadGroupAttachment(roomKey: String, eventId: String, attachment: GroupChatAttachment, to destinationURL: URL) async throws {
        guard let groupClient,
              let room = groupRooms.first(where: { $0.id == roomKey }),
              let acc = accounts.first(where: { $0.id == room.accountId }) else { return }
        let result = try await groupClient.downloadGroupChatAttachment(
            accountId: acc.id,
            baseURL: acc.baseURL,
            profile: room.profile,
            roomId: room.roomId,
            eventId: eventId,
            attachmentId: attachment.attachmentId,
            proxy: acc.proxy
        )
        try AuthenticatedMediaStore.writeAtomically(data: result.data, to: destinationURL)
    }

    public func updateBotAvatar(botId: String, avatar: BotAvatarConfig) {
        guard let idx = bots.firstIndex(where: { $0.id == botId }) else { return }
        bots[idx].avatar = avatar
        scheduleSave()
    }

    /// Unified CREATE-1 eligibility check shared by all entry points (toolbar, inspector, ⌘N, command palette).
    public func sessionCreationBlockedReason(for botId: String) -> String? {
        guard let bot = bots.first(where: { $0.id == botId }) else {
            return l10n.t("请先选择可用的 Bot", "Please select an available Bot")
        }
        if creatingSessionBots.contains(botId) {
            return l10n.t("正在新建会话…", "Creating a new session…")
        }
        if let acc = account(for: bot), (!acc.signedIn || acc.authExpired) {
            return l10n.t("请先恢复连接", "Please reconnect the gateway first")
        }
        if let approvals = approvalsByBot[botId], !approvals.isEmpty {
            return l10n.t("请先处理当前会话的待办事项", "Please resolve pending approvals first")
        }
        if let clarifies = clarifiesByBot[botId], !clarifies.isEmpty {
            return l10n.t("请先处理当前会话的待办事项", "Please answer pending questions first")
        }
        if streamingBotIds.contains(botId) {
            return l10n.t("请先等待或停止当前回复", "Wait for or stop the current reply first")
        }
        let currentMsgs = currentMessages(for: bot)
        if currentMsgs.contains(where: { $0.role == .user && $0.delivery == .sending }) {
            return l10n.t("请等待当前消息送达", "Please wait for the current message to deliver")
        }
        return nil
    }

    @discardableResult
    public func createNewSession(for botId: String, title: String? = nil) -> Bool {
        guard sessionCreationBlockedReason(for: botId) == nil,
              let idx = bots.firstIndex(where: { $0.id == botId }) else {
            return false
        }
        creatingSessionBots.insert(botId)
        defer { creatingSessionBots.remove(botId) }

        let draftId = "draft-\(UUID().uuidString.lowercased().prefix(8))"
        let resolvedTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines)
        let draft = SessionSummary(
            id: draftId,
            title: (resolvedTitle?.isEmpty == false ? resolvedTitle! : l10n.t("新对话", "New Chat")),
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
        return true
    }

    // MARK: - Sessions: List, Select, Paginate, Rename, Rewind, Delete (HISTORY-1 guarded)

    public func refreshSessions(for bot: BotProfile, refreshActiveMessages: Bool = true) async {
        guard let acc = account(for: bot), acc.signedIn else { return }
        let version = currentLoginVersion(for: acc.id)
        syncingBotIds.insert(bot.id)
        defer { syncingBotIds.remove(bot.id) }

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
            let filtered = list.filter { !historyGuard.isDeleted(accountId: acc.id, sessionId: $0.id) }
            // Keep canonical "Bot Chat" pinned at the top of non-draft sessions (matches HermesSessionsSection.tsx:137)
            let orderedRemote: [SessionSummary] = {
                if let main = filtered.first(where: \.isCanonicalBotChat) {
                    return [main] + filtered.filter { $0.id != main.id }
                }
                return filtered
            }()
            // Preserve active draft session if present
            let existingDrafts = (sessionsByBot[bot.id] ?? []).filter(\.isDraft)
            let draftIds = Set(existingDrafts.map(\.id))
            let mergedSessions = existingDrafts + orderedRemote.filter { !draftIds.contains($0.id) }
            sessionsByBot[bot.id] = mergedSessions

            // Read latest bot record after await so we don't inspect a stale struct snapshot
            guard let bIdx = bots.firstIndex(where: { $0.id == bot.id }) else { return }
            let currentActiveId = bots[bIdx].activeSessionId

            // Hydrate bot sidebar preview & activity timestamp from synced sessions
            let previewSource = mergedSessions.first(where: { $0.id == currentActiveId && !($0.preview?.isEmpty ?? true) })
                ?? mergedSessions.first(where: { !$0.isDraft && !$0.archived && !($0.preview?.isEmpty ?? true) })
                ?? mergedSessions.first(where: { !$0.isDraft && !$0.archived })
            if let source = previewSource {
                if let preview = source.preview, !preview.isEmpty {
                    bots[bIdx].lastPreview = preview
                }
                if bots[bIdx].lastActivityAt == nil || source.updatedAt > (bots[bIdx].lastActivityAt ?? .distantPast) {
                    bots[bIdx].lastActivityAt = source.updatedAt
                }
            }

            let activeIsDraft = currentActiveId?.hasPrefix("draft-") == true
            let activeExistsInList = currentActiveId != nil && mergedSessions.contains(where: { $0.id == currentActiveId })
            let shouldResolveNewActive = currentActiveId == nil || (!activeIsDraft && !activeExistsInList && !streamingBotIds.contains(bot.id))

            if shouldResolveNewActive {
                let preferred = filtered.first(where: \.isCanonicalBotChat)
                    ?? filtered.first(where: { !$0.archived })
                    ?? mergedSessions.first
                if let target = preferred {
                    bots[bIdx].activeSessionId = target.id
                    scheduleSave()
                    if refreshActiveMessages && !target.isDraft {
                        await refreshSessionMessages(botId: bot.id, sessionId: target.id, botOverride: bots[bIdx])
                    }
                    return
                }
            } else if refreshActiveMessages,
                      let activeId = currentActiveId,
                      !activeIsDraft,
                      !streamingBotIds.contains(bot.id) {
                scheduleSave()
                await refreshSessionMessages(botId: bot.id, sessionId: activeId, botOverride: bots[bIdx])
                return
            }
            scheduleSave()
        } catch let err as HermesError {
            guard isLoginCurrent(accountId: acc.id, version: version) else { return }
            if err.isAuthExpired { markAuthExpired(accountId: acc.id, message: err.message) }
        } catch {
            // Silently preserve cached session list on transient network errors
        }
    }

    public func selectSession(botId: String, sessionId: String) async {
        guard let idx = bots.firstIndex(where: { $0.id == botId }) else { return }
        bots[idx].activeSessionId = sessionId
        let bot = bots[idx]
        scheduleSave()

        await refreshSessionMessages(botId: botId, sessionId: sessionId, botOverride: bot)
    }

    /// Authoritative latest-page history fetch guarded by `HISTORY-1` (`HistoryReadToken`).
    public func refreshSessionMessages(
        botId: String,
        sessionId: String,
        limit: Int = 50,
        botOverride: BotProfile? = nil
    ) async {
        guard !sessionId.hasPrefix("draft-"),
              let bot = botOverride ?? bots.first(where: { $0.id == botId }),
              let acc = account(for: bot),
              acc.authMode == .dashboard else { return }

        let version = currentLoginVersion(for: acc.id)
        let token = historyGuard.beginRead(accountId: acc.id, loginVersion: version, sessionId: sessionId)
        let scope = conversationScope(botId: botId, sessionId: sessionId)
        syncingSessionScopes.insert(scope)
        defer { syncingSessionScopes.remove(scope) }

        do {
            let page = try await dashboardClient.getSessionMessagesPage(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                sessionId: sessionId,
                limit: limit,
                offset: 0,
                beforeCursor: nil,
                proxy: acc.proxy
            )
            commitHistoryPage(
                page,
                botId: botId,
                token: token,
                mode: .replaceLatest
            )
        } catch let err as HermesError where err.isAuthExpired {
            guard isLoginCurrent(accountId: acc.id, version: version) else { return }
            markAuthExpired(accountId: acc.id, message: err.message)
        } catch {
            // Keep existing locally cached messages if offline
        }
    }

    /// Loads an older page of history (`beforeCursor` with automatic `offset` fallback) or an archive read,
    /// fenced by `HISTORY-1` so stale archive reads can never overwrite a rewind or deleted session.
    @discardableResult
    public func loadEarlierMessages(
        botId: String,
        sessionId explicitSessionId: String? = nil,
        limit: Int = 50,
        forceArchiveRead: Bool = false
    ) async -> Bool {
        guard let bot = bots.first(where: { $0.id == botId }),
              let sessionId = explicitSessionId ?? bot.activeSessionId,
              !sessionId.hasPrefix("draft-"),
              let acc = account(for: bot),
              acc.authMode == .dashboard else { return false }

        let scope = conversationScope(botId: botId, sessionId: sessionId)
        let existingPagination = paginationByScope[scope]
        if !forceArchiveRead {
            guard existingPagination?.hasMore == true else { return false }
            guard !loadingEarlierScopes.contains(scope) else { return false }
        }

        let version = currentLoginVersion(for: acc.id)
        let token = historyGuard.beginRead(accountId: acc.id, loginVersion: version, sessionId: sessionId)
        let currentCount = messagesByScope[scope]?.count ?? 0
        let requestOffset = existingPagination?.nextOffset ?? currentCount
        let requestCursor = existingPagination?.cursorFallback == true ? nil : existingPagination?.nextCursor

        loadingEarlierScopes.insert(scope)
        defer { loadingEarlierScopes.remove(scope) }

        do {
            let page = try await dashboardClient.getSessionMessagesPage(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                sessionId: sessionId,
                limit: limit,
                offset: requestOffset,
                beforeCursor: requestCursor,
                proxy: acc.proxy
            )
            return commitHistoryPage(
                page,
                botId: botId,
                token: token,
                mode: .prependOlder
            )
        } catch let err as HermesError where err.isAuthExpired {
            guard isLoginCurrent(accountId: acc.id, version: version) else { return false }
            markAuthExpired(accountId: acc.id, message: err.message)
            return false
        } catch {
            return false
        }
    }

    @discardableResult
    private func commitHistoryPage(
        _ page: SessionMessagesPage,
        botId: String,
        token: HistoryReadToken,
        mode: HistoryMergeMode
    ) -> Bool {
        let accountExists = accounts.contains { $0.id == token.accountId }
        guard historyGuard.canCommit(
            token: token,
            currentLoginVersion: currentLoginVersion(for: token.accountId),
            accountExists: accountExists
        ) else {
            return false
        }
        guard bots.contains(where: { $0.id == botId && $0.accountId == token.accountId }) else {
            return false
        }

        let scope = conversationScope(botId: botId, sessionId: token.sessionId)
        let existing = messagesByScope[scope] ?? []
        let merged = SessionHistoryGuard.mergeMessages(
            remote: page.messages,
            existing: existing,
            mode: mode
        )
        messagesByScope[scope] = merged
        paginationByScope[scope] = page.pagination

        // Update sidebar preview & last activity from latest visible message on authoritative refresh
        if mode == .replaceLatest,
           let bIdx = bots.firstIndex(where: { $0.id == botId }),
           bots[bIdx].activeSessionId == token.sessionId,
           let latestMsg = merged.last(where: { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) {
            if let clean = HermesTranscriptSanitizer.sanitizePreview(latestMsg.text, maxLength: 140) {
                bots[bIdx].lastPreview = clean
            }
            if bots[bIdx].lastActivityAt == nil || latestMsg.createdAt > (bots[bIdx].lastActivityAt ?? .distantPast) {
                bots[bIdx].lastActivityAt = latestMsg.createdAt
            }
        }
        scheduleSave()
        return true
    }

    public func togglePinSession(botId: String, sessionId: String) async throws {
        guard let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot),
              let sIdx = sessionsByBot[botId]?.firstIndex(where: { $0.id == sessionId }) else { return }
        let nextPinned = !(sessionsByBot[botId]?[sIdx].pinned ?? false)
        if sessionId.hasPrefix("draft-") || acc.authMode != .dashboard {
            sessionsByBot[botId]?[sIdx].pinned = nextPinned
            if let current = sessionsByBot[botId] {
                sessionsByBot[botId] = VisibleSessionRowMapper.sortRows(current)
            }
            scheduleSave()
            return
        }
        let version = currentLoginVersion(for: acc.id)
        try await dashboardClient.updateSession(
            accountId: acc.id,
            baseURL: acc.baseURL,
            profile: bot.profileName,
            sessionId: sessionId,
            title: nil,
            pinned: nextPinned,
            archived: nil,
            proxy: acc.proxy
        )
        guard isLoginCurrent(accountId: acc.id, version: version),
              !historyGuard.isDeleted(accountId: acc.id, sessionId: sessionId) else { return }
        if let idx = sessionsByBot[botId]?.firstIndex(where: { $0.id == sessionId }) {
            sessionsByBot[botId]?[idx].pinned = nextPinned
            if let current = sessionsByBot[botId] {
                let drafts = current.filter(\.isDraft)
                let nonDrafts = VisibleSessionRowMapper.sortRows(current.filter { !$0.isDraft })
                sessionsByBot[botId] = drafts + nonDrafts
            }
        }
        scheduleSave()
    }

    public func renameSession(botId: String, sessionId: String, newTitle: String) async throws {
        let trimmed = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot) else { return }

        if sessionId.hasPrefix("draft-") || acc.authMode != .dashboard {
            if let sIdx = sessionsByBot[botId]?.firstIndex(where: { $0.id == sessionId }) {
                sessionsByBot[botId]?[sIdx].title = trimmed
                scheduleSave()
            }
            return
        }

        let version = currentLoginVersion(for: acc.id)
        try await dashboardClient.updateSession(
            accountId: acc.id,
            baseURL: acc.baseURL,
            profile: bot.profileName,
            sessionId: sessionId,
            title: trimmed,
            pinned: nil,
            archived: nil,
            proxy: acc.proxy
        )
        guard isLoginCurrent(accountId: acc.id, version: version),
              !historyGuard.isDeleted(accountId: acc.id, sessionId: sessionId) else { return }
        if let sIdx = sessionsByBot[botId]?.firstIndex(where: { $0.id == sessionId }) {
            sessionsByBot[botId]?[sIdx].title = trimmed
        }
        scheduleSave()
    }

    /// Rewinds a Dashboard session to just before `targetMessageId` and enforces `HISTORY-1`:
    /// bumps `historyVersion` immediately on confirmation so any slower in-flight archive read
    /// is rejected, clears stale pagination/derived state for the target session only (leaving
    /// any newly selected session untouched), and refreshes authoritative history.
    @discardableResult
    public func rewindSession(
        botId: String,
        targetMessageId: Int,
        sessionId explicitSessionId: String? = nil
    ) async -> Bool {
        guard let bot = bots.first(where: { $0.id == botId }),
              let sessionId = explicitSessionId ?? bot.activeSessionId,
              !sessionId.hasPrefix("draft-"),
              let acc = account(for: bot),
              acc.authMode == .dashboard else {
            bannerError = l10n.t("当前会话不支持服务端回退", "Server rewind is only available for persisted Dashboard sessions")
            return false
        }

        let scope = conversationScope(botId: botId, sessionId: sessionId)
        if streamingBotIds.contains(botId) && bot.activeSessionId == sessionId {
            bannerError = l10n.t("当前会话仍在运行，请先停止当前回复后再回退", "Stop the active reply before rewinding")
            return false
        }
        guard !rewindingScopes.contains(scope) else { return false }
        rewindingScopes.insert(scope)
        defer { rewindingScopes.remove(scope) }

        let version = currentLoginVersion(for: acc.id)
        do {
            _ = try await dashboardClient.rewindSession(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                sessionId: sessionId,
                targetMessageId: targetMessageId,
                preserveCompactionHandoff: nil,
                proxy: acc.proxy
            )

            // Guard against account relogin/deletion/session deletion while rewind was in flight
            guard isLoginCurrent(accountId: acc.id, version: version),
                  !historyGuard.isDeleted(accountId: acc.id, sessionId: sessionId) else {
                return false
            }

            // HISTORY-1 fence: invalidate all older reads for this session immediately before cache cleanup & refresh
            historyGuard.invalidateSession(accountId: acc.id, sessionId: sessionId)
            paginationByScope.removeValue(forKey: scope)
            cancelQueuedSends(forBot: botId, sessionId: sessionId)

            // Prune local rows at or after targetMessageId optimistically so UI never flashes stale rows
            if var existing = messagesByScope[scope] {
                existing.removeAll { msg in
                    if let rowId = msg.storedRowId { return rowId >= targetMessageId }
                    return false
                }
                messagesByScope[scope] = existing
            }

            // Only clear live turn widgets if user is still viewing this exact session; never touch another session B
            if bots.first(where: { $0.id == botId })?.activeSessionId == sessionId {
                liveToolsByBot[botId] = []
                approvalsByBot[botId] = []
                clarifiesByBot[botId] = []
            }

            // Authoritative refresh under the bumped historyVersion
            await refreshSessionMessages(botId: botId, sessionId: sessionId)
            scheduleSave()
            return true
        } catch let err as HermesError {
            if isLoginCurrent(accountId: acc.id, version: version) {
                if err.isAuthExpired { markAuthExpired(accountId: acc.id, message: err.message) }
                bannerError = err.message
            }
            return false
        } catch {
            if isLoginCurrent(accountId: acc.id, version: version) {
                bannerError = HermesValidation.redactSecrets(error.localizedDescription)
            }
            return false
        }
    }

    public func deleteSession(botId: String, sessionId: String) async {
        guard let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot) else { return }

        // HISTORY-1 tombstone: block any in-flight reads from resurrecting this session
        historyGuard.markDeleted(accountId: acc.id, sessionId: sessionId)
        cancelQueuedSends(forBot: botId, sessionId: sessionId)

        let scope = conversationScope(botId: botId, sessionId: sessionId)
        sessionsByBot[botId]?.removeAll { $0.id == sessionId }
        messagesByScope.removeValue(forKey: scope)
        paginationByScope.removeValue(forKey: scope)

        if let idx = bots.firstIndex(where: { $0.id == botId }), bots[idx].activeSessionId == sessionId {
            bots[idx].activeSessionId = sessionsByBot[botId]?.first?.id
        }
        scheduleSave()

        if !sessionId.hasPrefix("draft-"), acc.authMode == .dashboard {
            try? await dashboardClient.deleteSession(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                sessionId: sessionId,
                proxy: acc.proxy
            )
        }
    }

    // MARK: - Sending, Queuing, Steer, Stop & Send, Retry

    public func sendMessage(
        botId: String,
        rawText: String,
        attachments: [AttachmentItem] = [],
        replyQuote: ReplyQuote? = nil,
        busyModeOverride: BusySendMode? = nil
    ) {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty,
              let botIdx = bots.firstIndex(where: { $0.id == botId }),
              let acc = account(for: bots[botIdx]) else { return }

        let outboundText: String
        if let quote = replyQuote, !quote.snippet.isEmpty {
            let quotedLines = quote.snippet
                .components(separatedBy: "\n")
                .prefix(4)
                .map { "> \($0)" }
                .joined(separator: "\n")
            outboundText = "\(quotedLines)\n\n\(trimmed)"
        } else {
            outboundText = trimmed
        }

        let bot = bots[botIdx]
        if streamingBotIds.contains(botId) {
            let effectiveMode = busyModeOverride ?? preferences.busySendMode
            switch effectiveMode {
            case .steer:
                if acc.authMode == .dashboard,
                   attachments.isEmpty,
                   let sid = bot.activeSessionId, !sid.hasPrefix("draft-") {
                    let scope = conversationScope(botId: botId, sessionId: sid)
                    var msgs = messagesByScope[scope] ?? []
                    msgs.append(ChatMessage(role: .user, text: trimmed, delivery: .sent, isSteer: true, replyQuote: replyQuote))
                    messagesByScope[scope] = msgs
                    Task {
                        try? await dashboardClient.steerMessage(
                            accountId: acc.id,
                            baseURL: acc.baseURL,
                            profile: bot.profileName,
                            sessionId: sid,
                            text: outboundText,
                            proxy: acc.proxy
                        )
                    }
                    scheduleSave()
                    return
                }
                enqueueSend(bot: bot, account: acc, text: outboundText, attachments: attachments)
                return

            case .queue:
                enqueueSend(bot: bot, account: acc, text: outboundText, attachments: attachments)
                return

            case .stopAndSend:
                stopAndSend(botId: botId, rawText: outboundText, attachments: attachments)
                return
            }
        }

        dispatchTurn(
            botId: botId,
            text: outboundText,
            displayText: trimmed,
            attachments: attachments,
            replyQuote: replyQuote,
            existingUserMessageId: nil,
            targetSessionOverride: nil
        )
    }

    public func stopAndSend(botId: String, rawText: String, attachments: [AttachmentItem] = []) {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty else { return }
        if streamingBotIds.contains(botId) {
            stopGeneration(botId: botId, drainQueue: false)
        }
        dispatchTurn(
            botId: botId,
            text: trimmed,
            displayText: trimmed,
            attachments: attachments,
            replyQuote: nil,
            existingUserMessageId: nil,
            targetSessionOverride: nil
        )
    }

    private func enqueueSend(bot: BotProfile, account: AccountRecord, text: String, attachments: [AttachmentItem]) {
        let scope = conversationScope(botId: bot.id, sessionId: bot.activeSessionId)
        let userMsgId = UUID().uuidString.lowercased()
        let queuedMsg = ChatMessage(
            id: userMsgId,
            role: .user,
            text: text,
            delivery: .queued,
            attachments: attachments
        )
        messagesByScope[scope, default: []].append(queuedMsg)
        let item = QueuedSendItem(
            botId: bot.id,
            accountId: account.id,
            sessionId: bot.activeSessionId,
            userMessageId: userMsgId,
            text: text,
            attachments: attachments
        )
        queuedSendsByBot[bot.id, default: []].append(item)
        scheduleSave()
    }

    public func cancelQueuedSend(botId: String, itemId: String) {
        guard var list = queuedSendsByBot[botId],
              let idx = list.firstIndex(where: { $0.id == itemId }) else { return }
        let removed = list.remove(at: idx)
        if list.isEmpty {
            queuedSendsByBot.removeValue(forKey: botId)
        } else {
            queuedSendsByBot[botId] = list
        }
        let scope = conversationScope(botId: botId, sessionId: removed.sessionId)
        messagesByScope[scope]?.removeAll { $0.id == removed.userMessageId && $0.delivery == .queued }
        scheduleSave()
    }

    private func cancelQueuedSends(forBot botId: String, sessionId: String) {
        guard var list = queuedSendsByBot[botId] else { return }
        list.removeAll { $0.sessionId == sessionId }
        if list.isEmpty {
            queuedSendsByBot.removeValue(forKey: botId)
        } else {
            queuedSendsByBot[botId] = list
        }
    }

    private func failQueuedSends(forAccount accountId: String, reason: String) {
        for botId in Array(queuedSendsByBot.keys) {
            guard var list = queuedSendsByBot[botId] else { continue }
            let affected = list.filter { $0.accountId == accountId }
            list.removeAll { $0.accountId == accountId }
            if list.isEmpty {
                queuedSendsByBot.removeValue(forKey: botId)
            } else {
                queuedSendsByBot[botId] = list
            }
            for item in affected {
                let scope = conversationScope(botId: botId, sessionId: item.sessionId)
                mutateMessage(scope: scope, messageId: item.userMessageId) { msg in
                    msg.delivery = .failed
                    msg.errorDetail = reason
                }
            }
        }
    }

    /// Retries a failed or stalled message while preserving its original text and attachments.
    @discardableResult
    public func retryMessage(botId: String, messageId: String) -> Bool {
        guard let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot) else { return false }
        let scope = conversationScope(botId: botId, sessionId: bot.activeSessionId)
        guard var list = messagesByScope[scope],
              let idx = list.firstIndex(where: { $0.id == messageId }) else { return false }

        let target = list[idx]
        let retryUserMsg: ChatMessage
        if target.role == .user, (target.delivery == .failed || target.delivery == .noReply) {
            retryUserMsg = target
            // Remove trailing failed assistant placeholder immediately following this user message if present
            if idx + 1 < list.count, list[idx + 1].role == .assistant,
               (list[idx + 1].delivery == .failed || list[idx + 1].delivery == .noReply) {
                list.remove(at: idx + 1)
            }
            list[idx].delivery = streamingBotIds.contains(botId) ? .queued : .sending
            list[idx].errorDetail = nil
            messagesByScope[scope] = list
        } else if target.role == .assistant,
                  (target.delivery == .failed || target.delivery == .noReply),
                  idx > 0, list[idx - 1].role == .user {
            retryUserMsg = list[idx - 1]
            list.remove(at: idx)
            list[idx - 1].delivery = streamingBotIds.contains(botId) ? .queued : .sending
            list[idx - 1].errorDetail = nil
            messagesByScope[scope] = list
        } else {
            return false
        }

        bannerError = nil
        if streamingBotIds.contains(botId) {
            let item = QueuedSendItem(
                botId: botId,
                accountId: acc.id,
                sessionId: bot.activeSessionId,
                userMessageId: retryUserMsg.id,
                text: retryUserMsg.text,
                attachments: retryUserMsg.attachments
            )
            queuedSendsByBot[botId, default: []].append(item)
            scheduleSave()
            return true
        }

        dispatchTurn(
            botId: botId,
            text: retryUserMsg.text,
            displayText: retryUserMsg.text,
            attachments: retryUserMsg.attachments,
            replyQuote: retryUserMsg.replyQuote,
            existingUserMessageId: retryUserMsg.id,
            targetSessionOverride: bot.activeSessionId
        )
        return true
    }

    private func dispatchTurn(
        botId: String,
        text: String,
        displayText: String? = nil,
        attachments: [AttachmentItem],
        replyQuote: ReplyQuote? = nil,
        existingUserMessageId: String?,
        targetSessionOverride: String?
    ) {
        guard let botIdx = bots.firstIndex(where: { $0.id == botId }),
              let acc = account(for: bots[botIdx]) else { return }

        let bot = bots[botIdx]
        let initialSessionId = targetSessionOverride ?? bot.activeSessionId
        let initialScope = conversationScope(botId: botId, sessionId: initialSessionId)
        let loginVersion = currentLoginVersion(for: acc.id)

        let userMsgId = existingUserMessageId ?? UUID().uuidString.lowercased()
        let assistantMsgId = UUID().uuidString.lowercased()
        let assistantPlaceholder = ChatMessage(id: assistantMsgId, role: .assistant, text: "", delivery: .streaming)

        var historySnapshot = messagesByScope[initialScope] ?? []
        let priorHistoryForAPI = historySnapshot.filter { $0.id != userMsgId }
        if let uIdx = historySnapshot.firstIndex(where: { $0.id == userMsgId }) {
            historySnapshot[uIdx].delivery = .sent
            historySnapshot[uIdx].errorDetail = nil
        } else {
            historySnapshot.append(ChatMessage(
                id: userMsgId,
                role: .user,
                text: displayText ?? text,
                delivery: .sent,
                attachments: attachments,
                replyQuote: replyQuote
            ))
        }
        historySnapshot.append(assistantPlaceholder)
        messagesByScope[initialScope] = historySnapshot

        bots[botIdx].lastPreview = (displayText ?? text).isEmpty ? "[\(attachments.count) 个附件]" : (displayText ?? text)
        bots[botIdx].lastActivityAt = Date()
        streamingBotIds.insert(botId)
        replyWatchdog.touch(botId: botId)
        activityTextByBot[botId] = l10n.t("思考中…", "Thinking…")
        liveToolsByBot[botId] = []
        subagentsByBot[botId] = []
        bannerError = nil
        activeStreamContextByBot[botId] = ActiveTurnContext(
            accountId: acc.id,
            loginVersion: loginVersion,
            sessionId: initialSessionId,
            scope: initialScope,
            userMessageId: userMsgId,
            assistantMessageId: assistantMsgId
        )
        scheduleSave()

        let task = Task { [weak self] in
            guard let self else { return }
            var currentSessionId = initialSessionId
            var currentScope = initialScope

            let handleEvent: @Sendable (GatewayStreamEvent) -> Void = { [weak self] event in
                Task { @MainActor in
                    guard let self, self.isLoginCurrent(accountId: acc.id, version: loginVersion) else { return }
                    self.replyWatchdog.touch(botId: botId)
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
                            if let oldId = currentSessionId, oldId.hasPrefix("draft-") {
                                self.sessionsByBot[botId]?.removeAll { $0.id == oldId }
                            }
                            if !(self.sessionsByBot[botId]?.contains(where: { $0.id == resolvedId }) ?? false) {
                                let title = String(text.prefix(36))
                                self.sessionsByBot[botId, default: []].insert(
                                    SessionSummary(id: resolvedId, title: title.isEmpty ? "Bot Chat" : title, model: bot.model, updatedAt: Date()),
                                    at: 0
                                )
                            }
                            // Re-scope any queued follow-ups created while on the draft session
                            if var queued = self.queuedSendsByBot[botId] {
                                for i in queued.indices where queued[i].sessionId == currentSessionId {
                                    queued[i].sessionId = resolvedId
                                }
                                self.queuedSendsByBot[botId] = queued
                            }
                            currentSessionId = resolvedId
                            currentScope = newScope
                            if var ctx = self.activeStreamContextByBot[botId] {
                                ctx.sessionId = resolvedId
                                ctx.scope = newScope
                                self.activeStreamContextByBot[botId] = ctx
                            }
                        }
                    case .runStarted(let runId):
                        self.activeRunIdByBot[botId] = runId
                    case .textDelta(let chunk):
                        self.activityTextByBot[botId] = self.l10n.t("回复中…", "Responding…")
                        self.mutateMessage(scope: currentScope, messageId: assistantMsgId) { msg in
                            msg.text += chunk
                            msg.delivery = .streaming
                        }
                    case .textReplace(let full):
                        self.mutateMessage(scope: currentScope, messageId: assistantMsgId) { msg in
                            msg.text = full
                            msg.delivery = .streaming
                        }
                    case .reasoningDelta(let chunk):
                        self.activityTextByBot[botId] = self.l10n.t("推理中…", "Reasoning…")
                        self.mutateMessage(scope: currentScope, messageId: assistantMsgId) { msg in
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
                        self.mutateMessage(scope: currentScope, messageId: assistantMsgId) { msg in
                            if let idx = msg.tools.firstIndex(where: { $0.id == tool.id }) {
                                msg.tools[idx] = tool
                            } else {
                                msg.tools.append(tool)
                            }
                        }
                    case .subagentUpdate(let subagent):
                        var list = self.subagentsByBot[botId] ?? []
                        if let idx = list.firstIndex(where: { $0.subagentId == subagent.subagentId }) {
                            var merged = list[idx]
                            merged.status = subagent.status
                            if subagent.goal != "子代理任务" { merged.goal = subagent.goal }
                            if let model = subagent.model { merged.model = model }
                            if let count = subagent.toolCount { merged.toolCount = count }
                            if let tool = subagent.lastTool { merged.lastTool = tool }
                            if let result = subagent.result { merged.result = result }
                            list[idx] = merged
                        } else {
                            list.append(subagent)
                        }
                        self.subagentsByBot[botId] = list
                    case .backgroundProcessCount:
                        Task { await self.refreshBackgroundProcesses(botId: botId) }
                    case .activity(_, let statusText):
                        if let statusText, !statusText.isEmpty {
                            self.activityTextByBot[botId] = statusText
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
                        self.mutateMessage(scope: currentScope, messageId: assistantMsgId) { msg in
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
                        self.finishTurn(botId: botId, reconcileAfter: true)
                    case .failed(let message):
                        self.mutateMessage(scope: currentScope, messageId: assistantMsgId) { msg in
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
                        text: text,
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
                        userText: text,
                        attachments: attachments,
                        proxy: acc.proxy,
                        onEvent: handleEvent
                    )
                }
                guard self.isLoginCurrent(accountId: acc.id, version: loginVersion) else { return }
                // Yield one tick so any queued MainActor event callbacks settle before closing out the turn.
                await Task.yield()
                if !Task.isCancelled && self.streamingBotIds.contains(botId) {
                    let finalScope = self.activeStreamContextByBot[botId]?.scope ?? currentScope
                    self.mutateMessage(scope: finalScope, messageId: assistantMsgId) { msg in
                        if msg.delivery == .streaming { msg.delivery = .sent }
                    }
                    self.finishTurn(botId: botId, reconcileAfter: true)
                }
            } catch is CancellationError {
                guard self.isLoginCurrent(accountId: acc.id, version: loginVersion) else { return }
                let finalScope = self.activeStreamContextByBot[botId]?.scope ?? currentScope
                self.mutateMessage(scope: finalScope, messageId: assistantMsgId) { msg in
                    if msg.delivery == .streaming { msg.delivery = .interrupted }
                }
                if self.streamingBotIds.contains(botId) {
                    self.finishTurn(botId: botId, drainQueue: false)
                }
            } catch let err as HermesError {
                guard self.isLoginCurrent(accountId: acc.id, version: loginVersion) else { return }
                if err.isAuthExpired {
                    self.markAuthExpired(accountId: acc.id, message: err.message)
                    self.failQueuedSends(forAccount: acc.id, reason: err.message)
                }
                let finalScope = self.activeStreamContextByBot[botId]?.scope ?? currentScope
                self.mutateMessage(scope: finalScope, messageId: assistantMsgId) { msg in
                    msg.delivery = .failed
                    msg.errorDetail = err.message
                }
                self.bannerError = err.message
                self.finishTurn(botId: botId, drainQueue: !err.isAuthExpired)
            } catch {
                guard self.isLoginCurrent(accountId: acc.id, version: loginVersion) else { return }
                let detail = HermesValidation.redactSecrets(error.localizedDescription)
                let finalScope = self.activeStreamContextByBot[botId]?.scope ?? currentScope
                self.mutateMessage(scope: finalScope, messageId: assistantMsgId) { msg in
                    msg.delivery = .failed
                    msg.errorDetail = detail
                }
                self.bannerError = detail
                self.finishTurn(botId: botId)
            }
        }
        activeTasksByBot[botId] = task
    }

    public func stopGeneration(botId: String, drainQueue: Bool = true) {
        if let ctx = activeStreamContextByBot[botId] {
            mutateMessage(scope: ctx.scope, messageId: ctx.assistantMessageId) { msg in
                if msg.delivery == .streaming { msg.delivery = .interrupted }
            }
        }
        activeTasksByBot[botId]?.cancel()
        activeTasksByBot.removeValue(forKey: botId)
        guard let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot) else {
            finishTurn(botId: botId, drainQueue: drainQueue)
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
        finishTurn(botId: botId, drainQueue: drainQueue)
    }

    // MARK: - Reply Watchdog

    private func startWatchdogLoop() {
        watchdogTask?.cancel()
        watchdogTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 10_000_000_000)
                guard !Task.isCancelled, let self else { break }
                self.checkWatchdog(now: Date())
            }
        }
    }

    /// Evaluates stalled streaming bots at `now`. Exposed for deterministic unit tests.
    @discardableResult
    public func checkWatchdog(now: Date = Date()) -> [String] {
        // Bots waiting for explicit user approval or clarify are excluded from silence timeout
        let eligible = streamingBotIds.filter { botId in
            let hasApprovals = !(approvalsByBot[botId]?.isEmpty ?? true)
            let hasClarifies = !(clarifiesByBot[botId]?.isEmpty ?? true)
            return !hasApprovals && !hasClarifies
        }
        let stalled = replyWatchdog.stalledBotIds(
            streamingBotIds: eligible,
            isBusy: { botId in
                (self.liveToolsByBot[botId] ?? []).contains(where: { $0.status == .running })
            },
            now: now
        )
        for botId in stalled {
            let notice = l10n.t(ReplyWatchdog.stalledMessageZh, ReplyWatchdog.stalledMessageEn)
            if let ctx = activeStreamContextByBot[botId] {
                mutateMessage(scope: ctx.scope, messageId: ctx.assistantMessageId) { msg in
                    if msg.delivery == .streaming {
                        msg.delivery = .noReply
                        msg.errorDetail = notice
                    }
                }
                mutateMessage(scope: ctx.scope, messageId: ctx.userMessageId) { msg in
                    msg.delivery = .noReply
                    msg.errorDetail = notice
                }
            }
            activeTasksByBot[botId]?.cancel()
            activeTasksByBot.removeValue(forKey: botId)
            bannerError = notice
            finishTurn(botId: botId, drainQueue: false)
        }
        return stalled
    }

    // MARK: - Approval & Clarify Responses

    public func respondToApproval(botId: String, approval: ApprovalRequest, decision: ApprovalDecision) async {
        guard let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot) else { return }
        approvalsByBot[botId]?.removeAll { $0.id == approval.id }
        replyWatchdog.touch(botId: botId)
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
        replyWatchdog.touch(botId: botId)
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

    private func mutateMessage(scope: String, messageId: String, mutate: (inout ChatMessage) -> Void) {
        guard var list = messagesByScope[scope],
              let idx = list.firstIndex(where: { $0.id == messageId }) else { return }
        mutate(&list[idx])
        messagesByScope[scope] = list
    }

    private func finishTurn(botId: String, drainQueue: Bool = true, reconcileAfter: Bool = false) {
        let finishedSessionId = activeStreamContextByBot[botId]?.sessionId
        let finishedAccountId = activeStreamContextByBot[botId]?.accountId
        let finishedLoginVersion = activeStreamContextByBot[botId]?.loginVersion
        streamingBotIds.remove(botId)
        replyWatchdog.forget(botId: botId)
        activityTextByBot.removeValue(forKey: botId)
        activeTasksByBot.removeValue(forKey: botId)
        activeRunIdByBot.removeValue(forKey: botId)
        activeStreamContextByBot.removeValue(forKey: botId)
        scheduleSave()

        if drainQueue {
            drainNextQueuedSend(for: botId)
        }

        // Reconcile server-assigned storedRowIds, generated session title, and latest transcript
        // shortly after a turn completes when idle so Rewind & cross-device sync stay accurate.
        if reconcileAfter,
           !streamingBotIds.contains(botId),
           let sid = finishedSessionId, !sid.hasPrefix("draft-"),
           let accId = finishedAccountId, let ver = finishedLoginVersion {
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: 450_000_000)
                guard let self,
                      self.isLoginCurrent(accountId: accId, version: ver),
                      !self.streamingBotIds.contains(botId),
                      let bot = self.bots.first(where: { $0.id == botId }),
                      let acc = self.account(for: bot),
                      acc.authMode == .dashboard else { return }
                await self.refreshSessions(for: bot, refreshActiveMessages: false)
                if !self.streamingBotIds.contains(botId),
                   self.bots.first(where: { $0.id == botId })?.activeSessionId == sid {
                    await self.refreshSessionMessages(botId: botId, sessionId: sid)
                }
            }
        }
    }

    private func drainNextQueuedSend(for botId: String) {
        guard !streamingBotIds.contains(botId),
              var queue = queuedSendsByBot[botId],
              !queue.isEmpty else { return }

        while !queue.isEmpty {
            let next = queue.removeFirst()
            if queue.isEmpty {
                queuedSendsByBot.removeValue(forKey: botId)
            } else {
                queuedSendsByBot[botId] = queue
            }
            guard let bot = bots.first(where: { $0.id == botId && $0.accountId == next.accountId }),
                  let acc = account(for: bot),
                  acc.signedIn, !acc.authExpired else {
                let scope = conversationScope(botId: botId, sessionId: next.sessionId)
                mutateMessage(scope: scope, messageId: next.userMessageId) { msg in
                    msg.delivery = .failed
                    msg.errorDetail = l10n.t("网关未连接，消息未发送，请重连后重试", "Gateway disconnected; message not sent")
                }
                continue
            }
            if let sid = next.sessionId, historyGuard.isDeleted(accountId: acc.id, sessionId: sid) {
                continue
            }
            dispatchTurn(
                botId: botId,
                text: next.text,
                displayText: next.text,
                attachments: next.attachments,
                replyQuote: nil,
                existingUserMessageId: next.userMessageId,
                targetSessionOverride: next.sessionId
            )
            return
        }
    }

    // MARK: - Authenticated Media, Subagents & Background Processes (Phase 2)

    public func loadAuthenticatedImage(botId: String, remotePath: String) async -> Data? {
        guard let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot),
              acc.authMode == .dashboard else { return nil }
        if let cached = await mediaStore.cachedData(accountId: acc.id, remotePath: remotePath) {
            return cached
        }
        let version = currentLoginVersion(for: acc.id)
        do {
            let data = try await dashboardClient.fetchChatMedia(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                remotePath: remotePath,
                proxy: acc.proxy
            )
            guard isLoginCurrent(accountId: acc.id, version: version) else { return nil }
            await mediaStore.store(data: data, accountId: acc.id, remotePath: remotePath)
            return data
        } catch {
            return nil
        }
    }

    public func downloadAttachment(botId: String, attachment: AttachmentItem, to destinationURL: URL) async throws {
        if let b64 = attachment.base64Data, let decoded = Data(base64Encoded: b64) {
            try AuthenticatedMediaStore.writeAtomically(data: decoded, to: destinationURL)
            return
        }
        if let local = attachment.localPath, FileManager.default.fileExists(atPath: local) {
            let data = try Data(contentsOf: URL(fileURLWithPath: local))
            try AuthenticatedMediaStore.writeAtomically(data: data, to: destinationURL)
            return
        }
        guard let remotePath = attachment.remotePath, !remotePath.isEmpty,
              let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot),
              acc.authMode == .dashboard else {
            throw HermesError(message: "附件没有可下载的数据源")
        }
        let data = try await dashboardClient.fetchChatMedia(
            accountId: acc.id,
            baseURL: acc.baseURL,
            profile: bot.profileName,
            remotePath: remotePath,
            proxy: acc.proxy
        )
        try AuthenticatedMediaStore.writeAtomically(data: data, to: destinationURL)
    }

    public func refreshBackgroundProcesses(botId: String) async {
        guard let bot = bots.first(where: { $0.id == botId }),
              let sessionId = bot.activeSessionId, !sessionId.hasPrefix("draft-"),
              let acc = account(for: bot), acc.authMode == .dashboard else { return }
        let version = currentLoginVersion(for: acc.id)
        do {
            let procs = try await dashboardClient.getBackgroundProcesses(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                sessionId: sessionId,
                proxy: acc.proxy
            )
            guard isLoginCurrent(accountId: acc.id, version: version) else { return }
            backgroundProcessesByBot[botId] = procs
        } catch {
            // Silently ignore unsupported gateways
        }
    }

    public func stopBackgroundProcess(botId: String, processId: String) async {
        guard let bot = bots.first(where: { $0.id == botId }),
              let sessionId = bot.activeSessionId, !sessionId.hasPrefix("draft-"),
              let acc = account(for: bot), acc.authMode == .dashboard else { return }
        do {
            try await dashboardClient.stopBackgroundProcess(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                sessionId: sessionId,
                processId: processId,
                proxy: acc.proxy
            )
            await refreshBackgroundProcesses(botId: botId)
        } catch {
            bannerError = error.localizedDescription
        }
    }

    // MARK: - Voice Input & TTS Playback Helpers (Phase 5)

    public func toggleVoiceInput(botId: String, onTranscript: @escaping (String) -> Void) {
        if voiceController.isRecording {
            Task { await voiceController.stopAndFinish(gateway: dashboardClient) }
            return
        }
        guard let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot),
              acc.authMode == .dashboard else {
            bannerError = l10n.t("语音输入需要连接 Hermes Dashboard 网关", "Voice input requires a Hermes Dashboard gateway")
            return
        }
        Task {
            await voiceController.startRecording(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                proxy: acc.proxy,
                gateway: dashboardClient,
                onFinal: onTranscript
            )
        }
    }

    public func retryCachedVoiceTranscription() {
        Task { await voiceController.retryCachedWAV(gateway: dashboardClient) }
    }

    public func toggleSpeakMessage(botId: String, message: ChatMessage) {
        guard let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot),
              acc.authMode == .dashboard else { return }
        let version = currentLoginVersion(for: acc.id)
        speechController.toggleSpeak(
            messageId: message.id,
            text: message.text,
            accountId: acc.id,
            loginVersion: version,
            baseURL: acc.baseURL,
            profile: bot.profileName,
            proxy: acc.proxy,
            gateway: dashboardClient,
            isLoginStillCurrent: { [weak self] in
                guard let self else { return false }
                return self.isLoginCurrent(accountId: acc.id, version: version)
            }
        )
    }

    public func syncIntelligentUISkillToAllGateways() async -> (synced: Int, skipped: Int, failed: Int) {
        var synced = 0
        var skipped = 0
        var failed = 0
        for acc in accounts where acc.authMode == .dashboard && acc.signedIn && !acc.authExpired {
            let profiles = Array(Set(bots.filter { $0.accountId == acc.id }.map(\.profileName)))
            for profile in (profiles.isEmpty ? ["default"] : profiles) {
                do {
                    let updated = try await dashboardClient.syncIntelligentUISkill(
                        accountId: acc.id,
                        baseURL: acc.baseURL,
                        profile: profile,
                        proxy: acc.proxy
                    )
                    if updated { synced += 1 } else { skipped += 1 }
                } catch {
                    failed += 1
                }
            }
        }
        return (synced, skipped, failed)
    }

    // MARK: - Models & Providers Shared Helpers (Phase 6A)

    public func loadModelCatalog(for bot: BotProfile, forceRefresh: Bool = false) async throws -> ModelCatalog {
        guard let acc = account(for: bot), acc.authMode == .dashboard, let client = modelsClient else {
            throw HermesError(message: "当前 Bot 未连接 Hermes Dashboard 网关")
        }
        let version = currentLoginVersion(for: acc.id)
        if !forceRefresh,
           let cached: (value: ModelCatalog, needsRevalidate: Bool) = gatewaySettingsCache.read(
               accountId: acc.id,
               section: .models,
               loginVersion: version
           ) {
            if cached.needsRevalidate {
                Task { [weak self] in
                    _ = try? await self?.loadModelCatalog(for: bot, forceRefresh: true)
                }
            }
            return cached.value
        }
        let fence = gatewaySettingsCache.beginRead(accountId: acc.id, section: .models, loginVersion: version)
        let catalog = try await client.getModelCatalog(
            accountId: acc.id,
            baseURL: acc.baseURL,
            profile: bot.profileName,
            proxy: acc.proxy
        )
        gatewaySettingsCache.commitRead(catalog, fence: fence)
        return catalog
    }

    public func loadAccountQuotaOverview(for bot: BotProfile, forceRefresh: Bool = false) async throws -> AccountQuotaOverview {
        guard let acc = account(for: bot), acc.authMode == .dashboard, let client = modelsClient else {
            return AccountQuotaOverview(profileProvider: nil, providers: [], providersFailed: true)
        }
        let version = currentLoginVersion(for: acc.id)
        if !forceRefresh,
           let cached: (value: AccountQuotaOverview, needsRevalidate: Bool) = gatewaySettingsCache.read(
               accountId: acc.id,
               section: .quotaOverview,
               loginVersion: version
           ) {
            return cached.value
        }
        let fence = gatewaySettingsCache.beginRead(accountId: acc.id, section: .quotaOverview, loginVersion: version)
        let overview = try await client.getAccountQuotaOverview(
            accountId: acc.id,
            baseURL: acc.baseURL,
            profile: bot.profileName,
            proxy: acc.proxy
        )
        gatewaySettingsCache.commitRead(overview, fence: fence)
        return overview
    }

    public func switchSessionModel(botId: String, model: String, provider: String?) async throws {
        guard let idx = bots.firstIndex(where: { $0.id == botId }),
              let acc = account(for: bots[idx]),
              acc.authMode == .dashboard,
              let client = modelsClient else {
            throw HermesError(message: "当前 Bot 不支持切换会话模型")
        }
        let bot = bots[idx]
        if let sessionId = bot.activeSessionId, !sessionId.hasPrefix("draft-") {
            try await client.setSessionModel(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                sessionId: sessionId,
                model: model,
                provider: provider,
                proxy: acc.proxy
            )
        } else {
            let result = try await client.setProfileModel(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                slot: "main",
                task: nil,
                provider: provider ?? bot.provider ?? "auto",
                model: model,
                reasoningEffort: nil,
                clearReasoningEffort: false,
                confirmed: false,
                proxy: acc.proxy
            )
            if !result.applied {
                throw HermesError(message: result.warning ?? "网关要求确认模型变更，请在网关配置中确认")
            }
            gatewaySettingsCache.invalidate(accountId: acc.id, section: .models)
        }
        var nextState = sessionModelByBot[botId] ?? SessionModelState(model: model, provider: provider ?? "")
        nextState.model = model
        if let provider { nextState.provider = provider }
        sessionModelByBot[botId] = nextState
        bots[idx].model = model
        if let provider { bots[idx].provider = provider }
        scheduleSave()
    }

    public func switchSessionReasoningEffort(botId: String, effort: ReasoningEffort) async throws {
        guard let bot = bots.first(where: { $0.id == botId }),
              let acc = account(for: bot),
              acc.authMode == .dashboard,
              let client = modelsClient else {
            throw HermesError(message: "当前 Bot 不支持切换推理强度")
        }
        if let sessionId = bot.activeSessionId, !sessionId.hasPrefix("draft-") {
            try await client.setSessionReasoningEffort(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                sessionId: sessionId,
                effort: effort,
                proxy: acc.proxy
            )
        } else {
            try await client.setProfileReasoningEffort(
                accountId: acc.id,
                baseURL: acc.baseURL,
                profile: bot.profileName,
                effort: effort,
                proxy: acc.proxy
            )
        }
        var state = sessionModelByBot[botId] ?? SessionModelState(model: bot.model ?? "", provider: bot.provider ?? "")
        state.reasoningEffort = effort
        sessionModelByBot[botId] = state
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
