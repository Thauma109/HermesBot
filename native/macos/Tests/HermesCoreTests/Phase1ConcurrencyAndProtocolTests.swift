import XCTest
@testable import HermesCore

// MARK: - Controlled Mock Dashboard Gateway for Concurrency & Failure Injection Tests

private actor MockDashboardGateway: DashboardGatewayProtocol {
    struct PageRequest: Sendable {
        let sessionId: String
        let limit: Int
        let offset: Int
        let beforeCursor: String?
    }

    var pageRequests: [PageRequest] = []
    var renamedTitles: [(sessionId: String, title: String)] = []
    var interruptedSessions: [String] = []
    var deletedSessions: [String] = []
    var submittedTurns: [(sessionId: String?, text: String, attachmentNames: [String])] = []

    var pageHandler: (@Sendable (String, Int, Int, String?) async throws -> SessionMessagesPage)?
    var rewindHandler: (@Sendable (String, Int) async throws -> RewindSessionResult)?
    var streamHandler: (@Sendable (String?, String, [AttachmentItem], @escaping @Sendable (GatewayStreamEvent) -> Void) async throws -> Void)?

    func setPageHandler(_ handler: @escaping @Sendable (String, Int, Int, String?) async throws -> SessionMessagesPage) {
        self.pageHandler = handler
    }

    func setRewindHandler(_ handler: @escaping @Sendable (String, Int) async throws -> RewindSessionResult) {
        self.rewindHandler = handler
    }

    func setStreamHandler(_ handler: @escaping @Sendable (String?, String, [AttachmentItem], @escaping @Sendable (GatewayStreamEvent) -> Void) async throws -> Void) {
        self.streamHandler = handler
    }

    func login(baseURL rawBaseURL: String, username: String, password: String, profile: String, proxy: ProxyConfig) async throws -> DashboardLoginResult {
        DashboardLoginResult(
            baseURL: rawBaseURL,
            credential: DashboardCredential(provider: "password", refreshToken: "rt-1", profile: profile, user: username),
            access: DashboardAccess(token: "at-1", expiresAt: Date().addingTimeInterval(3600)),
            user: username
        )
    }

    func setAccess(_ access: DashboardAccess, for accountId: String) async {}
    func clearAccount(_ accountId: String) async {}
    func listProfiles(accountId: String, baseURL: String, proxy: ProxyConfig) async throws -> [BotProfile] { [] }
    func listSessions(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [SessionSummary] { [] }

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
        pageRequests.append(PageRequest(sessionId: sessionId, limit: limit, offset: offset, beforeCursor: beforeCursor))
        if let handler = pageHandler {
            return try await handler(sessionId, limit, offset, beforeCursor)
        }
        return SessionMessagesPage(messages: [], pagination: SessionPaginationState())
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
        if let title {
            renamedTitles.append((sessionId, title))
        }
    }

    func rewindSession(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        targetMessageId: Int,
        preserveCompactionHandoff: Bool?,
        proxy: ProxyConfig
    ) async throws -> RewindSessionResult {
        if let handler = rewindHandler {
            return try await handler(sessionId, targetMessageId)
        }
        return RewindSessionResult(sessionId: sessionId, rewoundCount: 2, targetMessageId: targetMessageId, newHeadId: targetMessageId - 1)
    }

    func deleteSession(accountId: String, baseURL: String, profile: String, sessionId: String, proxy: ProxyConfig) async throws {
        deletedSessions.append(sessionId)
    }

    func steerMessage(accountId: String, baseURL: String, profile: String, sessionId: String, text: String, proxy: ProxyConfig) async throws {}

    func interruptSession(accountId: String, baseURL: String, profile: String, sessionId: String, proxy: ProxyConfig) async throws {
        interruptedSessions.append(sessionId)
    }

    func decideApproval(accountId: String, baseURL: String, profile: String, sessionId: String, approvalId: String, decision: ApprovalDecision, proxy: ProxyConfig) async throws {}
    func decideClarify(accountId: String, baseURL: String, profile: String, sessionId: String, clarifyId: String, answer: String, proxy: ProxyConfig) async throws {}

    func streamTurn(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String?,
        text: String,
        attachments: [AttachmentItem],
        proxy: ProxyConfig,
        onEvent: @escaping @Sendable (GatewayStreamEvent) -> Void
    ) async throws {
        submittedTurns.append((sessionId, text, attachments.map(\.name)))
        if let handler = streamHandler {
            try await handler(sessionId, text, attachments, onEvent)
        } else {
            onEvent(.textDelta("Reply to \(text)"))
            onEvent(.completed(finalText: "Reply to \(text)"))
        }
    }
}

private actor AsyncGate<T: Sendable> {
    private var waiter: CheckedContinuation<T, Never>?
    private var parkedValue: T?
    private var arrivedWaiter: CheckedContinuation<Void, Never>?
    private var hasArrived = false

    func wait() async -> T {
        if let val = parkedValue {
            parkedValue = nil
            return val
        }
        hasArrived = true
        arrivedWaiter?.resume()
        arrivedWaiter = nil
        return await withCheckedContinuation { continuation in
            waiter = continuation
        }
    }

    func waitUntilEntered() async {
        if hasArrived { return }
        await withCheckedContinuation { continuation in
            arrivedWaiter = continuation
        }
    }

    func release(_ value: T) {
        if let w = waiter {
            waiter = nil
            w.resume(returning: value)
        } else {
            parkedValue = value
        }
    }
}

