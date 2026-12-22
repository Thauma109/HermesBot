import Foundation

/// Protocol abstraction for all 16 Hermes Dashboard Multi-Bot Group Chat RPCs.
public protocol GroupChatGatewayProtocol: Sendable {
    func listGroupChats(accountId: String, baseURL: String, defaultProfile: String, boundProfiles: Set<String>, proxy: ProxyConfig) async throws -> [GroupChatRoom]
    func getGroupChatCapabilities(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> GroupChatCapabilities
    func getGroupChatState(accountId: String, baseURL: String, profile: String, roomId: String, proxy: ProxyConfig) async throws -> GroupChatState
    func getGroupChatLog(accountId: String, baseURL: String, profile: String, roomId: String, sinceSeq: Int, limit: Int, proxy: ProxyConfig) async throws -> GroupChatLogPage
    func sendGroupChatMessage(accountId: String, baseURL: String, profile: String, roomId: String, eventId: String, text: String, attachments: [GroupChatAttachment], proxy: ProxyConfig) async throws -> GroupChatEvent?
    func uploadGroupChatAttachment(accountId: String, baseURL: String, profile: String, roomId: String, name: String, mime: String, kind: String, dataBase64: String, proxy: ProxyConfig) async throws -> GroupChatAttachment
    func downloadGroupChatAttachment(accountId: String, baseURL: String, profile: String, roomId: String, eventId: String, attachmentId: String, proxy: ProxyConfig) async throws -> (name: String, mime: String, data: Data)
    func stopGroupChat(accountId: String, baseURL: String, profile: String, roomId: String, proxy: ProxyConfig) async throws -> Int
    func continueGroupChat(accountId: String, baseURL: String, profile: String, roomId: String, discussionEventId: String, proxy: ProxyConfig) async throws -> GroupChatEvent?
    func retryGroupChatTask(accountId: String, baseURL: String, profile: String, roomId: String, taskId: String, memberId: String, executionGeneration: Int, proxy: ProxyConfig) async throws
    func approveGroupChatAction(accountId: String, baseURL: String, profile: String, roomId: String, memberId: String, taskId: String, executionGeneration: Int, requestId: String, choice: String, proxy: ProxyConfig) async throws
    func createGroupChat(accountId: String, baseURL: String, profile: String, roomId: String, name: String, members: [GroupChatMemberInput], proxy: ProxyConfig) async throws -> GroupChatRoom
    func renameGroupChat(accountId: String, baseURL: String, profile: String, roomId: String, name: String, proxy: ProxyConfig) async throws -> GroupChatRoom
    func updateGroupChatMembers(accountId: String, baseURL: String, profile: String, roomId: String, expectedRevision: Int, members: [GroupChatMemberInput], proxy: ProxyConfig) async throws -> GroupChatRoom
    func updateGroupChatContext(accountId: String, baseURL: String, profile: String, roomId: String, purpose: String, notes: String, routing: GroupChatRouting?, leadMemberId: String?, proxy: ProxyConfig) async throws -> GroupChatContext
    func disbandGroupChat(accountId: String, baseURL: String, profile: String, roomId: String, proxy: ProxyConfig) async throws
}

// MARK: - HermesDashboardClient Group Chat Implementation

extension HermesDashboardClient: GroupChatGatewayProtocol {
    public func listGroupChats(
        accountId: String,
        baseURL: String,
        defaultProfile: String = "default",
        boundProfiles: Set<String> = ["default"],
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [GroupChatRoom] {
        var roomsByKey: [String: GroupChatRoom] = [:]

        func readPages(method: String, profile: String) async throws {
            var offset = 0
            for _ in 0..<40 {
                let page = try await callSocketWithAuthRetry(
                    accountId: accountId,
                    baseURL: baseURL,
                    proxy: proxy,
                    method: method,
                    params: ["profile": profile, "limit": 100, "offset": offset]
                )
                guard let rawRooms = page["rooms"] as? [Any] else {
                    throw HermesError(message: "网关返回的群聊列表无效", statusCode: 502)
                }
                for raw in rawRooms {
                    let row = JSONHelper.dict(raw)
                    let owner = (method == "groups.list" && row["profile"] == nil) ? profile : JSONHelper.str(row["profile"])
                    let effectiveOwner = owner.isEmpty ? profile : owner
                    if !boundProfiles.isEmpty && !boundProfiles.contains(effectiveOwner) { continue }
                    let roomId = JSONHelper.str(row["room_id"])
                    guard (try? GroupChatValidation.validateRoomId(roomId)) != nil else { continue }
                    let key = "\(effectiveOwner)::\(roomId)"
                    if row["disbanded_at"] != nil && !(row["disbanded_at"] is NSNull) {
                        roomsByKey.removeValue(forKey: key)
                        continue
                    }
                    if roomsByKey[key] == nil {
                        roomsByKey[key] = Self.mapGroupRoom(row, accountId: accountId, ownerProfile: effectiveOwner)
                    }
                }
                guard let nextOffset = JSONHelper.int(page["next_offset"]), nextOffset > offset else {
                    return
                }
                offset = nextOffset
            }
        }

        do {
            try await readPages(method: "groups.list_all", profile: defaultProfile)
        } catch let err as HermesError where Self.isGroupMethodFallbackError(err) {
            for profile in boundProfiles.sorted() {
                try? await readPages(method: "groups.list", profile: profile)
            }
        }

        return roomsByKey.values.sorted { lhs, rhs in
            let lDate = lhs.updatedAt ?? .distantPast
            let rDate = rhs.updatedAt ?? .distantPast
            if lDate != rDate { return lDate > rDate }
            return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }
    }

    public func getGroupChatCapabilities(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GroupChatCapabilities {
        let raw = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.capabilities",
            params: ["profile": profile]
        )
        return GroupChatCapabilities(
            driver: JSONHelper.bool(raw["driver"]) ?? false,
            persistentProcess: JSONHelper.bool(raw["persistent_process"]) ?? false,
            methods: JSONHelper.array(raw["methods"]).map(JSONHelper.str).filter { !$0.isEmpty },
            features: JSONHelper.array(raw["features"]).map(JSONHelper.str).filter { !$0.isEmpty },
            seatableProfiles: JSONHelper.array(raw["seatable_profiles"]).map(JSONHelper.str).filter { !$0.isEmpty },
            maxLogLimit: JSONHelper.int(raw["max_log_limit"])
        )
    }

    public func getGroupChatState(
        accountId: String,
        baseURL: String,
        profile: String,
        roomId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GroupChatState {
        let validRoomId = try GroupChatValidation.validateRoomId(roomId)
        let raw = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.state",
            params: ["profile": profile, "room_id": validRoomId]
        )
        let roomRow = JSONHelper.dict(raw["room"])
        guard JSONHelper.str(roomRow["room_id"]) == validRoomId else {
            throw HermesError(message: "网关返回了其他群聊的状态", statusCode: 502)
        }
        let room = Self.mapGroupRoom(roomRow, accountId: accountId, ownerProfile: profile)
        let context = Self.mapGroupContext(raw["context"])
        let driverStatus = Self.mapDriverStatus(raw["driver_status"])
        return GroupChatState(
            room: room,
            context: context,
            changeEvents: JSONHelper.bool(raw["change_events"]) ?? false,
            driverStatus: driverStatus
        )
    }

    public func getGroupChatLog(
        accountId: String,
        baseURL: String,
        profile: String,
        roomId: String,
        sinceSeq: Int = 0,
        limit: Int = 100,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GroupChatLogPage {
        let validRoomId = try GroupChatValidation.validateRoomId(roomId)
        let safeLimit = max(1, min(500, limit))
        let page = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.log",
            params: [
                "profile": profile,
                "room_id": validRoomId,
                "since_seq": max(0, sinceSeq),
                "limit": safeLimit
            ]
        )
        guard let rawEvents = page["events"] as? [Any] else {
            throw HermesError(message: "网关返回的群聊记录无效", statusCode: 502)
        }
        var mapped: [GroupChatEvent] = []
        for raw in rawEvents {
            let row = JSONHelper.dict(raw)
            let rowRoom = JSONHelper.str(row["room_id"])
            if !rowRoom.isEmpty && rowRoom != validRoomId {
                throw HermesError(message: "网关返回了其他群聊的记录", statusCode: 502)
            }
            guard let seq = JSONHelper.int(row["seq"]) else { continue }
            mapped.append(Self.mapGroupEvent(row, seq: seq))
        }
        let hasMore = JSONHelper.bool(page["has_more"]) ?? false
        let cursor = try GroupChatLogMerger.validateContiguousPage(events: mapped, sinceSeq: sinceSeq, hasMore: hasMore)
        let authObj = JSONHelper.dict(page["authority"])
        let epoch = JSONHelper.int(authObj["epoch"] ?? page["authority_epoch"] ?? authObj["authority_epoch"])
        return GroupChatLogPage(events: mapped, cursor: cursor, hasMore: hasMore, epoch: epoch)
    }

    public func sendGroupChatMessage(
        accountId: String,
        baseURL: String,
        profile: String,
        roomId: String,
        eventId: String = UUID().uuidString.lowercased(),
        text: String,
        attachments: [GroupChatAttachment] = [],
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GroupChatEvent? {
        let validRoomId = try GroupChatValidation.validateRoomId(roomId)
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty else {
            throw HermesError(message: "请输入群聊消息内容或添加附件", statusCode: 400, code: "invalid_params")
        }
        var payload: [String: Any] = [
            "text": text,
            "thread_id": eventId
        ]
        if !attachments.isEmpty {
            payload["attachments"] = attachments.map { item -> [String: Any] in
                var dict: [String: Any] = [
                    "attachment_id": item.attachmentId,
                    "kind": item.kind,
                    "name": item.name,
                    "mime": item.mime
                ]
                if let size = item.size { dict["size"] = size }
                return dict
            }
        }
        let res = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.send",
            params: [
                "profile": profile,
                "room_id": validRoomId,
                "event_id": eventId,
                "payload": payload
            ]
        )
        if JSONHelper.bool(res["accepted"]) != true || JSONHelper.bool(res["admitted"]) == false || res["error"] != nil {
            throw HermesError(message: "网关未确认该群聊消息发送结果", statusCode: 502)
        }
        let eventDict = JSONHelper.dict(res["event"])
        if let seq = JSONHelper.int(eventDict["seq"]) {
            return Self.mapGroupEvent(eventDict, seq: seq)
        }
        return nil
    }

    public func uploadGroupChatAttachment(
        accountId: String,
        baseURL: String,
        profile: String,
        roomId: String,
        name: String,
        mime: String,
        kind: String,
        dataBase64: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GroupChatAttachment {
        let validRoomId = try GroupChatValidation.validateRoomId(roomId)
        let res = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.attachment.upload",
            params: [
                "profile": profile,
                "room_id": validRoomId,
                "upload_id": UUID().uuidString.lowercased(),
                "kind": kind,
                "name": HermesValidation.sanitizeDownloadFilename(name),
                "mime": mime,
                "data_base64": dataBase64
            ],
            timeoutSeconds: 60
        )
        let attId = JSONHelper.str(res["attachment_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !attId.isEmpty else {
            throw HermesError(message: "网关未返回有效的群聊附件 ID", statusCode: 502)
        }
        return GroupChatAttachment(
            attachmentId: attId,
            kind: JSONHelper.str(res["kind"]).isEmpty ? kind : JSONHelper.str(res["kind"]),
            name: JSONHelper.str(res["name"]).isEmpty ? name : JSONHelper.str(res["name"]),
            mime: JSONHelper.str(res["mime"]).isEmpty ? mime : JSONHelper.str(res["mime"]),
            size: JSONHelper.int(res["size"])
        )
    }

    public func downloadGroupChatAttachment(
        accountId: String,
        baseURL: String,
        profile: String,
        roomId: String,
        eventId: String,
        attachmentId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> (name: String, mime: String, data: Data) {
        let validRoomId = try GroupChatValidation.validateRoomId(roomId)
        let res = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.attachment.download",
            params: [
                "profile": profile,
                "room_id": validRoomId,
                "event_id": eventId,
                "attachment_id": attachmentId
            ],
            timeoutSeconds: 60
        )
        let b64 = JSONHelper.str(res["data_base64"]).replacingOccurrences(of: "\\s+", with: "", options: .regularExpression)
        guard let data = Data(base64Encoded: b64), !data.isEmpty else {
            throw HermesError(message: "网关返回的群聊附件数据无效", statusCode: 502)
        }
        let safeName = HermesValidation.sanitizeDownloadFilename(JSONHelper.str(res["name"]))
        let mime = JSONHelper.str(res["mime"]).isEmpty ? "application/octet-stream" : JSONHelper.str(res["mime"])
        return (safeName, mime, data)
    }

    public func stopGroupChat(
        accountId: String,
        baseURL: String,
        profile: String,
        roomId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> Int {
        let validRoomId = try GroupChatValidation.validateRoomId(roomId)
        let res = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.stop",
            params: [
                "profile": profile,
                "room_id": validRoomId,
                "cancel_id": UUID().uuidString.lowercased()
            ]
        )
        return JSONHelper.int(res["cancelled"]) ?? 0
    }

    public func continueGroupChat(
        accountId: String,
        baseURL: String,
        profile: String,
        roomId: String,
        discussionEventId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GroupChatEvent? {
        let validRoomId = try GroupChatValidation.validateRoomId(roomId)
        let res = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.continue",
            params: [
                "profile": profile,
                "room_id": validRoomId,
                "discussion_event_id": discussionEventId
            ]
        )
        let eventDict = JSONHelper.dict(res["event"])
        if let seq = JSONHelper.int(eventDict["seq"]) {
            return Self.mapGroupEvent(eventDict, seq: seq)
        }
        return nil
    }

    public func retryGroupChatTask(
        accountId: String,
        baseURL: String,
        profile: String,
        roomId: String,
        taskId: String,
        memberId: String,
        executionGeneration: Int,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let validRoomId = try GroupChatValidation.validateRoomId(roomId)
        _ = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.retry",
            params: [
                "profile": profile,
                "room_id": validRoomId,
                "task_id": taskId,
                "member_id": memberId,
                "execution_generation": executionGeneration
            ]
        )
    }

    public func approveGroupChatAction(
        accountId: String,
        baseURL: String,
        profile: String,
        roomId: String,
        memberId: String,
        taskId: String,
        executionGeneration: Int,
        requestId: String,
        choice: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let validRoomId = try GroupChatValidation.validateRoomId(roomId)
        guard choice == "once" || choice == "deny" else {
            throw HermesError(message: "审批选项无效", statusCode: 400, code: "invalid_params")
        }
        _ = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.approve",
            params: [
                "profile": profile,
                "room_id": validRoomId,
                "member_id": memberId,
                "task_id": taskId,
                "execution_generation": executionGeneration,
                "request_id": requestId,
                "choice": choice
            ]
        )
    }

