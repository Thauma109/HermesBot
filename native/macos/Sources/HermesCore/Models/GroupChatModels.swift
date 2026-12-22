import Foundation

public enum GroupChatRouting: String, Codable, CaseIterable, Sendable, Identifiable {
    case auto
    case everyone
    case lead

    public var id: String { rawValue }
}

public struct GroupChatMemberTarget: Codable, Equatable, Sendable {
    public var kind: String // "local" | "peer"
    public var profile: String?
    public var peerId: String?
    public var installationId: String?
    public var capabilityDigest: String?

    public init(
        kind: String = "local",
        profile: String? = nil,
        peerId: String? = nil,
        installationId: String? = nil,
        capabilityDigest: String? = nil
    ) {
        self.kind = kind
        self.profile = profile
        self.peerId = peerId
        self.installationId = installationId
        self.capabilityDigest = capabilityDigest
    }
}

public struct GroupChatMember: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var name: String
    public var displayName: String?
    public var profile: String?
    public var handle: String?
    public var target: GroupChatMemberTarget?

    public init(
        id: String,
        name: String,
        displayName: String? = nil,
        profile: String? = nil,
        handle: String? = nil,
        target: GroupChatMemberTarget? = nil
    ) {
        self.id = id
        self.name = name
        self.displayName = displayName
        self.profile = profile
        self.handle = handle
        self.target = target
    }
}

public struct GroupChatMemberInput: Equatable, Sendable {
    public var memberId: String
    public var profile: String?
    public var handle: String
    public var displayName: String?
    public var target: GroupChatMemberTarget?

    public init(
        memberId: String,
        profile: String?,
        handle: String,
        displayName: String? = nil,
        target: GroupChatMemberTarget? = nil
    ) {
        self.memberId = memberId
        self.profile = profile
        self.handle = handle
        self.displayName = displayName
        self.target = target
    }
}

public struct GroupChatRoom: Identifiable, Codable, Equatable, Sendable {
    public var roomId: String
    public var accountId: String
    public var profile: String
    public var name: String
    public var members: [GroupChatMember]
    public var updatedAt: Date?
    public var revision: Int
    public var latestSeq: Int
    public var authorityEpoch: Int?
    public var disbandedAt: Date?

    public var id: String { "\(accountId)::\(profile)::\(roomId)" }

    public init(
        roomId: String,
        accountId: String,
        profile: String,
        name: String,
        members: [GroupChatMember] = [],
        updatedAt: Date? = nil,
        revision: Int = 0,
        latestSeq: Int = 0,
        authorityEpoch: Int? = nil,
        disbandedAt: Date? = nil
    ) {
        self.roomId = roomId
        self.accountId = accountId
        self.profile = profile
        self.name = name
        self.members = members
        self.updatedAt = updatedAt
        self.revision = revision
        self.latestSeq = latestSeq
        self.authorityEpoch = authorityEpoch
        self.disbandedAt = disbandedAt
    }
}

public struct GroupChatContext: Codable, Equatable, Sendable {
    public var purpose: String
    public var notes: String
    public var routing: GroupChatRouting?
    public var leadMemberId: String?

    public init(
        purpose: String = "",
        notes: String = "",
        routing: GroupChatRouting? = .auto,
        leadMemberId: String? = nil
    ) {
        self.purpose = purpose
        self.notes = notes
        self.routing = routing
        self.leadMemberId = leadMemberId
    }
}

public struct GroupChatMemberActivity: Identifiable, Codable, Equatable, Sendable {
    public var id: String { memberId }
    public var memberId: String
    public var profile: String?
    public var status: String // working | queued | idle | blocked | failed
    public var phase: String?
    public var toolName: String?
    public var summary: String?

    public init(
        memberId: String,
        profile: String? = nil,
        status: String = "idle",
        phase: String? = nil,
        toolName: String? = nil,
        summary: String? = nil
    ) {
        self.memberId = memberId
        self.profile = profile
        self.status = status
        self.phase = phase
        self.toolName = toolName
        self.summary = summary
    }
}