private actor CounterBox {
    private(set) var count: Int = 0
    func increment() -> Int {
        count += 1
        return count
    }
}

// MARK: - Phase 1 Test Suite

final class Phase1ConcurrencyAndProtocolTests: XCTestCase {
    private func makeStoredMessages(range: ClosedRange<Int>) -> [ChatMessage] {
        range.map { idx in
            ChatMessage(
                id: String(idx),
                storedRowId: idx,
                role: idx % 2 == 1 ? .user : .assistant,
                text: "message-\(idx)",
                createdAt: Date(timeIntervalSince1970: Double(1_700_000_000 + idx)),
                delivery: .sent
            )
        }
    }

    @MainActor
    private func makeStoreWithSession(
        gateway: MockDashboardGateway,
        sessionId: String = "sess-A",
        messages: [ChatMessage] = [],
        pagination: SessionPaginationState = SessionPaginationState(nextOffset: 32, nextCursor: "cur-32", hasMore: true)
    ) -> (store: WorkspaceStore, tempDir: URL, accountId: String, botId: String) {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("hermes-p1-\(UUID().uuidString)")
        let store = WorkspaceStore(
            dashboardClient: gateway,
            persistence: WorkspacePersistence(directoryURL: tempDir)
        )
        let accountId = "acc-1"
        let botId = "acc-1::default"
        store.accounts = [
            AccountRecord(
                id: accountId,
                baseURL: "https://hermes.example.com",
                authMode: .dashboard,
                displayName: "Example",
                dashboardUser: "alice",
                signedIn: true
            )
        ]
        store.bumpLoginVersion(for: accountId)
        store.bots = [
            BotProfile(id: botId, accountId: accountId, profileName: "default", title: "Hermes", activeSessionId: sessionId)
        ]
        store.selectedBotId = botId
        store.sessionsByBot[botId] = [
            SessionSummary(id: sessionId, title: "Session A"),
            SessionSummary(id: "sess-B", title: "Session B")
        ]
        let scope = store.conversationScope(botId: botId, sessionId: sessionId)
        store.messagesByScope[scope] = messages
        store.paginationByScope[scope] = pagination
        return (store, tempDir, accountId, botId)
    }

    // MARK: - HISTORY-1 Regression Matrix (6 scenarios from docs/architecture.md)

    @MainActor
    func testHistory1_1_ArchiveArrivesFirstThenRewindSucceeds_EndsAt30() async {
        let gateway = MockDashboardGateway()
        let initial32 = makeStoredMessages(range: 17...32)
        let older16 = makeStoredMessages(range: 1...16)
        let rewound30 = makeStoredMessages(range: 1...30)

        await gateway.setPageHandler { _, _, offset, _ in
            if offset > 0 {
                return SessionMessagesPage(messages: older16, pagination: SessionPaginationState(hasMore: false))
            }
            return SessionMessagesPage(messages: rewound30, pagination: SessionPaginationState(nextOffset: nil, nextCursor: nil, hasMore: false))
        }

        let (store, tempDir, _, botId) = makeStoreWithSession(gateway: gateway, messages: initial32)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let loaded = await store.loadEarlierMessages(botId: botId)
        XCTAssertTrue(loaded)
        XCTAssertEqual(store.messagesByScope["\(botId)::sess-A"]?.map(\.id), (1...32).map(String.init))

        let ok = await store.rewindSession(botId: botId, targetMessageId: 31)
        XCTAssertTrue(ok)
        let finalIds = store.messagesByScope["\(botId)::sess-A"]?.map(\.id)
        XCTAssertEqual(finalIds, (1...30).map(String.init))
        XCTAssertEqual(finalIds?.last, "30")
    }

    @MainActor
    func testHistory1_2_RewindAndRefreshFinishBeforeStaleArchiveArrives_DoesNotResurrect31And32() async {
        let gateway = MockDashboardGateway()
        let archiveGate = AsyncGate<SessionMessagesPage>()
        let initial32 = makeStoredMessages(range: 1...32)
        let rewound30 = makeStoredMessages(range: 1...30)

        await gateway.setPageHandler { _, _, offset, _ in
            if offset > 0 {
                return await archiveGate.wait()
            }
            return SessionMessagesPage(
                messages: rewound30,
                pagination: SessionPaginationState(nextOffset: 30, nextCursor: "cur-after-rewind", hasMore: false)
            )
        }

        let (store, tempDir, _, botId) = makeStoreWithSession(gateway: gateway, messages: initial32)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        // 1. Start slow archive read (e.g. triggered by ⌘K search)
        let archiveTask = Task { @MainActor in
            await store.loadEarlierMessages(botId: botId, forceArchiveRead: true)
        }
        await archiveGate.waitUntilEntered()

        // 2. Rewind row 31 (removing 31 & 32) and complete authoritative refresh
        let rewound = await store.rewindSession(botId: botId, targetMessageId: 31)
        XCTAssertTrue(rewound)
        let scope = "\(botId)::sess-A"
        XCTAssertEqual(store.messagesByScope[scope]?.map(\.id), (1...30).map(String.init))
        XCTAssertEqual(store.paginationByScope[scope]?.nextCursor, "cur-after-rewind")

        // 3. Release stale archive containing 31 & 32 and stale pagination cursor
        await archiveGate.release(SessionMessagesPage(
            messages: initial32,
            pagination: SessionPaginationState(nextOffset: 64, nextCursor: "stale-cursor", hasMore: true)
        ))
        let staleCommitted = await archiveTask.value
        XCTAssertFalse(staleCommitted)

        // 4. Verify 31 & 32 never return and pagination was not overwritten
        XCTAssertEqual(store.messagesByScope[scope]?.map(\.id), (1...30).map(String.init))
        XCTAssertEqual(store.paginationByScope[scope]?.nextCursor, "cur-after-rewind")
        XCTAssertEqual(store.paginationByScope[scope]?.hasMore, false)
    }