    public func createGroupChat(
        accountId: String,
        baseURL: String,
        profile: String,
        roomId: String,
        name: String,
        members: [GroupChatMemberInput],
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GroupChatRoom {
        let validRoomId = try GroupChatValidation.validateRoomId(roomId)
        let validName = try GroupChatValidation.validateRoomName(name)
        let serializedMembers = try GroupChatValidation.validateMembers(members, requireProfileForAll: true)
        let res = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.create",
            params: [
                "profile": profile,
                "room_id": validRoomId,
                "name": validName,
                "members": serializedMembers
            ]
        )
        let roomRow = JSONHelper.dict(res["room"])
        guard JSONHelper.str(roomRow["room_id"]) == validRoomId else {
            throw HermesError(message: "网关返回的群聊创建结果无效", statusCode: 502)
        }
        return Self.mapGroupRoom(roomRow, accountId: accountId, ownerProfile: profile)
    }

    public func renameGroupChat(
        accountId: String,
        baseURL: String,
        profile: String,
        roomId: String,
        name: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GroupChatRoom {
        let validRoomId = try GroupChatValidation.validateRoomId(roomId)
        let validName = try GroupChatValidation.validateRoomName(name)
        let res = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.rename",
            params: [
                "profile": profile,
                "room_id": validRoomId,
                "event_id": UUID().uuidString.lowercased(),
                "name": validName
            ]
        )
        let roomRow = JSONHelper.dict(res["room"])
        return Self.mapGroupRoom(roomRow.isEmpty ? ["room_id": validRoomId, "name": validName] : roomRow, accountId: accountId, ownerProfile: profile)
    }