public struct GroupChatPendingAction: Identifiable, Codable, Equatable, Sendable {
    public var id: String { "\(kind)::\(memberId)::\(taskId)::\(requestId ?? "")" }
    public var kind: String // approval | retry | discard
    public var memberId: String
    public var taskId: String
    public var executionGeneration: Int
    public var requestId: String?
    public var toolName: String?
    public var command: String?
    public var description: String?
    public var choices: [String]

    public init(
        kind: String,
        memberId: String,
        taskId: String,
        executionGeneration: Int,
        requestId: String? = nil,
        toolName: String? = nil,
        command: String? = nil,
        description: String? = nil,
        choices: [String] = ["once", "deny"]
    ) {
        self.kind = kind
        self.memberId = memberId
        self.taskId = taskId
        self.executionGeneration = executionGeneration
        self.requestId = requestId
        self.toolName = toolName
        self.command = command
        self.description = description
        self.choices = choices
    }
}

public struct GroupChatDriverStatus: Codable, Equatable, Sendable {
    public var working: Bool
    public var blocked: Bool
    public var memberActivity: [GroupChatMemberActivity]
    public var pendingActions: [GroupChatPendingAction]
    public var maxRounds: Int?
    public var maxContinues: Int?

    public init(
        working: Bool = false,
        blocked: Bool = false,
        memberActivity: [GroupChatMemberActivity] = [],
        pendingActions: [GroupChatPendingAction] = [],
        maxRounds: Int? = nil,
        maxContinues: Int? = nil
    ) {
        self.working = working
        self.blocked = blocked
        self.memberActivity = memberActivity
        self.pendingActions = pendingActions
        self.maxRounds = maxRounds
        self.maxContinues = maxContinues
    }
}

public struct GroupChatState: Codable, Equatable, Sendable {
    public var room: GroupChatRoom
    public var context: GroupChatContext?
    public var changeEvents: Bool
    public var driverStatus: GroupChatDriverStatus?

    public init(
        room: GroupChatRoom,
        context: GroupChatContext? = nil,
        changeEvents: Bool = false,
        driverStatus: GroupChatDriverStatus? = nil
    ) {
        self.room = room
        self.context = context
        self.changeEvents = changeEvents
        self.driverStatus = driverStatus
    }
}

public struct GroupChatAttachment: Identifiable, Codable, Equatable, Sendable {
    public var id: String { attachmentId.isEmpty ? name : attachmentId }
    public var attachmentId: String
    public var kind: String // image | pdf | file
    public var name: String
    public var mime: String
    public var size: Int?

    public init(attachmentId: String, kind: String = "file", name: String, mime: String = "application/octet-stream", size: Int? = nil) {
        self.attachmentId = attachmentId
        self.kind = kind
        self.name = name
        self.mime = mime
        self.size = size
    }
}

public struct GroupChatEventTool: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var name: String
    public var status: String?
    public var summary: String?

    public init(id: String = UUID().uuidString, name: String, status: String? = nil, summary: String? = nil) {
        self.id = id
        self.name = name
        self.status = status
        self.summary = summary
    }
}

public struct GroupChatEvent: Identifiable, Codable, Equatable, Sendable {
    public var id: String { eventId ?? "seq-\(seq)" }
    public var seq: Int
    public var eventId: String?
    public var kind: String
    public var author: String?
    public var actorKind: String? // user | member | system
    public var memberId: String?
    public var text: String?
    public var threadId: String?
    public var createdAt: Date?
    public var attachments: [GroupChatAttachment]
    public var tools: [GroupChatEventTool]
    public var discussionEventId: String?
    public var reason: String?
    public var error: String?

    public var isMessage: Bool {
        kind == "message" || kind == "message.user" || kind == "message.member"
    }