    @MainActor
    func testHistory1_3_RewindFailure_Preserves31And32AndSetsActionableError() async {
        let gateway = MockDashboardGateway()
        let initial32 = makeStoredMessages(range: 1...32)
        await gateway.setRewindHandler { _, _ in
            throw HermesError(message: "该消息已被上下文压缩归档，无法回退到此位置", statusCode: 400, code: "rewind-compacted")
        }

        let (store, tempDir, accountId, botId) = makeStoreWithSession(gateway: gateway, messages: initial32)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let versionBefore = store.historyVersion(accountId: accountId, sessionId: "sess-A")
        let ok = await store.rewindSession(botId: botId, targetMessageId: 31)
        XCTAssertFalse(ok)
        XCTAssertEqual(store.historyVersion(accountId: accountId, sessionId: "sess-A"), versionBefore)
        XCTAssertEqual(store.messagesByScope["\(botId)::sess-A"]?.map(\.id), (1...32).map(String.init))
        XCTAssertEqual(store.bannerError, "该消息已被上下文压缩归档，无法回退到此位置")
    }

    @MainActor
    func testHistory1_4_SwitchToSessionBDuringRewind_CleansSessionAWithoutTouchingSessionB() async {
        let gateway = MockDashboardGateway()
        let rewindGate = AsyncGate<RewindSessionResult>()
        let initialA = makeStoredMessages(range: 1...32)
        let rewoundA = makeStoredMessages(range: 1...30)
        let messagesB = [ChatMessage(id: "b-1", role: .user, text: "Session B prompt")]

        await gateway.setRewindHandler { _, _ in
            await rewindGate.wait()
        }
        await gateway.setPageHandler { sessionId, _, _, _ in
            if sessionId == "sess-A" {
                return SessionMessagesPage(messages: rewoundA, pagination: SessionPaginationState(hasMore: false))
            }
            return SessionMessagesPage(messages: messagesB, pagination: SessionPaginationState(hasMore: false))
        }

        let (store, tempDir, _, botId) = makeStoreWithSession(gateway: gateway, messages: initialA)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        store.messagesByScope["\(botId)::sess-B"] = messagesB

        // Start rewind on sess-A
        let rewindTask = Task { @MainActor in
            await store.rewindSession(botId: botId, targetMessageId: 31, sessionId: "sess-A")
        }
        await rewindGate.waitUntilEntered()

        // User switches to sess-B while rewind is in flight
        await store.selectSession(botId: botId, sessionId: "sess-B")
        XCTAssertEqual(store.bots[0].activeSessionId, "sess-B")

        // Complete rewind on sess-A
        await rewindGate.release(RewindSessionResult(sessionId: "sess-A", rewoundCount: 2, targetMessageId: 31, newHeadId: 30))
        let ok = await rewindTask.value
        XCTAssertTrue(ok)

        // Session B remains active and untouched; Session A cache is cleaned and refreshed to 1...30
        XCTAssertEqual(store.bots[0].activeSessionId, "sess-B")
        XCTAssertEqual(store.messagesByScope["\(botId)::sess-B"]?.map(\.id), ["b-1"])
        XCTAssertEqual(store.messagesByScope["\(botId)::sess-A"]?.map(\.id), (1...30).map(String.init))
    }

    @MainActor
    func testHistory1_5_ReloginOrDeleteSessionBlocksStaleRead() async {
        let gateway = MockDashboardGateway()
        let readGate = AsyncGate<SessionMessagesPage>()
        await gateway.setPageHandler { _, _, _, _ in
            await readGate.wait()
        }

        let (store, tempDir, accountId, botId) = makeStoreWithSession(gateway: gateway, messages: makeStoredMessages(range: 1...5))
        defer { try? FileManager.default.removeItem(at: tempDir) }

        // Start read, then delete session before response arrives
        let readTask = Task { @MainActor in
            await store.loadEarlierMessages(botId: botId, sessionId: "sess-A", forceArchiveRead: true)
        }
        await readGate.waitUntilEntered()

        await store.deleteSession(botId: botId, sessionId: "sess-A")
        await readGate.release(SessionMessagesPage(messages: makeStoredMessages(range: 1...10), pagination: SessionPaginationState()))
        let committed = await readTask.value
        XCTAssertFalse(committed)
        XCTAssertNil(store.messagesByScope["\(botId)::sess-A"])

        // Relogin bump also invalidates in-flight reads for surviving sessions
        let readTaskB = Task { @MainActor in
            await store.loadEarlierMessages(botId: botId, sessionId: "sess-B", forceArchiveRead: true)
        }
        await readGate.waitUntilEntered()
        store.bumpLoginVersion(for: accountId)
        await readGate.release(SessionMessagesPage(messages: makeStoredMessages(range: 1...4), pagination: SessionPaginationState()))
        let committedB = await readTaskB.value
        XCTAssertFalse(committedB)
        XCTAssertNil(store.messagesByScope["\(botId)::sess-B"])
    }