    public func updateGroupChatMembers(
        accountId: String,
        baseURL: String,
        profile: String,
        roomId: String,
        expectedRevision: Int,
        members: [GroupChatMemberInput],
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GroupChatRoom {
        let validRoomId = try GroupChatValidation.validateRoomId(roomId)
        let serialized = try GroupChatValidation.validateMembers(members, requireProfileForAll: false)
        let res = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.members.update",
            params: [
                "profile": profile,
                "room_id": validRoomId,
                "event_id": UUID().uuidString.lowercased(),
                "expected_revision": expectedRevision,
                "members": serialized
            ]
        )
        let roomRow = JSONHelper.dict(res["room"])
        guard JSONHelper.str(roomRow["room_id"]) == validRoomId else {
            throw HermesError(message: "网关返回的群聊成员更新结果无效", statusCode: 502)
        }
        return Self.mapGroupRoom(roomRow, accountId: accountId, ownerProfile: profile)
    }

    public func updateGroupChatContext(
        accountId: String,
        baseURL: String,
        profile: String,
        roomId: String,
        purpose: String,
        notes: String,
        routing: GroupChatRouting?,
        leadMemberId: String?,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GroupChatContext {
        let validRoomId = try GroupChatValidation.validateRoomId(roomId)
        try GroupChatValidation.validateContext(purpose: purpose, notes: notes, routing: routing, leadMemberId: leadMemberId)
        var params: [String: Any] = [
            "profile": profile,
            "room_id": validRoomId,
            "event_id": UUID().uuidString.lowercased(),
            "purpose": purpose,
            "notes": notes
        ]
        if let routing { params["routing"] = routing.rawValue }
        if let lead = leadMemberId?.trimmingCharacters(in: .whitespacesAndNewlines), !lead.isEmpty {
            params["lead_member_id"] = lead
        }
        let res = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.context",
            params: params
        )
        return Self.mapGroupContext(res["context"] ?? res) ?? GroupChatContext(
            purpose: purpose,
            notes: notes,
            routing: routing,
            leadMemberId: leadMemberId
        )
    }