    public init(
        seq: Int,
        eventId: String? = nil,
        kind: String,
        author: String? = nil,
        actorKind: String? = nil,
        memberId: String? = nil,
        text: String? = nil,
        threadId: String? = nil,
        createdAt: Date? = nil,
        attachments: [GroupChatAttachment] = [],
        tools: [GroupChatEventTool] = [],
        discussionEventId: String? = nil,
        reason: String? = nil,
        error: String? = nil
    ) {
        self.seq = seq
        self.eventId = eventId
        self.kind = kind
        self.author = author
        self.actorKind = actorKind
        self.memberId = memberId
        self.text = text
        self.threadId = threadId
        self.createdAt = createdAt
        self.attachments = attachments
        self.tools = tools
        self.discussionEventId = discussionEventId
        self.reason = reason
        self.error = error
    }
}

public struct GroupChatLogPage: Equatable, Sendable {
    public var events: [GroupChatEvent]
    public var cursor: Int
    public var hasMore: Bool
    public var epoch: Int?

    public init(events: [GroupChatEvent], cursor: Int, hasMore: Bool = false, epoch: Int? = nil) {
        self.events = events
        self.cursor = cursor
        self.hasMore = hasMore
        self.epoch = epoch
    }
}

public struct GroupChatCapabilities: Codable, Equatable, Sendable {
    public var driver: Bool
    public var persistentProcess: Bool
    public var methods: [String]
    public var features: [String]
    public var seatableProfiles: [String]
    public var maxLogLimit: Int?

    public init(
        driver: Bool = false,
        persistentProcess: Bool = false,
        methods: [String] = [],
        features: [String] = [],
        seatableProfiles: [String] = [],
        maxLogLimit: Int? = nil
    ) {
        self.driver = driver
        self.persistentProcess = persistentProcess
        self.methods = methods
        self.features = features
        self.seatableProfiles = seatableProfiles
        self.maxLogLimit = maxLogLimit
    }
}

// MARK: - Group Chat Validation & Log Merger

public enum GroupChatValidation {
    public static let minMembers = 2
    public static let maxMembers = 6
    public static let maxPurposeChars = 500
    public static let maxNotesBytes = 4096
    public static let reservedHandles: Set<String> = ["all", "everyone"]

    public static func validateRoomId(_ roomId: String) throws -> String {
        guard !roomId.hasPrefix("classic/"),
              !roomId.isEmpty, roomId.count <= 128,
              roomId.range(of: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$", options: .regularExpression) != nil else {
            throw HermesError(message: "群聊 ID 无效", statusCode: 400, code: "invalid_params")
        }
        return roomId
    }