    @MainActor
    func testHistory1_6_SendNewMessageAfterRewindThenStaleArchiveArrives_PreservesNewMessage() async {
        let gateway = MockDashboardGateway()
        let archiveGate = AsyncGate<SessionMessagesPage>()
        let initial32 = makeStoredMessages(range: 1...32)
        let rewound30 = makeStoredMessages(range: 1...30)

        await gateway.setPageHandler { _, _, offset, _ in
            if offset > 0 {
                return await archiveGate.wait()
            }
            return SessionMessagesPage(messages: rewound30, pagination: SessionPaginationState(hasMore: false))
        }

        let (store, tempDir, _, botId) = makeStoreWithSession(gateway: gateway, messages: initial32)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let archiveTask = Task { @MainActor in
            await store.loadEarlierMessages(botId: botId, forceArchiveRead: true)
        }
        await archiveGate.waitUntilEntered()

        let rewound = await store.rewindSession(botId: botId, targetMessageId: 31)
        XCTAssertTrue(rewound)

        // Immediately send a fresh prompt after rewind
        store.sendMessage(botId: botId, rawText: "fresh prompt after rewind")
        try? await Task.sleep(nanoseconds: 80_000_000)

        // Now stale archive arrives
        await archiveGate.release(SessionMessagesPage(messages: initial32, pagination: SessionPaginationState(hasMore: true)))
        let staleCommitted = await archiveTask.value
        XCTAssertFalse(staleCommitted)

        let msgs = store.messagesByScope["\(botId)::sess-A"] ?? []
        XCTAssertFalse(msgs.contains(where: { $0.id == "31" || $0.id == "32" }))
        XCTAssertEqual(msgs.filter { $0.text == "fresh prompt after rewind" }.count, 1)
        XCTAssertTrue(msgs.contains(where: { $0.role == .assistant && $0.text == "Reply to fresh prompt after rewind" }))
    }

    // MARK: - CREATE-1 Unified Guard Tests

    @MainActor
    func testCreate1_BlocksDuringStreamingApprovalClarifyAndAuthExpired() {
        let gateway = MockDashboardGateway()
        let (store, tempDir, _, botId) = makeStoreWithSession(gateway: gateway)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        XCTAssertNil(store.sessionCreationBlockedReason(for: botId))

        // Blocked while streaming
        store.streamingBotIds.insert(botId)
        XCTAssertNotNil(store.sessionCreationBlockedReason(for: botId))
        XCTAssertFalse(store.createNewSession(for: botId))
        store.streamingBotIds.remove(botId)

        // Blocked while approval is pending
        store.approvalsByBot[botId] = [
            ApprovalRequest(id: "ap-1", sessionId: "sess-A", toolName: "shell", command: "rm -rf /tmp/x")
        ]
        XCTAssertNotNil(store.sessionCreationBlockedReason(for: botId))
        XCTAssertFalse(store.createNewSession(for: botId))
        store.approvalsByBot[botId] = []

        // Blocked when auth is expired
        store.accounts[0].authExpired = true
        XCTAssertNotNil(store.sessionCreationBlockedReason(for: botId))
        XCTAssertFalse(store.createNewSession(for: botId))
        store.accounts[0].authExpired = false

        // Allowed once healthy
        XCTAssertTrue(store.createNewSession(for: botId, title: "Scratchpad"))
        XCTAssertTrue(store.bots[0].activeSessionId?.hasPrefix("draft-") == true)
        XCTAssertEqual(store.sessionsByBot[botId]?.first?.title, "Scratchpad")
    }

    // MARK: - Send Queue, Stop & Send, and Retry with Attachments

    @MainActor
    func testSendQueue_DispatchesFIFOAndSupportsIndividualCancel() async {
        let gateway = MockDashboardGateway()
        let firstTurnGate = AsyncGate<Void>()
        let firstTurnStarted = CounterBox()

        await gateway.setStreamHandler { _, text, _, onEvent in
            if text == "first" {
                _ = await firstTurnStarted.increment()
                await firstTurnGate.wait()
            }
            onEvent(.textDelta("ok-\(text)"))
            onEvent(.completed(finalText: "ok-\(text)"))
        }

        let (store, tempDir, _, botId) = makeStoreWithSession(gateway: gateway)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        store.preferences.busySendMode = .queue

        store.sendMessage(botId: botId, rawText: "first")
        await firstTurnGate.waitUntilEntered()
        XCTAssertTrue(store.streamingBotIds.contains(botId))

        store.sendMessage(botId: botId, rawText: "second-cancelled")
        store.sendMessage(botId: botId, rawText: "third")
        XCTAssertEqual(store.queuedSends(for: botId).map(\.text), ["second-cancelled", "third"])

        // Cancel middle queued item
        let cancelId = store.queuedSends(for: botId)[0].id
        store.cancelQueuedSend(botId: botId, itemId: cancelId)
        XCTAssertEqual(store.queuedSends(for: botId).map(\.text), ["third"])

        // Release first turn; "third" should auto-drain next
        await firstTurnGate.release(())
        try? await Task.sleep(nanoseconds: 120_000_000)

        let turns = await gateway.submittedTurns
        XCTAssertEqual(turns.map(\.text), ["first", "third"])
        XCTAssertTrue(store.queuedSends(for: botId).isEmpty)
        XCTAssertFalse(store.streamingBotIds.contains(botId))
    }

