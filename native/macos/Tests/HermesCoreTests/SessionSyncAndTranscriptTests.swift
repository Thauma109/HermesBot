import XCTest
@testable import HermesCore

private actor SyncMockGateway: DashboardGatewayProtocol {
    var profiles: [BotProfile] = []
    var sessionsByProfile: [String: [SessionSummary]] = [:]
    var messagesBySession: [String: [ChatMessage]] = [:]
    var listSessionsCalls: [String] = []
    var messagePageCalls: [String] = []
    var pinnedUpdates: [(sessionId: String, pinned: Bool)] = []

    func configure(
        profiles: [BotProfile],
        sessionsByProfile: [String: [SessionSummary]],
        messagesBySession: [String: [ChatMessage]]
    ) {
        self.profiles = profiles
        self.sessionsByProfile = sessionsByProfile
        self.messagesBySession = messagesBySession
    }

    func setSessions(for profile: String, sessions: [SessionSummary]) {
        sessionsByProfile[profile] = sessions
    }

    func setMessages(for sessionId: String, messages: [ChatMessage]) {
        messagesBySession[sessionId] = messages
    }

    func login(baseURL rawBaseURL: String, username: String, password: String, profile: String, proxy: ProxyConfig) async throws -> DashboardLoginResult {
        DashboardLoginResult(
            baseURL: rawBaseURL,
            credential: DashboardCredential(provider: "password", refreshToken: "rt-sync", profile: profile, user: username),
            access: DashboardAccess(token: "at-sync", expiresAt: Date().addingTimeInterval(3600)),
            user: username
        )
    }

    func setAccess(_ access: DashboardAccess, for accountId: String) async {}
    func clearAccount(_ accountId: String) async {}

    func listProfiles(accountId: String, baseURL: String, proxy: ProxyConfig) async throws -> [BotProfile] {
        profiles
    }

    func listSessions(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [SessionSummary] {
        listSessionsCalls.append(profile)
        return sessionsByProfile[profile] ?? []
    }

    func getSessionMessagesPage(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        limit: Int,
        offset: Int,
        beforeCursor: String?,
        proxy: ProxyConfig
    ) async throws -> SessionMessagesPage {
        messagePageCalls.append(sessionId)
        return SessionMessagesPage(
            messages: messagesBySession[sessionId] ?? [],
            pagination: SessionPaginationState(nextOffset: nil, nextCursor: nil, hasMore: false)
        )
    }

    func updateSession(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        title: String?,
        pinned: Bool?,
        archived: Bool?,
        proxy: ProxyConfig
    ) async throws {
        if let pinned {
            pinnedUpdates.append((sessionId, pinned))
        }
    }

    func rewindSession(accountId: String, baseURL: String, profile: String, sessionId: String, targetMessageId: Int, preserveCompactionHandoff: Bool?, proxy: ProxyConfig) async throws -> RewindSessionResult {
        RewindSessionResult(sessionId: sessionId, rewoundCount: 1, targetMessageId: targetMessageId, newHeadId: targetMessageId - 1)
    }

    func deleteSession(accountId: String, baseURL: String, profile: String, sessionId: String, proxy: ProxyConfig) async throws {}
    func steerMessage(accountId: String, baseURL: String, profile: String, sessionId: String, text: String, proxy: ProxyConfig) async throws {}
    func interruptSession(accountId: String, baseURL: String, profile: String, sessionId: String, proxy: ProxyConfig) async throws {}
    func decideApproval(accountId: String, baseURL: String, profile: String, sessionId: String, approvalId: String, decision: ApprovalDecision, proxy: ProxyConfig) async throws {}
    func decideClarify(accountId: String, baseURL: String, profile: String, sessionId: String, clarifyId: String, answer: String, proxy: ProxyConfig) async throws {}
    func streamTurn(accountId: String, baseURL: String, profile: String, sessionId: String?, text: String, attachments: [AttachmentItem], proxy: ProxyConfig, onEvent: @escaping @Sendable (GatewayStreamEvent) -> Void) async throws {}
}

final class SessionSyncAndTranscriptTests: XCTestCase {

    func testVisibleSessionRowMapperParsesLastActiveSQLiteTimestampsPreviewAndSorting() throws {
        let rows: [[String: Any]] = [
            [
                "id": "sess-older",
                "title": "Older Chat",
                "last_active": "2026-05-01 08:00:00",
                "preview": "Hello world\n[SILENT]",
                "message_count": 4,
                "tool_call_count": 2,
                "pinned": false
            ],
            [
                "id": "sess-pinned",
                "title": "Pinned Chat",
                "started_at": "2026-04-01T10:00:00.123456",
                "preview": "[System: internal prompt should hide]",
                "pinned": true
            ],
            [
                "id": "sess-newest",
                "root_title": "Bot Chat",
                "title": "",
                "last_active": 1_780_000_000.0,
                "preview": "Latest reply from gateway",
                "message_count": 12
            ]
        ]

        let mapped = VisibleSessionRowMapper.mapRows(rows)
        XCTAssertEqual(mapped.map(\.id), ["sess-pinned", "sess-newest", "sess-older"])

        // Pinned legacy prompt preview is sanitized to nil
        XCTAssertNil(mapped[0].preview)
        XCTAssertTrue(mapped[0].pinned)

        // Canonical Bot Chat keeps normalized title and exact epoch timestamp
        XCTAssertTrue(mapped[1].isCanonicalBotChat)
        XCTAssertEqual(mapped[1].title, "Bot Chat")
        XCTAssertEqual(mapped[1].updatedAt.timeIntervalSince1970, 1_780_000_000.0, accuracy: 0.01)
        XCTAssertEqual(mapped[1].preview, "Latest reply from gateway")

        // SQLite timestamp parses accurately (May 1 2026 08:00:00 UTC) and strips trailing [SILENT]
        XCTAssertEqual(mapped[2].preview, "Hello world")
        XCTAssertEqual(mapped[2].toolCallCount, 2)
        let components = Calendar(identifier: .gregorian).dateComponents(in: TimeZone(secondsFromGMT: 0)!, from: mapped[2].updatedAt)
        XCTAssertEqual(components.year, 2026)
        XCTAssertEqual(components.month, 5)
        XCTAssertEqual(components.day, 1)
        XCTAssertEqual(components.hour, 8)
    }

    func testSessionMessagesPageMapperFoldsToolTurnsExtractsDisplayContentReasoningAndFiltersHiddenRows() throws {
        let response: [String: Any] = [
            "messages": [
                // Hidden internal notification should be dropped
                [
                    "id": 1,
                    "role": "user",
                    "display_kind": "internal_notification",
                    "content": "Background job completed",
                    "timestamp": "2026-06-01 10:00:00"
                ],
                // Legacy system prompt should be dropped
                [
                    "id": 2,
                    "role": "user",
                    "content": "[System: auto-injected context]",
                    "timestamp": "2026-06-01 10:00:01"
                ],
                // Real user turn with display_content projection + interface note
                [
                    "id": 3,
                    "role": "user",
                    "display_content": "帮我查一下今天的天气\n[System: This conversation is now being answered on a different interface: web — any earlier interface guidance in this conversation is superseded — follow web]",
                    "content": "raw envelope text",
                    "timestamp": "2026-06-01 10:01:00"
                ],
                // Intermediate tool-calling assistant row (empty content) — must NOT create a blank bubble!
                [
                    "id": 4,
                    "role": "assistant",
                    "content": "",
                    "reasoning_content": "需要先调用天气工具",
                    "tool_calls": [
                        [
                            "id": "call_weather_1",
                            "function": ["name": "web_search", "arguments": "{\"q\":\"weather\"}"]
                        ]
                    ],
                    "timestamp": "2026-06-01 10:01:02"
                ],
                // Tool result row updates tool status/summary
                [
                    "id": 5,
                    "role": "tool",
                    "tool_call_id": "call_weather_1",
                    "tool_name": "web_search",
                    "content": "Sunny 24C",
                    "is_error": false,
                    "timestamp": "2026-06-01 10:01:04"
                ],
                // Final visible assistant reply with inline <think> tag and trailing NO_REPLY marker
                [
                    "id": 6,
                    "role": "assistant",
                    "content": "<think>整理结果给用户</think>今天天气晴朗，24°C。\n[SILENT]",
                    "timestamp": "2026-06-01 10:01:05"
                ],
                // Steer user message via display_kind
                [
                    "id": 7,
                    "role": "user",
                    "display_kind": "steer",
                    "content": "顺便看看明天",
                    "timestamp": "2026-06-01 10:02:00"
                ]
            ],
            "pagination": ["has_more": false]
        ]

        let page = try SessionMessagesPageMapper.mapPage(response: response, requestedLimit: 50, requestedOffset: 0)
        XCTAssertEqual(page.messages.count, 3)

        // 1. User message with clean display_content and stripped interface note
        XCTAssertEqual(page.messages[0].role, .user)
        XCTAssertEqual(page.messages[0].text, "帮我查一下今天的天气")
        XCTAssertEqual(page.messages[0].storedRowId, 3)

        // 2. Final assistant reply carries folded tool call + combined reasoning, zero blank bubble
        let assistant = page.messages[1]
        XCTAssertEqual(assistant.role, .assistant)
        XCTAssertEqual(assistant.text, "今天天气晴朗，24°C。")
        XCTAssertEqual(assistant.tools.count, 1)
        XCTAssertEqual(assistant.tools[0].name, "web_search")
        XCTAssertEqual(assistant.tools[0].status, .completed)
        XCTAssertTrue(assistant.reasoning?.contains("需要先调用天气工具") == true)
        XCTAssertTrue(assistant.reasoning?.contains("整理结果给用户") == true)

        // 3. Steer flag parsed from display_kind
        XCTAssertTrue(page.messages[2].isSteer)
        XCTAssertEqual(page.messages[2].text, "顺便看看明天")
    }

    @MainActor
    func testWorkspaceStoreAutoSyncsSessionsMessagesAndPreservesPerScopeDrafts() async throws {
        let mock = SyncMockGateway()
        let accId = "acc-sync-1"
        let botA = BotProfile(id: "\(accId)::alpha", accountId: accId, profileName: "alpha", title: "Alpha")
        let botB = BotProfile(id: "\(accId)::beta", accountId: accId, profileName: "beta", title: "Beta")

        let mainSessionA = SessionSummary(
            id: "sess-a-main",
            title: "Bot Chat",
            updatedAt: Date(timeIntervalSince1970: 1_780_000_500),
            preview: "Alpha latest message"
        )
        let secondarySessionA = SessionSummary(
            id: "sess-a-2",
            title: "Side Topic",
            updatedAt: Date(timeIntervalSince1970: 1_780_000_600),
            preview: "Side topic preview"
        )
        let mainSessionB = SessionSummary(
            id: "sess-b-main",
            title: "Bot Chat",
            updatedAt: Date(timeIntervalSince1970: 1_780_000_700),
            preview: "Beta latest preview"
        )

        await mock.configure(
            profiles: [botA, botB],
            sessionsByProfile: [
                "alpha": [secondarySessionA, mainSessionA],
                "beta": [mainSessionB]
            ],
            messagesBySession: [
                "sess-a-main": [
                    ChatMessage(id: "m1", storedRowId: 10, role: .user, text: "Hi Alpha"),
                    ChatMessage(id: "m2", storedRowId: 11, role: .assistant, text: "Hello from Alpha!")
                ],
                "sess-b-main": [
                    ChatMessage(id: "mb1", storedRowId: 20, role: .user, text: "Hi Beta"),
                    ChatMessage(id: "mb2", storedRowId: 21, role: .assistant, text: "Hello from Beta!")
                ]
            ]
        )

        let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("hermes-sync-test-\(UUID().uuidString)")
        let persistence = WorkspacePersistence(directoryURL: tmpDir)
        let store = WorkspaceStore(dashboardClient: mock, persistence: persistence)
        store.accounts = [AccountRecord(id: accId, baseURL: "https://example.com", authMode: .dashboard, displayName: "Test")]
        store.bumpLoginVersion(for: accId)

        // 1. Profile sync must automatically discover canonical "Bot Chat" and fetch active session messages!
        try await store.syncDashboardProfiles(accountId: accId)
        try await Task.sleep(nanoseconds: 150_000_000)

        let syncedAlpha = try XCTUnwrap(store.bots.first(where: { $0.id == botA.id }))
        let syncedBeta = try XCTUnwrap(store.bots.first(where: { $0.id == botB.id }))
        XCTAssertEqual(syncedAlpha.activeSessionId, "sess-a-main")
        XCTAssertEqual(store.currentMessages(for: syncedAlpha).map(\.text), ["Hi Alpha", "Hello from Alpha!"])
        XCTAssertEqual(syncedBeta.lastPreview, "Beta latest preview")

        // 2. Per-scope draft preservation across bot switching
        store.setDraftText("Draft for Alpha", for: syncedAlpha)
        store.selectBot(botB.id)
        try await Task.sleep(nanoseconds: 100_000_000)
        let activeBeta = try XCTUnwrap(store.selectedBot)
        XCTAssertEqual(store.draftText(for: activeBeta), "")
        store.setDraftText("Draft for Beta", for: activeBeta)

        // 3. Simulate another device adding a new message to Alpha while user was on Beta
        await mock.setMessages(for: "sess-a-main", messages: [
            ChatMessage(id: "m1", storedRowId: 10, role: .user, text: "Hi Alpha"),
            ChatMessage(id: "m2", storedRowId: 11, role: .assistant, text: "Hello from Alpha!"),
            ChatMessage(id: "m3", storedRowId: 12, role: .assistant, text: "Synced from Telegram!")
        ])

        // Switching back to Alpha MUST re-fetch its active session messages even though activeSessionId is already set!
        store.selectBot(botA.id)
        try await Task.sleep(nanoseconds: 100_000_000)
        let returnedAlpha = try XCTUnwrap(store.selectedBot)
        XCTAssertEqual(store.draftText(for: returnedAlpha), "Draft for Alpha")
        XCTAssertEqual(store.currentMessages(for: returnedAlpha).last?.text, "Synced from Telegram!")

        // 4. Pin session toggles cleanly and calls gateway updateSession
        try await store.togglePinSession(botId: botA.id, sessionId: "sess-a-2")
        let pinnedCalls = await mock.pinnedUpdates
        XCTAssertEqual(pinnedCalls.first?.sessionId, "sess-a-2")
        XCTAssertEqual(pinnedCalls.first?.pinned, true)

        // 5. ⌘1–⌘9 sidebar index switching and ⌥↑/⌥↓ adjacent switching
        XCTAssertTrue(store.selectBot(atSidebarIndex: 1))
        XCTAssertEqual(store.selectedBotId, botB.id)
        XCTAssertTrue(store.selectBot(atSidebarIndex: 0))
        XCTAssertEqual(store.selectedBotId, botA.id)
        XCTAssertTrue(store.selectAdjacentBot(delta: 1))
        XCTAssertEqual(store.selectedBotId, botB.id)
        XCTAssertFalse(store.selectBot(atSidebarIndex: 8))
    }

    func testUntitledSessionIsNeverFalselyClassifiedAsCanonicalBotChat() {
        let rows: [[String: Any]] = [
            ["id": "untitled-1", "title": "", "last_active": "2026-06-01 12:00:00"],
            ["id": "cron-1", "title": "Bot Chat", "source": "cron", "last_active": "2026-06-01 11:00:00"],
            ["id": "archived-main", "title": "Bot Chat", "archived": true, "last_active": "2026-06-01 10:00:00"],
            ["id": "real-main", "root_title": "Bot Chat", "title": "", "hidden": true, "last_active": "2026-06-01 09:00:00"]
        ]
        let mapped = VisibleSessionRowMapper.mapRows(rows)
        let untitled = mapped.first(where: { $0.id == "untitled-1" })
        let cron = mapped.first(where: { $0.id == "cron-1" })
        let archived = mapped.first(where: { $0.id == "archived-main" })
        let realMain = mapped.first(where: { $0.id == "real-main" })

        XCTAssertEqual(untitled?.title, "")
        XCTAssertEqual(untitled?.isCanonicalBotChat, false)
        XCTAssertEqual(cron?.isCanonicalBotChat, false)
        XCTAssertEqual(archived?.isCanonicalBotChat, false)
        XCTAssertEqual(realMain?.title, "Bot Chat")
        XCTAssertEqual(realMain?.isCanonicalBotChat, true)
    }

    @MainActor
    func testTogglePinBotMovesPinnedLeaderToTopAndUpdatesCmd1Order() throws {
        let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("hermes-pin-test-\(UUID().uuidString)")
        let store = WorkspaceStore(dashboardClient: SyncMockGateway(), persistence: WorkspacePersistence(directoryURL: tmpDir))
        let accId = "acc-pin"
        let botA = BotProfile(id: "\(accId)::alpha", accountId: accId, profileName: "alpha", title: "Alpha")
        let botB = BotProfile(id: "\(accId)::beta", accountId: accId, profileName: "beta", title: "Beta")
        let botC = BotProfile(id: "\(accId)::gamma", accountId: accId, profileName: "gamma", title: "Gamma")
        store.bots = [botA, botB, botC]

        XCTAssertNil(store.pinnedLeaderBot)
        XCTAssertEqual(store.sidebarOrderedBots.map(\.id), [botA.id, botB.id, botC.id])

        // Pin Gamma -> becomes index 0 (⌘1)
        store.togglePinBot(botC.id)
        XCTAssertEqual(store.pinnedLeaderBot?.id, botC.id)
        XCTAssertEqual(store.sidebarOrderedBots.map(\.id), [botC.id, botA.id, botB.id])
        XCTAssertTrue(store.selectBot(atSidebarIndex: 0))
        XCTAssertEqual(store.selectedBotId, botC.id)

        // Toggle pin again -> unpins back to natural order
        store.togglePinBot(botC.id)
        XCTAssertNil(store.pinnedLeaderBot)
        XCTAssertEqual(store.sidebarOrderedBots.map(\.id), [botA.id, botB.id, botC.id])
    }
}