    public static func validateRoomName(_ raw: String) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 128,
              !trimmed.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) else {
            throw HermesError(message: "群聊名称无效", statusCode: 400, code: "invalid_params")
        }
        return trimmed
    }

    public static func validateMembers(_ members: [GroupChatMemberInput], requireProfileForAll: Bool) throws -> [[String: Any]] {
        guard members.count >= minMembers && members.count <= maxMembers else {
            throw HermesError(message: "群聊成员数量须为 \(minMembers)–\(maxMembers) 人", statusCode: 400, code: "invalid_params")
        }
        var seenIds: Set<String> = []
        var seenHandles: Set<String> = []
        var serialized: [[String: Any]] = []

        for item in members {
            let memberId = item.memberId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !memberId.isEmpty, memberId.count <= 128 else {
                throw HermesError(message: "成员 ID 无效", statusCode: 400, code: "invalid_params")
            }
            guard seenIds.insert(memberId.lowercased()).inserted else {
                throw HermesError(message: "群聊成员 ID 不能重复", statusCode: 400, code: "invalid_params")
            }

            let handle = item.handle.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !handle.isEmpty, handle.count <= 64,
                  !handle.hasPrefix("@"),
                  !handle.contains(where: \.isWhitespace) else {
                throw HermesError(message: "成员代号不能包含空格或 @ 前缀", statusCode: 400, code: "invalid_params")
            }
            guard !reservedHandles.contains(handle.lowercased()) else {
                throw HermesError(message: "成员代号不能使用保留词 \(handle)", statusCode: 400, code: "invalid_params")
            }
            guard seenHandles.insert(handle.lowercased()).inserted else {
                throw HermesError(message: "群聊成员代号不能重复", statusCode: 400, code: "invalid_params")
            }

            let isPeer = item.target?.kind == "peer"
            let resolvedProfile = (item.profile?.isEmpty == false ? item.profile : item.target?.profile)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if (requireProfileForAll || !isPeer) && (resolvedProfile?.isEmpty ?? true) {
                throw HermesError(message: "本地群聊成员缺少所属 Profile", statusCode: 400, code: "invalid_params")
            }

            var entry: [String: Any] = [
                "member_id": memberId,
                "handle": handle
            ]
            if let resolvedProfile, !resolvedProfile.isEmpty {
                entry["profile"] = resolvedProfile
            }
            if let display = item.displayName?.trimmingCharacters(in: .whitespacesAndNewlines), !display.isEmpty {
                entry["display_name"] = display
            }
            if let target = item.target {
                var targetDict: [String: Any] = ["kind": target.kind]
                if let tp = target.profile, !tp.isEmpty { targetDict["profile"] = tp }
                if target.kind == "peer" {
                    if let pid = target.peerId, !pid.isEmpty { targetDict["peer_id"] = pid }
                    if let iid = target.installationId, !iid.isEmpty { targetDict["installation_id"] = iid }
                    if let dig = target.capabilityDigest, !dig.isEmpty { targetDict["capability_digest"] = dig }
                }
                entry["target"] = targetDict
            } else if requireProfileForAll, let resolvedProfile {
                entry["target"] = ["kind": "local", "profile": resolvedProfile]
            }
            serialized.append(entry)
        }
        return serialized
    }

    public static func validateContext(purpose: String, notes: String, routing: GroupChatRouting?, leadMemberId: String?) throws {
        guard purpose.count <= maxPurposeChars else {
            throw HermesError(message: "群聊目标不能超过 \(maxPurposeChars) 字", statusCode: 400, code: "invalid_params")
        }
        guard notes.utf8.count <= maxNotesBytes else {
            throw HermesError(message: "群聊共享笔记不能超过 \(maxNotesBytes) 字节", statusCode: 400, code: "invalid_params")
        }
        if routing == .lead {
            guard let lead = leadMemberId?.trimmingCharacters(in: .whitespacesAndNewlines), !lead.isEmpty else {
                throw HermesError(message: "主责路由模式需要指定主责成员", statusCode: 400, code: "invalid_params")
            }
        }
    }
}

public enum GroupChatLogMerger {
    /// Merges incremental group chat events strictly in ascending `seq` order, ignoring already seen sequences.
    public static func merge(existing: [GroupChatEvent], incoming: [GroupChatEvent]) -> (events: [GroupChatEvent], cursor: Int) {
        var bySeq: [Int: GroupChatEvent] = [:]
        for item in existing { bySeq[item.seq] = item }
        for item in incoming { bySeq[item.seq] = item }
        let sorted = bySeq.values.sorted { $0.seq < $1.seq }
        return (sorted, sorted.last?.seq ?? 0)
    }

    /// Validates that a gateway `groups.log` page advances strictly contiguously from `sinceSeq`.
    public static func validateContiguousPage(events: [GroupChatEvent], sinceSeq: Int, hasMore: Bool) throws -> Int {
        var cursor = sinceSeq
        for event in events {
            if event.seq <= sinceSeq { continue }
            guard event.seq == cursor + 1 else {
                throw HermesError(message: "群聊记录不连续，请刷新后重试", statusCode: 502)
            }
            cursor = event.seq
        }
        if hasMore && cursor == sinceSeq {
            throw HermesError(message: "群聊记录分页没有推进，请刷新后重试", statusCode: 502)
        }
        return cursor
    }
}