    @MainActor
    func testStopAndSend_InterruptsActiveTurnAndDispatchesImmediately() async {
        let gateway = MockDashboardGateway()
        let firstGate = AsyncGate<Void>()

        await gateway.setStreamHandler { _, text, _, onEvent in
            if text == "slow-turn" {
                onEvent(.textDelta("partial..."))
                await firstGate.wait()
            } else {
                onEvent(.textDelta("urgent-reply"))
                onEvent(.completed(finalText: "urgent-reply"))
            }
        }

        let (store, tempDir, _, botId) = makeStoreWithSession(gateway: gateway)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        store.sendMessage(botId: botId, rawText: "slow-turn")
        await firstGate.waitUntilEntered()

        store.stopAndSend(botId: botId, rawText: "urgent-turn")
        await firstGate.release(())
        try? await Task.sleep(nanoseconds: 120_000_000)

        let interrupted = await gateway.interruptedSessions
        XCTAssertEqual(interrupted, ["sess-A"])
        let turns = await gateway.submittedTurns
        XCTAssertEqual(turns.map(\.text), ["slow-turn", "urgent-turn"])

        let msgs = store.messagesByScope["\(botId)::sess-A"] ?? []
        XCTAssertTrue(msgs.contains(where: { $0.role == .assistant && $0.text == "urgent-reply" && $0.delivery == .sent }))
    }

    @MainActor
    func testRetryFailedMessage_PreservesTextAndAttachments() async {
        let gateway = MockDashboardGateway()
        let attempts = CounterBox()
        await gateway.setStreamHandler { _, text, _, onEvent in
            let n = await attempts.increment()
            if n == 1 {
                throw HermesError(message: "临时网络故障")
            }
            onEvent(.textDelta("recovered-\(text)"))
            onEvent(.completed(finalText: "recovered-\(text)"))
        }

        let (store, tempDir, _, botId) = makeStoreWithSession(gateway: gateway)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let attachment = AttachmentItem(name: "spec.png", mimeType: "image/png", isImage: true, base64Data: "AAAA")
        store.sendMessage(botId: botId, rawText: "check this image", attachments: [attachment])
        try? await Task.sleep(nanoseconds: 80_000_000)

        let scope = "\(botId)::sess-A"
        let failedAssistant = store.messagesByScope[scope]?.last
        XCTAssertEqual(failedAssistant?.delivery, .failed)
        guard let failedId = failedAssistant?.id else {
            return XCTFail("Expected failed assistant message")
        }

        XCTAssertTrue(store.retryMessage(botId: botId, messageId: failedId))
        try? await Task.sleep(nanoseconds: 80_000_000)

        let turns = await gateway.submittedTurns
        XCTAssertEqual(turns.count, 2)
        XCTAssertEqual(turns[1].text, "check this image")
        XCTAssertEqual(turns[1].attachmentNames, ["spec.png"])
        XCTAssertEqual(store.messagesByScope[scope]?.last?.text, "recovered-check this image")
        XCTAssertEqual(store.messagesByScope[scope]?.last?.delivery, .sent)
    }

    @MainActor
    func testDeleteSessionCancelsQueuedSendsWithoutAffectingOtherSessions() async {
        let gateway = MockDashboardGateway()
        let turnGate = AsyncGate<Void>()
        await gateway.setStreamHandler { _, _, _, _ in
            await turnGate.wait()
        }

        let (store, tempDir, _, botId) = makeStoreWithSession(gateway: gateway)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        store.preferences.busySendMode = .queue

        store.sendMessage(botId: botId, rawText: "turn-1")
        await turnGate.waitUntilEntered()
        store.sendMessage(botId: botId, rawText: "queued-in-A")
        XCTAssertEqual(store.queuedSends(for: botId).count, 1)

        await store.deleteSession(botId: botId, sessionId: "sess-A")
        XCTAssertTrue(store.queuedSends(for: botId).isEmpty)

        await turnGate.release(())
    }

    // MARK: - ReplyWatchdog Tests

    func testReplyWatchdog_IdleAndBusyThresholdsAndTouchReset() {
        var wd = ReplyWatchdog()
        let t0 = Date(timeIntervalSince1970: 1_000_000)

        // First observation starts the clock
        XCTAssertEqual(wd.stalledBotIds(streamingBotIds: ["b1", "b2"], isBusy: { $0 == "b2" }, now: t0), [])

        // After 179s: neither stalled
        XCTAssertEqual(
            wd.stalledBotIds(streamingBotIds: ["b1", "b2"], isBusy: { $0 == "b2" }, now: t0.addingTimeInterval(179)),
            []
        )

        // After 180s: idle bot b1 stalls, busy bot b2 does not
        XCTAssertEqual(
            wd.stalledBotIds(streamingBotIds: ["b1", "b2"], isBusy: { $0 == "b2" }, now: t0.addingTimeInterval(180)),
            ["b1"]
        )

        // Touch b2 at 800s resets its busy timer
        wd.touch(botId: "b2", at: t0.addingTimeInterval(800))
        XCTAssertEqual(
            wd.stalledBotIds(streamingBotIds: ["b2"], isBusy: { _ in true }, now: t0.addingTimeInterval(1699)),
            []
        )
        // At 800 + 900 = 1700s: busy bot b2 stalls
        XCTAssertEqual(
            wd.stalledBotIds(streamingBotIds: ["b2"], isBusy: { _ in true }, now: t0.addingTimeInterval(1700)),
            ["b2"]
        )
    }