    public func disbandGroupChat(
        accountId: String,
        baseURL: String,
        profile: String,
        roomId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let validRoomId = try GroupChatValidation.validateRoomId(roomId)
        let res = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "groups.disband",
            params: [
                "profile": profile,
                "room_id": validRoomId,
                "cancel_id": UUID().uuidString.lowercased()
            ]
        )
        let tombstone = JSONHelper.dict(res["tombstone"])
        if JSONHelper.bool(res["disbanded"]) == false || (!tombstone.isEmpty && JSONHelper.str(tombstone["room_id"]) != validRoomId) {
            throw HermesError(message: "网关未确认群聊解散结果", statusCode: 502)
        }
    }

    // MARK: - Group Chat Mappers

    private static func isGroupMethodFallbackError(_ err: HermesError) -> Bool {
        err.statusCode == -32601 || err.statusCode == -32602 || err.statusCode == 404
            || err.statusCode == 405 || err.statusCode == 501
            || err.code == "method_not_found" || err.code == "invalid_params" || err.code == "unsupported"
    }

    private static func mapGroupMember(_ raw: [String: Any]) -> GroupChatMember? {
        let id = JSONHelper.str(raw["member_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty else { return nil }
        let profile = JSONHelper.str(raw["profile"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let handle = JSONHelper.str(raw["handle"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let display = JSONHelper.str(raw["display_name"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let name = !display.isEmpty ? display : (!handle.isEmpty ? handle : (!profile.isEmpty ? profile : id))
        let targetObj = JSONHelper.dict(raw["target"])
        let targetKind = JSONHelper.str(targetObj["kind"])
        let target: GroupChatMemberTarget? = (targetKind == "local" || targetKind == "peer") ? GroupChatMemberTarget(
            kind: targetKind,
            profile: JSONHelper.str(targetObj["profile"]).isEmpty ? nil : JSONHelper.str(targetObj["profile"]),
            peerId: JSONHelper.str(targetObj["peer_id"]).isEmpty ? nil : JSONHelper.str(targetObj["peer_id"]),
            installationId: JSONHelper.str(targetObj["installation_id"]).isEmpty ? nil : JSONHelper.str(targetObj["installation_id"]),
            capabilityDigest: JSONHelper.str(targetObj["capability_digest"]).isEmpty ? nil : JSONHelper.str(targetObj["capability_digest"])
        ) : nil
        return GroupChatMember(
            id: id,
            name: name,
            displayName: display.isEmpty ? nil : display,
            profile: profile.isEmpty ? nil : profile,
            handle: handle.isEmpty ? nil : handle,
            target: target
        )
    }

    private static func mapGroupRoom(_ row: [String: Any], accountId: String, ownerProfile: String) -> GroupChatRoom {
        let roomId = JSONHelper.str(row["room_id"])
        let name = JSONHelper.str(row["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let members = JSONHelper.array(row["members"]).map(JSONHelper.dict).compactMap(mapGroupMember)
        let authObj = JSONHelper.dict(row["authority"])
        return GroupChatRoom(
            roomId: roomId,
            accountId: accountId,
            profile: ownerProfile,
            name: name.isEmpty ? roomId : name,
            members: members,
            updatedAt: JSONHelper.date(row["updated_at"]),
            revision: JSONHelper.int(row["revision"]) ?? 0,
            latestSeq: JSONHelper.int(row["latest_seq"]) ?? 0,
            authorityEpoch: JSONHelper.int(row["authority_epoch"] ?? authObj["epoch"] ?? authObj["authority_epoch"]),
            disbandedAt: JSONHelper.date(row["disbanded_at"])
        )
    }

    private static func mapGroupContext(_ raw: Any?) -> GroupChatContext? {
        guard let dict = raw as? [String: Any] else { return nil }
        let routingStr = JSONHelper.str(dict["routing"])
        let lead = JSONHelper.str(dict["lead_member_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return GroupChatContext(
            purpose: JSONHelper.str(dict["purpose"]),
            notes: JSONHelper.str(dict["notes"]),
            routing: GroupChatRouting(rawValue: routingStr),
            leadMemberId: lead.isEmpty ? nil : lead
        )
    }

    private static func mapDriverStatus(_ raw: Any?) -> GroupChatDriverStatus? {
        guard let ds = raw as? [String: Any] else { return nil }
        let activity = JSONHelper.array(ds["member_activity"]).map(JSONHelper.dict).compactMap { row -> GroupChatMemberActivity? in
            let mid = JSONHelper.str(row["member_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !mid.isEmpty else { return nil }
            let st = JSONHelper.str(row["status"])
            let normalizedStatus = ["working", "queued", "idle", "blocked", "failed"].contains(st)
                ? st : ((st == "running" || st == "starting" || st == "stopping") ? "working" : "idle")
            return GroupChatMemberActivity(
                memberId: mid,
                profile: JSONHelper.str(row["profile"]).isEmpty ? nil : JSONHelper.str(row["profile"]),
                status: normalizedStatus,
                phase: JSONHelper.str(row["phase"]).isEmpty ? nil : JSONHelper.str(row["phase"]),
                toolName: JSONHelper.str(row["tool_name"] ?? row["tool"]).isEmpty ? nil : JSONHelper.str(row["tool_name"] ?? row["tool"]),
                summary: JSONHelper.str(row["summary"] ?? row["detail"]).isEmpty ? nil : JSONHelper.str(row["summary"] ?? row["detail"])
            )
        }
        let pending = JSONHelper.array(ds["pending_actions"]).map(JSONHelper.dict).compactMap { row -> GroupChatPendingAction? in
            let kind = JSONHelper.str(row["kind"])
            let mid = JSONHelper.str(row["member_id"])
            let tid = JSONHelper.str(row["task_id"])
            guard ["approval", "retry", "discard"].contains(kind), !mid.isEmpty, !tid.isEmpty,
                  let gen = JSONHelper.int(row["execution_generation"]), gen >= 1 else { return nil }
            let app = JSONHelper.dict(row["approval"])
            let reqId = JSONHelper.str(app["request_id"] ?? row["request_id"])
            let choices = JSONHelper.array(app["choices"]).map(JSONHelper.str).filter { !$0.isEmpty }
            return GroupChatPendingAction(
                kind: kind,
                memberId: mid,
                taskId: tid,
                executionGeneration: gen,
                requestId: reqId.isEmpty ? nil : reqId,
                toolName: JSONHelper.str(app["tool_name"]).isEmpty ? nil : JSONHelper.str(app["tool_name"]),
                command: JSONHelper.str(app["command"]).isEmpty ? nil : JSONHelper.str(app["command"]),
                description: JSONHelper.str(app["description"]).isEmpty ? nil : JSONHelper.str(app["description"]),
                choices: choices.isEmpty ? ["once", "deny"] : choices
            )
        }
        return GroupChatDriverStatus(
            working: JSONHelper.bool(ds["working"]) ?? false,
            blocked: JSONHelper.bool(ds["blocked"]) ?? false,
            memberActivity: activity,
            pendingActions: pending,
            maxRounds: JSONHelper.int(ds["max_rounds"]),
            maxContinues: JSONHelper.int(ds["max_continues"])
        )
    }

    private static func mapGroupEvent(_ event: [String: Any], seq: Int) -> GroupChatEvent {
        let kind = JSONHelper.str(event["kind"])
        let eventId = JSONHelper.str(event["event_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let actor = JSONHelper.dict(event["actor"])
        let payload = JSONHelper.dict(event["payload"])
        let rawActorKind = JSONHelper.str(actor["kind"])
        let actorKind: String? = ["user", "member", "system"].contains(rawActorKind)
            ? rawActorKind : (kind == "message.user" ? "user" : (kind == "message.member" ? "member" : nil))
        let actorId = JSONHelper.str(actor["id"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let memberId = actorKind == "member"
            ? (actorId.isEmpty ? JSONHelper.str(payload["member_id"]) : actorId)
            : JSONHelper.str(payload["member_id"])
        let display = JSONHelper.str(actor["display_name"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let author = !display.isEmpty ? display : (actorId == "desktop" ? "我" : (!actorId.isEmpty ? actorId : (actorKind == "member" ? "Bot" : "用户")))
        let isMsg = kind == "message" || kind == "message.user" || kind == "message.member"
        let text = isMsg ? JSONHelper.str(payload["text"] ?? payload["content"]) : ""
        let attachments = isMsg ? JSONHelper.array(payload["attachments"]).map(JSONHelper.dict).compactMap { item -> GroupChatAttachment? in
            let aid = JSONHelper.str(item["attachment_id"])
            let name = HermesValidation.sanitizeDownloadFilename(JSONHelper.str(item["name"]))
            guard !aid.isEmpty || !name.isEmpty else { return nil }
            return GroupChatAttachment(
                attachmentId: aid,
                kind: JSONHelper.str(item["kind"]).isEmpty ? "file" : JSONHelper.str(item["kind"]),
                name: name,
                mime: JSONHelper.str(item["mime"] ?? item["mime_type"]).isEmpty ? "application/octet-stream" : JSONHelper.str(item["mime"] ?? item["mime_type"]),
                size: JSONHelper.int(item["size"])
            )
        } : []
        let tools = JSONHelper.array(payload["tools"]).map(JSONHelper.dict).compactMap { item -> GroupChatEventTool? in
            let name = JSONHelper.str(item["name"] ?? item["tool_name"])
            guard !name.isEmpty else { return nil }
            let id = JSONHelper.str(item["id"] ?? item["tool_id"] ?? item["tool_call_id"])
            return GroupChatEventTool(
                id: id.isEmpty ? UUID().uuidString : id,
                name: name,
                status: JSONHelper.str(item["status"]).isEmpty ? nil : JSONHelper.str(item["status"]),
                summary: JSONHelper.str(item["summary"] ?? item["detail"]).isEmpty ? nil : JSONHelper.str(item["summary"] ?? item["detail"])
            )
        }
        return GroupChatEvent(
            seq: seq,
            eventId: eventId.isEmpty ? nil : eventId,
            kind: kind,
            author: author,
            actorKind: actorKind,
            memberId: memberId.isEmpty ? nil : memberId,
            text: text.isEmpty ? nil : text,
            threadId: JSONHelper.str(payload["thread_id"]).isEmpty ? nil : JSONHelper.str(payload["thread_id"]),
            createdAt: JSONHelper.date(event["created_at"]),
            attachments: attachments,
            tools: tools,
            discussionEventId: JSONHelper.str(payload["discussion_event_id"]).isEmpty ? nil : JSONHelper.str(payload["discussion_event_id"]),
            reason: JSONHelper.str(payload["reason"] ?? payload["reason_code"]).isEmpty ? nil : JSONHelper.str(payload["reason"] ?? payload["reason_code"]),
            error: JSONHelper.str(payload["error"]).isEmpty ? nil : JSONHelper.str(payload["error"])
        )
    }
}
