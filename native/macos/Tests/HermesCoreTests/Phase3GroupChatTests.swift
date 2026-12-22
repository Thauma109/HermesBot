import XCTest
@testable import HermesCore

private actor MockGroupChatGateway: GroupChatGatewayProtocol {
    var rooms: [String: GroupChatRoom] = [:]
    var contexts: [String: GroupChatContext] = [:]
    var eventsByRoom: [String: [GroupChatEvent]] = [:]
    var approvedChoices: [(requestId: String, choice: String)] = []
    var retriedTasks: [String] = []
    var stoppedRooms: [String] = []

    func listGroupChats(accountId: String, baseURL: String, defaultProfile: String, boundProfiles: Set<String>, proxy: ProxyConfig) async throws -> [GroupChatRoom] {
        Array(rooms.values)
    }

    func getGroupChatCapabilities(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> GroupChatCapabilities {
        GroupChatCapabilities(driver: true, persistentProcess: true, methods: ["groups.create", "groups.send"], seatableProfiles: ["default", "reviewer"])
    }

    func getGroupChatState(accountId: String, baseURL: String, profile: String, roomId: String, proxy: ProxyConfig) async throws -> GroupChatState {
        let room = rooms[roomId] ?? GroupChatRoom(roomId: roomId, accountId: accountId, profile: profile, name: "Room")
        return GroupChatState(room: room, context: contexts[roomId], driverStatus: GroupChatDriverStatus(working: false, blocked: false))
    }

    func getGroupChatLog(accountId: String, baseURL: String, profile: String, roomId: String, sinceSeq: Int, limit: Int, proxy: ProxyConfig) async throws -> GroupChatLogPage {
        let filtered = (eventsByRoom[roomId] ?? []).filter { $0.seq > sinceSeq }
        return GroupChatLogPage(events: filtered, cursor: filtered.last?.seq ?? sinceSeq, hasMore: false)
    }

    func sendGroupChatMessage(accountId: String, baseURL: String, profile: String, roomId: String, eventId: String, text: String, attachments: [GroupChatAttachment], proxy: ProxyConfig) async throws -> GroupChatEvent? {
        let nextSeq = (eventsByRoom[roomId]?.last?.seq ?? 0) + 1
        let ev = GroupChatEvent(seq: nextSeq, eventId: eventId, kind: "message.user", author: "我", actorKind: "user", text: text, createdAt: Date(), attachments: attachments)
        eventsByRoom[roomId, default: []].append(ev)
        return ev
    }

    func uploadGroupChatAttachment(accountId: String, baseURL: String, profile: String, roomId: String, name: String, mime: String, kind: String, dataBase64: String, proxy: ProxyConfig) async throws -> GroupChatAttachment {
        GroupChatAttachment(attachmentId: "att-1", kind: kind, name: name, mime: mime, size: dataBase64.count)
    }

    func downloadGroupChatAttachment(accountId: String, baseURL: String, profile: String, roomId: String, eventId: String, attachmentId: String, proxy: ProxyConfig) async throws -> (name: String, mime: String, data: Data) {
        ("file.txt", "text/plain", Data("group-data".utf8))
    }

    func stopGroupChat(accountId: String, baseURL: String, profile: String, roomId: String, proxy: ProxyConfig) async throws -> Int {
        stoppedRooms.append(roomId)
        return 1
    }

    func continueGroupChat(accountId: String, baseURL: String, profile: String, roomId: String, discussionEventId: String, proxy: ProxyConfig) async throws -> GroupChatEvent? { nil }

    func retryGroupChatTask(accountId: String, baseURL: String, profile: String, roomId: String, taskId: String, memberId: String, executionGeneration: Int, proxy: ProxyConfig) async throws {
        retriedTasks.append(taskId)
    }

    func approveGroupChatAction(accountId: String, baseURL: String, profile: String, roomId: String, memberId: String, taskId: String, executionGeneration: Int, requestId: String, choice: String, proxy: ProxyConfig) async throws {
        approvedChoices.append((requestId, choice))
    }

    func createGroupChat(accountId: String, baseURL: String, profile: String, roomId: String, name: String, members: [GroupChatMemberInput], proxy: ProxyConfig) async throws -> GroupChatRoom {
        _ = try GroupChatValidation.validateMembers(members, requireProfileForAll: true)
        let room = GroupChatRoom(
            roomId: roomId,
            accountId: accountId,
            profile: profile,
            name: name,
            members: members.map { GroupChatMember(id: $0.memberId, name: $0.displayName ?? $0.handle, displayName: $0.displayName, profile: $0.profile, handle: $0.handle) },
            revision: 1
        )
        rooms[roomId] = room
        return room
    }

    func renameGroupChat(accountId: String, baseURL: String, profile: String, roomId: String, name: String, proxy: ProxyConfig) async throws -> GroupChatRoom {
        var room = rooms[roomId] ?? GroupChatRoom(roomId: roomId, accountId: accountId, profile: profile, name: name)
        room.name = name
        room.revision += 1
        rooms[roomId] = room
        return room
    }

    func updateGroupChatMembers(accountId: String, baseURL: String, profile: String, roomId: String, expectedRevision: Int, members: [GroupChatMemberInput], proxy: ProxyConfig) async throws -> GroupChatRoom {
        var room = rooms[roomId]!
        room.members = members.map { GroupChatMember(id: $0.memberId, name: $0.displayName ?? $0.handle, profile: $0.profile, handle: $0.handle) }
        room.revision = expectedRevision + 1
        rooms[roomId] = room
        return room
    }

    func updateGroupChatContext(accountId: String, baseURL: String, profile: String, roomId: String, purpose: String, notes: String, routing: GroupChatRouting?, leadMemberId: String?, proxy: ProxyConfig) async throws -> GroupChatContext {
        try GroupChatValidation.validateContext(purpose: purpose, notes: notes, routing: routing, leadMemberId: leadMemberId)
        let ctx = GroupChatContext(purpose: purpose, notes: notes, routing: routing, leadMemberId: leadMemberId)
        contexts[roomId] = ctx
        return ctx
    }

    func disbandGroupChat(accountId: String, baseURL: String, profile: String, roomId: String, proxy: ProxyConfig) async throws {
        rooms.removeValue(forKey: roomId)
    }
}

final class Phase3GroupChatTests: XCTestCase {
    func testGroupChatValidationRejectsInvalidMembersAndContext() throws {
        // Too few members
        XCTAssertThrowsError(try GroupChatValidation.validateMembers([
            GroupChatMemberInput(memberId: "m1", profile: "default", handle: "bot1")
        ], requireProfileForAll: true))

        // Reserved handle "all"
        XCTAssertThrowsError(try GroupChatValidation.validateMembers([
            GroupChatMemberInput(memberId: "m1", profile: "default", handle: "all"),
            GroupChatMemberInput(memberId: "m2", profile: "dev", handle: "dev")
        ], requireProfileForAll: true))

        // Duplicate handles (case-insensitive)
        XCTAssertThrowsError(try GroupChatValidation.validateMembers([
            GroupChatMemberInput(memberId: "m1", profile: "default", handle: "Coder"),
            GroupChatMemberInput(memberId: "m2", profile: "dev", handle: "coder")
        ], requireProfileForAll: true))

        // Lead routing without leadMemberId
        XCTAssertThrowsError(try GroupChatValidation.validateContext(purpose: "Review", notes: "", routing: .lead, leadMemberId: nil))

        // Valid 2-member room
        let serialized = try GroupChatValidation.validateMembers([
            GroupChatMemberInput(memberId: "m1", profile: "default", handle: "architect", displayName: "Architect"),
            GroupChatMemberInput(memberId: "m2", profile: "dev", handle: "builder", displayName: "Builder")
        ], requireProfileForAll: true)
        XCTAssertEqual(serialized.count, 2)
    }

    func testGroupChatLogMergerDetectsGapsAndMergesContiguously() throws {
        let e1 = GroupChatEvent(seq: 1, kind: "message.user", text: "Hi")
        let e2 = GroupChatEvent(seq: 2, kind: "message.member", text: "Hello")
        let e4 = GroupChatEvent(seq: 4, kind: "message.member", text: "Gap")

        XCTAssertEqual(try GroupChatLogMerger.validateContiguousPage(events: [e1, e2], sinceSeq: 0, hasMore: false), 2)
        XCTAssertThrowsError(try GroupChatLogMerger.validateContiguousPage(events: [e4], sinceSeq: 2, hasMore: false))
        XCTAssertThrowsError(try GroupChatLogMerger.validateContiguousPage(events: [], sinceSeq: 2, hasMore: true))

        let merged = GroupChatLogMerger.merge(existing: [e1], incoming: [e2, e1])
        XCTAssertEqual(merged.events.map(\.seq), [1, 2])
        XCTAssertEqual(merged.cursor, 2)
    }

    @MainActor
    func testWorkspaceStoreGroupChatFullLifecycle() async throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("hermes-p3-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let groupMock = MockGroupChatGateway()
        let store = WorkspaceStore(
            groupClient: groupMock,
            persistence: WorkspacePersistence(directoryURL: tempDir)
        )
        store.accounts = [
            AccountRecord(id: "acc-1", baseURL: "https://hermes.example.com", authMode: .dashboard, displayName: "Prod", signedIn: true)
        ]
        store.bumpLoginVersion(for: "acc-1")
        store.bots = [
            BotProfile(id: "acc-1::default", accountId: "acc-1", profileName: "default", title: "Hermes"),
            BotProfile(id: "acc-1::reviewer", accountId: "acc-1", profileName: "reviewer", title: "Reviewer")
        ]

        // 1. Create room
        let room = try await store.createGroupRoom(accountId: "acc-1", name: "Design Room", members: [
            GroupChatMemberInput(memberId: "m1", profile: "default", handle: "hermes", displayName: "Hermes"),
            GroupChatMemberInput(memberId: "m2", profile: "reviewer", handle: "reviewer", displayName: "Reviewer")
        ])
        XCTAssertEqual(store.groupRooms.count, 1)
        XCTAssertEqual(store.selectedGroupRoomId, room.id)

        // 2. Send message & verify log merge
        await store.sendGroupMessage(roomKey: room.id, rawText: "@reviewer please check PR")
        XCTAssertEqual(store.groupEventsByRoom[room.id]?.count, 1)
        XCTAssertEqual(store.groupEventsByRoom[room.id]?.first?.text, "@reviewer please check PR")

        // 3. Rename & update context
        try await store.renameGroupRoom(roomKey: room.id, name: "SwiftUI Core Team")
        XCTAssertEqual(store.groupRooms.first?.name, "SwiftUI Core Team")
        try await store.updateGroupContext(roomKey: room.id, purpose: "Ship native app", notes: "Zero third-party deps", routing: .lead, leadMemberId: "m1")
        XCTAssertEqual(store.groupStatesByRoom[room.id]?.context?.routing, .lead)

        // 4. Approve action, retry task, stop room
        let action = GroupChatPendingAction(kind: "approval", memberId: "m1", taskId: "task-1", executionGeneration: 1, requestId: "req-99")
        await store.approveGroupAction(roomKey: room.id, action: action, choice: "once")
        await store.retryGroupTask(roomKey: room.id, action: action)
        await store.stopGroupRoom(roomKey: room.id)
        let choices = await groupMock.approvedChoices
        XCTAssertEqual(choices.first?.requestId, "req-99")
        XCTAssertEqual(choices.first?.choice, "once")
        let retried = await groupMock.retriedTasks
        XCTAssertEqual(retried, ["task-1"])

        // 5. Disband room cleans all state
        try await store.disbandGroupRoom(roomKey: room.id)
        XCTAssertTrue(store.groupRooms.isEmpty)
        XCTAssertNil(store.selectedGroupRoomId)
    }
}