    @MainActor
    func testWorkspaceStore_WatchdogStallsSilentTurnWithoutAutoResendingAndSkipsApprovalWait() async {
        let gateway = MockDashboardGateway()
        let silentGate = AsyncGate<Void>()
        await gateway.setStreamHandler { _, _, _, _ in
            await silentGate.wait()
        }

        let (store, tempDir, _, botId) = makeStoreWithSession(gateway: gateway)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        store.sendMessage(botId: botId, rawText: "hello silence")
        await silentGate.waitUntilEntered()

        // While waiting for approval, watchdog must NOT stall the turn even after 20 minutes
        store.approvalsByBot[botId] = [
            ApprovalRequest(id: "ap-1", sessionId: "sess-A", toolName: "shell", command: "ls")
        ]
        XCTAssertEqual(store.checkWatchdog(now: Date().addingTimeInterval(1200)), [])
        XCTAssertTrue(store.streamingBotIds.contains(botId))

        // Once approval clears, watchdog restarts silence clock without immediately killing the turn,
        // and only stalls once 3 full minutes of post-approval silence elapse (never auto-resending).
        store.approvalsByBot[botId] = []
        let tAfterApproval = Date().addingTimeInterval(1200)
        XCTAssertEqual(store.checkWatchdog(now: tAfterApproval), [])
        XCTAssertTrue(store.streamingBotIds.contains(botId))

        let stalled = store.checkWatchdog(now: tAfterApproval.addingTimeInterval(181))
        XCTAssertEqual(stalled, [botId])
        XCTAssertFalse(store.streamingBotIds.contains(botId))

        let msgs = store.messagesByScope["\(botId)::sess-A"] ?? []
        XCTAssertEqual(msgs.last?.delivery, .noReply)
        let turns = await gateway.submittedTurns
        XCTAssertEqual(turns.count, 1) // Never auto-resent
        await silentGate.release(())
    }

    // MARK: - Dashboard Protocol Parsers & Receipt Validation

    func testDashboardFrameParser_CanonicalV1EventMethodAndLegacyFlatFormat() throws {
        // Canonical v1.0 JSON-RPC notification: { method: "event", params: { type, session_id, payload } }
        let canonical: [String: Any] = [
            "jsonrpc": "2.0",
            "method": "event",
            "params": [
                "type": "message.delta",
                "session_id": "rt-123",
                "stored_session_id": "stored-123",
                "payload": [
                    "text": "Hello v1"
                ]
            ]
        ]
        let parsed = try XCTUnwrap(DashboardFrameParser.parse(canonical))
        XCTAssertTrue(parsed.isCanonicalEventMethod)
        XCTAssertEqual(parsed.eventType, "message.delta")
        XCTAssertEqual(parsed.sessionId, "rt-123")
        XCTAssertEqual(parsed.storedSessionId, "stored-123")
        XCTAssertTrue(DashboardFrameParser.matchesTurnSession(parsed, runtimeSessionId: "rt-123", storedSessionId: "stored-123"))
        XCTAssertFalse(DashboardFrameParser.matchesTurnSession(parsed, runtimeSessionId: "other-rt", storedSessionId: "other-stored"))

        if case .textDelta(let chunk) = DashboardFrameParser.toStreamEvent(parsed, runtimeSessionId: "rt-123") {
            XCTAssertEqual(chunk, "Hello v1")
        } else {
            XCTFail("Expected .textDelta from canonical v1 event")
        }

        // Legacy flat envelope: { event: "tool.progress", data: { ... } }
        let legacy: [String: Any] = [
            "event": "tool.progress",
            "data": [
                "session_id": "rt-123",
                "tool_call_id": "tc-1",
                "tool_name": "terminal",
                "message": "building",
                "percent": 42
            ]
        ]
        let parsedLegacy = try XCTUnwrap(DashboardFrameParser.parse(legacy))
        XCTAssertFalse(parsedLegacy.isCanonicalEventMethod)
        if case .toolUpdate(let tool) = DashboardFrameParser.toStreamEvent(parsedLegacy, runtimeSessionId: "rt-123") {
            XCTAssertEqual(tool.id, "tc-1")
            XCTAssertEqual(tool.name, "terminal")
            XCTAssertEqual(tool.status, .running)
            XCTAssertEqual(tool.summary, "building · 42%")
        } else {
            XCTFail("Expected .toolUpdate from legacy tool.progress")
        }
    }

    func testVisibleSessionRowMapper_FiltersHiddenGroupsAndRoomPlumbingAndNormalizesBotChat() {
        let rows: [[String: Any]] = [
            // Filtered: hidden Group worker
            ["id": "g-worker", "title": "Group: Alpha", "hidden": true],
            // Filtered: room_plumbing in JSON string model_config
            ["id": "plumb-1", "title": "Plumbing", "model_config": "{\"room_plumbing\":true}"],
            // Kept: compressed lineage whose tip title is empty but root_title is "Bot Chat"
            ["id": "old-id", "resolved_id": "tip-id", "root_id": "root-1", "title": "", "root_title": "Bot Chat", "pinned": true],
            // Duplicate resolved_id ignored
            ["id": "tip-id", "title": "Duplicate"]
        ]
        let mapped = VisibleSessionRowMapper.mapRows(rows)
        XCTAssertEqual(mapped.count, 1)
        XCTAssertEqual(mapped[0].id, "tip-id")
        XCTAssertEqual(mapped[0].title, "Bot Chat")
        XCTAssertEqual(mapped[0].rootId, "root-1")
        XCTAssertTrue(mapped[0].pinned)
    }

    func testSessionMessagesPageMapper_ParsesStoredRowIdsAndPagination() throws {
        let payload: [String: Any] = [
            "messages": [
                ["id": 41, "role": "user", "content": "hi"],
                ["id": 42, "role": "assistant", "content": [["type": "text", "text": "hello"]]]
            ],
            "pagination": [
                "has_more": true,
                "next_cursor": "cursor-40"
            ]
        ]
        let page = try SessionMessagesPageMapper.mapPage(response: payload, requestedLimit: 2, requestedOffset: 0)
        XCTAssertEqual(page.messages.count, 2)
        XCTAssertEqual(page.messages[0].storedRowId, 41)
        XCTAssertEqual(page.messages[1].storedRowId, 42)
        XCTAssertEqual(page.messages[1].text, "hello")
        XCTAssertTrue(page.pagination.hasMore)
        XCTAssertEqual(page.pagination.nextCursor, "cursor-40")
        XCTAssertEqual(page.pagination.nextOffset, 2)

        // When has_more is explicitly false, nextOffset must be nil even if rows.count == requestedLimit
        let lastPayload: [String: Any] = [
            "messages": [["id": 1, "role": "user", "content": "first"]],
            "pagination": ["has_more": false]
        ]
        let lastPage = try SessionMessagesPageMapper.mapPage(response: lastPayload, requestedLimit: 1, requestedOffset: 2)
        XCTAssertFalse(lastPage.pagination.hasMore)
        XCTAssertNil(lastPage.pagination.nextOffset)
    }

    func testSessionMutationReceiptValidator_RewindAcceptAndRejectCounterexamples() {
        // Valid receipt
        XCTAssertTrue(SessionMutationReceiptValidator.matchesRewindReceipt(
            [
                "status": "committed",
                "operation": "rewind",
                "session_id": "sess-1",
                "profile": "default",
                "request_id": "req-1",
                "rewound_count": 2,
                "target_message_id": 31,
                "new_head_id": 30,
                "target_message": ["id": 31, "role": "user", "session_id": "sess-1"]
            ],
            sessionId: "sess-1",
            targetMessageId: 31,
            requestId: "req-1",
            profile: "default"
        ))

        // Counterexamples that MUST be rejected
        XCTAssertFalse(SessionMutationReceiptValidator.matchesRewindReceipt([:], sessionId: "sess-1", targetMessageId: 31))
        XCTAssertFalse(SessionMutationReceiptValidator.matchesRewindReceipt(["status": "noop", "ok": true], sessionId: "sess-1", targetMessageId: 31))
        XCTAssertFalse(SessionMutationReceiptValidator.matchesRewindReceipt(["ok": true, "rewound_count": 0], sessionId: "sess-1", targetMessageId: 31))
        XCTAssertFalse(SessionMutationReceiptValidator.matchesRewindReceipt(["ok": true, "rewound_count": 1, "new_head_id": 31], sessionId: "sess-1", targetMessageId: 31))
        XCTAssertFalse(SessionMutationReceiptValidator.matchesRewindReceipt(["ok": true, "rewound_count": 1, "request_id": "wrong"], sessionId: "sess-1", targetMessageId: 31, requestId: "req-1"))
        XCTAssertFalse(SessionMutationReceiptValidator.matchesRewindReceipt(["ok": true, "rewound_count": 1, "target_message": ["id": 31, "role": "assistant"]], sessionId: "sess-1", targetMessageId: 31))
    }

    // MARK: - 401 Refresh Deduplication & Single Replay

    func testDashboardClient_401ConcurrentRefreshDeduplicatesAndReplaysOnce() async throws {
        let refreshCalls = CounterBox()
        let serviceName = "com.thauma109.hermesbot.test.\(UUID().uuidString)"
        let testKeychain = KeychainStore(service: serviceName)
        let accountId = "acc-refresh-1"
        defer { testKeychain.deleteAllCredentials(for: accountId) }

        try testKeychain.saveDashboardCredential(
            DashboardCredential(provider: "password", refreshToken: "rt-old", profile: "default", user: "alice"),
            for: accountId
        )

        let client = HermesDashboardClient(keychain: testKeychain) { _, cred, _ in
            _ = await refreshCalls.increment()
            try await Task.sleep(nanoseconds: 50_000_000)
            var nextCred = cred
            nextCred.refreshToken = "rt-new"
            let nextAccess = DashboardAccess(token: "at-fresh", expiresAt: Date().addingTimeInterval(3600))
            return (nextCred, nextAccess)
        }

        // Seed stale token that server rejects with 401
        await client.setAccess(DashboardAccess(token: "at-stale", expiresAt: Date().addingTimeInterval(3600)), for: accountId)

        // Fire 5 concurrent calls that all hit 401 on "at-stale" and succeed on "at-fresh"
        let results = try await withThrowingTaskGroup(of: String.self) { group in
            for idx in 0..<5 {
                group.addTask {
                    try await client.withFreshAuth(accountId: accountId, baseURL: "https://hermes.example.com") { token in
                        if token == "at-stale" {
                            throw HermesError(message: "token expired", statusCode: 401, isAuthExpired: true)
                        }
                        return "\(idx):\(token)"
                    }
                }
            }
            var out: [String] = []
            for try await value in group { out.append(value) }
            return out.sorted()
        }

        XCTAssertEqual(results.count, 5)
        XCTAssertTrue(results.allSatisfy { $0.hasSuffix(":at-fresh") })
        let totalRefreshes = await refreshCalls.count
        XCTAssertEqual(totalRefreshes, 1) // Strictly deduplicated to a single refresh
    }

    // MARK: - Session Rename

    @MainActor
    func testRenameSession_UpdatesPersistedAndDraftSessions() async throws {
        let gateway = MockDashboardGateway()
        let (store, tempDir, _, botId) = makeStoreWithSession(gateway: gateway)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        try await store.renameSession(botId: botId, sessionId: "sess-A", newTitle: "Architecture Review")
        XCTAssertEqual(store.sessionsByBot[botId]?.first(where: { $0.id == "sess-A" })?.title, "Architecture Review")
        let renamed = await gateway.renamedTitles
        XCTAssertEqual(renamed.count, 1)
        XCTAssertEqual(renamed[0].sessionId, "sess-A")
        XCTAssertEqual(renamed[0].title, "Architecture Review")

        // Draft rename stays local without calling gateway
        XCTAssertTrue(store.createNewSession(for: botId))
        let draftId = try XCTUnwrap(store.bots[0].activeSessionId)
        try await store.renameSession(botId: botId, sessionId: draftId, newTitle: "Local Draft")
        XCTAssertEqual(store.sessionsByBot[botId]?.first(where: { $0.id == draftId })?.title, "Local Draft")
        let renamedAfterDraft = await gateway.renamedTitles
        XCTAssertEqual(renamedAfterDraft.count, 1)
    }

    // MARK: - Electron Non-Sensitive Metadata Importer

    func testElectronMetadataImporter_ImportsNonSensitiveMetadataOnly() throws {
        let json = """
        {
          ":gateway-deletions": [{"accounts": ["old"], "cleared": 1, "notified": 0}],
          "owner-1": {
            "baseUrl": "https://hermes.example.com/",
            "displayName": "Prod Hermes",
            "dashboardUser": "tao",
            "dashboardAuthEnc": "BASE64_CIPHERTEXT_MUST_NOT_LEAK",
            "credentialOnly": true,
            "updatedAtMs": 1734800000000
          },
          "profile-default": {
            "baseUrl": "https://hermes.example.com",
            "credentialRef": "owner-1",
            "dashboardProfile": "default",
            "model": "claude-sonnet-4",
            "updatedAtMs": 1734800100000
          },
          "local-api": {
            "baseUrl": "http://127.0.0.1:8642/v1",
            "displayName": "Local API",
            "apiKeyEnc": "SECRET_CIPHERTEXT",
            "model": "hermes-agent",
            "updatedAtMs": 1734700000000
          }
        }
        """
        let imported = ElectronMetadataImporter.parseGateways(from: Data(json.utf8))
        XCTAssertEqual(imported.count, 2)

        let dash = try XCTUnwrap(imported.first(where: { $0.authMode == .dashboard }))
        XCTAssertEqual(dash.baseURL, "https://hermes.example.com")
        XCTAssertEqual(dash.displayName, "Prod Hermes")
        XCTAssertEqual(dash.dashboardUser, "tao")
        XCTAssertEqual(dash.model, "claude-sonnet-4")

        let api = try XCTUnwrap(imported.first(where: { $0.authMode == .apiKey }))
        XCTAssertEqual(api.baseURL, "http://127.0.0.1:8642")
        XCTAssertEqual(api.displayName, "Local API")
        XCTAssertNil(api.dashboardUser)

        // Ensure ciphertext strings never appear in imported models
        let debugDump = String(describing: imported)
        XCTAssertFalse(debugDump.contains("BASE64_CIPHERTEXT_MUST_NOT_LEAK"))
        XCTAssertFalse(debugDump.contains("SECRET_CIPHERTEXT"))
    }

    // MARK: - Persistence Backward Compatibility

    func testModelsDecodeLegacySnapshotsMissingPhase1Fields() throws {
        let legacyPrefsJSON = Data("{\"language\":\"zh\",\"bubbleStyle\":\"classic\",\"smoothStreaming\":true,\"sendOnEnter\":true,\"showToolProgressInInspector\":true}".utf8)
        let prefs = try JSONDecoder().decode(AppPreferences.self, from: legacyPrefsJSON)
        XCTAssertEqual(prefs.busySendMode, .queue)

        let legacyMsgJSON = Data("{\"id\":\"42\",\"role\":\"user\",\"text\":\"hi\",\"createdAt\":0,\"delivery\":\"sent\",\"attachments\":[],\"tools\":[],\"isSteer\":false}".utf8)
        let msg = try JSONDecoder().decode(ChatMessage.self, from: legacyMsgJSON)
        XCTAssertEqual(msg.storedRowId, 42)
    }
}
